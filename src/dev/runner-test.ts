/**
 * Integration test for the run lifecycle in `src/runtime/agent.ts` using a fake
 * pi session. No model is involved: the fake "model" drives the real tools, so we
 * can assert that idle → sleep rebuilds the context, that a model which keeps
 * stopping is nudged and stalled out, and that policy-approved notifications are
 * steered into a working run.
 *
 * The last sections cover the empty-wake gate (#116): with an empty inbox the
 * runtime starts no run and prompts no model, consecutive empty wakes stretch the
 * idle interval up to the configured cap, an arriving event starts a run
 * immediately and resets the streak, and an event that is not addressed to the
 * agent (`wake: false`) never starts a run on its own.
 *
 *   npm run test:runner
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createAssistantMessageEventStream, normalizeContext, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DEFAULT_CONFIG, loadConfig } from "../config.js";
import { Logger } from "../log.js";
import { EventStore } from "../store/events.js";
import { Journal } from "../store/journal.js";
import { NoteStore } from "../store/notes.js";
import type { MemoryFact } from "../store/memory.js";
import { FakeMemoryStore } from "./fake-memory.js";
import { Outbox } from "../store/outbox.js";
import { PolicyStore } from "../store/policy.js";
import { ReminderStore } from "../store/reminders.js";
import { interruptedResumeDecision, RUN_TURN_TRACE_LIMIT, RunLog, runTurnCount, type RunRecord } from "../store/runs.js";
import { ThreadStore } from "../store/threads.js";
import { HistoryStore } from "../store/history.js";
import { RunEventLog } from "../store/run-events.js";
import { AgentRunner, CONTEXT_SLEEP_MESSAGE, CONTEXT_SLEEP_REDELIVER_MAX, CONTEXT_WARN_MESSAGE, runActiveMs } from "../runtime/agent.js";
import { openSessionManager } from "../runtime/session.js";
import { isOutboundRecorded } from "../runtime/tools.js";
import { TurnTraceRecorder, residualUsage, zeroUsage } from "../runtime/run-trace.js";
import { hasWakeWorthyPending, WakeScheduler, wakeIntervalMs } from "../runtime/wake.js";
import { createAliveTools, type RunHandle, type ToolDeps } from "../runtime/tools.js";
import { installCompactionGuard } from "../runtime/compaction.js";
import { ToolAbortGate, writeToolAbortRequest } from "../runtime/tool-abort.js";

let failures = 0;
function check(name: string, condition: boolean, detail?: unknown): void {
	if (condition) {
		process.stdout.write(`  ok    ${name}\n`);
		return;
	}
	failures += 1;
	process.stdout.write(`  FAIL  ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}\n`);
}
function section(name: string): void {
	process.stdout.write(`\n${name}\n`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "alive-runner-test-"));
const config = loadConfig({
	cwd: root,
	overrides: {
		loop: {
			pollIntervalMs: 10,
			sleepAfterMs: 60_000,
			runTimeoutMs: 60_000,
			runWarnMs: 10 * 60_000,
			runNoOutboundTurns: 60,
			runVeryLongMs: 3 * 60 * 60_000,
			toolLongMs: 10 * 60_000,
			// The runner test config explicitly enables repeated-tool detection;
			// the product default is 0 (off).
			repeatToolThreshold: 3,
			repeatToolWindow: 12,
			repeatToolAbort: false,
			runStallMs: 10 * 60_000,
			contextWarnTokens: 150_000,
			contextWarnStepTokens: 50_000,
			contextSleepTokens: 150_000,
			contextSleepGraceTurns: 3,
			contextHardTokens: 250_000,
			shutdownGraceMs: 30_000,
			resumeWindowMs: 10 * 60_000,
			maxEventsPerIdle: 8,
			maxNudges: 3,
			maxNudgesPerRun: 2,
			interrupt: true,
			emptyWakeBackoff: { enabled: true, afterWakes: 2, maxIntervalMs: 60 * 60_000 },
		},
	},
});
config.config.memory.sharedScopes = ["user:alice", "project:alive"];
const logFile = path.join(root, "runner-test.log");
const log = new Logger({ console: false, level: "error", scope: "runner-test", file: logFile });

/** Structured log records written so far (the file sink receives every level). */
function logRecords(): Array<{ level: string; msg: string; data?: Record<string, unknown> }> {
	try {
		return fs
			.readFileSync(logFile, "utf8")
			.split("\n")
			.filter((line) => line.trim())
			.map((line) => JSON.parse(line) as { level: string; msg: string; data?: Record<string, unknown> });
	} catch {
		return [];
	}
}

/** Warnings with a given structured `reason`, optionally matching the message. */
function warnsWithReason(reason: string, message?: string): Array<{ level: string; msg: string; data?: Record<string, unknown> }> {
	return logRecords().filter(
		(record) => record.level === "warn" && record.data?.reason === reason && (!message || record.msg.includes(message)),
	);
}
const store = EventStore.open(config.paths.stateDir);
const reminders = new ReminderStore(config.paths.stateDir);
const notes = new NoteStore(config.paths.stateDir);
const memory = new FakeMemoryStore();
const journal = new Journal(config.paths.stateDir);
const threads = new ThreadStore(config.paths.stateDir);
const outbox = new Outbox(config.paths.stateDir);
const policy = new PolicyStore(config.paths.stateDir);
const history = HistoryStore.open(config.paths.stateDir);
const runs = new RunLog(config.paths.stateDir);
const runEvents = new RunEventLog(config.paths.stateDir);

let currentRun: RunHandle | undefined;
const deps: ToolDeps = {
	config,
	store,
	reminders,
	notes,
	memory,
	journal,
	threads,
	outbox,
	policy,
	history,
	moduleTools: [],
	deliver: async () => undefined,
	getRun: () => currentRun,
	runtimeStatus: () => ({}),
	isStopping: () => false,
	log,
};
const tools = createAliveTools(deps);
const idle = tools.find((t) => t.name === "idle")!;
const sleepTool = tools.find((t) => t.name === "sleep")!;
const retainTool = tools.find((t) => t.name === "retain")!;
type Result = { content: Array<{ text: string }>; terminate?: boolean };
const call = (def: ToolDefinition, params: unknown): Promise<Result> =>
	def.execute("call", params as never, undefined, undefined, {} as never) as Promise<Result>;

type Handler = (session: FakeSession, prompt: string) => Promise<void>;

class FakeSession {
	messages: Array<{ role: string; content: unknown }> = [];
	model = undefined;
	sessionFile: string | undefined;
	isStreaming = false;
	/** pi 1.6 turn hook: `finishTurn` returns a decision, not a boolean (#263). */
	agent: { finishTurn?: (turn: unknown, signal?: AbortSignal) => unknown } = {};
	listeners: Array<(event: unknown) => void> = [];
	steered: string[] = [];
	aborted = false;
	/** How many times `abort()` was called, so a guard can assert a single abort. */
	abortCalls = 0;
	disposed = false;
	prompts: string[] = [];
	onAbort?: () => void;
	private stats = {
		sessionFile: undefined,
		sessionId: "fake",
		userMessages: 0,
		assistantMessages: 0,
		toolCalls: 0,
		toolResults: 0,
		totalMessages: 0,
		tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		cost: 0,
		// Pi's prompt/context estimate, distinct from the cumulative `tokens` above.
		contextUsage: { tokens: 0 as number | null, contextWindow: 200_000, percent: 0 as number | null },
	};

	constructor(
		readonly label: string,
		private readonly handler: Handler,
	) {}

	subscribe(listener: (event: unknown) => void): () => void {
		this.listeners.push(listener);
		return () => {
			this.listeners = this.listeners.filter((l) => l !== listener);
		};
	}
	emit(event: unknown): void {
		for (const listener of this.listeners) listener(event);
	}
	getSessionStats(): typeof this.stats {
		return {
			...this.stats,
			tokens: { ...this.stats.tokens },
			contextUsage: { ...this.stats.contextUsage },
		};
	}
	/** Simulate the context growing (or shrinking) without touching billing counters. */
	setContextTokens(tokens: number | null): void {
		this.stats.contextUsage.tokens = tokens;
		this.stats.contextUsage.percent = tokens === null ? null : (tokens / this.stats.contextUsage.contextWindow) * 100;
	}
	async prompt(text: string): Promise<void> {
		this.prompts.push(text);
		this.messages.push({ role: "user", content: text });
		await this.handler(this, text);
	}
	async steer(text: string): Promise<void> {
		this.steered.push(text);
	}
	async abort(): Promise<void> {
		this.abortCalls += 1;
		this.aborted = true;
		this.onAbort?.();
	}
	addUsage(input: number, output: number, cost: number): void {
		this.stats.tokens.input += input;
		this.stats.tokens.output += output;
		this.stats.tokens.total += input + output;
		this.stats.cost += cost;
	}
	dispose(): void {
		this.disposed = true;
	}
	async turn(): Promise<boolean> {
		// The real agent loop passes the completed turn; `{ action: "end" }` is
		// the only decision that stops it (pi 1.6 `finishTurn`, #263).
		const decision = await this.agent.finishTurn?.({ message: { role: "assistant", stopReason: "stop" }, toolResults: [] }, undefined);
		return (decision as { action?: string } | undefined)?.action === "end";
	}
}

/** Memory double with a scripted search result or a scripted failure (#288). */
class ScriptedMemory extends FakeMemoryStore {
	constructor(
		private readonly facts: MemoryFact[] = [],
		private readonly failure?: unknown,
	) {
		super();
	}

	override async search(): Promise<MemoryFact[]> {
		if (this.failure !== undefined) throw this.failure;
		return this.facts;
	}
}

const created: FakeSession[] = [];
let handler: Handler = async () => undefined;
const createSession = async (): Promise<AgentSession> => {
	const session = new FakeSession(`s${created.length + 1}`, (s, p) => handler(s, p));
	created.push(session);
	return session as unknown as AgentSession;
};

function makeAgentRunner(): AgentRunner {
	return new AgentRunner({
		config,
		createSession,
		store,
		runs,
		threads,
		policy,
		toolDeps: deps,
		log,
		thoughtsFile: config.paths.thoughtsFile,
		runEvents,
		getRun: () => currentRun,
		setRun: (run) => {
			currentRun = run;
		},
		runtimeStatus: () => ({}),
		isStopping: () => false,
		isBudgetExhausted: () => false,
	});
}

const runner = makeAgentRunner();
await runner.init();

section("idle returns an event, then sleep resets the context");
{
	handler = async (session) => {
		session.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "thinking" }], stopReason: "endTurn" } });
		const incoming = setTimeout(() => store.append({ kind: "user_message", source: "test", priority: "normal", title: "hi", text: "hello there", thread: "alice", expectsReply: true }), 25);
		let idled: Awaited<ReturnType<typeof call>>;
		try { idled = await call(idle, { reason: "waiting for alice" }); }
		finally { clearTimeout(incoming); }
		session.emit({ type: "message_end", message: { role: "assistant", content: idled.content, stopReason: "endTurn" } });
		await session.turn();
		await call(retainTool, { facts: ["Alice asked about the project"], scopes: ["user:alice", "project:alive"] });
		await call(sleepTool, { summary: "answered alice (test)", summary_md: "# Test summary\n" });
		session.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "sleeping" }], stopReason: "endTurn" } });
	};
	const record = await runner.execute();
	check("run ended by sleeping", record?.stopReason === "slept", record?.stopReason);
	check("run recorded one idle return", record?.idleReturns === 1, record?.idleReturns);
	check("run recorded the event", record?.events.length === 1 && record?.events[0]?.thread === "alice", record?.events);
	check("idle time is tracked", (record?.idleMs ?? 0) > 0, record?.idleMs);
	check("context was rebuilt after sleep", created.length === 2, created.map((s) => s.label));
	check("old session was disposed", created[0]?.disposed === true);
	check("sleep summary hit the journal", journal.tail(20).some((line) => line.includes("answered alice")), journal.tail(3));
}

section("a model that keeps stopping is nudged and then stalled");
{
	handler = async (session) => {
		session.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "I am done (not really)" }], stopReason: "endTurn" } });
		await session.turn();
	};
	const record = await runner.execute();
	check("run stalled after the nudge budget", record?.stopReason === "stalled", record?.stopReason);
	check("run counted nudges", (record?.nudges ?? 0) >= 2, record?.nudges);
	check("the same session was reused across nudges", created.length === 2, created.length);
}

section("policy-approved notifications are steered into a working run");
{
	policy.reset();
	policy.add({ mode: "interrupt", thread: "alice" });
	const activeSession = created[created.length - 1]!;
	handler = async (session) => {
		session.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "working" }], stopReason: "endTurn" } });
		store.append({ kind: "user_message", source: "test", priority: "normal", title: "urgent", text: "urgent from alice", thread: "alice", expectsReply: true });
		store.append({ kind: "user_message", source: "test", priority: "normal", title: "quiet", text: "quiet from bob", thread: "bob", expectsReply: true });
		session.emit({ type: "turn_end", toolResults: [], context: {} });
		await new Promise((resolve) => setTimeout(resolve, 30));
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "steered test done", summary_md: "# Test summary\n" });
		session.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "sleeping" }], stopReason: "endTurn" } });
	};
	const record = await runner.execute();
	const steered = activeSession.steered.join("\n");
	check("alice's event was steered in", steered.includes("urgent from alice"), steered);
	check("bob's event was not steered in", !steered.includes("quiet from bob"), steered);
	check("run counted the interrupt", (record?.interruptDeliveries ?? 0) === 1, record?.interruptDeliveries);
}


// ---------------------------------------------------------------------------
// run health: soft warning + anomaly events instead of a wall-clock kill (#127)
// ---------------------------------------------------------------------------

/** Anomaly events recorded for one run (read back from the JSONL sink). */
const anomaliesFor = (runId: string) => runEvents.list(5_000).filter((event) => event.runId === runId);
const anomaliesOf = (runId: string, type: string) => anomaliesFor(runId).filter((event) => event.type === type);

function setRunHealth(patch: {
	runTimeoutMs?: number;
	runWarnMs?: number;
	runNoOutboundTurns?: number;
	runVeryLongMs?: number;
	toolLongMs?: number;
}): void {
	Object.assign(config.config.loop, patch);
}
function resetRunHealth(): void {
	setRunHealth({
		runTimeoutMs: 0,
		runWarnMs: 10 * 60_000,
		runNoOutboundTurns: 60,
		runVeryLongMs: 3 * 60 * 60_000,
		toolLongMs: 10 * 60_000,
	});
}
function setRepeatTool(patch: {
	repeatToolThreshold?: number;
	repeatToolWindow?: number;
	repeatToolAbort?: boolean;
}): void {
	Object.assign(config.config.loop, patch);
}
function resetRepeatTool(): void {
	setRepeatTool({ repeatToolThreshold: 3, repeatToolWindow: 12, repeatToolAbort: false });
}
function setContextWarn(patch: {
	contextWarnTokens?: number;
	contextWarnStepTokens?: number;
	contextSleepTokens?: number;
	contextSleepGraceTurns?: number;
	contextHardTokens?: number;
}): void {
	Object.assign(config.config.loop, patch);
}
function resetContextWarn(): void {
	setContextWarn({
		contextWarnTokens: 150_000,
		contextWarnStepTokens: 50_000,
		contextSleepTokens: 150_000,
		contextSleepGraceTurns: 3,
		contextHardTokens: 250_000,
	});
}

