import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { validateToolsConfig } from "../config.js";
import type { NewEvent } from "../store/events.js";
import { ToolBackgroundRegistry } from "../runtime/tool-background.js";
import { ToolAbortGate, writeToolAbortRequest, type AbortableTool } from "../runtime/tool-abort.js";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function fakeLog() {
	return { info: () => {}, warn: () => {}, debug: () => {} } as never;
}

function registry(thresholdMs: number, events: NewEvent[], mask?: (t: string) => string) {
	return new ToolBackgroundRegistry({
		thresholdMs,
		ingest: (event) => { events.push(event); },
		log: fakeLog(),
		...(mask ? { mask } : {}),
	});
}

function textResult(text: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text", text }], details };
}
function fakeTool(name: string, execute: AbortableTool["execute"]): AbortableTool {
	return { name, execute } as AbortableTool;
}
async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
		await delay(5);
	}
}

// --- config ---
assert.equal(validateToolsConfig({}).backgroundAfterMs, 30_000, "default 30000");
assert.equal(validateToolsConfig({ backgroundAfterMs: 0 }).backgroundAfterMs, 0, "0 disables");
assert.equal(validateToolsConfig({ backgroundAfterMs: 50 }).backgroundAfterMs, 50);
assert.equal(validateToolsConfig({ backgroundAfterMs: 600_000 }).backgroundAfterMs, 600_000);
for (const bad of [-1, 600_001, 1.5, "50", null]) {
	if (bad === null) continue; // null means absent -> default, by the same convention as compactCatalog
	assert.throws(() => validateToolsConfig({ backgroundAfterMs: bad }), /backgroundAfterMs/, `rejects ${String(bad)}`);
}
assert.equal(validateToolsConfig({ backgroundAfterMs: null }).backgroundAfterMs, 30_000, "null means default");

// --- fast tool: transparent, no job, no event ---
{
	const events: NewEvent[] = [];
	const reg = registry(50, events);
	const tool = fakeTool("fast", async () => textResult("quick"));
	const wrapped = reg.wrapTool(tool);
	const result = await wrapped.execute("c1", {}, undefined, undefined, undefined);
	assert.equal(result.content[0].text, "quick");
	assert.deepEqual(events, []);
	assert.deepEqual(reg.activeJobs(), []);
}

// --- slow tool: prompt placeholder, later completion event ---
{
	const events: NewEvent[] = [];
	const reg = registry(50, events);
	const tool = fakeTool("browser", async () => { await delay(180); return textResult("page text SECRET"); });
	const wrapped = reg.wrapTool(tool);
	const t0 = Date.now();
	const result = await wrapped.execute("c1", { thread: "telegram:42" }, undefined, undefined, undefined) as { content: Array<{ text: string }>; details: Record<string, unknown> };
	const elapsed = Date.now() - t0;
	assert.ok(elapsed < 120, `placeholder returned promptly (${elapsed}ms < tool duration)`);
	assert.equal(result.details.backgroundJob, true);
	assert.equal(result.details.tool, "browser");
	assert.match(result.content[0].text, /bg_1/);
	assert.match(result.content[0].text, /notification event/);
	assert.equal(reg.activeJobs().length, 1, "job tracked while detached");
	await waitFor(() => events.length === 1, "completion event");
	const ev = events[0]!;
	assert.equal(ev.kind, "observability");
	assert.equal(ev.source, "tool-background");
	assert.equal(ev.wake, true);
	assert.equal(ev.thread, "telegram:42", "thread from tool params");
	assert.match(ev.text, /bg_1/);
	assert.match(ev.text, /browser/);
	assert.match(ev.text, /finished/);
	assert.match(ev.text, /page text/);
	assert.ok((ev.payload as { durationMs: number }).durationMs >= 150, "duration recorded");
	assert.deepEqual(reg.activeJobs(), []);
}

// --- masking convention applies to event text ---
{
	const events: NewEvent[] = [];
	const reg = registry(50, events, (t) => t.replaceAll("SECRET", "[masked]"));
	const tool = fakeTool("browser", async () => { await delay(120); return textResult("SECRET"); });
	const result = await reg.wrapTool(tool).execute("c1", {}, undefined, undefined, undefined) as { details: Record<string, unknown> };
	assert.equal(result.details.backgroundJob, true);
	await waitFor(() => events.length === 1, "masked event");
	assert.ok(!events[0]!.text.includes("SECRET"), "secret masked in background event");
	assert.match(events[0]!.text, /\[masked\]/);
}

