/**
 * Background offload for long-running tool calls.
 *
 * A tool call that exceeds `tools.backgroundAfterMs` is detached: the agent
 * immediately receives a placeholder result (job id, tool, elapsed) and keeps
 * working, while the underlying promise keeps running in the background. When
 * it settles, exactly one event is appended to the same durable inbox modules
 * use (`store.append`), so the runtime wakes/steers the agent with the final
 * result (capped and secret-masked) instead of the model staying blocked
 * inside a single tool call for minutes.
 *
 * Wiring: the registry sits *outside* the operator abort gate (session and
 * agent wrap gate first, registry second). The registry races the
 * gate-wrapped call: foreground operator abort still wins exactly as before
 * (the gate rejects and the registry rethrows without creating a job), and
 * because the gate execution only ends when the underlying call settles, an
 * operator abort can still reach a call that has been backgrounded — its
 * error then surfaces as the job's failure event. The registry's own
 * per-job controller is aborted on dispose. The compact-catalog path
 * (`use_tool`) bypasses the gate pre-existingly; it is covered here by
 * wrapping the inner `compactBridge.execute` call with the same registry,
 * while `use_tool` / `find_tool` themselves are exempt dispatchers.
 */
import type { Logger } from "../log.js";
import type { NewEvent } from "../store/events.js";

export interface AbortableToolLike {
	name: string;
	execute: (
		toolCallId: string,
		params: any,
		signal?: AbortSignal,
		onUpdate?: any,
		ctx?: any,
	) => Promise<any>;
}

export interface ToolBackgroundOptions {
	/** Milliseconds before a call is backgrounded. 0 = disabled (today's behaviour). */
	thresholdMs: number;
	/** Durable inbox append, same ingest modules use (`store.append`). */
	ingest: (event: NewEvent) => unknown;
	log?: Pick<Logger, "info" | "warn" | "debug">;
	/** Mask secrets in result/error text before it enters the event. */
	mask?: (text: string) => string;
	now?: () => number;
}

export interface BackgroundJobInfo {
	id: string;
	tool: string;
	startedAt: number;
}

/**
 * Never backgrounded. `idle`/`sleep` are waiting primitives — backgrounding
 * them would break the run loop. `find_tool` only returns schemas.
 * `use_tool` is a dispatcher: the hidden tool it invokes is backgrounded at
 * the compact-bridge layer, so exempting the dispatcher avoids two jobs and
 * two events for one logical call.
 */
export const BACKGROUND_EXEMPT_TOOLS: ReadonlySet<string> = new Set(["idle", "sleep", "find_tool", "use_tool"]);

/**
 * Marker carried (including through the abort gate's spread) by tools this
 * registry has already wrapped. The per-step re-wrap in agent.ts alternates
 * registry/gate, so without it each step would stack another registry layer
 * (and another job/timer) around late-activated tools.
 */
const BACKGROUND_WRAPPED = Symbol.for("alive.toolBackgroundWrapped");

function hasBackgroundMarker(tool: object): boolean {
	return (tool as unknown as Record<symbol, unknown>)[BACKGROUND_WRAPPED] === true;
}

const RESULT_TEXT_CAP = 4000;

interface ExecutionRecord {
	id: string;
	tool: string;
	startedAt: number;
	controller: AbortController;
	cleanupSignal: () => void;
	timer?: ReturnType<typeof setTimeout>;
}

function combineSignals(
	first: AbortSignal | undefined,
	second: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
	if (!first) return { signal: second, cleanup: () => undefined };
	const controller = new AbortController();
	const abort = () => controller.abort();
	if (first.aborted || second.aborted) controller.abort();
	else {
		first.addEventListener("abort", abort, { once: true });
		second.addEventListener("abort", abort, { once: true });
	}
	return {
		signal: controller.signal,
		cleanup: () => {
			first.removeEventListener("abort", abort);
			second.removeEventListener("abort", abort);
		},
	};
}

function abortRejection(signal: AbortSignal | undefined): { promise: Promise<never>; cleanup: () => void } | undefined {
	if (!signal) return undefined;
	let listener: (() => void) | undefined;
	const promise = new Promise<never>((_resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
			return;
		}
		listener = () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
		signal.addEventListener("abort", listener, { once: true });
	});
	return {
		promise,
		cleanup: () => {
			if (listener) signal.removeEventListener("abort", listener);
			listener = undefined;
		},
	};
}

function contentParts(result: unknown): { texts: string[]; types: string[] } {
	const content = (result as { content?: unknown })?.content;
	if (!Array.isArray(content)) return { texts: [], types: [] };
	const texts: string[] = [];
	const types: string[] = [];
	for (const item of content) {
		const type = (item as { type?: unknown })?.type;
		types.push(typeof type === "string" ? type : "unknown");
		if (type === "text") {
			const text = (item as { text?: unknown })?.text;
			if (typeof text === "string") texts.push(text);
		}
	}
	return { texts, types };
}