/** Claim and acknowledge everything pending, so a section starts from a clean cursor. */
function drainInbox(): void {
	if (store.openRunId) store.endRun();
	store.beginRun("drain-test");
	store.claim(1_000);
	store.endRun();
}

section("a 20-minute active run is warned, never killed, with runTimeoutMs = 0 (#127)");
{
	policy.reset();
	resetRunHealth();
	const WARN = "работаешь долго — закругляйся или объясни, зачем столько";
	handler = async (session) => {
		const run = currentRun!;
		runner.checkRunGuards(run.startedAt + 9 * 60_000);
		check(
			"nothing is warned or recorded before the window",
			session.steered.length === 0 && anomaliesOf(run.id, "run_long").length === 0,
			{ steered: session.steered.length, events: anomaliesOf(run.id, "run_long").length },
		);
		runner.checkRunGuards(run.startedAt + 10 * 60_000 + 1_000);
		check(
			"the built-in long-run warning is steered once",
			session.steered.length === 1 && session.steered[0]?.includes(WARN),
			session.steered,
		);
		const fired = anomaliesOf(run.id, "run_long");
		check(
			"run_long carries the run id, agent and counters",
			fired.length === 1 &&
				fired[0]?.runId === run.id &&
				fired[0]?.runIndex === run.index &&
				fired[0]?.agent === config.config.name &&
				fired[0]?.turns === run.turns &&
				fired[0]?.outbound === 0 &&
				fired[0]?.limitMs === 10 * 60_000 &&
				(fired[0]?.activeMs ?? 0) >= 10 * 60_000,
			fired[0],
		);
		check(
			"run_long stores no prompt or message text",
			fired.every((event) => !("text" in event) && !("prompt" in event) && !("message" in event)),
			fired[0],
		);
		runner.checkRunGuards(run.startedAt + 13 * 60_000);
		check(
			"the warning is not repeated inside the same window",
			session.steered.length === 1 && anomaliesOf(run.id, "run_long").length === 1,
			{ steered: session.steered.length, events: anomaliesOf(run.id, "run_long").length },
		);
		runner.checkRunGuards(run.startedAt + 21 * 60_000);
		check(
			"crossing the next runWarnMs window warns once more",
			session.steered.length === 2 && anomaliesOf(run.id, "run_long").length === 2,
			{ steered: session.steered.length, events: anomaliesOf(run.id, "run_long").length },
		);
		check(
			"20 minutes of active work did not abort the run",
			session.aborted === false && currentRun?.id === run.id,
			{ aborted: session.aborted },
		);
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "long-run warning test", summary_md: "# long-run warning test\n" });
	};
	const record = await runner.execute();
	check("the run ended by sleeping, not by a timeout", record?.stopReason === "slept", record?.stopReason);
	check(
		"both run_long events are persisted next to the run records",
		anomaliesOf(record?.id ?? "", "run_long").length === 2,
		anomaliesFor(record?.id ?? ""),
	);
}

section("a positive runTimeoutMs still aborts the run (regression)");
{
	policy.reset();
	setRunHealth({ runTimeoutMs: 60_000, runWarnMs: 0, runNoOutboundTurns: 0, runVeryLongMs: 0 });
	handler = async (session) => {
		const run = currentRun!;
		runner.checkRunGuards(run.startedAt + 61_000);
		check("the configured active-time limit still aborts the session", session.aborted === true);
		check("the hard stop does not also steer a warning", session.steered.length === 0, session.steered);
	};
	const record = await runner.execute();
	check("the run is recorded as a timeout", record?.stopReason === "timeout", record?.stopReason);
	resetRunHealth();
}

section("run_no_outbound fires above the turn threshold, once");
{
	policy.reset();
	setRunHealth({ runTimeoutMs: 0, runWarnMs: 0, runNoOutboundTurns: 60, runVeryLongMs: 0 });
	handler = async (session) => {
		const run = currentRun!;
		run.turns = 60;
		runner.checkRunGuards(Date.now());
		check("exactly N turns is not an anomaly yet", anomaliesOf(run.id, "run_no_outbound").length === 0);
		run.turns = 61;
		runner.checkRunGuards(Date.now());
		const fired = anomaliesOf(run.id, "run_no_outbound");
		check("more than N turns with zero outbound fires run_no_outbound", fired.length === 1, fired);
		check(
			"run_no_outbound carries the counters",
			fired[0]?.runId === run.id &&
				fired[0]?.agent === config.config.name &&
				fired[0]?.turns === 61 &&
				fired[0]?.outbound === 0 &&
				fired[0]?.limitTurns === 60,
			fired[0],
		);
		run.turns = 90;
		runner.checkRunGuards(Date.now());
		check("it fires once per run, not on every scheduler tick", anomaliesOf(run.id, "run_no_outbound").length === 1);
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "no-outbound test", summary_md: "# no-outbound test\n" });
	};
	const record = await runner.execute();
	check("the anomaly did not stop the run", record?.stopReason === "slept", record?.stopReason);
}

section("run_very_long fires at the active-time threshold, not before");
{
	policy.reset();
	setRunHealth({ runTimeoutMs: 0, runWarnMs: 0, runNoOutboundTurns: 0, runVeryLongMs: 3 * 60 * 60_000 });
	handler = async (session) => {
		const run = currentRun!;
		runner.checkRunGuards(run.startedAt + 3 * 60 * 60_000 - 1_000);
		check("no run_very_long just before the threshold", anomaliesOf(run.id, "run_very_long").length === 0);
		runner.checkRunGuards(run.startedAt + 3 * 60 * 60_000 + 1_000);
		const fired = anomaliesOf(run.id, "run_very_long");
		check(
			"run_very_long fires past three hours of active work",
			fired.length === 1 && fired[0]?.limitMs === 3 * 60 * 60_000 && (fired[0]?.activeMs ?? 0) >= 3 * 60 * 60_000,
			fired,
		);
		runner.checkRunGuards(run.startedAt + 5 * 60 * 60_000);
		check("run_very_long fires once per run", anomaliesOf(run.id, "run_very_long").length === 1);
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "very-long test", summary_md: "# very-long test\n" });
	};
	const record = await runner.execute();
	check("the run kept going past the anomaly threshold", record?.stopReason === "slept", record?.stopReason);
	const idleRun = { idling: true, activeMs: 5_000, activeSince: undefined, startedAt: 0 } as unknown as RunHandle;
	check(
		"hours inside idle are not counted as long active work",
		runActiveMs(idleRun, 10 * 60 * 60_000) === 5_000,
		runActiveMs(idleRun, 10 * 60 * 60_000),
	);
}

section("run_repeat_tool fires on the third identical call in a row");
{
	policy.reset();
	resetRunHealth();
	resetRepeatTool();
	handler = async (session) => {
		const run = currentRun!;
		const toolCall = (args: Record<string, unknown>) => session.emit({ type: "tool_execution_start", toolName: "bash", args });
		// Same tool, different arguments: never the same fingerprint.
		toolCall({ command: "echo hi", cwd: "/tmp" });
		toolCall({ command: "echo hi", cwd: "/tmp" });
		toolCall({ command: "echo hi", cwd: "/var" });
		toolCall({ command: "echo hi", cwd: "/var" });
		check("different arguments never count as the same call", anomaliesOf(run.id, "run_repeat_tool").length === 0);
		// Same arguments, different key order: the fingerprint is canonical.
		toolCall({ command: "ls -la", cwd: "/tmp" });
		toolCall({ cwd: "/tmp", command: "ls -la" });
		check("two identical calls are not an anomaly", anomaliesOf(run.id, "run_repeat_tool").length === 0);
		toolCall({ command: "ls -la", cwd: "/tmp" });
		const fired = anomaliesOf(run.id, "run_repeat_tool");
		check(
			"the third identical call in a row fires run_repeat_tool",
			fired.length === 1 && fired[0]?.tool === "bash" && fired[0]?.repeats === 3 && fired[0]?.runId === run.id,
			fired,
		);
		check(
			"tool arguments are never recorded",
			fired.every((event) => !JSON.stringify(event).includes("ls -la")),
			fired[0],
		);
		toolCall({ command: "ls -la", cwd: "/tmp" });
		check("it fires once per fingerprint, not on every further repeat", anomaliesOf(run.id, "run_repeat_tool").length === 1);
		toolCall({ command: "pwd", cwd: "/tmp" });
		toolCall({ command: "ls -la", cwd: "/tmp" });
		toolCall({ command: "ls -la", cwd: "/tmp" });
		toolCall({ command: "ls -la", cwd: "/tmp" });
		// The already-flagged fingerprint stays silent; a different repeated call
		// inside the same window gets its own event.
		toolCall({ command: "pwd", cwd: "/tmp" });
		toolCall({ command: "pwd", cwd: "/tmp" });
		const next = anomaliesOf(run.id, "run_repeat_tool");
		check(
			"a different repeated call fires its own event, the old one stays quiet",
			next.length === 2 && next[1]?.repeats === 3,
			next,
		);
		toolCall({ command: "pwd", cwd: "/tmp" });
		check("the second fingerprint also fires only once", anomaliesOf(run.id, "run_repeat_tool").length === 2);
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "repeat-tool test", summary_md: "# repeat-tool test\n" });
	};
	const record = await runner.execute();
	check("the anomaly did not stop the run", record?.stopReason === "slept", record?.stopReason);
}

section("run_repeat_tool uses a sliding window, so an A/B loop is detected (#70)");
{
	policy.reset();
	resetRepeatTool();
	// Window 12 and threshold 3: strict consecutive detection would never fire here.
	handler = async (session) => {
		const run = currentRun!;
		const a = { command: "step-a" };
		const b = { command: "step-b" };
		const toolCall = (args: Record<string, unknown>) => session.emit({ type: "tool_execution_start", toolName: "bash", args });
		toolCall(a);
		toolCall(b);
		toolCall(a);
		toolCall(b);
		check("an alternating A,B,A,B pair is not yet at the threshold", anomaliesOf(run.id, "run_repeat_tool").length === 0);
		toolCall(a);
		let fired = anomaliesOf(run.id, "run_repeat_tool");
		check(
			"the third A in the window fires despite the interleaving",
			fired.length === 1 && fired[0]?.tool === "bash" && fired[0]?.repeats === 3,
			fired,
		);
		toolCall(b);
		fired = anomaliesOf(run.id, "run_repeat_tool");
		check("the third B fires its own event", fired.length === 2 && fired[1]?.repeats === 3, fired);
		toolCall(a);
		toolCall(b);
		toolCall(a);
		toolCall(b);
		check(
			"further A/B repeats produce no more events",
			anomaliesOf(run.id, "run_repeat_tool").length === 2,
			anomaliesOf(run.id, "run_repeat_tool"),
		);
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "repeat-tool window test", summary_md: "# repeat-tool window test\n" });
	};
	const record = await runner.execute();
	check("the A/B anomaly did not stop the run", record?.stopReason === "slept", record?.stopReason);
}

section("the default threshold (0) disables detection: no run_repeat_tool and no warn (#70)");
{
	policy.reset();
	resetRepeatTool();
	// This is the product default, not the runner config's explicit threshold 3.
	setRepeatTool({
		repeatToolThreshold: DEFAULT_CONFIG.loop.repeatToolThreshold,
		repeatToolWindow: DEFAULT_CONFIG.loop.repeatToolWindow,
	});
	check("the product default threshold is 0 (off)", config.config.loop.repeatToolThreshold === 0);
	const warnings: string[] = [];
	const originalWarn = log.warn.bind(log);
	log.warn = ((message: string) => {
		warnings.push(message);
	}) as typeof log.warn;
	let record: RunRecord | null = null;
	try {
		handler = async (session) => {
			const run = currentRun!;
			const toolCall = (args: Record<string, unknown>) => session.emit({ type: "tool_execution_start", toolName: "bash", args });
			for (let i = 0; i < 10; i += 1) toolCall({ command: "still-the-same" });
			check("threshold 0 records no run_repeat_tool", anomaliesOf(run.id, "run_repeat_tool").length === 0);
			await call(retainTool, { facts: [], scopes: [] });
			await call(sleepTool, { summary: "repeat-tool disabled", summary_md: "# repeat-tool disabled\n" });
		};
		record = await runner.execute();
	} finally {
		log.warn = originalWarn;
	}
	check(
		"threshold 0 emits no repeated-tool warning",
		warnings.filter((message) => message === "repeated tool call detected").length === 0,
		warnings,
	);
	check("the run continues when detection is off", record?.stopReason === "slept", record?.stopReason);
	resetRepeatTool();
}

section("repeatToolAbort aborts the run once at the threshold (#70)");
{
	policy.reset();
	resetRunHealth();
	resetRepeatTool();
	setRepeatTool({ repeatToolAbort: true });
	handler = async (session) => {
		const run = currentRun!;
		const toolCall = (args: Record<string, unknown>) => session.emit({ type: "tool_execution_start", toolName: "bash", args });
		toolCall({ command: "spin" });
		toolCall({ command: "spin" });
		check("below the threshold the run is not aborted", session.abortCalls === 0 && session.aborted === false);
		toolCall({ command: "spin" });
		check(
			"the threshold fires the anomaly and aborts the session",
			anomaliesOf(run.id, "run_repeat_tool").length === 1 && session.aborted === true,
			anomaliesOf(run.id, "run_repeat_tool"),
		);
		// The guard must keep this a single abort even when the loop continues.
		toolCall({ command: "spin" });
		toolCall({ command: "spin" });
		check("further repeats do not abort again", session.abortCalls === 1, session.abortCalls);
	};
	const record = await runner.execute();
	check("the aborted run reuses the existing safety-limit stop reason", record?.stopReason === "timeout", record?.stopReason);
	check("the aborted run is labelled as a limit stop", record?.stoppedBy === "limit", record?.stoppedBy);
	check("repeatToolAbort adds no new stop reason to the record", record?.stopReason !== "aborted", record?.stopReason);
	resetRepeatTool();
}