// --- slow tool that throws: background error event, handled rejection ---
{
	const events: NewEvent[] = [];
	const reg = registry(50, events);
	let unhandled = false;
	const onUnhandled = () => { unhandled = true; };
	process.on("unhandledRejection", onUnhandled);
	try {
		const tool = fakeTool("bash", async () => { await delay(120); throw new Error("boom after delay"); });
		const result = await reg.wrapTool(tool).execute("c1", {}, undefined, undefined, undefined) as { details: Record<string, unknown> };
		assert.equal(result.details.backgroundJob, true);
		await waitFor(() => events.length === 1, "error event");
		assert.match(events[0]!.text, /failed/);
		assert.match(events[0]!.title, /failed/);
		assert.match(events[0]!.text, /boom after delay/);
		await delay(30);
		assert.equal(unhandled, false, "no unhandled rejection from detached task");
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
}

// --- foreground error before threshold: unchanged propagation, no job/event ---
{
	const events: NewEvent[] = [];
	const reg = registry(50, events);
	const tool = fakeTool("bash", async () => { throw new Error("fast fail"); });
	await assert.rejects(() => reg.wrapTool(tool).execute("c1", {}, undefined, undefined, undefined), /fast fail/);
	await delay(20);
	assert.deepEqual(events, []);
}

// --- threshold 0: disabled, slow tool blocks in foreground as today ---
{
	const events: NewEvent[] = [];
	const reg = registry(0, events);
	const tool = fakeTool("browser", async () => { await delay(120); return textResult("slow done"); });
	const t0 = Date.now();
	const result = await reg.wrapTool(tool).execute("c1", {}, undefined, undefined, undefined);
	assert.ok(Date.now() - t0 >= 110, "disabled: caller waits for the real result");
	assert.equal(result.content[0].text, "slow done");
	assert.deepEqual(events, []);
}

// --- exemptions: idle/sleep/find_tool/use_tool never background ---
for (const name of ["idle", "sleep", "find_tool", "use_tool"]) {
	const events: NewEvent[] = [];
	const reg = registry(50, events);
	const tool = fakeTool(name, async () => { await delay(120); return textResult(`${name} done`); });
	const result = await reg.wrapTool(tool).execute("c1", {}, undefined, undefined, undefined);
	assert.equal(result.content[0].text, `${name} done`, `${name} is exempt`);
	assert.deepEqual(events, [], `${name}: no event`);
	assert.deepEqual(reg.activeJobs(), []);
}

// --- foreground caller abort: propagates, no background job ---
{
	const events: NewEvent[] = [];
	const reg = registry(50, events);
	const caller = new AbortController();
	const tool = fakeTool("bash", async (_id, _params, signal) => {
		await new Promise<void>((_resolve, reject) => {
			const timer = setTimeout(() => {}, 5_000);
			signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
		});
		return textResult("never");
	});
	const wrapped = reg.wrapTool(tool);
	const pending = wrapped.execute("c1", {}, caller.signal, undefined, undefined);
	setTimeout(() => caller.abort(new Error("caller aborted")), 15);
	await assert.rejects(() => pending, /caller aborted/);
	await delay(80);
	assert.deepEqual(events, []);
	assert.deepEqual(reg.activeJobs(), []);
}

// --- non-text result: event summarises content types, no binary payload ---
{
	const events: NewEvent[] = [];
	const reg = registry(50, events);
	const tool = fakeTool("browser", async () => {
		await delay(120);
		return { content: [{ type: "image", mimeType: "image/png", data: "QUJDREVGRw==" }], details: {} };
	});
	const result = await reg.wrapTool(tool).execute("c1", {}, undefined, undefined, undefined) as { details: Record<string, unknown> };
	assert.equal(result.details.backgroundJob, true);
	await waitFor(() => events.length === 1, "non-text event");
	assert.match(events[0]!.text, /non-text result/);
	assert.match(events[0]!.text, /image/);
	assert.ok(!events[0]!.text.includes("QUJDREVGRw"), "binary image data not stuffed into the event");
}

// --- compact bridge layer: wrapCall backgrounds hidden tools, thread-less has no thread ---
{
	const events: NewEvent[] = [];
	const reg = registry(50, events);
	const result = await reg.wrapCall("browser", { action: "read" }, undefined, async () => {
		await delay(120);
		return textResult("hidden page");
	}) as unknown as { details: Record<string, unknown>; content: Array<{ text: string }> };
	assert.equal(result.details.backgroundJob, true);
	assert.equal(result.details.tool, "browser");
	await waitFor(() => events.length === 1, "compact completion event");
	assert.equal(events[0]!.thread, undefined, "no thread param -> thread-less event (existing module-event precedent)");
	assert.match(events[0]!.text, /hidden page/);
}

// --- operator abort after backgrounding reaches the job through the real gate ---
{
	const events: NewEvent[] = [];
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "alive-bg-abort-"));
	const gate = new ToolAbortGate({ stateDir, log: fakeLog(), journal: { append: () => "" }, currentRunId: () => "run-bg" });
	const reg = registry(50, events);
	let sawAbort = false;
	const tool = fakeTool("browser", async (_id, _params, signal) => {
		await new Promise<void>((_resolve, reject) => {
			const timer = setTimeout(() => {}, 5_000);
			signal?.addEventListener("abort", () => {
				sawAbort = true;
				clearTimeout(timer);
				reject(new Error("aborted"));
			}, { once: true });
		});
		return textResult("never");
	});
	// Real wiring order (session.ts): gate inside, registry outside.
	const agent: { state: { tools: AbortableTool[] } } = { state: { tools: [tool] } };
	gate.wrapAgent(agent);
	reg.wrapAgent(agent);
	// Per-step re-wraps (agent.ts) must stay idempotent — no stacked layers/jobs.
	gate.wrapAgent(agent);
	reg.wrapAgent(agent);
	gate.wrapAgent(agent);
	reg.wrapAgent(agent);
	const wrapped = agent.state.tools[0]!;
	const placeholder = await wrapped.execute("c1", {}, undefined, undefined, undefined) as { details: Record<string, unknown> };
	assert.equal(placeholder.details.backgroundJob, true, "slow call backgrounded through gate+registry stack");
	assert.equal(reg.activeJobs().length, 1, "exactly one job despite repeated re-wraps");
	writeToolAbortRequest(stateDir, { source: "cli", runId: "run-bg" });
	const check = gate.check();
	assert.equal(check.kind, "aborted", "operator abort accepted while job runs");
	await waitFor(() => events.length === 1, "abort completion event");
	assert.equal(sawAbort, true, "underlying tool observed the abort signal");
	assert.match(events[0]!.text, /failed/);
	assert.match(events[0]!.text, /aborted by operator: tool browser/);
	reg.dispose();
	gate.stopPolling();
	fs.rmSync(stateDir, { recursive: true, force: true });
}

// --- dispose with a pending job: aborts it, no event after stop, no hang ---
{
	const events: NewEvent[] = [];
	const reg = registry(50, events);
	let sawAbort = false;
	const tool = fakeTool("browser", async (_id, _params, signal) => {
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(resolve, 300);
			signal?.addEventListener("abort", () => {
				sawAbort = true;
				clearTimeout(timer);
				reject(new Error("aborted on dispose"));
			}, { once: true });
		});
		return textResult("late");
	});
	const result = await reg.wrapTool(tool).execute("c1", {}, undefined, undefined, undefined) as { details: Record<string, unknown> };
	assert.equal(result.details.backgroundJob, true);
	reg.dispose();
	await delay(350);
	assert.equal(sawAbort, true, "dispose aborted the backgrounded call");
	assert.deepEqual(events, [], "no event emitted after dispose");
	// After dispose the registry is transparent again (no new backgrounding).
	const after = await reg.wrapTool(tool).execute("c2", {}, undefined, undefined, undefined);
	assert.equal(after.content[0].text, "late");
}

console.log("tool background checks passed: fast/slow/error/disabled/exempt/caller-abort/non-text/compact/gate-abort-after-background/dispose");