export class ToolBackgroundRegistry {
	private readonly thresholdMs: number;
	private readonly ingest: ToolBackgroundOptions["ingest"];
	private readonly log?: ToolBackgroundOptions["log"];
	private readonly mask: (text: string) => string;
	private readonly now: () => number;
	private seq = 0;
	private stopped = false;
	private readonly wrapped = new WeakSet<object>();
	private readonly executions = new Set<ExecutionRecord>();
	private readonly jobs = new Map<string, ExecutionRecord>();

	constructor(options: ToolBackgroundOptions) {
		this.thresholdMs = options.thresholdMs;
		this.ingest = options.ingest;
		this.log = options.log;
		this.mask = options.mask ?? ((text) => text);
		this.now = options.now ?? Date.now;
	}

	get enabled(): boolean {
		return this.thresholdMs > 0 && !this.stopped;
	}

	/** Background jobs still in flight (detached), for status/tests. */
	activeJobs(): BackgroundJobInfo[] {
		return [...this.jobs.values()].map((job) => ({ id: job.id, tool: job.tool, startedAt: job.startedAt }));
	}

	/**
	 * Stop the runtime side: abort backgrounded (and still-foreground)
	 * underlying calls through their per-job controllers and suppress every
	 * later completion event. Detached promises keep their settle handler,
	 * so nothing rejects unhandled after dispose.
	 */
	dispose(): void {
		this.stopped = true;
		for (const record of [...this.executions]) {
			if (record.timer) clearTimeout(record.timer);
			try {
				record.controller.abort(new Error("tool background job cancelled: runtime stopping"));
			} catch { /* already aborted */ }
		}
	}

	/** Wrap one pi tool. Idempotent across repeated agent-state refreshes. */
	wrapTool<T extends AbortableToolLike>(tool: T): T {
		if (!this.enabled || BACKGROUND_EXEMPT_TOOLS.has(tool.name) || this.wrapped.has(tool) || hasBackgroundMarker(tool)) return tool;
		const registry = this;
		const wrapped = {
			...tool,
			execute: async (
				toolCallId: string,
				params: unknown,
				signal?: AbortSignal,
				onUpdate?: (partial: unknown) => void,
				ctx?: unknown,
			) => registry.runWithBackground(tool.name, params, signal, (combined) =>
				tool.execute(toolCallId, params, combined, onUpdate, ctx)),
		} as T;
		Object.defineProperty(wrapped, BACKGROUND_WRAPPED, { value: true, enumerable: true });
		this.wrapped.add(tool);
		this.wrapped.add(wrapped);
		return wrapped;
	}

	/** Wrap the tools currently active on a pi agent (idempotent). */
	wrapAgent(agent: { state: { tools: AbortableToolLike[] } }): void {
		if (!this.enabled) return;
		const tools = agent?.state?.tools;
		if (!Array.isArray(tools)) return;
		let changed = false;
		const next = tools.map((tool) => {
			const wrapped = this.wrapTool(tool);
			if (wrapped !== tool) changed = true;
			return wrapped;
		});
		if (changed) agent.state.tools = next;
	}

	/**
	 * Compact-bridge seam: execute `run` for a hidden tool under the same
	 * threshold/job registry as directly active tools.
	 */
	async wrapCall<T>(
		toolName: string,
		params: unknown,
		signal: AbortSignal | undefined,
		run: (combinedSignal: AbortSignal | undefined) => Promise<T>,
	): Promise<T> {
		return this.runWithBackground(toolName, params, signal, run) as Promise<T>;
	}