section("tool_long fires once for a single slow tool call, never stops it (#164)");
{
	policy.reset();
	setRunHealth({ runTimeoutMs: 0, runWarnMs: 0, runNoOutboundTurns: 0, runVeryLongMs: 0, toolLongMs: 10 * 60_000 });
	handler = async (session) => {
		const run = currentRun!;
		session.emit({ type: "tool_execution_start", toolName: "bash", args: { command: "sleep 600" } });
		const startedAt = Date.now();
		runner.checkRunGuards(startedAt + 10 * 60_000 - 1_000);
		check("no tool_long just before the threshold", anomaliesOf(run.id, "tool_long").length === 0);
		runner.checkRunGuards(startedAt + 10 * 60_000 + 1_000);
		const fired = anomaliesOf(run.id, "tool_long");
		check(
			"tool_long fires past the configured threshold with the tool name and age",
			fired.length === 1 && fired[0]?.tool === "bash" && (fired[0]?.toolMs ?? 0) >= 10 * 60_000 && fired[0]?.limitMs === 10 * 60_000,
			fired,
		);
		check("tool_long does not record tool arguments", !JSON.stringify(fired[0] ?? {}).includes("sleep 600"), fired[0]);
		runner.checkRunGuards(startedAt + 20 * 60_000);
		check("one long tool call produces exactly one event, not a per-tick spam", anomaliesOf(run.id, "tool_long").length === 1);
		session.emit({ type: "tool_execution_end", toolName: "bash", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
		runner.checkRunGuards(startedAt + 30 * 60_000);
		check("the flag is cleared when the tool ends", anomaliesOf(run.id, "tool_long").length === 1);
		session.emit({ type: "tool_execution_start", toolName: "bash", args: { command: "sleep 600" } });
		runner.checkRunGuards(Date.now() + 10 * 60_000 + 1_000);
		check("a new long invocation fires its own event", anomaliesOf(run.id, "tool_long").length === 2);
		session.emit({ type: "tool_execution_end", toolName: "bash", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "tool-long test", summary_md: "# tool-long test\n" });
	};
	const record = await runner.execute();
	check("the long-tool anomaly did not stop the run", record?.stopReason === "slept", record?.stopReason);
	setRunHealth({ toolLongMs: 0 });
	handler = async (session) => {
		const run = currentRun!;
		session.emit({ type: "tool_execution_start", toolName: "bash", args: {} });
		runner.checkRunGuards(Date.now() + 60 * 60_000);
		check("toolLongMs = 0 disables the anomaly", anomaliesOf(run.id, "tool_long").length === 0);
		session.emit({ type: "tool_execution_end", toolName: "bash", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "tool-long disabled", summary_md: "# tool-long disabled\n" });
	};
	await runner.execute();
	resetRunHealth();
}

section("operator abort of the current tool keeps the run and writes no stoppedBy (#164)");
{
	policy.reset();
	resetRunHealth();
	const gate = new ToolAbortGate({
		stateDir: config.paths.stateDir,
		log,
		journal,
		currentRunId: () => currentRun?.id,
	});
	handler = async (session) => {
		const run = currentRun!;
		let toolError: string | undefined;
		const tool = gate.wrapTool({
			name: "bash",
			execute: async (_id: string, _params: unknown, signal?: AbortSignal) => new Promise<string>((_resolve, reject) => {
				const abort = () => reject(new Error("the guest command was killed"));
				if (signal?.aborted) {
					abort();
					return;
				}
				signal?.addEventListener("abort", abort, { once: true });
			}),
		});
		const running = tool.execute("call_abort", { command: "sleep 600" });
		writeToolAbortRequest(config.paths.stateDir, { source: "dashboard", by: "dashboard", runId: run.id });
		const decision = gate.check();
		check("the dashboard request aborts the running tool", decision.kind === "aborted", decision);
		try {
			await running;
		} catch (error) {
			toolError = error instanceof Error ? error.message : String(error);
		}
		check("the tool result is the operator-abort error", toolError === "aborted by operator: tool bash", toolError);
		check("the run is still the active run", currentRun?.id === run.id);
		check("the marker is gone", !fs.existsSync(path.join(config.paths.stateDir, "abort-tool.json")));
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "aborted tool only", summary_md: "# aborted tool only\n" });
	};
	const record = await runner.execute();
	check("the agent continued the same run after the tool error", record?.stopReason === "slept", record?.stopReason);
	check("the run was not closed as aborted", record?.stoppedBy === "sleep", record?.stoppedBy);
	check("no aborted/interrupted stop reason was written", record?.stopReason !== "aborted" && record?.stopReason !== "interrupted", record?.stopReason);
	check("the journal records the abort", journal.tail(20).some((line) => line.includes("[abort-tool] bash") && line.includes("dashboard")), journal.tail(20));
}

// ---------------------------------------------------------------------------
// context-size hint (#123): hint when the context is big, never sleep on our own
// ---------------------------------------------------------------------------

section("context threshold: one hint at 150k, re-armed only on +50k growth (#123)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	// Isolate the old advisory hint: the soft sleep directive has its own section.
	setContextWarn({ contextSleepTokens: 0, contextHardTokens: 0 });
	handler = async (session) => {
		const run = currentRun!;
		// Cumulative billing is huge, the actual context is tiny: the hint must
		// only look at pi's prompt estimate, never at `tokens.total`.
		session.setContextTokens(10_000);
		session.addUsage(10_000_000, 1_000_000, 5);
		await session.turn();
		check(
			"cumulative billing tokens never trigger the hint",
			session.steered.length === 0 && anomaliesOf(run.id, "context_high").length === 0,
			{ steered: session.steered, events: anomaliesOf(run.id, "context_high") },
		);

		session.setContextTokens(149_999);
		await session.turn();
		check(
			"just below the threshold: no hint and no event",
			session.steered.length === 0 && anomaliesOf(run.id, "context_high").length === 0,
			{ steered: session.steered, events: anomaliesOf(run.id, "context_high") },
		);

		session.setContextTokens(150_000);
		await session.turn();
		const first = anomaliesOf(run.id, "context_high");
		check(
			"crossing 150k steers exactly one service message",
			session.steered.length === 1 && session.steered[0] === CONTEXT_WARN_MESSAGE,
			session.steered,
		);
		check(
			"one context_high event with context tokens, threshold and turn",
			first.length === 1 &&
				first[0]?.runId === run.id &&
				first[0]?.agent === config.config.name &&
				first[0]?.contextTokens === 150_000 &&
				first[0]?.limitTokens === 150_000 &&
				first[0]?.turns === run.turns,
			first[0],
		);
		check(
			"the context hint stores no prompt or message text",
			first.every((event) => !("text" in event) && !("prompt" in event) && !("message" in event)),
			first[0],
		);

		session.setContextTokens(150_000);
		await session.turn();
		check(
			"flat context does not repeat the hint on the next turn",
			session.steered.length === 1 && anomaliesOf(run.id, "context_high").length === 1,
			{ steered: session.steered.length, events: anomaliesOf(run.id, "context_high").length },
		);

		session.setContextTokens(190_000);
		await session.turn();
		check(
			"growth below the step does not repeat it either",
			session.steered.length === 1 && anomaliesOf(run.id, "context_high").length === 1,
			{ steered: session.steered.length, events: anomaliesOf(run.id, "context_high").length },
		);

		session.setContextTokens(200_000);
		await session.turn();
		check(
			"another +50k of context steers another hint",
			session.steered.length === 2 && anomaliesOf(run.id, "context_high").length === 2,
			{ steered: session.steered.length, events: anomaliesOf(run.id, "context_high").length },
		);

		session.setContextTokens(210_000);
		await session.turn();
		check(
			"the re-armed hint waits for the next +50k",
			session.steered.length === 2 && anomaliesOf(run.id, "context_high").length === 2,
			{ steered: session.steered.length, events: anomaliesOf(run.id, "context_high").length },
		);

		check(
			"the runtime neither slept the agent nor aborted the run on its own",
			session.aborted === false && currentRun?.id === run.id,
			{ aborted: session.aborted },
		);

		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "context hint test", summary_md: "# context hint test\n" });
	};
	const record = await runner.execute();
	check("the run ended only when the agent chose sleep", record?.stopReason === "slept", record?.stopReason);
	check(
		"both context_high events are persisted next to the run records",
		anomaliesOf(record?.id ?? "", "context_high").length === 2,
		anomaliesFor(record?.id ?? ""),
	);
}

section("contextWarnTokens = 0 disables both the hint and context_high (#123)");
{
	policy.reset();
	setContextWarn({ contextWarnTokens: 0, contextWarnStepTokens: 50_000, contextSleepTokens: 0, contextHardTokens: 0 });
	handler = async (session) => {
		const run = currentRun!;
		session.setContextTokens(1_000_000);
		await session.turn();
		await session.turn();
		check(
			"a huge context steers nothing and records no event when disabled",
			session.steered.length === 0 && anomaliesOf(run.id, "context_high").length === 0,
			{ steered: session.steered, events: anomaliesOf(run.id, "context_high") },
		);
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "context hint disabled test", summary_md: "# context hint disabled test\n" });
	};
	const record = await runner.execute();
	check("the disabled hint did not affect the run", record?.stopReason === "slept", record?.stopReason);
	resetContextWarn();
}

// ---------------------------------------------------------------------------
// context sleep (#170): soft directive, grace and a hard ceiling
// ---------------------------------------------------------------------------

section("context sleep: directive at soft, forced reset after grace (#170)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextSleepTokens: 150_000, contextSleepGraceTurns: 2, contextHardTokens: 250_000, contextWarnTokens: 150_000, contextWarnStepTokens: 50_000 });
	const sessionsBefore = created.length;
	handler = async (session) => {
		const run = currentRun!;
		session.setContextTokens(149_999);
		await session.turn();
		check(
			"below the soft threshold: no directive and no reset",
			session.steered.length === 0 && run.sleepRequested === false,
			{ steered: session.steered, sleepRequested: run.sleepRequested },
		);

		session.setContextTokens(150_000);
		await session.turn();
		check(
			"crossing the soft threshold steers the sleep directive once",
			session.steered.length === 1 && session.steered[0] === CONTEXT_SLEEP_MESSAGE,
			session.steered,
		);
		check("crossing alone does not force the reset", run.sleepRequested === false, run.sleepRequested);

		session.setContextTokens(160_000);
		const firstGraceTurn = await session.turn();
		check(
			"one turn of grace is still allowed",
			firstGraceTurn === false && run.sleepRequested === false && session.aborted === false,
			{ firstGraceTurn, sleepRequested: run.sleepRequested },
		);
		check("the directive is not repeated turn by turn", session.steered.length === 1, session.steered.length);

		session.setContextTokens(170_000);
		const stopped = await session.turn();
		check(
			"after the grace the step boundary forces the sleep (no tool call)",
			stopped === true && run.sleepRequested === true && run.sleepForced === true,
			{ stopped, sleepRequested: run.sleepRequested, sleepForced: run.sleepForced },
		);
	};
	const record = await runner.execute();
	check("the forced sleep ends the run as slept", record?.stopReason === "slept", record?.stopReason);
	check("the run record says the sleep was forced", record?.sleep?.forced === true, record?.sleep);
	check(
		"contextReset names the soft reason, the size and the threshold",
		record?.contextReset?.reason === "soft" &&
			record?.contextReset?.tokens === 170_000 &&
			record?.contextReset?.limitTokens === 150_000,
		record?.contextReset,
	);
	check(
		"the journal records why the context was reset",
		journal.tail(30).some((line) => line.includes("[context-reset]") && line.includes("soft") && line.includes("170000")),
		journal.tail(5),
	);
	const resetAnomalies = anomaliesOf(record?.id ?? "", "context_reset");
	check(
		"one context_reset anomaly carries the reason and size",
		resetAnomalies.length === 1 &&
			resetAnomalies[0]?.resetReason === "soft" &&
			resetAnomalies[0]?.contextTokens === 170_000 &&
			resetAnomalies[0]?.limitTokens === 150_000,
		resetAnomalies,
	);
	check(
		"the next run starts on a fresh session with an empty context",
		created.length === sessionsBefore + 1 && created.at(-1)?.disposed === false && created.at(-2)?.disposed === true,
		{ sessions: created.length, sessionsBefore },
	);
	resetContextWarn();
}

section("contextHardTokens forces the reset immediately, without grace (#170)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextSleepTokens: 100_000, contextSleepGraceTurns: 10, contextHardTokens: 200_000 });
	handler = async (session) => {
		const run = currentRun!;
		session.setContextTokens(200_000);
		const stopped = await session.turn();
		check(
			"the hard ceiling forces on the first boundary, ignoring grace",
			stopped === true && run.sleepRequested === true && run.sleepForced === true,
			{ stopped, sleepRequested: run.sleepRequested, sleepForced: run.sleepForced },
		);
	};
	const record = await runner.execute();
	check("the run is recorded as a hard context reset", record?.stopReason === "slept" && record?.contextReset?.reason === "hard", record?.contextReset);
	check(
		"the hard contextReset carries the ceiling",
		record?.contextReset?.tokens === 200_000 && record?.contextReset?.limitTokens === 200_000,
		record?.contextReset,
	);
	resetContextWarn();
}

section("context thresholds = 0 never force; the agent's own sleep still works (#170)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({
		contextWarnTokens: 0,
		contextWarnStepTokens: 50_000,
		contextSleepTokens: 0,
		contextSleepGraceTurns: 0,
		contextHardTokens: 0,
	});
	handler = async (session) => {
		const run = currentRun!;
		session.setContextTokens(9_000_000);
		let forced = false;
		for (let turn = 0; turn < 5; turn += 1) {
			if ((await session.turn()) || run.sleepRequested) forced = true;
		}
		check("a huge context never forces or steers when disabled", forced === false && session.steered.length === 0, {
			forced,
			steered: session.steered,
		});
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "disabled thresholds", summary_md: "# disabled thresholds\n" });
	};
	const record = await runner.execute();
	check(
		"the agent still sleeps normally, with no contextReset",
		record?.stopReason === "slept" && record?.sleep?.forced === false && record?.contextReset === undefined,
		{ stopReason: record?.stopReason, sleep: record?.sleep, contextReset: record?.contextReset },
	);
	resetContextWarn();
}

section("the profile context block overrides the loop thresholds (#170)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	config.config.context = { sleepTokens: 80_000, sleepGraceTurns: 0, hardTokens: 90_000 };
	handler = async (session) => {
		const run = currentRun!;
		session.setContextTokens(80_000);
		const stopped = await session.turn();
		check(
			"the profile soft threshold applies immediately with grace 0",
			stopped === true && run.sleepRequested === true && run.sleepForced === true,
			{ stopped, sleepRequested: run.sleepRequested },
		);
	};
	const record = await runner.execute();
	check(
		"contextReset uses the profile limit, not the loop default",
		record?.contextReset?.reason === "soft" && record?.contextReset?.limitTokens === 80_000,
		record?.contextReset,
	);
	config.config.context = undefined;
	resetContextWarn();
}

section("context-sleep without outbound leaves events unacknowledged (#219)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextWarnTokens: 0, contextWarnStepTokens: 50_000, contextSleepTokens: 100_000, contextSleepGraceTurns: 10, contextHardTokens: 0 });
	drainInbox();
	const event = store.append({
		kind: "user_message",
		source: "test",
		priority: "normal",
		title: "context-sleep pending",
		text: "this needs an answer",
		thread: "alice",
		expectsReply: true,
	});
	const warnsBefore = warnsWithReason("context-sleep", "left events unacknowledged").length;
	handler = async (session) => {
		session.setContextTokens(100_000);
		await session.turn();
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "slept by directive", summary_md: "# slept by directive\n" });
	};
	const record = await runner.execute();
	check("the run ended as slept", record?.stopReason === "slept", record?.stopReason);
	check("the run sent nothing", (record?.outbound.length ?? -1) === 0, record?.outbound);
	check(
		"the event is still pending and not acknowledged",
		store.pendingCount() === 1 && store.ackedSeq < event.seq,
		store.status(),
	);
	check("the redelivery counter grew", store.redeliveryCount(event.seq) === 1, store.redeliveryCount(event.seq));
	const warns = warnsWithReason("context-sleep", "left events unacknowledged");
	const last = warns.at(-1);
	check(
		"a context-sleep warn names the redelivered seq",
		warns.length === warnsBefore + 1 && Array.isArray(last?.data?.seqs) && (last.data.seqs as number[]).includes(event.seq),
		last,
	);
	const redeliveredEntries = Array.isArray(last?.data?.redelivered)
		? (last.data.redelivered as Array<{ seq: number; kind: string }>)
		: [];
	check(
		"the redelivery warn carries the seq and kind too",
		redeliveredEntries.some((entry) => entry.seq === event.seq && entry.kind === "user_message"),
		last,
	);
	drainInbox();
	resetContextWarn();
}

section("a redelivered event reaches the next run after a context-sleep (#219)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextWarnTokens: 0, contextWarnStepTokens: 50_000, contextSleepTokens: 100_000, contextSleepGraceTurns: 10, contextHardTokens: 0 });
	drainInbox();
	const event = store.append({
		kind: "user_message",
		source: "test",
		priority: "normal",
		title: "redelivered once",
		text: "please answer after the sleep",
		thread: "bob",
		expectsReply: true,
	});
	handler = async (session) => {
		session.setContextTokens(100_000);
		await session.turn();
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "first run slept", summary_md: "# first run slept\n" });
	};
	const first = await runner.execute();
	check(
		"the first run slept without acknowledging the event",
		first?.stopReason === "slept" && store.pendingCount() === 1 && !first?.events.some((e) => e.seq === event.seq && e.redelivered),
		{ stopReason: first?.stopReason, pending: store.pendingCount() },
	);
	// The next run has a fresh context below every threshold: it must get the same seq again.
	setContextWarn({ contextWarnTokens: 0, contextWarnStepTokens: 50_000, contextSleepTokens: 0, contextSleepGraceTurns: 0, contextHardTokens: 0 });
	handler = async () => {
		const run = currentRun!;
		check("the second run received the same seq", run.events.some((e) => e.seq === event.seq), run.events.map((e) => e.seq));
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "handled the redelivery", summary_md: "# handled the redelivery\n" });
	};
	const second = await runner.execute();
	check(
		"the redelivered event is in the second run record",
		Boolean(second?.events.some((e) => e.seq === event.seq)),
		second?.events.map((e) => e.seq),
	);
	check(
		"the second run acknowledges it",
		store.pendingCount() === 0 && store.redeliveryCount(event.seq) === 0,
		store.status(),
	);
	drainInbox();
	resetContextWarn();
}

section("the agent's own sleep still acknowledges events (#219)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextWarnTokens: 0, contextWarnStepTokens: 50_000, contextSleepTokens: 0, contextSleepGraceTurns: 0, contextHardTokens: 0 });
	drainInbox();
	const event = store.append({
		kind: "user_message",
		source: "test",
		priority: "normal",
		title: "own sleep",
		text: "handled before sleeping",
		thread: "carol",
		expectsReply: true,
	});
	const warnsBefore = warnsWithReason("context-sleep").length;
	handler = async (session) => {
		const run = currentRun!;
		check("no context-sleep directive was steered", !session.steered.includes(CONTEXT_SLEEP_MESSAGE), session.steered);
		check("the event was delivered to the run", run.events.some((e) => e.seq === event.seq), run.events.map((e) => e.seq));
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "own decision", summary_md: "# own decision\n" });
	};
	const record = await runner.execute();
	check("the run ended by its own sleep", record?.stopReason === "slept", record?.stopReason);
	check("the event is acknowledged", store.pendingCount() === 0 && store.ackedSeq >= event.seq, store.status());
	check("no context-sleep redelivery warn was added", warnsWithReason("context-sleep").length === warnsBefore);
	drainInbox();
	resetContextWarn();
}

section("the context-sleep redelivery cap drops the event after N rounds (#219)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextWarnTokens: 0, contextWarnStepTokens: 50_000, contextSleepTokens: 100_000, contextSleepGraceTurns: 10, contextHardTokens: 0 });
	drainInbox();
	const event = store.append({
		kind: "user_message",
		source: "test",
		priority: "normal",
		title: "looping event",
		text: "context is always too large",
		thread: "dave",
		expectsReply: true,
	});
	handler = async (session) => {
		session.setContextTokens(100_000);
		await session.turn();
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "loop round", summary_md: "# loop round\n" });
	};
	for (let round = 1; round <= CONTEXT_SLEEP_REDELIVER_MAX; round += 1) {
		const record = await runner.execute();
		check(
			`round ${round}: the run sleeps and the event is pending again`,
			record?.stopReason === "slept" && store.pendingCount() === 1,
			{ stopReason: record?.stopReason, pending: store.pendingCount(), count: store.redeliveryCount(event.seq) },
		);
		check(`round ${round}: the counter matches`, store.redeliveryCount(event.seq) === round, store.redeliveryCount(event.seq));
	}
	const dropWarnsBefore = warnsWithReason("context-sleep", "dropping events").length;
	const final = await runner.execute();
	check(
		"after the cap the event is dropped instead of redelivered",
		final?.stopReason === "slept" && store.pendingCount() === 0,
		{ stopReason: final?.stopReason, pending: store.pendingCount() },
	);
	check("the counter is pruned with the acknowledgement", store.redeliveryCount(event.seq) === 0, store.redeliveryCount(event.seq));
	const dropWarns = warnsWithReason("context-sleep", "dropping events");
	const dropWarn = dropWarns.at(-1);
	check(
		"a drop warn names the lost seq",
		dropWarns.length === dropWarnsBefore + 1 && Array.isArray(dropWarn?.data?.seqs) && (dropWarn.data.seqs as number[]).includes(event.seq),
		dropWarn,
	);
	const dropEntries = Array.isArray(dropWarn?.data?.dropped)
		? (dropWarn.data.dropped as Array<{ seq: number; kind: string }>)
		: [];
	check(
		"a drop warn carries the seq and kind of each lost event",
		dropEntries.some((entry) => entry.seq === event.seq && entry.kind === "user_message"),
		dropWarn,
	);
	const dropped = anomaliesOf(final?.id ?? "", "events_dropped");
	check(
		"one events_dropped anomaly carries count, seqs, kinds and stopReason",
		dropped.length === 1 &&
			dropped[0]?.events === 1 &&
			dropped[0]?.seqs?.[0] === event.seq &&
			dropped[0]?.kinds?.[0] === "user_message" &&
			dropped[0]?.stopReason === "slept",
		dropped,
	);
	drainInbox();
	resetContextWarn();
}

section("a forced context reset without outbound leaves events unacknowledged (#219)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	// Soft sleep is off; only the hard ceiling fires. It must still count as a
	// context-sleep end for redelivery purposes.
	setContextWarn({ contextWarnTokens: 0, contextWarnStepTokens: 50_000, contextSleepTokens: 0, contextSleepGraceTurns: 0, contextHardTokens: 100_000 });
	drainInbox();
	const event = store.append({
		kind: "user_message",
		source: "test",
		priority: "normal",
		title: "hard-reset pending",
		text: "hard reset must not lose this",
		thread: "erin",
		expectsReply: true,
	});
	handler = async (session) => {
		session.setContextTokens(100_000);
		await session.turn();
	};
	const record = await runner.execute();
	check(
		"the hard ceiling ends the run as slept",
		record?.stopReason === "slept" && record?.contextReset?.reason === "hard",
		{ stopReason: record?.stopReason, contextReset: record?.contextReset },
	);
	check("the forced reset sent nothing", (record?.outbound.length ?? -1) === 0, record?.outbound);
	check(
		"the event stays pending after the forced reset",
		store.pendingCount() === 1 && store.redeliveryCount(event.seq) === 1,
		{ pending: store.pendingCount(), count: store.redeliveryCount(event.seq) },
	);
	drainInbox();
	resetContextWarn();
}

section("a mixed context-sleep range records the dropped head as an anomaly (#219)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextWarnTokens: 0, contextWarnStepTokens: 50_000, contextSleepTokens: 100_000, contextSleepGraceTurns: 10, contextHardTokens: 0 });
	drainInbox();
	const head = store.append({
		kind: "user_message",
		source: "test",
		priority: "normal",
		title: "exhausted head",
		text: "this one has used its budget",
		thread: "frank",
		expectsReply: true,
	});
	handler = async (session) => {
		session.setContextTokens(100_000);
		await session.turn();
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "mixed range round", summary_md: "# mixed range round\n" });
	};
	for (let round = 1; round <= CONTEXT_SLEEP_REDELIVER_MAX; round += 1) {
		await runner.execute();
	}
	check("the head exhausted its redelivery budget", store.redeliveryCount(head.seq) === CONTEXT_SLEEP_REDELIVER_MAX, store.redeliveryCount(head.seq));
	const tail = store.append({
		kind: "observability",
		source: "test",
		priority: "normal",
		title: "retryable tail",
		text: "this one still has budget",
	});
	const record = await runner.execute();
	check(
		"the exhausted head is dropped and the tail is redelivered",
		record?.stopReason === "slept" && store.pendingCount() === 1 && store.redeliveryCount(tail.seq) === 1,
		{ pending: store.pendingCount(), tailCount: store.redeliveryCount(tail.seq) },
	);
	const dropped = anomaliesOf(record?.id ?? "", "events_dropped");
	check(
		"the mixed range records the dropped head with seqs and kinds",
		dropped.length === 1 &&
			dropped[0]?.events === 1 &&
			dropped[0]?.seqs?.length === 1 &&
			dropped[0]?.seqs?.[0] === head.seq &&
			dropped[0]?.kinds?.[0] === "user_message" &&
			dropped[0]?.stopReason === "slept",
		dropped,
	);
	drainInbox();
	resetContextWarn();
}

section("a repeated compaction failure within grace forces reason=compaction (#170)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextSleepTokens: 150_000, contextSleepGraceTurns: 3, contextHardTokens: 250_000 });
	handler = async (session) => {
		const run = currentRun!;
		session.setContextTokens(180_000);
		const failedCompaction = () =>
			session.emit({
				type: "compaction_end",
				reason: "threshold",
				result: undefined,
				aborted: false,
				willRetry: false,
				errorMessage: "Auto-compaction failed: provider_html",
			});
		failedCompaction();
		await session.turn();
		check("one failed compaction is left to compaction's own backoff", run.sleepRequested === false, run.sleepRequested);
		failedCompaction();
		const stopped = await session.turn();
		check(
			"a repeat inside the grace window forces the reset",
			stopped === true && run.sleepRequested === true && run.sleepForced === true,
			{ stopped, sleepRequested: run.sleepRequested },
		);
	};
	const record = await runner.execute();
	check(
		"the record names the compaction reason and the size",
		record?.contextReset?.reason === "compaction" && record?.contextReset?.tokens === 180_000 && record?.contextReset?.limitTokens === 250_000,
		record?.contextReset,
	);
	check(
		"compaction_failed is still recorded for each failure",
		anomaliesOf(record?.id ?? "", "compaction_failed").length === 2,
		anomaliesOf(record?.id ?? "", "compaction_failed"),
	);
	const resetAnomalies = anomaliesOf(record?.id ?? "", "context_reset");
	check("context_reset names the compaction reason", resetAnomalies.length === 1 && resetAnomalies[0]?.resetReason === "compaction", resetAnomalies);
	resetContextWarn();
}

// ---------------------------------------------------------------------------
// provider context-overflow compaction loop (#239)
// ---------------------------------------------------------------------------

const CONTEXT_OVERFLOW_MESSAGE =
	"Auto-compaction failed: 413 Request bodies must be at most 64 MiB (context_length_exceeded)";

/** Emit a compaction_end; `errorMessage` undefined means a successful compaction. */
function emitCompaction(session: FakeSession, errorMessage?: string): void {
	session.emit({
		type: "compaction_end",
		reason: "threshold",
		result: undefined,
		aborted: false,
		willRetry: false,
		errorMessage,
	});
}

/** End the current run normally, unless a guard already forced the sleep. */
async function sleepUnlessForced(): Promise<void> {
	if (currentRun?.sleepRequested) return;
	await call(retainTool, { facts: [], scopes: [] });
	await call(sleepTool, { summary: "compaction overflow test", summary_md: "# Compaction overflow test\n" });
}

/**
 * Produce a real provider 413 for the summarization request and then emit the
 * `compaction_end` event, so the run record persists the overflow outcome
 * (`compaction`) exactly like production. The guard is installed once per fake
 * session; repeated nudges reuse it.
 */
const overflowGuarded = new WeakSet<FakeSession>();
async function triggerOverflowCompaction(session: FakeSession): Promise<void> {
	if (!overflowGuarded.has(session)) {
		overflowGuarded.add(session);
		const agent = session.agent as unknown as { streamFunction?: (model: unknown, context: unknown) => unknown };
		agent.streamFunction = async () => {
			throw Object.assign(new Error("Request bodies must be at most 64 MiB (context_length_exceeded)"), { status: 413 });
		};
		installCompactionGuard(session as unknown as AgentSession, {
			log,
			retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: "none" },
		});
	}
	const agent = session.agent as unknown as { streamFunction: (model: unknown, context: unknown) => unknown };
	const summarizationContext = normalizeContext({
		systemPrompt: "You are a context summarization assistant. Only output the structured summary.",
		messages: [{ role: "user", content: [{ type: "text", text: "<conversation>hello</conversation>" }], timestamp: Date.now() }],
	});
	try {
		const stream = agent.streamFunction({ id: "fake-overflow" }, summarizationContext) as { result: () => Promise<unknown> };
		await stream.result();
	} catch {
		// expected: the provider rejects the oversized summarization request
	}
	emitCompaction(session, CONTEXT_OVERFLOW_MESSAGE);
}

section("two context-overflow compactions across runs force exactly one compaction reset (#239)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextWarnTokens: 0, contextSleepTokens: 0, contextSleepGraceTurns: 0, contextHardTokens: 0 });
	drainInbox();
	handler = async (session) => {
		session.setContextTokens(180_000);
		emitCompaction(session, CONTEXT_OVERFLOW_MESSAGE);
		await sleepUnlessForced();
	};
	const first = await runner.execute();
	check("the first overflow run ends as slept without a reset", first?.stopReason === "slept" && first?.contextReset === undefined, {
		stopReason: first?.stopReason,
		contextReset: first?.contextReset,
	});
	check(
		"one overflow failure alone does not reset",
		anomaliesOf(first?.id ?? "", "context_reset").length === 0,
		anomaliesOf(first?.id ?? "", "context_reset"),
	);
	const second = await runner.execute();
	check(
		"the second consecutive overflow run ends as slept with reason compaction",
		second?.stopReason === "slept" && second?.contextReset?.reason === "compaction",
		{ stopReason: second?.stopReason, contextReset: second?.contextReset },
	);
	check("the forced reset is marked as forced", second?.sleep?.forced === true, second?.sleep);
	const resetAnomalies = anomaliesOf(second?.id ?? "", "context_reset");
	check(
		"the second run records exactly one context_reset with resetReason compaction",
		resetAnomalies.length === 1 && resetAnomalies[0]?.resetReason === "compaction",
		resetAnomalies,
	);
	check(
		"compaction_failed is recorded for both failures",
		anomaliesOf(first?.id ?? "", "compaction_failed").length === 1 &&
			anomaliesOf(second?.id ?? "", "compaction_failed").length === 1,
		{ first: anomaliesOf(first?.id ?? "", "compaction_failed").length, second: anomaliesOf(second?.id ?? "", "compaction_failed").length },
	);
	check(
		"the reset started a new transcript",
		created.length >= 3 && (runner.currentSession as unknown) === (created[created.length - 1] as unknown),
		{ sessions: created.length },
	);
	resetContextWarn();
}