	private async runWithBackground<T>(
		toolName: string,
		params: unknown,
		callerSignal: AbortSignal | undefined,
		run: (combinedSignal: AbortSignal | undefined) => Promise<T>,
	): Promise<unknown> {
		if (!this.enabled || BACKGROUND_EXEMPT_TOOLS.has(toolName)) {
			return run(callerSignal);
		}
		const id = `bg_${++this.seq}`;
		const startedAt = this.now();
		const controller = new AbortController();
		const combined = combineSignals(callerSignal, controller.signal);
		const record: ExecutionRecord = {
			id,
			tool: toolName,
			startedAt,
			controller,
			cleanupSignal: combined.cleanup,
		};
		this.executions.add(record);

		let detached = false;
		let settled = false;
		let timerResolve!: () => void;
		const timeoutPromise = new Promise<"timeout">((resolve) => {
			timerResolve = () => resolve("timeout");
		});
		record.timer = setTimeout(timerResolve, this.thresholdMs);
		record.timer.unref?.();

		const task: Promise<T> = Promise.resolve().then(() => run(combined.signal));
		let outcome: { ok: true; result: T } | { ok: false; error: unknown } | undefined;
		// Single settle handler: emits exactly one event iff backgrounded,
		// suppresses it after dispose, and never throws (no unhandled rejection).
		task.then(
			(result) => { outcome = { ok: true, result }; },
			(error) => { outcome = { ok: false, error }; },
		).then(() => {
			if (settled) return;
			settled = true;
			if (record.timer) clearTimeout(record.timer);
			this.executions.delete(record);
			this.jobs.delete(id);
			combined.cleanup();
			abort?.cleanup();
			if (!detached || this.stopped || !outcome) return;
			try {
				this.emitCompletion(params, record, outcome);
			} catch (error) {
				this.log?.warn("background tool completion event failed", {
					jobId: id,
					tool: toolName,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}, () => { /* the handler above cannot reject; settle bookkeeping stays in the first branch */ });

		const abort = abortRejection(callerSignal);
		try {
			const raced = await Promise.race([
				task.then((value) => ({ kind: "done" as const, value })),
				timeoutPromise.then(() => ({ kind: "timeout" as const })),
				...(abort ? [abort.promise.then(() => ({ kind: "aborted" as const }))] : []),
			]);
			if (raced.kind === "done") {
				if (record.timer) clearTimeout(record.timer);
				return raced.value;
			}
			if (raced.kind === "aborted") {
				// Foreground caller/gate abort: propagate as today, never background.
				if (record.timer) clearTimeout(record.timer);
				throw callerSignal?.reason instanceof Error ? callerSignal.reason : new Error("aborted");
			}
		} catch (error) {
			if (record.timer) clearTimeout(record.timer);
			// Re-check: if the task itself settled with this error in the same
			// tick, the outcome handler above owns cleanup; either way rethrowing
			// preserves today's foreground error exactly.
			throw error;
		} finally {
			// Foreground finish: release the abort listener now. On the timeout
			// path we intentionally keep `combined` wired to the running task
			// (job controller must stay reachable); its listener cleanup happens
			// in the settle handler, and the abortRejection listener is dropped
			// so a late caller abort cannot reject into a settled race.
			abort?.cleanup();
		}

		detached = true;
		this.jobs.set(id, record);
		const elapsedMs = Math.max(0, this.now() - startedAt);
		this.log?.info("tool call backgrounded", {
			jobId: id,
			tool: toolName,
			elapsedMs,
			thresholdMs: this.thresholdMs,
		});
		return {
			content: [{
				type: "text",
				text:
					`Tool "${toolName}" is still running in the background as job ${id} ` +
					`after ${formatElapsed(elapsedMs)} (threshold ${formatElapsed(this.thresholdMs)}). ` +
					`Do not wait for it here: continue with other work or answer the user if appropriate. ` +
					`The final result of job ${id} will arrive as a notification event when the tool finishes.`,
			}],
			details: { backgroundJob: true, jobId: id, tool: toolName, thresholdMs: this.thresholdMs },
		};
	}

	private emitCompletion(
		params: unknown,
		record: ExecutionRecord,
		outcome: { ok: true; result: unknown } | { ok: false; error: unknown },
	): void {
		const durationMs = Math.max(0, this.now() - record.startedAt);
		const thread = threadOf(params);
		let body: string;
		if (!outcome.ok) {
			const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
			body = `failed after ${formatElapsed(durationMs)}:\n${this.mask(message)}`;
		} else {
			const { texts, types } = contentParts(outcome.result);
			if (texts.length > 0) {
				body = `finished after ${formatElapsed(durationMs)}:\n${truncateMasked(this.mask(texts.join("\n")))}`;
			} else if (types.length > 0) {
				body =
					`finished after ${formatElapsed(durationMs)} with a non-text result ` +
					`(content types: ${[...new Set(types)].join(", ")}). ` +
					`Binary/non-text content is not delivered in this notification.`;
			} else {
				body = `finished after ${formatElapsed(durationMs)} with no text content.`;
			}
		}
		const success = outcome.ok;
		this.ingest({
			kind: "observability",
			source: "tool-background",
			priority: "normal",
			title: `Background job ${record.id} (${record.tool}) ${success ? "finished" : "failed"}`,
			text:
				`Background tool job ${record.id} (${record.tool}) ${success ? "finished" : "failed"} ` +
				`in ${formatElapsed(durationMs)}. Relay the result to the user if it is still relevant.\n\n${body}`,
			thread,
			expectsReply: false,
			wake: true,
			payload: {
				backgroundJob: true,
				jobId: record.id,
				tool: record.tool,
				success,
				durationMs,
			},
			meta: { module: "runtime", backgroundJob: true, jobId: record.id, tool: record.tool, durationMs, success },
		});
	}
}

function threadOf(params: unknown): string | undefined {
	if (!params || typeof params !== "object") return undefined;
	const thread = (params as { thread?: unknown }).thread;
	return typeof thread === "string" && thread.trim() ? thread : undefined;
}

function truncateMasked(text: string): string {
	if (text.length <= RESULT_TEXT_CAP) return text;
	return `${text.slice(0, RESULT_TEXT_CAP)}\n[truncated: ${text.length - RESULT_TEXT_CAP} more characters]`;
}

function formatElapsed(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)}s`;
}