section("a successful compaction between overflow failures resets the counter (#239)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextWarnTokens: 0, contextSleepTokens: 0, contextSleepGraceTurns: 0, contextHardTokens: 0 });
	drainInbox();
	let mode: "overflow" | "success" = "overflow";
	handler = async (session) => {
		session.setContextTokens(180_000);
		emitCompaction(session, mode === "overflow" ? CONTEXT_OVERFLOW_MESSAGE : undefined);
		await sleepUnlessForced();
	};
	const first = await runner.execute();
	mode = "success";
	const second = await runner.execute();
	mode = "overflow";
	const third = await runner.execute();
	check("none of the three runs is reset", first?.contextReset === undefined && second?.contextReset === undefined && third?.contextReset === undefined, {
		first: first?.contextReset,
		second: second?.contextReset,
		third: third?.contextReset,
	});
	check(
		"the successful compaction cleared the streak",
		anomaliesOf(third?.id ?? "", "context_reset").length === 0,
		anomaliesOf(third?.id ?? "", "context_reset"),
	);
	check(
		"the success is not reported as a compaction failure",
		anomaliesOf(second?.id ?? "", "compaction_failed").length === 0,
		anomaliesOf(second?.id ?? "", "compaction_failed"),
	);
	resetContextWarn();
}

section("non-overflow compaction failures never trip the overflow counter (#239)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextWarnTokens: 0, contextSleepTokens: 0, contextSleepGraceTurns: 3, contextHardTokens: 0 });
	drainInbox();
	handler = async (session) => {
		session.setContextTokens(180_000);
		emitCompaction(session, "Auto-compaction failed: provider_html");
		await sleepUnlessForced();
	};
	const first = await runner.execute();
	const second = await runner.execute();
	check(
		"a provider_html failure is not a context overflow and never forces a reset",
		first?.contextReset === undefined && second?.contextReset === undefined,
		{ first: first?.contextReset, second: second?.contextReset },
	);
	check(
		"no context_reset anomaly is written across the two runs",
		anomaliesOf(first?.id ?? "", "context_reset").length === 0 &&
			anomaliesOf(second?.id ?? "", "context_reset").length === 0,
		{ first: anomaliesOf(first?.id ?? "", "context_reset"), second: anomaliesOf(second?.id ?? "", "context_reset") },
	);
	resetContextWarn();
}

// ---------------------------------------------------------------------------
// per-turn usage (#121)
// ---------------------------------------------------------------------------

section("per-turn usage is persisted on the run record (#121)");
{
	handler = async (session) => {
		const turns = [
			{ input: 100, output: 10, cacheRead: 50, cacheWrite: 5, cost: 0.001, tools: ["read"] },
			{ input: 200, output: 20, cacheRead: 150, cacheWrite: 0, cost: 0.0025, tools: ["bash", "edit"] },
		];
		for (const [index, turn] of turns.entries()) {
			session.emit({ type: "turn_start" });
			session.emit({
				type: "turn_end",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: `turn ${index + 1}` },
						...turn.tools.map((name, callIndex) => ({
							type: "toolCall",
							id: `call_${index}_${callIndex}`,
							name,
							arguments: {},
						})),
					],
					usage: {
						input: turn.input,
						output: turn.output,
						cacheRead: turn.cacheRead,
						cacheWrite: turn.cacheWrite,
						totalTokens: turn.input + turn.output + turn.cacheRead + turn.cacheWrite,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: turn.cost },
					},
					stopReason: "toolUse",
				},
				toolResults: turn.tools.map((name, callIndex) => ({
					role: "toolResult",
					toolCallId: `call_${index}_${callIndex}`,
					toolName: name,
					content: [],
				})),
			});
			await session.turn();
		}
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "trace test", summary_md: "# trace test\n" });
	};
	const turnsBefore = runs.usageToday().turns;
	const record = await runner.execute();
	const trace = record?.turns ?? [];
	check(
		"the run record stores the per-turn trace and the turn count",
		record?.turnCount === 2 && trace.length === 2,
		{ turnCount: record?.turnCount, steps: trace.length },
	);
	check("turns are numbered from 1", trace.map((turn) => turn.index).join(",") === "1,2", trace.map((turn) => turn.index));
	check(
		"token usage and cost are copied per turn",
		trace[0]?.usage.input === 100 &&
			trace[0]?.usage.cacheRead === 50 &&
			trace[1]?.usage.cacheRead === 150 &&
			trace[1]?.usage.cost === 0.0025,
		trace.map((turn) => turn.usage),
	);
	check(
		"the tools called in each turn are recorded",
		trace[0]?.tools.join(",") === "read" && trace[1]?.tools.join(",") === "bash,edit",
		trace.map((turn) => turn.tools),
	);
	check(
		"turn timing is measured from turn_start to turn_end",
		trace.every((turn) => turn.startedAt > 0 && turn.durationMs >= 0),
		trace.map((turn) => ({ startedAt: turn.startedAt, durationMs: turn.durationMs })),
	);
	const persisted = runs.list(1)[0];
	check(
		"the trace is persisted to runs.jsonl",
		persisted?.turnCount === 2 && persisted.turns?.length === 2 && persisted.turns[1]?.usage.cacheRead === 150,
		{ turnCount: persisted?.turnCount, steps: persisted?.turns?.length },
	);
	check("the daily counter counts the run's turns", runs.usageToday().turns === turnsBefore + 2, {
		before: turnsBefore,
		after: runs.usageToday().turns,
	});
}

section("the turn recorder is bounded and tolerates malformed events (#121)");
{
	const clock = { now: 1_000 };
	const recorder = new TurnTraceRecorder(() => clock.now);
	check("a turn_end without an assistant message is ignored", recorder.endTurn({ message: undefined }) === undefined);
	check("a non-assistant message is ignored", recorder.endTurn({ message: { role: "user", content: [] } }) === undefined);
	check("a non-object message is ignored", recorder.endTurn({ message: "nope" }) === undefined);
	check("a message without usage records zeros, not fabricated values", recorder.endTurn({ message: { role: "assistant" } })?.usage.input === 0);
	recorder.reset();
	for (let index = 0; index < RUN_TURN_TRACE_LIMIT + 5; index += 1) {
		clock.now += 1_000;
		recorder.startTurn();
		clock.now += 500;
		recorder.endTurn({
			message: {
				role: "assistant",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0.0001 } },
			},
			at: clock.now,
		});
	}
	const snapshot = recorder.snapshot();
	check(`the trace is bounded to the last ${RUN_TURN_TRACE_LIMIT} turns`, snapshot.length === RUN_TURN_TRACE_LIMIT, snapshot.length);
	check(
		"indexes stay absolute after truncation",
		snapshot[0]?.index === 6 && snapshot[snapshot.length - 1]?.index === RUN_TURN_TRACE_LIMIT + 5,
		{ first: snapshot[0]?.index, last: snapshot[snapshot.length - 1]?.index },
	);
	check("each recorded turn keeps its own duration", snapshot[0]?.durationMs === 500, snapshot[0]?.durationMs);
	check("snapshot() returns a copy", recorder.snapshot() !== snapshot && recorder.snapshot()[0] !== snapshot[0]);
}

section("the residual is a consistency check, never a negative number (#168)");
{
	const usage = (input: number, output: number, cost: number) => ({
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		total: input + output,
		cost,
	});
	const trace = (value: ReturnType<typeof usage>) => ({ index: 1, startedAt: 0, durationMs: 0, usage: value, tools: [] });
	const residual = residualUsage(usage(100, 10, 0.01), [trace(usage(60, 6, 0.006))]);
	check(
		"the residual is the spend no confirmed turn accounts for",
		residual.input === 40 && residual.output === 4 && residual.total === 44 && Math.abs(residual.cost - 0.004) < 1e-12,
		residual,
	);
	check(
		"a fully explained segment leaves no residual",
		JSON.stringify(residualUsage(usage(60, 6, 0.006), [trace(usage(60, 6, 0.006))])) === JSON.stringify(zeroUsage()),
		residualUsage(usage(60, 6, 0.006), [trace(usage(60, 6, 0.006))]),
	);
	check(
		"every residual field is clamped at zero, never negative",
		JSON.stringify(residualUsage(usage(10, 1, 0.001), [trace(usage(50, 50, 0.5))])) === JSON.stringify(zeroUsage()) &&
			Object.values(residualUsage(usage(10, 1, 0.001), [trace(usage(50, 50, 0.5))])).every((value) => value >= 0),
		residualUsage(usage(10, 1, 0.001), [trace(usage(50, 50, 0.5))]),
	);
	check(
		"float noise from summing costs is not spend",
		JSON.stringify(residualUsage(usage(0, 0, 0.010000000000000009), [trace(usage(0, 0, 0.01))])) ===
			JSON.stringify(zeroUsage()),
		residualUsage(usage(0, 0, 0.010000000000000009), [trace(usage(0, 0, 0.01))]),
	);
	check(
		"with no confirmed turn the whole segment is residual",
		JSON.stringify(residualUsage(usage(7, 3, 0.002), [])) === JSON.stringify(usage(7, 3, 0.002)),
		residualUsage(usage(7, 3, 0.002), []),
	);

	const recorder = new TurnTraceRecorder(() => 1_000);
	recorder.reset();
	recorder.endTurn({ message: { role: "assistant", usage: { input: 30, output: 3, totalTokens: 33, cost: { total: 0.003 } } } });
	check(
		"usageSinceReset() reports the confirmed turns of this segment",
		recorder.usageSinceReset().input === 30 &&
			recorder.usageSinceReset().total === 33 &&
			Math.abs(recorder.usageSinceReset().cost - 0.003) < 1e-12,
		recorder.usageSinceReset(),
	);
	recorder.reset({ turns: recorder.snapshot(), count: 1 });
	check(
		"a resumed segment starts from zero attributed usage, so its delta is its own",
		JSON.stringify(recorder.usageSinceReset()) === JSON.stringify(zeroUsage()),
		recorder.usageSinceReset(),
	);
	check("the seeded trace is still there for the record", recorder.snapshot().length === 1, recorder.snapshot());
}


// ---------------------------------------------------------------------------
// who stopped the run (#168)
// ---------------------------------------------------------------------------

section("the run record names its initiator (#168)");
{
	policy.reset();
	resetRunHealth();
	handler = async () => {
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "stoppedBy: slept", summary_md: "# slept\n" });
	};
	const record = await runner.execute();
	check(
		"a run the agent ended by sleeping is stopped by sleep",
		record?.stopReason === "slept" && record?.stoppedBy === "sleep",
		{ stopReason: record?.stopReason, stoppedBy: record?.stoppedBy },
	);
}
{
	policy.reset();
	setRunHealth({ runTimeoutMs: 60_000, runWarnMs: 0, runNoOutboundTurns: 0, runVeryLongMs: 0 });
	handler = async () => {
		const run = currentRun!;
		runner.checkRunGuards(run.startedAt + 61_000);
	};
	const record = await runner.execute();
	resetRunHealth();
	check(
		"the configured active-time limit is a limit stop",
		record?.stopReason === "timeout" && record?.stoppedBy === "limit",
		{ stopReason: record?.stopReason, stoppedBy: record?.stoppedBy },
	);
}
{
	policy.reset();
	// Non-retryable provider failure: one attempt, no backoff to wait out.
	handler = async () => {
		throw new Error("invalid request: unsupported tool schema");
	};
	const record = await runner.execute();
	check(
		"a failure thrown out of session.prompt is the provider",
		record?.stopReason === "error" && record?.stoppedBy === "provider",
		{ stopReason: record?.stopReason, stoppedBy: record?.stoppedBy, error: record?.error },
	);
	check("the provider stop is persisted on the record", runs.list(1)[0]?.stoppedBy === "provider", runs.list(1)[0]?.stoppedBy);
}
{
	policy.reset();
	handler = async (session) => {
		session.emit({
			type: "message_end",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "I cannot do that" }],
				stopReason: "error",
				errorMessage: "model refused",
			},
		});
	};
	const record = await runner.execute();
	check(
		"an error reported by the assistant message is the model",
		record?.stopReason === "error" && record?.stoppedBy === "model" && record?.error === "model refused",
		{ stopReason: record?.stopReason, stoppedBy: record?.stoppedBy, error: record?.error },
	);
}

section("spend that no turn_end accounts for is flagged, not invented (#168)");
{
	policy.reset();
	handler = async (session) => {
		// The provider billed a turn, but the run is stopped before any turn_end.
		session.addUsage(120, 12, 0.02);
		session.emit({ type: "turn_start" });
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "unsettled", summary_md: "# unsettled\n" });
	};
	const record = await runner.execute();
	check(
		"the spend is still on the record",
		record?.stopReason === "slept" && Math.abs((record?.usage.cost ?? 0) - 0.02) < 1e-9,
		{ cost: record?.usage?.cost, stopReason: record?.stopReason },
	);
	check("a run with no confirmed turn_end is flagged usageUnsettled", record?.usageUnsettled === true, record?.usageUnsettled);
	check("no step is invented for the unsettled spend", (record?.turns ?? []).length === 0, record?.turns);
	check("turnCount stays the number of model turns", runTurnCount(record ?? {}) === 0, runTurnCount(record ?? {}));
	check("the flag is persisted on the record", runs.list(1)[0]?.usageUnsettled === true, runs.list(1)[0]?.usageUnsettled);
}
{
	policy.reset();
	handler = async (session) => {
		// Billed AND confirmed: nothing is left over, so nothing is flagged.
		session.addUsage(120, 12, 0.02);
		session.emit({ type: "turn_start" });
		emitAssistantTurn(session, { input: 120, output: 12, cost: 0.02 }, "confirmed work");
		await session.turn();
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "settled", summary_md: "# settled\n" });
	};
	const record = await runner.execute();
	check(
		"a fully explained run is not flagged",
		record?.stopReason === "slept" && record?.usageUnsettled === undefined && (record?.turns ?? []).length === 1,
		{ stopReason: record?.stopReason, usageUnsettled: record?.usageUnsettled, steps: record?.turns?.length },
	);
}
{
	// The delta basis is the snapshot taken at run start, never session start:
	// spend the session made before this run began must not look unsettled.
	policy.reset();
	const session = runner.currentSession as unknown as FakeSession;
	session.addUsage(500, 50, 0.5);
	handler = async (current) => {
		current.addUsage(100, 10, 0.01);
		current.emit({ type: "turn_start" });
		emitAssistantTurn(current, { input: 100, output: 10, cost: 0.01 }, "work after the snapshot");
		await current.turn();
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "run-start snapshot", summary_md: "# snapshot\n" });
	};
	const record = await runner.execute();
	check(
		"session spend from before the run is not counted as residual",
		record?.usageUnsettled === undefined && Math.abs((record?.usage.cost ?? 0) - 0.01) < 1e-9,
		{ usageUnsettled: record?.usageUnsettled, usage: record?.usage },
	);
}


// ---------------------------------------------------------------------------
// empty wakes (#116)
// ---------------------------------------------------------------------------

section("empty wakes: two quiet hours cost nothing, events wake and reset the backoff");
{
	// A separate fixture world: the shared store above has history of its own.
	const wakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alive-wake-test-"));
	const wakeStore = EventStore.open(wakeRoot);
	const wakeRuns = new RunLog(wakeRoot);
	const wakeThreads = new ThreadStore(wakeRoot);
	const wakePolicy = new PolicyStore(wakeRoot);
	const wakeHistory = HistoryStore.open(wakeRoot);
	const wakeNotes = new NoteStore(wakeRoot);
	const wakeReminders = new ReminderStore(wakeRoot);
	const wakeJournal = new Journal(wakeRoot);
	const wakeOutbox = new Outbox(wakeRoot);
	let wakeRun: RunHandle | undefined;
	const wakeDeps: ToolDeps = {
		config,
		store: wakeStore,
		reminders: wakeReminders,
		notes: wakeNotes,
		memory: new FakeMemoryStore(),
		journal: wakeJournal,
		threads: wakeThreads,
		outbox: wakeOutbox,
		policy: wakePolicy,
		history: wakeHistory,
		moduleTools: [],
		deliver: async () => undefined,
		getRun: () => wakeRun,
		runtimeStatus: () => ({}),
		isStopping: () => false,
		log,
	};
	const wakeTools = createAliveTools(wakeDeps);
	const wakeRetain = wakeTools.find((t) => t.name === "retain")!;
	const wakeSleep = wakeTools.find((t) => t.name === "sleep")!;

	const wakeSessions: FakeSession[] = [];
	let wakeHandler: Handler = async () => undefined;
	const wakeRunner = new AgentRunner({
		config,
		createSession: async () => {
			const session = new FakeSession(`w${wakeSessions.length + 1}`, (s, p) => wakeHandler(s, p));
			wakeSessions.push(session);
			return session as unknown as AgentSession;
		},
		store: wakeStore,
		runs: wakeRuns,
		threads: wakeThreads,
		policy: wakePolicy,
		toolDeps: wakeDeps,
		log,
		thoughtsFile: path.join(wakeRoot, "thoughts.jsonl"),
		getRun: () => wakeRun,
		setRun: (next) => {
			wakeRun = next;
		},
		runtimeStatus: () => ({}),
		isStopping: () => false,
		isBudgetExhausted: () => false,
	});
	await wakeRunner.init();

	// Virtual clock: two hours pass in milliseconds. The intervals are the
	// documented defaults (base 15 min, cap 60 min), so 15/30/60 is exactly what
	// the production config does.
	const BASE = 15 * 60_000;
	const CAP = 60 * 60_000;
	const clock = { now: Date.UTC(2026, 0, 1, 0, 0, 0) };
	// One extra second so the 15+15+30+60 minute wait that ends at 2:00:00 is
	// counted as the fourth empty wake instead of racing the stop check.
	const phase = { endsAt: clock.now + 2 * 60 * 60_000 + 1_000 };
	const emptyWakes: Array<{ emptyWakes: number; intervalMs: number }> = [];
	const wake = new WakeScheduler({
		baseIntervalMs: BASE,
		pollIntervalMs: 750,
		backoff: { enabled: true, afterWakes: 2, maxIntervalMs: CAP },
		log,
		hasWork: () => hasWakeWorthyPending(wakeStore),
		isStopped: () => clock.now >= phase.endsAt,
		now: () => clock.now,
		sleep: async (ms) => {
			clock.now += ms;
		},
		onEmptyWake: (info) => emptyWakes.push(info),
	});

	// Mirrors AliveRuntime.loop(): the gate decides, the runner executes, nothing else runs.
	let startedRuns = 0;
	const pump = async (): Promise<"event" | "stopped"> => {
		const trigger = await wake.nextRun();
		if (trigger === "event") startedRuns += 1;
		return trigger;
	};

	const quiet = await pump();
	check("two hours with an empty inbox start no run", quiet === "stopped" && startedRuns === 0, { quiet, startedRuns });
	check("no run record and no spend was created", wakeRuns.list().length === 0 && wakeSessions.every((session) => session.prompts.length === 0), wakeRuns.list().length);
	check("the inbox stayed empty", wakeStore.pendingCount() === 0, wakeStore.status());
	check(
		"empty wakes stretch the interval 15 → 30 → 60 and then hold at the cap",
		emptyWakes.map((wake) => wake.intervalMs).join(",") === [BASE, 2 * BASE, 4 * BASE, CAP].join(","),
		emptyWakes.map((wake) => wake.intervalMs),
	);
	check("two hours produce exactly four empty wakes (15+15+30+60 min)", emptyWakes.length === 4, emptyWakes.map((wake) => wake.emptyWakes));
	check(
		"the interval is the base until afterWakes, then doubles to the cap",
		wakeIntervalMs({ baseIntervalMs: 900_000, emptyWakes: 0, backoff: { enabled: true, afterWakes: 2, maxIntervalMs: 3_600_000 } }) === 900_000 &&
			wakeIntervalMs({ baseIntervalMs: 900_000, emptyWakes: 2, backoff: { enabled: true, afterWakes: 2, maxIntervalMs: 3_600_000 } }) === 1_800_000 &&
			wakeIntervalMs({ baseIntervalMs: 900_000, emptyWakes: 3, backoff: { enabled: true, afterWakes: 2, maxIntervalMs: 3_600_000 } }) === 3_600_000 &&
			wakeIntervalMs({ baseIntervalMs: 900_000, emptyWakes: 9, backoff: { enabled: true, afterWakes: 2, maxIntervalMs: 3_600_000 } }) === 3_600_000 &&
			wakeIntervalMs({ baseIntervalMs: 900_000, emptyWakes: 9, backoff: { enabled: false, afterWakes: 2, maxIntervalMs: 3_600_000 } }) === 900_000,
	);

	// The fake model does the minimum: one turn, then retain + sleep.
	wakeHandler = async (session) => {
		session.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "on it" }], stopReason: "endTurn" } });
		await session.turn();
		await call(wakeRetain, { facts: [], scopes: [] });
		await call(wakeSleep, { summary: "empty-wake test", summary_md: "# empty-wake test\n" });
		session.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "sleeping" }], stopReason: "endTurn" } });
	};

	// The next wait would run into the (already expired) phase end; extend it and
	// drop an event in. The gate must return before any more virtual time passes.
	phase.endsAt = clock.now + 60 * 60_000;
	const arrivingAt = clock.now;
	wakeStore.append({ kind: "user_message", source: "test", priority: "normal", title: "hi", text: "real question", thread: "alice", expectsReply: true });
	const woken = await pump();
	check("an arriving event wakes the runtime immediately", woken === "event" && clock.now === arrivingAt, { woken, elapsed: clock.now - arrivingAt });
	check("the wait polled often enough to see the event at once", wake.consecutiveEmptyWakes === 0, wake.consecutiveEmptyWakes);
	const eventRun = await wakeRunner.execute({ requireEvents: true });
	check("the event started a real run and reached the model", (eventRun?.events.length ?? 0) === 1 && wakeSessions.some((session) => session.prompts.length > 0), eventRun?.events);
	check("the run was prompted once, for the event it was woken for", (eventRun?.stopReason === "slept") && (eventRun?.promptChars ?? 0) > 0 && wakeRuns.list().length === 1, { stopReason: eventRun?.stopReason, promptChars: eventRun?.promptChars, runs: wakeRuns.list().length });
	check("a run with events resets the empty-wake streak", wake.consecutiveEmptyWakes === 0, wake.consecutiveEmptyWakes);
	check("the interval is back at the base after the event", wake.intervalMs === BASE, { intervalMs: wake.intervalMs, base: BASE });

	// Unaddressed chatter: stored, delivered later, never a reason to wake up.
	phase.endsAt = clock.now + 30 * 60_000;
	wakeStore.append({ kind: "user_message", source: "test", priority: "low", title: "group chatter", text: "just chatting", thread: "group", expectsReply: false, wake: false });
	const chatterWake = await pump();
	check("an unaddressed event does not start a run", chatterWake === "stopped" && startedRuns === 1, { chatterWake, startedRuns });
	check("unaddressed chatter stays in the inbox", wakeStore.pendingCount() === 1, wakeStore.status());
	check("the empty-wake streak keeps growing while only chatter arrives", wake.consecutiveEmptyWakes > 0, wake.consecutiveEmptyWakes);

	phase.endsAt = clock.now + 60 * 60_000;
	wakeStore.append({ kind: "user_message", source: "test", priority: "normal", title: "@alive status?", text: "@alive status?", thread: "group", expectsReply: true });
	const addressedWake = await pump();
	check("an addressed group message does wake the runtime", addressedWake === "event", addressedWake);
	const addressedRun = await wakeRunner.execute({ requireEvents: true });
	const addressedTitles = (addressedRun?.events ?? []).map((event) => event.title).join(",");
	check("the addressed run delivers the chatter too, nothing is dropped", addressedTitles === "group chatter,@alive status?", addressedTitles);
	check("the run counted only the event it was woken for as new work", addressedRun?.stopReason === "slept", addressedRun?.stopReason);
}


// ---------------------------------------------------------------------------
// graceful shutdown / resume (#124)
// ---------------------------------------------------------------------------

interface ShutdownWorld {
	root: string;
	config: ReturnType<typeof loadConfig>;
	store: EventStore;
	journal: Journal;
	outbox: Outbox;
	runs: RunLog;
	runner: AgentRunner;
	sessions: FakeSession[];
	sessionFile: string;
	handler: Handler;
	tool: (name: string) => ToolDefinition;
	getRun: () => RunHandle | undefined;
}

function makeShutdownWorld(
	label: string,
	options: { root?: string; shutdownGraceMs?: number; resumeWindowMs?: number } = {},
): ShutdownWorld {
	const worldRoot = options.root ?? fs.mkdtempSync(path.join(os.tmpdir(), `alive-${label}-`));
	const worldConfig = loadConfig({
		cwd: worldRoot,
		overrides: {
			loop: {
				...DEFAULT_CONFIG.loop,
				pollIntervalMs: 10,
				shutdownGraceMs: options.shutdownGraceMs ?? 500,
				resumeWindowMs: options.resumeWindowMs ?? 60_000,
				maxNudgesPerRun: 2,
			},
		},
	});
	const worldLog = new Logger({ console: false, level: "error", scope: label });
	const worldStore = EventStore.open(worldConfig.paths.stateDir);
	const worldReminders = new ReminderStore(worldConfig.paths.stateDir);
	const worldNotes = new NoteStore(worldConfig.paths.stateDir);
	const worldJournal = new Journal(worldConfig.paths.stateDir);
	const worldThreads = new ThreadStore(worldConfig.paths.stateDir);
	const worldOutbox = new Outbox(worldConfig.paths.stateDir);
	const worldPolicy = new PolicyStore(worldConfig.paths.stateDir);
	const worldHistory = HistoryStore.open(worldConfig.paths.stateDir);
	const worldRuns = new RunLog(worldConfig.paths.stateDir);
	const sessionFile = path.join(worldConfig.paths.stateDir, "sessions", "fake-session.jsonl");

	const world: ShutdownWorld = {
		root: worldRoot,
		config: worldConfig,
		store: worldStore,
		journal: worldJournal,
		outbox: worldOutbox,
		runs: worldRuns,
		runner: undefined as unknown as AgentRunner,
		sessions: [],
		sessionFile,
		handler: async () => undefined,
		tool: () => {
			throw new Error("tools are not ready");
		},
		getRun: () => undefined,
	};
	let worldRun: RunHandle | undefined;
	const worldDeps: ToolDeps = {
		config: worldConfig,
		store: worldStore,
		reminders: worldReminders,
		notes: worldNotes,
		memory: new FakeMemoryStore(),
		journal: worldJournal,
		threads: worldThreads,
		outbox: worldOutbox,
		policy: worldPolicy,
		history: worldHistory,
		moduleTools: [],
		deliver: async () => undefined,
		getRun: () => worldRun,
		runtimeStatus: () => ({}),
		isStopping: () => false,
		log: worldLog,
	};
	const worldTools = createAliveTools(worldDeps);
	world.tool = (name) => {
		const found = worldTools.find((tool) => tool.name === name);
		if (!found) throw new Error(`missing tool ${name}`);
		return found;
	};
	world.getRun = () => worldRun;
	world.runner = new AgentRunner({
		config: worldConfig,
		createSession: async () => {
			const session = new FakeSession(`s${world.sessions.length + 1}`, (current, prompt) => world.handler(current, prompt));
			session.sessionFile = world.sessionFile;
			world.sessions.push(session);
			return session as unknown as AgentSession;
		},
		store: worldStore,
		runs: worldRuns,
		threads: worldThreads,
		policy: worldPolicy,
		toolDeps: worldDeps,
		log: worldLog,
		thoughtsFile: worldConfig.paths.thoughtsFile,
		getRun: () => worldRun,
		setRun: (run) => {
			worldRun = run;
		},
		runtimeStatus: () => ({}),
		isStopping: () => false,
		isBudgetExhausted: () => false,
	});
	return world;
}

function emitAssistantTurn(session: FakeSession, usage: { input: number; output: number; cost: number }, text: string): void {
	session.emit({ type: "turn_start" });
	session.emit({
		type: "turn_end",
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			usage: {
				input: usage.input,
				output: usage.output,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: usage.input + usage.output,
				cost: { total: usage.cost },
			},
			stopReason: "endTurn",
		},
		toolResults: [],
	});
}

let interruptedRecord: RunRecord | undefined;

section("graceful shutdown drains the in-flight tool, writes a summary and records interrupted (#124)");
{
	const world = makeShutdownWorld("graceful", { shutdownGraceMs: 500 });
	await world.runner.init();
	const session = world.sessions[0]!;
	world.store.append({ kind: "user_message", source: "test", priority: "normal", title: "before restart", text: "work before restart", thread: "alice", expectsReply: true });
	let toolStartedResolve!: () => void;
	const toolStarted = new Promise<void>((resolve) => {
		toolStartedResolve = resolve;
	});
	let releaseTool!: () => void;
	const toolResult = new Promise<void>((resolve) => {
		releaseTool = resolve;
	});
	let steps = 0;
	let duplicateResult = "";
	world.handler = async (current) => {
		steps += 1;
		current.addUsage(100, 10, 0.01);
		current.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "working" }], stopReason: "toolUse" } });
		const sent = await call(world.tool("send_message"), { thread: "alice", text: "hello from before restart" });
		duplicateResult = sent.content[0]?.text ?? "";
		current.emit({ type: "tool_execution_start", toolName: "bash", args: { command: "sleep 60" } });
		toolStartedResolve();
		await toolResult;
		current.emit({ type: "tool_execution_end", toolName: "bash", result: { content: [{ type: "text", text: "tool finished" }] } });
		emitAssistantTurn(current, { input: 100, output: 10, cost: 0.01 }, "tool finished");
		const stop = await current.turn();
		if (stop) return;
		steps += 1;
		current.addUsage(999, 999, 9);
	};
	const execution = world.runner.execute();
	await toolStarted;
	const drainStartedAt = Date.now();
	const drainPromise = world.runner.drain(500);
	setTimeout(releaseTool, 25);
	const drain = await drainPromise;
	const record = await execution;
	interruptedRecord = record ?? undefined;
	check("the drain finished inside the grace ceiling", drain.outcome === "drained" && Date.now() - drainStartedAt < 500, { drain, elapsed: Date.now() - drainStartedAt });
	check("the run is recorded as interrupted, not aborted", record?.stopReason === "interrupted", record?.stopReason);
	check("a SIGTERM restart is recorded as stopped by restart (#168)", record?.stoppedBy === "restart", record?.stoppedBy);
	check("the in-flight tool result was awaited", duplicateResult.includes("Delivered") && record?.outbound.length === 1, { duplicateResult, outbound: record?.outbound });
	check("the outbound record keeps the delivery key", Boolean(record?.outbound[0]?.deliveryKey), record?.outbound[0]);
	check("no second model step was started", steps === 1 && session.prompts.length === 1, { steps, prompts: session.prompts.length });
	check("the run summary is written to the record", (record?.summary ?? "").includes("interrupted by a planned harness restart"), record?.summary);
	check("the run summary is written to the journal", world.journal.tail(20).some((line) => line.includes("[interrupted] run #")), world.journal.tail(3));
	check("the interrupted record names its session file", record?.sessionFile === world.sessionFile, { record: record?.sessionFile, sessionFile: world.sessionFile });
	check("the interrupted record keeps its events and usage", record?.events.length === 1 && record?.usage.input === 100, { events: record?.events, usage: record?.usage });
	check("events consumed by the drained run are acknowledged", world.store.openRunId === null, world.store.status());
}

section("grace expiry falls back to aborting the run (#124)");
{
	const world = makeShutdownWorld("grace-expiry", { shutdownGraceMs: 40 });
	await world.runner.init();
	const session = world.sessions[0]!;
	let startedResolve!: () => void;
	const started = new Promise<void>((resolve) => {
		startedResolve = resolve;
	});
	world.handler = async (current) => {
		current.emit({ type: "tool_execution_start", toolName: "bash", args: { command: "sleep forever" } });
		startedResolve();
		await new Promise<void>((resolve) => {
			current.onAbort = resolve;
		});
		throw new Error("session aborted");
	};
	const execution = world.runner.execute();
	await started;
	const drainStartedAt = Date.now();
	const drain = await world.runner.drain(40);
	const record = await execution;
	check("the drain reports the abort fallback", drain.outcome === "aborted" && Date.now() - drainStartedAt >= 39, { drain, elapsed: Date.now() - drainStartedAt });
	check("the session was aborted after the budget", session.aborted === true);
	check("the run is recorded as aborted, not interrupted", record?.stopReason === "aborted", record?.stopReason);
	check("a grace-expiry abort is recorded as cancel (#168)", record?.stoppedBy === "cancel", record?.stoppedBy);
}

section("a graceful stop records the initiator and the residual (#168)");
{
	const world = makeShutdownWorld("stop-initiator", { shutdownGraceMs: 2_000 });
	await world.runner.init();
	world.store.append({ kind: "user_message", source: "test", priority: "normal", title: "before stop", text: "work before stop", thread: "alice", expectsReply: true });
	let startedResolve!: () => void;
	const started = new Promise<void>((resolve) => {
		startedResolve = resolve;
	});
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	world.handler = async (current) => {
		// The provider billed this turn, but the run ends before any turn_end.
		current.addUsage(200, 20, 0.04);
		startedResolve();
		await gate;
		await current.turn();
	};
	const execution = world.runner.execute();
	await started;
	world.runner.setStopInitiator("stop");
	const drainPromise = world.runner.drain(2_000);
	setTimeout(release, 25);
	const drain = await drainPromise;
	const record = await execution;
	check(
		"a graceful drain records the initiator the runtime set",
		drain.outcome === "drained" && record?.stopReason === "interrupted" && record?.stoppedBy === "stop",
		{ drain, stopReason: record?.stopReason, stoppedBy: record?.stoppedBy },
	);
	check(
		"an interrupted run still flags the spend no turn_end accounts for",
		record?.usageUnsettled === true && Math.abs((record?.usage.cost ?? 0) - 0.04) < 1e-9 && (record?.turns ?? []).length === 0,
		{ usageUnsettled: record?.usageUnsettled, usage: record?.usage, steps: record?.turns?.length },
	);
}

section("a forced abort is a cancel and keeps the residual flag (#168)");
{
	const world = makeShutdownWorld("abort-residual", { shutdownGraceMs: 40 });
	await world.runner.init();
	let startedResolve!: () => void;
	const started = new Promise<void>((resolve) => {
		startedResolve = resolve;
	});
	world.handler = async (current) => {
		current.addUsage(80, 8, 0.015);
		startedResolve();
		await new Promise<void>((resolve) => {
			current.onAbort = resolve;
		});
		throw new Error("session aborted");
	};
	const execution = world.runner.execute();
	await started;
	const drain = await world.runner.drain(40);
	const record = await execution;
	check("a forced abort after the grace budget is a cancel", drain.outcome === "aborted" && record?.stoppedBy === "cancel", { drain: drain.outcome, stoppedBy: record?.stoppedBy });
	check(
		"the aborted run keeps the residual flag",
		record?.usageUnsettled === true && Math.abs((record?.usage.cost ?? 0) - 0.015) < 1e-9,
		{ usageUnsettled: record?.usageUnsettled, usage: record?.usage },
	);
}

section("force stop closes the run at once, keeping the initiator and unsettled usage (#181)");
{
	const world = makeShutdownWorld("force-stop", { shutdownGraceMs: 60_000 });
	await world.runner.init();
	const session = world.sessions[0]!;
	let startedResolve!: () => void;
	const started = new Promise<void>((resolve) => {
		startedResolve = resolve;
	});
	world.handler = async (current) => {
		// The provider billed this step, but the forced close ends the run before
		// any turn_end can account for it.
		current.addUsage(80, 8, 0.015);
		startedResolve();
		await new Promise<void>((resolve) => {
			current.onAbort = resolve;
		});
		throw new Error("session aborted");
	};
	const execution = world.runner.execute();
	await started;
	world.runner.setStopInitiator("stop");
	const startedAt = Date.now();
	const aborted = await world.runner.abortNow();
	const record = await execution;
	check(
		"force stop does not wait for the shutdown grace budget",
		aborted.active && Date.now() - startedAt < 1_000,
		{ aborted, elapsed: Date.now() - startedAt },
	);
	check("the session was aborted by the force path", session.aborted === true);
	check(
		"the force-closed run keeps the initiator as stoppedBy, not cancel",
		record?.stopReason === "interrupted" && record?.stoppedBy === "stop",
		{ stopReason: record?.stopReason, stoppedBy: record?.stoppedBy },
	);
	check("the force-closed run is flagged usageUnsettled", record?.usageUnsettled === true, record?.usageUnsettled);
	check(
		"the usage numbers stay the provider's, no synthetic spend",
		Math.abs((record?.usage.cost ?? 0) - 0.015) < 1e-9 && record?.usage.input === 80,
		record?.usage,
	);
}

section("startup decision: a recent interrupted run resumes, an old one expires (#124)");
{
	const record = interruptedRecord!;
	check("a recent interrupted run is resumable", interruptedResumeDecision(record, record.finishedAt + 1_000, 10 * 60_000) === "resume");
	check("an interrupted run outside the window expires", interruptedResumeDecision(record, record.finishedAt + 10 * 60_000, 10 * 60_000) === "expire");
	check("a non-interrupted run is not resumed", interruptedResumeDecision({ ...record, stopReason: "slept" }, record.finishedAt + 1, 10 * 60_000) === "none");
	check("resumeWindowMs = 0 disables resume", interruptedResumeDecision(record, record.finishedAt + 1, 0) === "expire");
}

section("resume reopens the same record/session, dedupes outbound and accumulates counters (#124)");
{
	// The synthetic resume world has its own inbox, whose sequence numbers start
	// at 1; shift the carried-over summary so the two events cannot collide by seq.
	const first: RunRecord = {
		...interruptedRecord!,
		events: interruptedRecord!.events.map((event) => ({ ...event, seq: event.seq + 100 })),
	};
	const world = makeShutdownWorld("resume", { root: fs.mkdtempSync(path.join(os.tmpdir(), "alive-resume-root-")), resumeWindowMs: 60_000 });
	// The same pi session file is what a real restart reopens.
	world.sessionFile = first.sessionFile ?? world.sessionFile;
	// Carry the interrupted record into this fresh RunLog so the resume operates
	// on the same on-disk shape as production.
	world.runs.record(first);
	const usageBefore = world.runs.usageToday();
	await world.runner.init();
	world.store.append({ kind: "user_message", source: "test", priority: "normal", title: "new event", text: "new event after restart", thread: "bob", expectsReply: true });
	let duplicateResult = "";
	world.handler = async (current) => {
		current.addUsage(50, 5, 0.005);
		const duplicate = await call(world.tool("send_message"), { thread: "alice", text: "hello from before restart" });
		duplicateResult = duplicate.content[0]?.text ?? "";
		await call(world.tool("send_message"), { thread: "alice", text: "new after restart" });
		emitAssistantTurn(current, { input: 50, output: 5, cost: 0.005 }, "resumed work");
		await current.turn();
		await call(world.tool("retain"), { facts: [], scopes: [] });
		await call(world.tool("sleep"), { summary: "resumed run complete", summary_md: "# Resumed\n" });
	};
	const resumed = await world.runner.execute({ resume: first });
	const records = world.runs.list(100).filter((record) => record.id === first.id);
	const usageAfter = world.runs.usageToday();
	check("the same run record is reopened, not duplicated", resumed?.id === first.id && resumed?.index === first.index && records.length === 1, { id: resumed?.id, index: resumed?.index, records: records.length });
	check("startedAt and session are preserved", resumed?.startedAt === first.startedAt && resumed?.sessionFile === first.sessionFile, { startedAt: resumed?.startedAt, sessionFile: resumed?.sessionFile });
	check("the resume prompt says продолжай", (world.sessions[0]?.prompts[0] ?? "").includes("продолжай"), world.sessions[0]?.prompts[0]?.slice(0, 120));
	check("the previous outbound message is never re-sent", duplicateResult.includes("not sending it again") && world.outbox.list(10).length === 1, { duplicateResult, outbox: world.outbox.list(10).length });
	check("outbound accumulates instead of resetting", resumed?.outbound.length === 2 && resumed?.outbound[1]?.text === "new after restart", resumed?.outbound);
	check("events accumulate across the resume", resumed?.events.length === 2, resumed?.events.map((event) => event.title));
	check("tokens and cost accumulate", resumed?.usage.input === 150 && resumed?.usage.output === 15 && Math.abs((resumed?.usage.cost ?? 0) - 0.015) < 1e-9, resumed?.usage);
	check("turns accumulate and keep absolute indexes", resumed?.turnCount === 2 && resumed?.turns?.[1]?.index === 2, { turnCount: resumed?.turnCount, turns: resumed?.turns?.map((turn) => turn.index) });
	check("daily usage keeps one run and accumulates the resumed delta", usageAfter.runs === usageBefore.runs && usageAfter.turns === usageBefore.turns + 1 && Math.abs(usageAfter.cost - usageBefore.cost - 0.005) < 1e-9, { before: usageBefore, after: usageAfter });
	check("outbound identity matches on thread+text+delivery key", isOutboundRecorded([{ thread: "alice", text: "x", deliveryKey: "msg_1" }], { thread: "alice", text: "x" }) && !isOutboundRecorded([{ thread: "alice", text: "x", deliveryKey: "msg_1" }], { thread: "alice", text: "y" }));
}

section("a failed compaction emits compaction_failed with the reason class (#167)");
{
	const session = runner.currentSession;
	const fakeModel = {
		id: "fake-compaction",
		name: "Fake",
		provider: "fake",
		api: "openai-completions",
		contextWindow: 200_000,
		maxTokens: 8_192,
	} as unknown as Model<any>;
	const html = "<!DOCTYPE html><html><body><h1>502 Bad Gateway</h1></body></html>";
	const htmlMessage: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: html }],
		api: fakeModel.api,
		provider: fakeModel.provider,
		model: fakeModel.id,
		usage: {
			input: 10_000,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 10_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	(session.agent as unknown as { streamFunction: unknown }).streamFunction = () => {
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message: htmlMessage });
		return stream;
	};
	installCompactionGuard(session, {
		log,
		retry: { attempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: "none" },
	});
	handler = async (current) => {
		(session as unknown as { setContextTokens: (tokens: number) => void }).setContextTokens(120_000);
		const summarizationContext = normalizeContext({
			systemPrompt: "You are a context summarization assistant. Only output the structured summary.",
			messages: [{ role: "user", content: [{ type: "text", text: "<conversation>hello</conversation>" }], timestamp: Date.now() }],
		});
		try {
			const stream = await session.agent.streamFunction(fakeModel, summarizationContext);
			await stream.result();
		} catch {
			// expected: the HTML page is rejected as a compaction summary
		}
		current.emit({
			type: "compaction_end",
			reason: "threshold",
			result: undefined,
			aborted: false,
			willRetry: false,
			errorMessage: "Auto-compaction failed: provider_html",
		});
		await call(sleepTool, { summary: "compaction failure test", summary_md: "# Compaction failure test\n" });
	};
	const record = await runner.execute();
	const anomalies = anomaliesOf(record?.id ?? "", "compaction_failed");
	check("one compaction_failed anomaly is recorded", anomalies.length === 1, anomalies);
	check("the anomaly carries the reason class", anomalies[0]?.reasonClass === "provider_html", anomalies[0]);
	check("the anomaly carries the attempt", anomalies[0]?.attempt === 1, anomalies[0]);
	check("the anomaly carries the context size", (anomalies[0]?.contextTokens ?? 0) > 0, anomalies[0]);
	check(
		"the run record exposes the last compaction outcome",
		record?.compaction?.ok === false && record.compaction.reasonClass === "provider_html",
		record?.compaction,
	);
}

section("a corrupt resume transcript falls back to a new session, never a dead boot (#173)");
{
	const resumeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alive-resume-session-"));
	const corrupt = path.join(resumeRoot, "archived-session.jsonl");
	// Non-empty but not a pi session: exactly what `SessionManager.open` rejects
	// with "Session file is not a valid pi session".
	fs.writeFileSync(corrupt, "not a pi session\n", "utf8");
	const opened = openSessionManager({ config, log, sessionFile: corrupt });
	check("a corrupt resume file is reported, not thrown", typeof opened.resumeFailure === "string" && opened.resumeFailure.length > 0, opened.resumeFailure);
	check("the failure names the pi session validation", (opened.resumeFailure ?? "").includes("not a valid"), opened.resumeFailure);
	check("the fallback is a fresh transcript, not the corrupt path", opened.sessionManager.getSessionFile() !== corrupt, opened.sessionManager.getSessionFile());
	check("the fallback session is usable", typeof opened.sessionManager.getSessionFile() === "string" && opened.sessionManager.getSessionFile()!.length > 0, opened.sessionManager.getSessionFile());
	const forced = openSessionManager({ config, log, sessionFile: corrupt, forceNewSession: true });
	check("a sleep (forceNewSession) never opens the resume file", forced.resumeFailure === undefined && forced.sessionManager.getSessionFile() !== corrupt, forced.resumeFailure);
	const plain = openSessionManager({ config, log });
	check("a normal start keeps the configured session mode", plain.resumeFailure === undefined && typeof plain.sessionManager.getSessionFile() === "string", plain.sessionManager.getSessionFile());
	fs.rmSync(resumeRoot, { recursive: true, force: true });
}

section("a restart seeds the overflow streak from the persisted run records (#239)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextWarnTokens: 0, contextSleepTokens: 0, contextSleepGraceTurns: 0, contextHardTokens: 0 });
	drainInbox();
	handler = async (session) => {
		session.setContextTokens(180_000);
		await triggerOverflowCompaction(session);
		await sleepUnlessForced();
	};
	const firstProcess = makeAgentRunner();
	await firstProcess.init();
	const first = await firstProcess.execute();
	check(
		"the first overflow run is persisted with a provider 413 compaction outcome",
		first?.compaction?.ok === false &&
			first.compaction.reasonClass === "provider_error" &&
			/isContext|413/i.test(first.compaction.reason ?? ""),
		first?.compaction,
	);
	check("the run record carries the durable overflow marker", first?.compactionOverflow === true, first?.compactionOverflow);
	check("one overflow failure alone does not reset the first process", first?.contextReset === undefined, first?.contextReset);

	// A brand-new runner on the same run log must not forget the streak.
	const restarted = makeAgentRunner();
	await restarted.init();
	const second = await restarted.execute();
	check(
		"the restarted runner resets on the next overflow",
		second?.stopReason === "slept" && second?.contextReset?.reason === "compaction",
		{ stopReason: second?.stopReason, contextReset: second?.contextReset },
	);
	const resetAnomalies = anomaliesOf(second?.id ?? "", "context_reset");
	check(
		"exactly one context_reset with resetReason compaction is recorded",
		resetAnomalies.length === 1 && resetAnomalies[0]?.resetReason === "compaction",
		resetAnomalies,
	);
	resetContextWarn();
}

section("a clean run between overflow failures prevents the restart seed (#239)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	setContextWarn({ contextWarnTokens: 0, contextSleepTokens: 0, contextSleepGraceTurns: 0, contextHardTokens: 0 });
	drainInbox();
	// Newest record after this run is clean (no compaction at all), so a restart
	// must not seed a streak from the older overflow record before it.
	handler = async () => {
		await sleepUnlessForced();
	};
	const cleanProcess = makeAgentRunner();
	await cleanProcess.init();
	const clean = await cleanProcess.execute();
	check(
		"the clean run has no compaction outcome and no reset",
		clean?.compaction === undefined && clean?.contextReset === undefined,
		{ compaction: clean?.compaction, contextReset: clean?.contextReset },
	);
	const restarted = makeAgentRunner();
	await restarted.init();
	handler = async (session) => {
		session.setContextTokens(180_000);
		await triggerOverflowCompaction(session);
		await sleepUnlessForced();
	};
	const overflow = await restarted.execute();
	check(
		"one overflow after a clean run does not reset",
		overflow?.contextReset === undefined,
		overflow?.contextReset,
	);
	check(
		"no context_reset anomaly is written",
		anomaliesOf(overflow?.id ?? "", "context_reset").length === 0,
		anomaliesOf(overflow?.id ?? "", "context_reset"),
	);
	resetContextWarn();
}

// ---------------------------------------------------------------------------
section("a provider network failure is classified on the record and redelivered (#282)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	drainInbox();
	const trigger = store.append({
		kind: "user_message",
		source: "test",
		priority: "normal",
		title: "network outage",
		text: "are you there?",
		thread: "alice",
		expectsReply: true,
	});
	// `fetch` puts the real reason in `cause`; the record must keep it, not a bare
	// `fetch failed`, and the attempt count must show the prompt was retried.
	const fetchFailure = Object.assign(new TypeError("fetch failed"), {
		cause: Object.assign(new Error("getaddrinfo EAI_AGAIN opencode.ai"), { code: "EAI_AGAIN", hostname: "opencode.ai" }),
	});
	const promptsBefore = created.reduce((sum, session) => sum + session.prompts.length, 0);
	handler = async () => {
		throw fetchFailure;
	};
	const flaky = makeAgentRunner();
	await flaky.init();
	const record = await flaky.execute();
	const promptsAfter = created.reduce((sum, session) => sum + session.prompts.length, 0);
	check("the run ends with stopReason=error", record?.stopReason === "error", record?.stopReason);
	check("the run is stopped by the provider", record?.stoppedBy === "provider", record?.stoppedBy);
	check("the record marks it as a provider network failure", record?.providerNetwork?.code === "EAI_AGAIN", record?.providerNetwork);
	check("the record carries the classified reason", record?.providerNetwork?.reason === "EAI_AGAIN", record?.providerNetwork);
	check("the record carries the host from the error cause", record?.providerNetwork?.hostname === "opencode.ai", record?.providerNetwork);
	check("the record counts the three prompt attempts", record?.providerNetwork?.attempts === 3, record?.providerNetwork);
	check("the providerError block keeps the errno", record?.providerError?.code === "EAI_AGAIN", record?.providerError);
	check("the providerError block keeps the host", record?.providerError?.hostname === "opencode.ai", record?.providerError);
	check(
		"the persisted run record carries code and hostname in providerError",
		runs.last()?.id === record?.id && runs.last()?.providerError?.code === "EAI_AGAIN" && runs.last()?.providerError?.hostname === "opencode.ai",
		runs.last()?.providerError,
	);
	const sessionError = logRecords().filter((entry) => entry.msg.endsWith("session error")).at(-1);
	check(
		"the session error line names the errno and the host",
		sessionError?.data?.code === "EAI_AGAIN" && sessionError?.data?.hostname === "opencode.ai",
		sessionError?.data,
	);
	check(
		"the error text names the errno and the host",
		record?.error === "provider network error: fetch failed (EAI_AGAIN, opencode.ai)",
		record?.error,
	);
	check("the prompt really was attempted three times", promptsAfter - promptsBefore === 3, promptsAfter - promptsBefore);
	check("no turn reached the model", runTurnCount(record ?? {}) === 0, record?.turnCount);
	check(
		"the trigger event was rolled back, not acknowledged",
		store.peekPending(50).some((event) => event.seq === trigger.seq),
		store.peekPending(50).map((event) => event.seq),
	);
	check(
		"the run record lists the trigger",
		record?.events.some((event) => event.seq === trigger.seq) === true,
		record?.events,
	);

	// A 400 is a request problem: no retry, no provider network block, and the
	// loop keeps the generic error backoff instead of the network one.
	const promptsBeforePermanent = created.reduce((sum, session) => sum + session.prompts.length, 0);
	handler = async () => {
		throw Object.assign(new Error("400 Bad Request: invalid request"), { status: 400 });
	};
	const permanent = await flaky.execute();
	const promptsAfterPermanent = created.reduce((sum, session) => sum + session.prompts.length, 0);
	check("a 400 still closes the run with an error", permanent?.stopReason === "error", permanent?.stopReason);
	check("a 400 is not recorded as a network failure", permanent?.providerNetwork === undefined, permanent?.providerNetwork);
	check(
		"a 400 keeps its own error text",
		permanent?.error === "400 Bad Request: invalid request",
		permanent?.error,
	);
	check("a 400 is not retried", promptsAfterPermanent - promptsBeforePermanent === 1, promptsAfterPermanent - promptsBeforePermanent);

	// A 401 is also a request problem: no retry, no network block, and the
	// providerError block must not carry an errno that would feed the counter.
	const promptsBeforeUnauthorized = created.reduce((sum, session) => sum + session.prompts.length, 0);
	handler = async () => {
		throw Object.assign(new Error("401 Unauthorized"), { status: 401 });
	};
	const unauthorized = await flaky.execute();
	const promptsAfterUnauthorized = created.reduce((sum, session) => sum + session.prompts.length, 0);
	check("a 401 still closes the run with an error", unauthorized?.stopReason === "error", unauthorized?.stopReason);
	check("a 401 is not recorded as a network failure", unauthorized?.providerNetwork === undefined, unauthorized?.providerNetwork);
	check("a 401 providerError has no errno code", unauthorized?.providerError?.code === undefined, unauthorized?.providerError);
	check("a 401 providerError has no hostname", unauthorized?.providerError?.hostname === undefined, unauthorized?.providerError);
	check("a 401 keeps its own error text", unauthorized?.error === "401 Unauthorized", unauthorized?.error);
	check("a 401 is not retried", promptsAfterUnauthorized - promptsBeforeUnauthorized === 1, promptsAfterUnauthorized - promptsBeforeUnauthorized);

	// A transient network failure after the run already did work (a tool call)
	// may have been billed: the run keeps the ordinary error path and must not
	// feed the network counter the loop backs off on (#282).
	store.append({
		kind: "user_message",
		source: "test",
		priority: "normal",
		title: "failure after work",
		text: "ping",
		thread: "alice",
		expectsReply: true,
	});
	const promptsBeforeWorked = created.reduce((sum, session) => sum + session.prompts.length, 0);
	handler = async (session) => {
		session.emit({ type: "tool_execution_start", toolName: "note", args: { action: "list" } });
		session.emit({ type: "tool_execution_end", toolName: "note", result: { content: [] }, isError: false });
		throw fetchFailure;
	};
	const worked = await flaky.execute();
	const promptsAfterWorked = created.reduce((sum, session) => sum + session.prompts.length, 0);
	check("a failure after work still closes the run with an error", worked?.stopReason === "error", worked?.stopReason);
	check("a failure after work is not a provider network failure", worked?.providerNetwork === undefined, worked?.providerNetwork);
	check("a failure after work is not retried", promptsAfterWorked - promptsBeforeWorked === 1, promptsAfterWorked - promptsBeforeWorked);
	drainInbox();
}

// ---------------------------------------------------------------------------
section("a memory-search network failure degrades context instead of failing the run (#288)");
{
	// The pre-prompt embedding call is the one outbound step before the model:
	// before #288 its failure landed in the prompt's generic catch and closed the
	// run as a provider error with zero turns. It must now degrade the context.
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	drainInbox();
	store.append({
		kind: "user_message",
		source: "test",
		priority: "normal",
		title: "memory outage",
		text: "what did we decide about the release?",
		thread: "alice",
		expectsReply: true,
	});
	// `fetch` hides the real reason in `cause`; the record and warn line must keep
	// the classified errno/host, never the embedding URL or its token.
	const memoryFailure = Object.assign(new TypeError("fetch failed"), {
		cause: Object.assign(new Error("getaddrinfo EAI_AGAIN api.cloudflare.com"), {
			code: "EAI_AGAIN",
			hostname: "api.cloudflare.com",
			errno: -3008,
		}),
	});
	const originalMemory = deps.memory;
	deps.memory = new ScriptedMemory([], memoryFailure);
	let promptSeen = "";
	handler = async (session) => {
		promptSeen = session.prompts.at(-1) ?? "";
		session.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "working" }], stopReason: "endTurn" } });
		await session.turn();
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "memory search degraded (#288)", summary_md: "# memory search degraded\n" });
		session.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "sleeping" }], stopReason: "endTurn" } });
	};
	const degraded = makeAgentRunner();
	await degraded.init();
	let record: RunRecord | null | undefined;
	try {
		record = await degraded.execute();
	} finally {
		deps.memory = originalMemory;
	}
	check("the run still reaches the model", promptSeen.length > 0, promptSeen.length);
	check("the run completed a turn", runTurnCount(record ?? {}) > 0, record?.turnCount);
	check("a failed memory search does not close the run as an error", record?.stopReason !== "error", record?.stopReason);
	check("the record is not a provider network failure", record?.providerNetwork === undefined, record?.providerNetwork);
	check(
		"the record marks the degraded memory search with the classified code",
		record?.memorySearchUnavailable?.code === "EAI_AGAIN",
		record?.memorySearchUnavailable,
	);
	check(
		"the record carries the classified reason and host",
		record?.memorySearchUnavailable?.reason === "EAI_AGAIN" &&
			record?.memorySearchUnavailable?.hostname === "api.cloudflare.com",
		record?.memorySearchUnavailable,
	);
	const memoryWarning = logRecords()
		.filter((entry) => entry.level === "warn" && entry.msg.includes(`run #${record?.index} memory search unavailable`))
		.at(-1);
	check(
		"one warn line names the errno and the host without a URL",
		memoryWarning?.data?.code === "EAI_AGAIN" &&
			memoryWarning?.data?.hostname === "api.cloudflare.com" &&
			!memoryWarning.msg.includes("https://"),
		memoryWarning,
	);
	check(
		"the prompt tells the model the memory search was unavailable",
		promptSeen.includes("Memory search unavailable this run") && promptSeen.includes("api.cloudflare.com"),
		promptSeen.includes("Memory search unavailable this run"),
	);
}

section("a successful memory search leaves the prompt and the record unchanged (#288)");
{
	policy.reset();
	resetRunHealth();
	resetContextWarn();
	drainInbox();
	store.append({
		kind: "user_message",
		source: "test",
		priority: "normal",
		title: "memory works",
		text: "what did we decide about the release?",
		thread: "alice",
		expectsReply: true,
	});
	const fact: MemoryFact = {
		id: "fact-288",
		text: "the release freeze starts on Friday",
		scopes: ["project:alive"],
		createdAt: "2026-01-01T00:00:00.000Z",
		validFrom: "2026-01-01T00:00:00.000Z",
		active: true,
		supersedes: [],
	};
	const originalMemory = deps.memory;
	deps.memory = new ScriptedMemory([fact]);
	let promptSeen = "";
	handler = async (session) => {
		promptSeen = session.prompts.at(-1) ?? "";
		session.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "working" }], stopReason: "endTurn" } });
		await session.turn();
		await call(retainTool, { facts: [], scopes: [] });
		await call(sleepTool, { summary: "memory search healthy (#288)", summary_md: "# memory search healthy\n" });
		session.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "sleeping" }], stopReason: "endTurn" } });
	};
	const healthy = makeAgentRunner();
	await healthy.init();
	let record: RunRecord | null | undefined;
	try {
		record = await healthy.execute();
	} finally {
		deps.memory = originalMemory;
	}
	const memoryWarning = logRecords()
		.filter((entry) => entry.level === "warn" && entry.msg.includes(`run #${record?.index} memory search unavailable`))
		.at(-1);
	check("the successful search leaves no degradation on the record", record?.memorySearchUnavailable === undefined, record?.memorySearchUnavailable);
	check("the successful search logs no memory warning", memoryWarning === undefined, memoryWarning);
	check("the prompt still carries the fact", promptSeen.includes(fact.text), promptSeen.includes(fact.text));
	check(
		"the prompt has no unavailable section",
		!promptSeen.includes("Memory search unavailable this run"),
		promptSeen.includes("Memory search unavailable this run"),
	);
	check("the run completed normally", record?.stopReason === "slept" && runTurnCount(record ?? {}) > 0, { stopReason: record?.stopReason, turns: record?.turnCount });
}

process.stdout.write(
	failures === 0 ? `\nALL RUNNER TESTS PASSED (${root})\n` : `\n${failures} RUNNER TEST(S) FAILED\n`,
);
process.exitCode = failures === 0 ? 0 : 1;
