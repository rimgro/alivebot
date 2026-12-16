/**
 * Dashboard tests: the read-only state parsers, page masking and bind checks.
 *
 *   npx tsx src/dev/dashboard-test.ts
 *
 * Filesystem fixtures only. The parser checks need no socket; the small route
 * check binds an ephemeral loopback port (127.0.0.1:0) and closes it again.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfig } from "../config.js";
import {
	loadMemoryPage,
	MEMORY_MAX_ITEMS,
	MEMORY_MAX_TEXT_CHARS,
	openMemoryDatabaseReadOnly,
} from "../dashboard/memory.js";
import {
	CsrfTokenStore,
	DASHBOARD_BACKUPS_DIR,
	DASHBOARD_BACKUP_KEEP,
	DASHBOARD_CSRF_TTL_MS,
	DASHBOARD_MAX_BODY_BYTES,
	SettingsEditError,
	applySettingsEdit,
	findSecretLikeValues,
	isInsideDirectory,
	listDashboardBackups,
	loadSettingsView,
	parseSettingsSubmission,
	resolveWritableTarget,
} from "../dashboard/settings.js";
import { DEFAULT_SECRETS_CONFIG, createMaskContext, maskSecrets } from "../secrets.js";
import { MemoryStore } from "../store/memory.js";
import type { RunRecord } from "../store/runs.js";
import { formatDuration, localDay, sleep } from "../util.js";
import {
	buildCostTrend,
	buildTimeline,
	cacheReadPerTurn,
	contextMetricsText,
	formatCompactTokens,
	COST_TREND_DAYS,
	deriveAgentHealth,
	deriveAgentStatus,
	estimatePromptTokens,
	filterTimeline,
	findProfile,
	hasLaunchHistory,
	hasTimelineFilters,
	loadAgentDetail,
	loadDashboard,
	loadRootConfig,
	loadRunDetail,
	paginateTimeline,
	parseTimelineQuery,
	readAgentSummary,
	describeRun,
	readSessionTurns,
	runOutcome,
	sumRuns,
	timelineQueryString,
	toRunView,
	turnsForRun,
	TIMELINE_PAGE_SIZE,
	type DashboardProfile,
	type RunView,
} from "../dashboard/state.js";
import { renderAgentPage, renderIndexPage, renderMemoryPage, renderRunPage, renderSettingsPage } from "../dashboard/render.js";
import { createDashboardServer, resolveDashboardRoute, validateDashboardBind } from "../dashboard/server.js";
import { readToolAbortRequest, toolAbortRequestPath } from "../runtime/tool-abort.js";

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

function writeJson(file: string, value: unknown): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function appendJsonl(file: string, values: unknown[]): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, values.map((value) => `${JSON.stringify(value)}\n`).join(""), "utf8");
}

async function waitForFile(file: string, timeoutMs = 5_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (fs.existsSync(file)) return true;
		await sleep(25);
	}
	return false;
}

function snapshotTree(dir: string): string {
	const out: string[] = [];
	const walk = (current: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else out.push(`${path.relative(dir, full)}:${fs.statSync(full).size}`);
		}
	};
	walk(dir);
	return out.join("\n");
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "alive-dashboard-test-"));

// Times stay inside the current local day so `spend today` is deterministic.
const now = Date.now();
const dayStart = new Date(now);
dayStart.setHours(0, 0, 0, 0);
const base = Math.max(dayStart.getTime(), now - 2 * 3_600_000) + 5 * 60_000;

const GITHUB_TOKEN = `ghp_${"a".repeat(36)}`;
const OPENAI_KEY = "sk-proj-Zx9Qw7Lm2Pv5Rt8Yb3Nc6Hd1";
const TELEGRAM_TOKEN = `123456789:${"B".repeat(35)}`;

const stateDir = path.join(root, ".alive");
writeJson(path.join(root, "alive.config.json"), {
	name: "Root Alive",
	model: "anthropic/claude-test",
	stateDir: ".alive",
	workspace: ".alive/workspace",
	soulFile: "SOUL.md",
	sandbox: { enabled: false },
});
fs.writeFileSync(
	path.join(root, "SOUL.md"),
	`# Who you are\n\nYou are the root test agent. Never print ${GITHUB_TOKEN}.\n`,
	"utf8",
);
fs.writeFileSync(path.join(root, "CONTRACT.md"), "# Role: tester\n\nOnly test things.\n", "utf8");

const runA = {
	id: "run_a",
	index: 1,
	startedAt: base,
	finishedAt: base + 10_000,
	durationMs: 10_000,
	activeMs: 6_000,
	idleMs: 4_000,
	stopReason: "error" as const,
	error: `model call failed with ${OPENAI_KEY}`,
	events: [{ seq: 1, kind: "user_message", thread: "console", title: "hello there" }],
	outbound: [{ thread: "console", text: "hi", delivered: true }],
	remindersCreated: [],
	notesTouched: [],
	journalEntries: 0,
	idleReturns: 0,
	interruptDeliveries: 0,
	nudges: 0,
	turns: 2,
	promptChars: 1_234,
	usage: { input: 10, output: 2, cacheRead: 30, cacheWrite: 4, total: 46, cost: 0.01 },
	providerError: {
		at: "2026-01-02T03:04:05.000Z",
		status: 400,
		requestId: "req_provider_176",
		code: "unsupported_feature",
		body: "this feature is not yet supported by atlas",
		model: "atlas",
		request: {
			model: "atlas",
			stream: true,
			messages: 12,
			blocks: { text: 2, image: 18, tool_use: 1, tool_result: 0, other: 0 },
			imageBytes: 1_200_000,
			bytes: 9_000_000,
			tools: 14,
		},
		attachmentsDropped: true,
	},
};
const runB = {
	id: "run_b",
	index: 2,
	startedAt: base + 60_000,
	finishedAt: base + 72_000,
	durationMs: 12_000,
	activeMs: 5_000,
	idleMs: 7_000,
	stopReason: "slept" as const,
	events: [{ seq: 2, kind: "user_message", thread: "console", title: "wake up" }],
	outbound: [],
	remindersCreated: ["rem_1"],
	notesTouched: ["plan"],
	journalEntries: 1,
	idleReturns: 2,
	interruptDeliveries: 0,
	nudges: 0,
	turns: 3,
	promptChars: 2_345,
	usage: { input: 20, output: 4, cacheRead: 40, cacheWrite: 6, total: 70, cost: 0.02 },
	sleep: { forced: false, summaryChars: 42 },
	contextReset: { reason: "soft" as const, tokens: 160_000, limitTokens: 150_000 },
	// Malformed on purpose: no `at`, garbage shape. Readers must ignore it.
	providerError: { status: 400, requestId: 42 },
};
const runC = {
	id: "run_c",
	index: 3,
	startedAt: base + 120_000,
	finishedAt: base + 130_000,
	durationMs: 10_000,
	activeMs: 9_000,
	idleMs: 1_000,
	stopReason: "stalled" as const,
	events: [{ seq: 3, kind: "reminder", title: `check deploy ${GITHUB_TOKEN}` }],
	outbound: [],
	remindersCreated: [],
	notesTouched: [],
	journalEntries: 0,
	idleReturns: 1,
	interruptDeliveries: 1,
	nudges: 2,
	turns: 1,
	promptChars: 3_456,
	usage: { input: 30, output: 6, cacheRead: 50, cacheWrite: 8, total: 94, cost: 0.03 },
};

appendJsonl(path.join(stateDir, "runs", "runs.jsonl"), [runA, runB, runC]);
writeJson(path.join(stateDir, "usage.json"), {
	days: {
		[localDay(now)]: { cost: 0.06, runs: 3, turns: 6, input: 60, output: 12 },
	},
});
writeJson(path.join(stateDir, "runtime.json"), {
	pid: process.pid,
	startedAt: base,
	lastTickAt: base + 130_000,
	status: "working",
	runIndex: 3,
	runId: "run_c",
	model: "anthropic/claude-test",
	pending: 0,
	openThreads: 0,
	sleeps: 1,
	contextTokens: 82_000,
	// A single slow tool (#164): the agent/run pages must show it and mark it as
	// long because its age is past the default 10-minute threshold.
	activeTool: { name: "bash", startedAt: now - 11 * 60_000, runId: "run_c" },
	mode: "background",
});
writeJson(path.join(stateDir, "reminders.json"), [
	{ id: "rem_1", text: "check deploy", dueAt: base + 90_000, createdAt: base + 80_000, firedAt: base + 91_000 },
	{ id: "rem_2", text: "write the report", dueAt: base + 600_000, createdAt: base + 100_000 },
	{ id: "rem_3", text: "old reminder", dueAt: base + 110_000, createdAt: base + 10_000, cancelledAt: base + 20_000 },
]);
appendJsonl(path.join(stateDir, "inbox", "events.jsonl"), [
	{ seq: 1, id: "evt_1", ts: base + 15_000, kind: "user_message", source: "console", priority: "normal", title: "hello", text: "hello" },
	{ seq: 2, id: "evt_2", ts: base + 30_000, kind: "observability", source: "grafana", priority: "high", title: `deploy failed ${GITHUB_TOKEN}`, text: "the deploy failed" },
	{ seq: 3, id: "evt_3", ts: base + 40_000, kind: "worker", source: "worker", priority: "normal", title: "worker finished", text: "done" },
	{ seq: 4, id: "evt_4", ts: base + 50_000, kind: "reminder", source: "scheduler", priority: "high", title: "reminder fired", text: "check deploy" },
]);

// Memory fixtures: summary.md, notes.json + notes/, and a journal with enough
// entries to exercise the section cap. The sqlite facts are created with the
// project's own MemoryStore (stubbed embeddings) inside main().
fs.writeFileSync(path.join(root, "summary.md"), "# Summary\n\ndeploy plan lives here.\n", "utf8");
writeJson(path.join(stateDir, "notes.json"), {
	status: "waiting on deploy",
	secret: `notes token ${GITHUB_TOKEN}`,
	huge: `huge note ${'x'.repeat(MEMORY_MAX_TEXT_CHARS + 50)}`,
});
fs.mkdirSync(path.join(stateDir, "notes"), { recursive: true });
fs.writeFileSync(path.join(stateDir, "notes", "plan.md"), "# Plan\n\nfinish the memory page.\n", "utf8");
fs.mkdirSync(path.join(stateDir, "journal"), { recursive: true });
fs.writeFileSync(
	path.join(stateDir, "journal", "2026-02-01.md"),
	`# Journal 2026-02-01\n\n${
		Array.from({ length: 205 }, (_, index) => `## 00:${String(index % 60).padStart(2, "0")} — filler item ${index}`).join("\n\n")
	}\n\n## 23:58 — token ${TELEGRAM_TOKEN}\n\n## 23:59 — check deploy\n`,
	"utf8",
);

async function createMemoryFacts(databasePath: string): Promise<void> {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => new Response(JSON.stringify({ result: { data: [[1, 0, 0]] } }), { status: 200 });
	try {
		const store = new MemoryStore({
			databasePath,
			embeddingProvider: "cloudflare",
			embeddingBaseUrl: "https://memory.invalid/embeddings",
			embeddingApiKey: "test-token",
			embeddingModel: "test-model",
			embeddingDimensions: 3,
			revisionThreshold: 0.82,
		});
		await store.init();
		await store.retain(["deploy window is Friday 14:00"], ["project:shared"]);
		await store.retain(["deploy window is Friday 15:30"], ["project:shared"]);
		await store.retain([`api key ${OPENAI_KEY}`], ["agent:main"]);
		await store.retain(["unrelated coffee fact"], ["agent:other"]);
		await store.close();
	} finally {
		globalThis.fetch = originalFetch;
	}
}

const sessionFile = path.join(stateDir, "sessions", `2026-01-01T00-00-00-000Z_session1.jsonl`);
const sessionEntries: unknown[] = [
	{ type: "session", version: 3, id: "session1", timestamp: new Date(base - 1_000).toISOString(), cwd: root },
	{
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: new Date(base + 1_000).toISOString(),
		message: { role: "user", content: "## AWAKE #1 — first run prompt", timestamp: base + 1_000 },
	},
	{
		type: "message",
		id: "m2",
		parentId: "m1",
		timestamp: new Date(base + 2_000).toISOString(),
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: "checking the workspace" },
				{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "ls" } },
			],
			api: "anthropic",
			provider: "anthropic",
			model: "claude-test",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: base + 2_000,
		},
	},
	{
		type: "message",
		id: "m3",
		parentId: "m2",
		timestamp: new Date(base + 4_000).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "bash",
			content: [{ type: "text", text: "file.txt" }],
			isError: false,
			timestamp: base + 4_000,
		},
	},
	{
		type: "message",
		id: "m4",
		parentId: "m3",
		timestamp: new Date(base + 5_000).toISOString(),
		message: { role: "user", content: "## YOU STOPPED WITHOUT IDLING (nudge 1)", timestamp: base + 5_000 },
	},
	{
		type: "message",
		id: "m5",
		parentId: "m4",
		timestamp: new Date(base + 61_000).toISOString(),
		message: { role: "user", content: "## AWAKE #2 — sleep prompt", timestamp: base + 61_000 },
	},
	{
		type: "message",
		id: "m6",
		parentId: "m5",
		timestamp: new Date(base + 62_000).toISOString(),
		message: { role: "assistant", content: [{ type: "text", text: "going to sleep" }], timestamp: base + 62_000 },
	},
	{
		type: "message",
		id: "m7",
		parentId: "m6",
		timestamp: new Date(base + 121_000).toISOString(),
		message: {
			role: "user",
			content: `## AWAKE #3 — reminder check deploy\nuse ${OPENAI_KEY}`,
			timestamp: base + 121_000,
		},
	},
	{
		type: "message",
		id: "m8",
		parentId: "m7",
		timestamp: new Date(base + 122_000).toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "toolCall", id: "call_2", name: "grep", arguments: { pattern: "deploy" } }],
			timestamp: base + 122_000,
		},
	},
	{
		type: "message",
		id: "m9",
		parentId: "m8",
		timestamp: new Date(base + 123_500).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "call_2",
			toolName: "grep",
			content: [{ type: "text", text: "grep: no such file" }],
			isError: true,
			timestamp: base + 123_500,
		},
	},
	{
		type: "message",
		id: "m10",
		parentId: "m9",
		timestamp: new Date(base + 124_000).toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			stopReason: "error",
			errorMessage: `provider timed out; key ${TELEGRAM_TOKEN}`,
			timestamp: base + 124_000,
		},
	},
];
appendJsonl(sessionFile, sessionEntries);

// A managed profile: its own state dir, a dead runtime, no usage.json (fallback).
const writerDir = path.join(stateDir, "agents", "writer");
writeJson(path.join(writerDir, "alive.config.json"), {
	name: "Writer",
	model: "openai/gpt-test",
	stateDir: "state",
	workspace: "workspace",
	sandbox: { enabled: false },
});
appendJsonl(path.join(writerDir, "state", "runs", "runs.jsonl"), [
	{
		id: "run_w1",
		index: 1,
		startedAt: base + 200_000,
		finishedAt: base + 210_000,
		durationMs: 10_000,
		activeMs: 10_000,
		idleMs: 0,
		stopReason: "slept",
		events: [],
		outbound: [],
		remindersCreated: [],
		notesTouched: [],
		journalEntries: 0,
		idleReturns: 0,
		interruptDeliveries: 0,
		nudges: 0,
		turns: 1,
		promptChars: 10,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2, cost: 0.005 },
		sleep: { forced: true, summaryChars: 1 },
	},
]);
writeJson(path.join(writerDir, "state", "runtime.json"), {
	pid: 999_999_999,
	startedAt: base,
	lastTickAt: base,
	status: "stopped",
	runIndex: 1,
	pending: 0,
	openThreads: 0,
	sleeps: 1,
});

// Per-turn step fixtures (#121), kept in their own profile so they do not
// disturb the timeline/usage fixtures above.
const tracedRoot = path.join(root, "traced");
const tracedStateDir = path.join(tracedRoot, ".alive");
writeJson(path.join(tracedRoot, "alive.config.json"), {
	name: "Traced",
	model: "anthropic/claude-test",
	stateDir: ".alive",
	workspace: ".alive/workspace",
	sandbox: { enabled: false },
});
fs.writeFileSync(path.join(tracedRoot, "SOUL.md"), "# Who you are\n\nYou are the traced test agent.\n", "utf8");
fs.writeFileSync(path.join(tracedRoot, "CONTRACT.md"), "# Role: tracer\n\nOnly trace things.\n", "utf8");

const tracedBase = base + 300_000;
/** New-shape record: per-turn traces whose sum equals the aggregate exactly. */
const runTraced = {
	id: "run_t1",
	index: 1,
	startedAt: tracedBase,
	finishedAt: tracedBase + 15_000,
	durationMs: 15_000,
	activeMs: 14_000,
	idleMs: 1_000,
	stopReason: "slept" as const,
	events: [{ seq: 1, kind: "user_message", thread: "console", title: "trace me" }],
	outbound: [],
	remindersCreated: [],
	notesTouched: [],
	journalEntries: 0,
	idleReturns: 0,
	interruptDeliveries: 0,
	nudges: 0,
	turnCount: 3,
	turns: [
		{ index: 1, startedAt: tracedBase + 1_000, durationMs: 4_000, usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 5, total: 165, cost: 0.001 }, tools: ["read"] },
		{ index: 2, startedAt: tracedBase + 6_000, durationMs: 5_000, usage: { input: 200, output: 20, cacheRead: 150, cacheWrite: 0, total: 370, cost: 0.0025 }, tools: ["bash", "edit"] },
		{ index: 3, startedAt: tracedBase + 12_000, durationMs: 3_000, usage: { input: 50, output: 5, cacheRead: 100, cacheWrite: 1, total: 156, cost: 0.0007 }, tools: [] },
	],
	promptChars: 100,
	usage: { input: 350, output: 35, cacheRead: 300, cacheWrite: 6, total: 691, cost: 0.0042 },
	sleep: { forced: false, summaryChars: 10 },
};
/** Deliberate mismatch: the stored step sum is smaller than the aggregate. */
const runMismatch = {
	id: "run_t2",
	index: 2,
	startedAt: tracedBase + 60_000,
	finishedAt: tracedBase + 70_000,
	durationMs: 10_000,
	activeMs: 10_000,
	idleMs: 0,
	stopReason: "stalled" as const,
	events: [],
	outbound: [],
	remindersCreated: [],
	notesTouched: [],
	journalEntries: 0,
	idleReturns: 0,
	interruptDeliveries: 0,
	nudges: 1,
	turnCount: 1,
	turns: [
		{ index: 1, startedAt: tracedBase + 61_000, durationMs: 2_000, usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, total: 11, cost: 0.001 }, tools: ["bash"] },
	],
	promptChars: 50,
	usage: { input: 12, output: 1, cacheRead: 0, cacheWrite: 0, total: 13, cost: 0.0015 },
};
/** Old-shape record: numeric `turns`, no per-turn trace at all. */
const runLegacy = {
	id: "run_t3",
	index: 3,
	startedAt: tracedBase + 120_000,
	finishedAt: tracedBase + 130_000,
	durationMs: 10_000,
	activeMs: 10_000,
	idleMs: 0,
	stopReason: "error" as const,
	events: [],
	outbound: [],
	remindersCreated: [],
	notesTouched: [],
	journalEntries: 0,
	idleReturns: 0,
	interruptDeliveries: 0,
	nudges: 0,
	turns: 2,
	promptChars: 20,
	usage: { input: 40, output: 4, cacheRead: 20, cacheWrite: 2, total: 66, cost: 0.003 },
};
/** Malformed `turns`: not an array at all, must be ignored. */
const runMalformed = {
	id: "run_t4",
	index: 4,
	startedAt: tracedBase + 180_000,
	finishedAt: tracedBase + 190_000,
	durationMs: 10_000,
	activeMs: 10_000,
	idleMs: 0,
	stopReason: "stalled" as const,
	events: [],
	outbound: [],
	remindersCreated: [],
	notesTouched: [],
	journalEntries: 0,
	idleReturns: 0,
	interruptDeliveries: 0,
	nudges: 0,
	turnCount: 1,
	turns: "not-an-array",
	promptChars: 10,
	usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, total: 6, cost: 0.0005 },
};
/** Malformed entries inside an otherwise valid array: garbage skipped, valid kept. */
const runMixed = {
	id: "run_t5",
	index: 5,
	startedAt: tracedBase + 240_000,
	finishedAt: tracedBase + 250_000,
	durationMs: 10_000,
	activeMs: 10_000,
	idleMs: 0,
	stopReason: "stalled" as const,
	events: [],
	outbound: [],
	remindersCreated: [],
	notesTouched: [],
	journalEntries: 0,
	idleReturns: 0,
	interruptDeliveries: 0,
	nudges: 0,
	turnCount: 1,
	turns: [
		{ index: 1, startedAt: tracedBase + 241_000, durationMs: 1_000, usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, total: 11, cost: 0.001 }, tools: ["read"] },
		"garbage",
		null,
		{ index: 3 },
	],
	promptChars: 10,
	usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, total: 11, cost: 0.001 },
};
/** A bounded trace: only the last turns were kept, so sums must not be compared. */
const runTruncated = {
	id: "run_t6",
	index: 6,
	startedAt: tracedBase + 300_000,
	finishedAt: tracedBase + 320_000,
	durationMs: 20_000,
	activeMs: 20_000,
	idleMs: 0,
	stopReason: "slept" as const,
	events: [],
	outbound: [],
	remindersCreated: [],
	notesTouched: [],
	journalEntries: 0,
	idleReturns: 0,
	interruptDeliveries: 0,
	nudges: 0,
	turnCount: 200,
	turns: [
		{ index: 199, startedAt: tracedBase + 310_000, durationMs: 1_000, usage: { input: 10, output: 1, cacheRead: 5, cacheWrite: 0, total: 16, cost: 0.0001 }, tools: ["read"] },
		{ index: 200, startedAt: tracedBase + 312_000, durationMs: 1_000, usage: { input: 10, output: 1, cacheRead: 5, cacheWrite: 0, total: 16, cost: 0.0001 }, tools: ["read"] },
	],
	promptChars: 10,
	usage: { input: 5_000, output: 500, cacheRead: 4_000, cacheWrite: 50, total: 9_550, cost: 0.05 },
};
/** A run stopped by an operator whose spend no turn_end accounts for (#168). */
const runStoppedByOperator = {
	id: "run_t7",
	index: 7,
	startedAt: tracedBase + 360_000,
	finishedAt: tracedBase + 370_000,
	durationMs: 10_000,
	activeMs: 10_000,
	idleMs: 0,
	stopReason: "aborted" as const,
	stoppedBy: "stop" as const,
	events: [],
	outbound: [],
	remindersCreated: [],
	notesTouched: [],
	journalEntries: 0,
	idleReturns: 0,
	interruptDeliveries: 0,
	nudges: 0,
	turnCount: 0,
	promptChars: 10,
	usage: { input: 20, output: 2, cacheRead: 0, cacheWrite: 0, total: 22, cost: 0.002 },
	usageUnsettled: true,
};
appendJsonl(path.join(tracedStateDir, "runs", "runs.jsonl"), [
	runTraced,
	runMismatch,
	runLegacy,
	runMalformed,
	runMixed,
	runTruncated,
	runStoppedByOperator,
]);

// ---------------------------------------------------------------------------
// prompt-composition fixtures (#121, slice 3)
// ---------------------------------------------------------------------------

// A profile with a real session transcript whose awake prompt carries a
// summary.md section and a memory-fact section. The exact block sizes below are
// derived from these strings, so the test asserts measured values, not guesses.
const promptRoot = path.join(root, "prompted");
const promptStateDir = path.join(promptRoot, ".alive");
writeJson(path.join(promptRoot, "alive.config.json"), {
	name: "Prompted",
	model: "anthropic/claude-test",
	stateDir: ".alive",
	workspace: ".alive/workspace",
	sandbox: { enabled: false },
});
fs.writeFileSync(path.join(promptRoot, "SOUL.md"), "# Soul\n\nsoul body line.\n", "utf8");
fs.writeFileSync(path.join(promptRoot, "CONTRACT.md"), "# Role: prompted\n\ncontract body line.\n", "utf8");
fs.writeFileSync(path.join(promptRoot, "summary.md"), "# Summary\n\nsummary line one\nsummary line two\n", "utf8");

const promptBase = base + 400_000;
const summarySection = "summary line one\nsummary line two";
const memorySection = "- (project:shared; since 2026-01-01) fact one\n- (agent:main; since 2026-01-02) fact two";
const promptOneText =
	`## AWAKE #1 — first prompt\n\n### Carried over\n\n` +
	`Long-term memory (summary.md — primary, always loaded):\n${summarySection}\n\n` +
	`Relevant fact memories (search the memory tool for more):\n${memorySection}\n\n` +
	`### Budget\n\n- cost today: $0.0000`;
const promptTwoText =
	`## AWAKE #2 — second prompt\n\n### New events (1)\n\nnew event mentions ${OPENAI_KEY}\n\n### Carried over\n\n` +
	`Long-term memory (summary.md — primary, always loaded):\n${summarySection}\n\n` +
	`Relevant fact memories (search the memory tool for more):\n${memorySection}\n\n` +
	`### Budget\n\n- cost today: $0.0100`;
const promptAssistantText = "assistant reply body";
const promptToolResultText = "tool output body";
const promptToolArgs = JSON.stringify({ command: "ls" });

const promptRun = {
	id: "run_p1",
	index: 1,
	startedAt: promptBase,
	finishedAt: promptBase + 20_000,
	durationMs: 20_000,
	activeMs: 20_000,
	idleMs: 0,
	stopReason: "slept" as const,
	events: [
		{ seq: 1, kind: "user_message", thread: "console", title: "compose me" },
		{ seq: 2, kind: "user_message", thread: "console", title: "compose me too" },
	],
	outbound: [],
	remindersCreated: [],
	notesTouched: [],
	journalEntries: 0,
	idleReturns: 0,
	interruptDeliveries: 0,
	nudges: 0,
	turnCount: 1,
	turns: [
		{ index: 1, startedAt: promptBase + 1_000, durationMs: 2_000, usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, total: 110, cost: 0.001 }, tools: ["bash"] },
	],
	// Exactly what the runtime counts: the text of every prompt it sent.
	promptChars: promptOneText.length + promptTwoText.length,
	usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, total: 110, cost: 0.001 },
	sleep: { forced: false, summaryChars: summarySection.length },
};
appendJsonl(path.join(promptStateDir, "runs", "runs.jsonl"), [promptRun]);
appendJsonl(path.join(promptStateDir, "sessions", "prompt-session.jsonl"), [
	{ type: "session", version: 3, id: "prompt-session", timestamp: new Date(promptBase - 1_000).toISOString(), cwd: promptRoot },
	{
		type: "message",
		timestamp: new Date(promptBase + 1_000).toISOString(),
		message: { role: "user", content: promptOneText, timestamp: promptBase + 1_000 },
	},
	{
		type: "message",
		timestamp: new Date(promptBase + 3_000).toISOString(),
		message: {
			role: "assistant",
			content: [
				{ type: "text", text: promptAssistantText },
				{ type: "toolCall", id: "prompt_call_1", name: "bash", arguments: { command: "ls" } },
			],
			timestamp: promptBase + 3_000,
		},
	},
	{
		type: "message",
		timestamp: new Date(promptBase + 4_000).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "prompt_call_1",
			toolName: "bash",
			content: [{ type: "text", text: promptToolResultText }],
			timestamp: promptBase + 4_000,
		},
	},
	{
		type: "message",
		timestamp: new Date(promptBase + 5_000).toISOString(),
		message: { role: "user", content: promptTwoText, timestamp: promptBase + 5_000 },
	},
	{
		type: "message",
		timestamp: new Date(promptBase + 7_000).toISOString(),
		message: { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: promptBase + 7_000 },
	},
]);

// A trend profile: some days come from usage.json, one only from runs.jsonl,
// one has no runs at all, and one is outside the 14-day window.
const trendRoot = path.join(root, "trend");
const trendStateDir = path.join(trendRoot, ".alive");
writeJson(path.join(trendRoot, "alive.config.json"), {
	name: "Trend",
	model: "anthropic/claude-test",
	stateDir: ".alive",
	workspace: ".alive/workspace",
	sandbox: { enabled: false },
});
function trendDay(offset: number): number {
	const date = new Date(now);
	date.setDate(date.getDate() - offset);
	date.setHours(12, 0, 0, 0);
	return date.getTime();
}
function trendRun(id: string, index: number, finishedAt: number, cost: number): unknown {
	return {
		id,
		index,
		startedAt: finishedAt - 5_000,
		finishedAt,
		durationMs: 5_000,
		activeMs: 5_000,
		idleMs: 0,
		stopReason: "stalled",
		events: [],
		outbound: [],
		remindersCreated: [],
		notesTouched: [],
		journalEntries: 0,
		idleReturns: 0,
		interruptDeliveries: 0,
		nudges: 0,
		turns: 1,
		promptChars: 10,
		usage: { input: 10, output: 1, cacheRead: 0, cacheWrite: 0, total: 11, cost },
	};
}
appendJsonl(path.join(trendStateDir, "runs", "runs.jsonl"), [
	trendRun("trend_today_1", 1, trendDay(0), 0.1),
	trendRun("trend_today_2", 2, trendDay(0), 0.1),
	trendRun("trend_today_3", 3, trendDay(0), 0.1),
	trendRun("trend_yesterday_1", 4, trendDay(1), 0.05),
	trendRun("trend_yesterday_2", 5, trendDay(1), 0.05),
	trendRun("trend_five_1", 6, trendDay(5), 0.07),
	trendRun("trend_outside", 7, trendDay(20), 0.99),
]);
writeJson(path.join(trendStateDir, "usage.json"), {
	days: {
		[localDay(trendDay(0))]: { cost: 0.3, runs: 3, turns: 3, input: 300, output: 30 },
		[localDay(trendDay(1))]: { cost: 0.1, runs: 2, turns: 2, input: 200, output: 20 },
	},
});

const memoryDbPath = path.join(stateDir, "memory.sqlite");

// Timeline filtering/pagination fixture: one managed profile with 120 key
// events spread over today, three days ago and forty days ago.
const bulkDir = path.join(stateDir, "agents", "bulk");
const BULK_EVENT_COUNT = 120;

/** Created inside `main()` so the profiles fixture above keeps its two agents. */
function createBulkTimelineFixture(): void {
	writeJson(path.join(bulkDir, "alive.config.json"), {
		name: "Bulk",
		model: "openai/gpt-test",
		stateDir: "state",
		workspace: "workspace",
		sandbox: { enabled: false },
	});
	const events = Array.from({ length: BULK_EVENT_COUNT }, (_, index) => {
		// 40 today, 40 three days ago, 40 forty days ago: today/7d/all differ.
		const daysAgo = index < 40 ? 0 : index < 80 ? 3 : 40;
		const ts = base - daysAgo * 86_400_000 + (index % 40) * 1_000;
		return {
			seq: index + 1,
			id: `bulk_${index + 1}`,
			ts,
			kind: "observability",
			source: "grafana",
			priority: "high",
			title: index === 7 ? `leaked ${TELEGRAM_TOKEN}` : `alert ${index + 1}: deploy wave ${(index % 5) + 1}`,
			text: index === 7 ? "a token slipped into an alert title" : `deploy wave ${(index % 5) + 1} needs attention`,
		};
	});
	appendJsonl(path.join(bulkDir, "state", "inbox", "events.jsonl"), events);
}

/** Decode the few entities the renderer emits inside `href` values. */
function decodeHref(value: string): string {
	return value.replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
}

/** Number of compact timeline rows in a rendered page. */
function feedRows(html: string): number {
	return (html.match(/<li class="feed-item /g) ?? []).length;
}

// Settings fixtures: a managed profile whose SOUL.md path is configured under
// `prompts/` (so a hardcoded "SOUL.md" in the project root would be wrong), and
// one whose soul path escapes its own directory so writes must be refused.
const editorDir = path.join(stateDir, "agents", "editor");
const escapedDir = path.join(stateDir, "agents", "escaped");
const editorSoulFile = path.join(editorDir, "prompts", "SOUL.md");
const editorContractFile = path.join(editorDir, "CONTRACT.md");
const editorSummaryFile = path.join(editorDir, "summary.md");
const escapedSoulFile = path.join(stateDir, "agents", "outside-SOUL.md");

/** Created inside `main()` so the profiles fixture above keeps its two agents. */
function createSettingsFixtures(): void {
	writeJson(path.join(editorDir, "alive.config.json"), {
		name: "Editor",
		model: "openai/gpt-test",
		stateDir: "state",
		workspace: "workspace",
		soulFile: "prompts/SOUL.md",
		sandbox: { enabled: false },
		tools: { bash: true, allowlist: ["read", "write", "edit", "bash", "idle"] },
		workers: { enabled: false, permissions: { worktree: false, pullRequest: false } },
	});
	fs.mkdirSync(path.join(editorDir, "prompts"), { recursive: true });
	fs.writeFileSync(editorSoulFile, "# Editor soul\n\nedit me.\n", "utf8");
	fs.writeFileSync(editorContractFile, `# Role: editor\n\nnever leak ${GITHUB_TOKEN}\n`, "utf8");
	fs.writeFileSync(editorSummaryFile, "# Summary\n\nold summary\n", "utf8");

	writeJson(path.join(escapedDir, "alive.config.json"), {
		name: "Escaped",
		model: "openai/gpt-test",
		stateDir: "state",
		workspace: "workspace",
		soulFile: "../outside-SOUL.md",
		sandbox: { enabled: false },
	});
	fs.writeFileSync(escapedSoulFile, "# Outside soul\n\nmust not be written.\n", "utf8");
	fs.writeFileSync(path.join(escapedDir, "CONTRACT.md"), "# Role: escaped\n", "utf8");
	fs.writeFileSync(path.join(escapedDir, "summary.md"), "# Summary\n", "utf8");
}

function reloadProfile(id: string): DashboardProfile {
	const profiles = loadDashboard(loadRootConfig({ rootDir: root }));
	const profile = findProfile(profiles, id);
	if (!profile) throw new Error(`test profile not found: ${id}`);
	return profile;
}

function readText(file: string): string {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return "";
	}
}

/** Assert that an edit throws the dashboard's typed rejection. */
function expectSettingsError(
	name: string,
	run: () => unknown,
	expect: { status?: number; includes?: string[] } = {},
): void {
	try {
		run();
		check(name, false, "no error was thrown");
		return;
	} catch (error) {
		const status = error instanceof SettingsEditError ? error.status : undefined;
		const message = error instanceof Error ? error.message : String(error);
		const statusOk = expect.status === undefined || status === expect.status;
		const textOk = (expect.includes ?? []).every((part) => message.includes(part));
		check(name, statusOk && textOk, { status, message });
	}
}

async function main(): Promise<void> {
	await createMemoryFacts(memoryDbPath);

	section("profiles");
	const rootConfig = loadRootConfig({ rootDir: root });
	const profiles = loadDashboard(rootConfig);
	check("lists the root profile as main + managed agents", profiles.map((profile) => profile.id).join(",") === "main,writer", profiles.map((profile) => profile.id));
	const main = findProfile(profiles, "main")!;
	const writer = findProfile(profiles, "writer")!;
	check("root profile name/model come from the config", main.name === "Root Alive" && main.config.config.model === "anthropic/claude-test", { name: main.name, model: main.config.config.model });
	check("managed profile resolves its own state dir", writer.stateDir === path.join(writerDir, "state"), writer.stateDir);
	check("unknown agent is not found", findProfile(profiles, "nobody") === undefined);

	section("agents list");
	// The fixture runtime pid is this test process; keep injecting liveness so the
	// summary is about status derivation, not about the test's own argv (#212).
	const mainSummary = readAgentSummary(main, { now, pidAlive: () => true });
	check("summary uses name, model", mainSummary.name === "Root Alive" && mainSummary.model === "anthropic/claude-test", mainSummary);
	check("working runtime -> status working", mainSummary.status === "working", mainSummary.status);
	check("active run is reported as current run", mainSummary.currentRun === "run #3 in progress", mainSummary.currentRun);
	check("spend today comes from usage.json", Math.abs(mainSummary.spendTodayUsd - 0.06) < 1e-9, mainSummary.spendTodayUsd);
	check("runs today comes from usage.json", mainSummary.runsToday === 3, mainSummary.runsToday);
	check("the current context size comes from runtime.json (#170)", mainSummary.contextTokens === 82_000, mainSummary.contextTokens);
	check(
		"cacheRead per turn is derived from the active run, not invented",
		mainSummary.cacheReadPerTurn === 50,
		mainSummary.cacheReadPerTurn,
	);
	check(
		"the status/dashboard metric line reads context 82k · cacheRead/turn 50",
		contextMetricsText({ contextTokens: mainSummary.contextTokens, cacheReadPerTurn: mainSummary.cacheReadPerTurn }) ===
			"context 82k · cacheRead/turn 50",
		contextMetricsText({ contextTokens: mainSummary.contextTokens, cacheReadPerTurn: mainSummary.cacheReadPerTurn }),
	);
	check(
		"compact token formatting covers plain, one-decimal and kilo values",
		formatCompactTokens(940) === "940" && formatCompactTokens(1_500) === "1.5k" && formatCompactTokens(82_000) === "82k" && formatCompactTokens(undefined) === "—",
		[formatCompactTokens(940), formatCompactTokens(1_500), formatCompactTokens(82_000), formatCompactTokens(undefined)],
	);
	check(
		"cacheRead/turn is null without turns (no garbage)",
		cacheReadPerTurn({ cacheRead: 74_000 }, 0) === null && Math.abs((cacheReadPerTurn({ cacheRead: 222_000 }, 3) ?? 0) - 74_000) < 1e-9,
		[cacheReadPerTurn({ cacheRead: 74_000 }, 0), cacheReadPerTurn({ cacheRead: 222_000 }, 3)],
	);
	check(
		"a forced contextReset is exposed on the run view, old records have none",
		toRunView(runB as unknown as RunRecord).contextReset?.reason === "soft" &&
			toRunView(runB as unknown as RunRecord).contextReset?.tokens === 160_000 &&
			toRunView(runA as unknown as RunRecord).contextReset === undefined,
		{ reset: toRunView(runB as unknown as RunRecord).contextReset, legacy: toRunView(runA as unknown as RunRecord).contextReset },
	);
	check(
		"describeRun marks a run that ended in a context reset",
		describeRun(runB as unknown as RunRecord).includes("context reset (soft)"),
		describeRun(runB as unknown as RunRecord),
	);
	const writerSummary = readAgentSummary(writer, { now });
	check("dead runtime -> status sleeping", writerSummary.status === "sleeping", writerSummary.status);
	check("spend falls back to today's run records when usage.json is absent", Math.abs(writerSummary.spendTodayUsd - 0.005) < 1e-9, writerSummary.spendTodayUsd);
	const loopSummary = readAgentSummary(main, {
		now,
		pidAlive: () => true,
		startLoop: { starts: 6, windowSeconds: 600, threshold: 5, warn: true },
	});
	check(
		"a restart loop is appended to the agent card note (#178)",
		loopSummary.statusNote.includes("restart loop: 6 starts/10m"),
		loopSummary.statusNote,
	);
	const quietLoopSummary = readAgentSummary(main, {
		now,
		pidAlive: () => true,
		startLoop: { starts: 2, windowSeconds: 600, threshold: 5, warn: false },
	});
	check(
		"a counter below the threshold adds no restart-loop note",
		!quietLoopSummary.statusNote.includes("restart loop"),
		quietLoopSummary.statusNote,
	);

	section("status derivation");
	const waiting = deriveAgentStatus(
		{ pid: 42, startedAt: base, lastTickAt: base, status: "idle", runIndex: 3, pending: 0, openThreads: 0, sleeps: 0, idling: true, idleSince: now - 5_000 },
		{ now, pidAlive: () => true },
	);
	check("idling runtime -> waiting, with the wait duration", waiting.status === "waiting" && waiting.note.includes("idle since") && waiting.note.includes(formatDuration(5_000)), waiting);
	const paused = deriveAgentStatus(
		{ pid: 42, startedAt: base, lastTickAt: base, status: "paused-budget", runIndex: 3, pending: 0, openThreads: 0, sleeps: 0 },
		{ now, pidAlive: () => true },
	);
	check("budget pause -> waiting", paused.status === "waiting" && paused.note === "paused: budget", paused);
	const sleeping = deriveAgentStatus(null, { now });
	check("missing runtime -> sleeping", sleeping.status === "sleeping", sleeping);
	const dead = deriveAgentStatus(
		{ pid: 42, startedAt: base, lastTickAt: base, status: "stopped", runIndex: 3, pending: 0, openThreads: 0, sleeps: 0 },
		{ now, pidAlive: () => false },
	);
	check("stopped process -> sleeping", dead.status === "sleeping" && dead.note === "runtime stopped", dead);
	// #173: an open run whose runtime stopped ticking is an error, not normal work.
	const stalledRuntime = {
		pid: 42,
		startedAt: base,
		lastTickAt: now - 15 * 60_000,
		status: "working" as const,
		runIndex: 3,
		runId: "run_c",
		pending: 0,
		openThreads: 0,
		sleeps: 0,
	};
	const stalled = deriveAgentStatus(stalledRuntime, { now, pidAlive: () => true, runStallMs: 10 * 60_000 });
	check(
		"an open run without ticks for longer than runStallMs is stalled",
		stalled.stalled === true && stalled.status === "working" && stalled.note.includes("stalled") && stalled.note.includes(formatDuration(15 * 60_000)),
		stalled,
	);
	const ticking = deriveAgentStatus({ ...stalledRuntime, lastTickAt: now - 1_000 }, { now, pidAlive: () => true, runStallMs: 10 * 60_000 });
	check("a ticking open run is not stalled", ticking.stalled === undefined && ticking.status === "working", ticking);
	const stallDisabled = deriveAgentStatus(stalledRuntime, { now, pidAlive: () => true, runStallMs: 0 });
	check("runStallMs = 0 disables the stall marker", stallDisabled.stalled === undefined, stallDisabled);
	const stallNoRun = deriveAgentStatus({ ...stalledRuntime, runId: undefined }, { now, pidAlive: () => true, runStallMs: 10 * 60_000 });
	check("a runtime without an open run is never stalled", stallNoRun.stalled === undefined, stallNoRun);
	const bootError = deriveAgentStatus(
		{ pid: 42, startedAt: base, lastTickAt: base, status: "error", runIndex: 3, pending: 0, openThreads: 0, sleeps: 0, error: "Session file is not a valid pi session" },
		{ now, pidAlive: () => false },
	);
	check(
		"a dead process with status error is dead and explains the failed boot (#173/#175)",
		bootError.status === "dead" &&
			bootError.note.includes("process is not running") &&
			bootError.note.includes("runtime failed to start") &&
			bootError.note.includes("not a valid pi session"),
		bootError,
	);

	// #175: a dead pid without a clean stop is visibly dead, not asleep.
	const deadPid = deriveAgentStatus(
		{ pid: 42, startedAt: base, lastTickAt: base, status: "working", runIndex: 3, pending: 0, openThreads: 0, sleeps: 0 },
		{ now, pidAlive: () => false, heartbeatAgeMs: 90_000, silentMs: 600_000, unitStatus: "inactive" },
	);
	check(
		"dead pid without a clean stop -> dead with the reason",
		deadPid.status === "dead" &&
			deadPid.note.includes("process is not running") &&
			deadPid.note.includes("heartbeat") &&
			deadPid.note.includes("unit inactive"),
		deadPid,
	);
	// A live pid whose heartbeat went silent also reads dead (reused pid case).
	const silent = deriveAgentStatus(
		{ pid: 42, startedAt: base, lastTickAt: now - 1_000, status: "idle", runIndex: 3, pending: 0, openThreads: 0, sleeps: 0, idling: true, idleSince: now - 1_000 },
		{ now, pidAlive: () => true, heartbeatAgeMs: 11 * 60_000, silentMs: 10 * 60_000 },
	);
	check(
		"a live pid with a silent heartbeat -> dead",
		silent.status === "dead" && silent.note.includes(`no heartbeat for ${formatDuration(11 * 60_000)}`),
		silent,
	);
	const silentButStalled = deriveAgentStatus(stalledRuntime, {
		now,
		pidAlive: () => true,
		runStallMs: 10 * 60_000,
		heartbeatAgeMs: 30 * 60_000,
		silentMs: 10 * 60_000,
	});
	check(
		"the stalled branch keeps priority over the dead heartbeat rule",
		silentButStalled.stalled === true && silentButStalled.status === "working" && silentButStalled.note.includes("stalled"),
		silentButStalled,
	);
	const noSigns = deriveAgentStatus(null, { now, heartbeatAgeMs: undefined, silentMs: 10 * 60_000 });
	check(
		"no runtime and no heartbeat -> dead when health.silentMs is enabled",
		noSigns.status === "dead" && noSigns.note.includes("no heartbeat"),
		noSigns,
	);
	const noSignsDisabled = deriveAgentStatus(null, { now, heartbeatAgeMs: undefined, silentMs: 0 });
	check("health.silentMs = 0 disables the no-runtime dead rule", noSignsDisabled.status === "sleeping", noSignsDisabled);
	const freshNoRuntime = deriveAgentStatus(null, { now, heartbeatAgeMs: 1_000, silentMs: 10 * 60_000 });
	check("a fresh heartbeat without runtime stays sleeping", freshNoRuntime.status === "sleeping", freshNoRuntime);
	const deadHtml = renderIndexPage(
		[{ ...mainSummary, status: "dead", statusNote: "process is not running; heartbeat 2m ago" }],
		{ secrets: DEFAULT_SECRETS_CONFIG, env: {}, now },
	);
	check(
		"the dashboard renders the dead status with its red class",
		deadHtml.includes('class="st dead"') && deadHtml.includes("dead") && deadHtml.includes("process is not running"),
		deadHtml.match(/class="st dead"[^<]*/)?.[0],
	);
	const stalledHtml = renderIndexPage(
		[{ ...mainSummary, runStalled: { since: now - 15 * 60_000, ageMs: 15 * 60_000, thresholdMs: 10 * 60_000, runId: "run_c" } }],
		{ secrets: DEFAULT_SECRETS_CONFIG, env: {}, now },
	);
	check(
		"the dashboard shows the stall as a red anomaly",
		stalledHtml.includes("run stalled") && stalledHtml.includes('class="st long"'),
		stalledHtml.match(/run stalled[^<]*/)?.[0],
	);

	// #190: a profile whose runtime never started is sleeping, not dead. The
	// launch leaves traces in state/ (usage.json, runs.jsonl, the runtime log,
	// heartbeat.json); with none of them there is nothing that failed.
	const neverStarted = deriveAgentStatus(null, { now, launchHistory: false, silentMs: 2 * 3_600_000 });
	check(
		"no runtime and no launch history -> sleeping / never started (#190)",
		neverStarted.status === "sleeping" && neverStarted.note === "never started",
		neverStarted,
	);
	const neverStartedEvenSilent = deriveAgentStatus(null, { now, launchHistory: false, silentMs: 0 });
	check(
		"never started is its own state, not the dead rule: health.silentMs = 0 changes nothing (#190)",
		neverStartedEvenSilent.status === "sleeping" && neverStartedEvenSilent.note === "never started",
		neverStartedEvenSilent,
	);
	const launched = deriveAgentStatus(null, { now, launchHistory: true, silentMs: 2 * 3_600_000 });
	check(
		"with launch history the no-runtime dead rule still fires (#190)",
		launched.status === "dead" && launched.note.includes("no runtime state") && launched.note.includes("no heartbeat"),
		launched,
	);
	const unknownHistory = deriveAgentStatus(null, { now, silentMs: 2 * 3_600_000 });
	check("an unknown launch history keeps the 0.29.0 dead rule (#190)", unknownHistory.status === "dead", unknownHistory);
	const unknownHistoryDefault = deriveAgentStatus(null, {});
	check(
		"with no options at all the behavior is unchanged (sleeping / no runtime state)",
		unknownHistoryDefault.status === "sleeping" && unknownHistoryDefault.note === "no runtime state",
		unknownHistoryDefault,
	);

	// #212: a runtime.json pid reused by an unrelated live process must not read
	// as this profile's runtime; the dashboard names the identity mismatch.
	section("stale runtime identity (#212)");
	if (!fs.existsSync("/proc")) {
		process.stdout.write("  skip  no procfs on this platform\n");
	} else {
		const identityRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alive-dashboard-identity-"));
		const identityConfig = path.join(identityRoot, "alive.config.json");
		// A real file, so realpath() resolves it exactly like a live profile's config.
		fs.writeFileSync(identityConfig, "{}\n", "utf8");
		const children: ChildProcess[] = [];
		const identityRuntime = (pid: number) => ({
			pid,
			startedAt: base,
			lastTickAt: base,
			status: "working" as const,
			runIndex: 3,
			pending: 0,
			openThreads: 0,
			sleeps: 0,
		});
		try {
			const foreignMarker = path.join(identityRoot, "foreign.ready");
			const foreign = spawn(
				process.execPath,
				["-e", `require("node:fs").writeFileSync(${JSON.stringify(foreignMarker)}, "ready"); setTimeout(() => {}, 60000);`],
				{ stdio: "ignore" },
			);
			children.push(foreign);
			if (!(await waitForFile(foreignMarker))) throw new Error("foreign stub never became ready");
			const staleStatus = deriveAgentStatus(identityRuntime(foreign.pid!), { now, configPath: identityConfig });
			check(
				"a recycled pid is not working/waiting and the note names the mismatch (#212)",
				staleStatus.status !== "working" && staleStatus.status !== "waiting" && staleStatus.note.includes("cmdline-mismatch"),
				staleStatus,
			);
			const staleHealth = deriveAgentHealth(identityRuntime(foreign.pid!), { now, configPath: identityConfig });
			check(
				"health: a recycled pid is dead with the identity reason (#212)",
				staleHealth.state === "dead" &&
					typeof staleHealth.reason === "string" &&
					staleHealth.reason.includes("cmdline-mismatch"),
				staleHealth,
			);

			// Our own runtime: the same entry script with this profile's --config
			// still counts as alive, so the identity check cannot flip a live runtime.
			const runtimeMarker = path.join(identityRoot, "runtime.ready");
			const runtimeScript = path.join(identityRoot, "index.js");
			fs.writeFileSync(
				runtimeScript,
				`require("node:fs").writeFileSync(${JSON.stringify(runtimeMarker)}, "ready");\nsetTimeout(() => {}, 60000);\n`,
				"utf8",
			);
			const own = spawn(process.execPath, [runtimeScript, "run", "--foreground", "--config", identityConfig], {
				cwd: identityRoot,
				stdio: "ignore",
			});
			children.push(own);
			if (!(await waitForFile(runtimeMarker))) throw new Error("runtime stub never became ready");
			const ownStatus = deriveAgentStatus(identityRuntime(own.pid!), { now, configPath: identityConfig });
			const ownHealth = deriveAgentHealth(identityRuntime(own.pid!), { now, configPath: identityConfig });
			check(
				"our runtime stays working with a matching config path (#212)",
				ownStatus.status === "working" && ownStatus.note === "run #3" && !ownStatus.note.includes("not this profile's runtime"),
				ownStatus,
			);
			check("health: our runtime stays running (#212)", ownHealth.state === "running" && ownHealth.reason === undefined, ownHealth);
		} finally {
			// The stubs sleep for a minute: the test must never wait for them.
			for (const child of children) {
				try {
					process.kill(child.pid!, "SIGKILL");
				} catch {
					// already gone
				}
			}
			await sleep(25);
			fs.rmSync(identityRoot, { recursive: true, force: true });
		}
	}

	const neverStartedHealth = deriveAgentHealth(null, { now, launchHistory: false, silentMs: 2 * 3_600_000 });
	check(
		"health: never started is stopped + neverStarted, without a dead reason (#190)",
		neverStartedHealth.state === "stopped" &&
			neverStartedHealth.neverStarted === true &&
			neverStartedHealth.reason === undefined &&
			neverStartedHealth.silentMs === 2 * 3_600_000,
		neverStartedHealth,
	);
	const launchedHealth = deriveAgentHealth(null, { now, launchHistory: true, silentMs: 2 * 3_600_000 });
	check(
		"health: with launch history no runtime is still dead with a reason (#190)",
		launchedHealth.state === "dead" && typeof launchedHealth.reason === "string" && launchedHealth.neverStarted === undefined,
		launchedHealth,
	);
	const stoppedHealth = deriveAgentHealth(null, { now, silentMs: 0 });
	check(
		"health: an unknown launch history stays stopped and carries no neverStarted (#190)",
		stoppedHealth.state === "stopped" && stoppedHealth.neverStarted === undefined && stoppedHealth.reason === undefined,
		stoppedHealth,
	);
	const loopHealth = deriveAgentHealth(null, {
		now,
		silentMs: 0,
		startLoop: { starts: 6, windowSeconds: 600, threshold: 5, warn: true },
	});
	check(
		"health: the restart-loop counter is exposed when recorded (#178)",
		loopHealth.startLoop?.starts === 6 && loopHealth.startLoop.warn === true && loopHealth.startLoop.threshold === 5,
		loopHealth,
	);

	// The dashboard answers "did this profile ever start?" from the state dir
	// itself, so the index/agent pages get the sleeping state without extra wiring.
	const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alive-never-started-"));
	fs.writeFileSync(
		path.join(freshRoot, "alive.config.json"),
		JSON.stringify({ name: "Fresh", health: { silentMs: 2 * 3_600_000 } }),
		"utf8",
	);
	const freshProfile = loadDashboard(loadRootConfig({ rootDir: freshRoot }))[0]!;
	const freshSummary = readAgentSummary(freshProfile, { now });
	check(
		"dashboard summary: a profile with no launch traces is sleeping / never started (#190)",
		freshSummary.status === "sleeping" && freshSummary.statusNote === "never started",
		{ status: freshSummary.status, note: freshSummary.statusNote },
	);
	const freshHtml = renderIndexPage([freshSummary], { secrets: DEFAULT_SECRETS_CONFIG, env: {}, now });
	check(
		"dashboard renders never started as a grey sleeping badge, not red",
		freshHtml.includes('class="st sleeping"') && freshHtml.includes("never started") && !freshHtml.includes('class="st dead"'),
		freshHtml.match(/class="st [^"]*"[^<]*/)?.[0],
	);
	writeJson(path.join(freshProfile.stateDir, "usage.json"), { days: {} });
	const startedSummary = readAgentSummary(freshProfile, { now });
	check(
		"dashboard summary: one launch trace brings the dead rule back (#190)",
		startedSummary.status === "dead" && startedSummary.statusNote.includes("no runtime state"),
		{ status: startedSummary.status, note: startedSummary.statusNote },
	);
	fs.rmSync(freshRoot, { recursive: true, force: true });

	section("launch history (#190)");
	const launchRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alive-launch-history-"));
	const launchCase = (name: string, build?: (dir: string) => void): string => {
		const dir = path.join(launchRoot, name);
		fs.mkdirSync(dir, { recursive: true });
		build?.(dir);
		return dir;
	};
	check("an empty state dir has no launch history", hasLaunchHistory(launchCase("empty")) === false);
	check("a missing state dir has no launch history", hasLaunchHistory(path.join(launchRoot, "missing")) === false);
	check(
		"usage.json counts as a launch trace",
		hasLaunchHistory(launchCase("usage", (dir) => writeJson(path.join(dir, "usage.json"), {}))) === true,
	);
	check(
		"runs/runs.jsonl with one record counts as a launch trace",
		hasLaunchHistory(launchCase("runs", (dir) => appendJsonl(path.join(dir, "runs", "runs.jsonl"), [{ id: "run_1" }]))) === true,
	);
	check(
		"logs/alive.jsonl counts as a launch trace",
		hasLaunchHistory(launchCase("logs", (dir) => appendJsonl(path.join(dir, "logs", "alive.jsonl"), [{ level: "info" }]))) === true,
	);
	check(
		"heartbeat.json counts as a launch trace",
		hasLaunchHistory(launchCase("heartbeat", (dir) => writeJson(path.join(dir, "heartbeat.json"), {}))) === true,
	);
	check(
		"an empty (0 byte) file is not a launch trace",
		hasLaunchHistory(launchCase("blank", (dir) => {
			fs.mkdirSync(path.join(dir, "runs"), { recursive: true });
			fs.writeFileSync(path.join(dir, "usage.json"), "", "utf8");
			fs.writeFileSync(path.join(dir, "runs", "runs.jsonl"), "", "utf8");
		})) === false,
	);
	check(
		"a directory in place of the file is not a launch trace",
		hasLaunchHistory(launchCase("dir", (dir) => fs.mkdirSync(path.join(dir, "heartbeat.json")))) === false,
	);
	fs.rmSync(launchRoot, { recursive: true, force: true });

	section("timeline");
	const detail = loadAgentDetail(main, { now });
	const runItems = detail.timeline.filter((item) => item.kind === "run");
	const sleepItems = detail.timeline.filter((item) => item.kind === "sleep");
	const reminderItems = detail.timeline.filter((item) => item.kind === "reminder");
	const eventItems = detail.timeline.filter((item) => item.kind === "event");
	check("every run appears in the timeline", runItems.length === 3, runItems.length);
	check("newest item first", detail.timeline[0]?.ref === "run_c", detail.timeline[0]);
	check(
		"timeline is sorted newest first",
		detail.timeline.every((item, index) => index === 0 || detail.timeline[index - 1]!.at >= item.at),
		detail.timeline.map((item) => item.at),
	);
	check("sleep is shown with a context-reset note", sleepItems.length === 1 && sleepItems[0]!.detail!.includes("transcript was wiped") && sleepItems[0]!.title.includes("context reset"), sleepItems[0]);
	check("reminder schedule/fire/cancel items are present", reminderItems.length === 5, reminderItems.map((item) => item.title));
	check("high-priority and worker inbox events are key events", eventItems.length === 2, eventItems.map((item) => item.title));
	check("normal user messages are not duplicated as key events", !eventItems.some((item) => item.title.includes("hello")), eventItems.map((item) => item.title));
	check("reminder inbox events are represented by the reminder store", !eventItems.some((item) => item.title.includes("reminder fired")), eventItems.map((item) => item.title));
	check("run timeline item links to the run page", runItems[0]!.href === "/run/main/run_c", runItems[0]!.href);
	check("run timeline item carries the trigger", runItems[0]!.title.startsWith("trigger: reminder"), runItems[0]);

	// ------------------------------------------------------------------
	// timeline filters / pagination
	// ------------------------------------------------------------------
	createBulkTimelineFixture();
	const bulk = reloadProfile("bulk");
	const timelineView = (profile: DashboardProfile, raw: string) =>
		loadAgentDetail(profile, { now, timelineQuery: parseTimelineQuery(new URLSearchParams(raw)) });
	const filterContext = { secrets: DEFAULT_SECRETS_CONFIG, env: {}, now };

	section("timeline filters");
	const kindRuns = timelineView(main, "kind=run");
	check(
		"kind=run keeps only run items",
		kindRuns.timelinePage.total === 3 && kindRuns.timeline.every((item) => item.kind === "run"),
		kindRuns.timeline.map((item) => item.kind),
	);
	const kindMulti = timelineView(main, "kind=run&kind=sleep");
	check(
		"repeated kind params are a multi-select",
		kindMulti.timelinePage.total === 4 && kindMulti.timeline.every((item) => item.kind === "run" || item.kind === "sleep"),
		kindMulti.timeline.map((item) => item.kind),
	);
	check(
		"kind=event selects key events",
		timelineView(main, "kind=event").timelinePage.total === 2,
		parseTimelineQuery(new URLSearchParams("kind=event")),
	);
	check(
		"unknown kind values are ignored",
		parseTimelineQuery(new URLSearchParams("kind=bogus")).kinds.length === 0,
		parseTimelineQuery(new URLSearchParams("kind=bogus")),
	);
	check("period=today keeps today's events", timelineView(bulk, "period=today").timelinePage.total === 40);
	check("period=7d keeps the rolling week", timelineView(bulk, "period=7d").timelinePage.total === 80);
	check("period=all keeps every event", timelineView(bulk, "period=all").timelinePage.total === BULK_EVENT_COUNT);
	check("period defaults to all", parseTimelineQuery(new URLSearchParams("")).period === "all");
	const titleSearch = timelineView(bulk, "q=DEPLOY WAVE 2");
	check(
		"q searches event titles case-insensitively",
		titleSearch.timelinePage.total === 24 && titleSearch.timeline.every((item) => item.title.includes("deploy wave 2")),
		{ total: titleSearch.timelinePage.total, first: titleSearch.timeline[0]?.title },
	);
	const textSearch = timelineView(bulk, "q=token slipped");
	check(
		"q searches the event text, not only the shortened title",
		textSearch.timelinePage.total === 1 && textSearch.timeline[0]?.ref === "bulk_8",
		textSearch.timeline.map((item) => item.ref),
	);
	const triggerSearch = timelineView(main, "q=check deploy");
	check(
		"q matches a run's trigger",
		triggerSearch.timeline.some((item) => item.kind === "run" && item.ref === "run_c"),
		triggerSearch.timeline.map((item) => `${item.kind}:${item.ref}`),
	);
	const detailSearch = timelineView(main, "q=the deploy failed");
	check(
		"q matches the event text of a key event",
		detailSearch.timeline.some((item) => item.kind === "event" && item.ref === "evt_2"),
		detailSearch.timeline.map((item) => `${item.kind}:${item.ref}`),
	);
	check(
		"filters combine (kind + period + q)",
		timelineView(main, "kind=run&kind=reminder&period=today&q=deploy").timelinePage.total === 3,
		timelineView(main, "kind=run&kind=reminder&period=today&q=deploy").timeline.map((item) => item.title),
	);

	section("timeline pagination");
	const pageOne = timelineView(bulk, "");
	check("the default page is 1", pageOne.timelinePage.page === 1);
	check(
		"one page renders 50 items",
		pageOne.timeline.length === TIMELINE_PAGE_SIZE && pageOne.timelinePage.shown === TIMELINE_PAGE_SIZE,
		{ rows: pageOne.timeline.length, shown: pageOne.timelinePage.shown },
	);
	check("the page reports the filtered total", pageOne.timelinePage.total === BULK_EVENT_COUNT, pageOne.timelinePage.total);
	check(
		"pagination offers the next page",
		pageOne.timelinePage.hasMore === true && pageOne.timelinePage.nextPage === 2,
		pageOne.timelinePage,
	);
	const pageTwo = timelineView(bulk, "page=2");
	check(
		"page 2 returns the next 50 items",
		pageTwo.timeline.length === TIMELINE_PAGE_SIZE && pageTwo.timelinePage.offset === TIMELINE_PAGE_SIZE,
		{ rows: pageTwo.timeline.length, offset: pageTwo.timelinePage.offset },
	);
	check(
		"pages do not overlap",
		!pageTwo.timeline.some((item) => pageOne.timeline.some((first) => first.ref === item.ref)),
		pageTwo.timeline[0]?.ref,
	);
	const pageThree = timelineView(bulk, "page=3");
	check(
		"the last page holds the remainder and has no next page",
		pageThree.timeline.length === 20 && pageThree.timelinePage.hasMore === false,
		{ rows: pageThree.timeline.length, hasMore: pageThree.timelinePage.hasMore },
	);
	check("a page beyond the end clamps to the last page", timelineView(bulk, "page=99").timelinePage.page === 3);
	check(
		"invalid page values fall back to page 1",
		parseTimelineQuery(new URLSearchParams("page=0")).page === 1 &&
			parseTimelineQuery(new URLSearchParams("page=abc")).page === 1,
		parseTimelineQuery(new URLSearchParams("page=abc")),
	);
	check(
		"filtered totals paginate independently of the raw feed",
		timelineView(bulk, "period=7d&page=2").timelinePage.total === 80 &&
			timelineView(bulk, "period=7d&page=2").timeline.length === 30,
		timelineView(bulk, "period=7d&page=2").timelinePage,
	);
	const pageQuery = parseTimelineQuery(new URLSearchParams("kind=event&kind=run&period=7d&q=deploy&page=2"));
	check(
		"the filter query round-trips through its canonical URL",
		timelineQueryString(pageQuery) === "?kind=run&kind=event&period=7d&q=deploy&page=2",
		timelineQueryString(pageQuery),
	);
	check(
		"the default query has no query string and no active filters",
		timelineQueryString(parseTimelineQuery(new URLSearchParams())) === "" &&
			!hasTimelineFilters(parseTimelineQuery(new URLSearchParams())),
	);
	check(
		"filterTimeline and paginateTimeline are usable without loadAgentDetail",
		paginateTimeline(filterTimeline(buildTimeline(bulk), parseTimelineQuery(new URLSearchParams("kind=event")), { now }), parseTimelineQuery(new URLSearchParams("kind=event"))).total === BULK_EVENT_COUNT,
	);

	section("timeline page markup");
	const mainTimelineHtml = renderAgentPage(detail, filterContext);
	const bulkPageOneHtml = renderAgentPage(pageOne, filterContext);
	check(
		"the filter panel is sticky and carries the reset link",
		bulkPageOneHtml.includes("position: sticky") && /<a class="reset" href="\/agent\/bulk">сбросить<\/a>/.test(bulkPageOneHtml),
	);
	check(
		"the counter is always visible",
		bulkPageOneHtml.includes("показано 50 из 120"),
		/показано[^<]*/.exec(bulkPageOneHtml)?.[0],
	);
	check("the filter form is a plain GET form to the agent page", bulkPageOneHtml.includes('method="get"') && bulkPageOneHtml.includes('action="/agent/bulk"'));
	check(
		"only 50 rows render for the 120-event fixture",
		(bulkPageOneHtml.match(/<li class="feed-item /g) ?? []).length === TIMELINE_PAGE_SIZE,
		(bulkPageOneHtml.match(/<li class="feed-item /g) ?? []).length,
	);
	check("the page does not render the whole fixture", !bulkPageOneHtml.includes("alert 120") && !bulkPageOneHtml.includes("alert 119"));
	check(
		"the show-more link points at the next page",
		bulkPageOneHtml.includes("показать ещё") && decodeHref(/<a href="([^"]+)">показать ещё<\/a>/.exec(bulkPageOneHtml)?.[1] ?? "") === "/agent/bulk?page=2",
		/<a href="([^"]+)">показать ещё<\/a>/.exec(bulkPageOneHtml)?.[1],
	);
	check(
		"each row is one compact line followed by a details block",
		/class="feed-row"><time[^>]*>[^<]+<\/time><span class="badge">[^<]+<\/span><span class="feed-summary">[^<]+<\/span>/.test(mainTimelineHtml) &&
			(mainTimelineHtml.match(/<details class="feed-full">/g) ?? []).length === detail.timeline.length,
		(mainTimelineHtml.match(/<details class="feed-full">/g) ?? []).length,
	);
	check(
		"runs show cost and tokens on their row",
		/<span class="feed-meta mono">\$0\.0300 · 94 tok<\/span>/.test(mainTimelineHtml),
		/<span class="feed-meta mono">[^<]+<\/span>/.exec(mainTimelineHtml)?.[0],
	);
	check(
		"the full per-run table stays behind the details block",
		/<details class="feed-full"><summary>подробности<\/summary><p class="feed-detail">[^<]*<\/p><table class="mini">/.test(mainTimelineHtml),
	);
	const filteredPage = timelineView(bulk, "kind=event&period=7d&q=deploy&page=1");
	const filteredHtml = renderAgentPage(filteredPage, filterContext);
	const showMoreHref = decodeHref(/<a href="([^"]+)">показать ещё<\/a>/.exec(filteredHtml)?.[1] ?? "");
	check(
		"the show-more link keeps the current filters",
		showMoreHref.startsWith("/agent/bulk?") &&
			showMoreHref.includes("kind=event") &&
			showMoreHref.includes("period=7d") &&
			showMoreHref.includes("q=deploy") &&
			showMoreHref.includes("page=2"),
		showMoreHref,
	);
	check(
		"the panel shows the active filters",
		filteredHtml.includes("тип: key event") && filteredHtml.includes("период: 7d") && filteredHtml.includes("поиск: «deploy»"),
		/активные фильтры:[^<]*/.exec(filteredHtml)?.[0],
	);
	check(
		"the reset link drops every filter and returns to the defaults",
		/<a class="reset" href="\/agent\/bulk">сбросить<\/a>/.test(filteredHtml) &&
			timelineView(bulk, "").timelinePage.total === BULK_EVENT_COUNT,
	);
	const secretPage = timelineView(bulk, "q=leaked");
	const secretHtml = renderAgentPage(secretPage, filterContext);
	check(
		"a secret in an event title stays masked on a filtered page",
		secretPage.timelinePage.total === 1 && !secretHtml.includes(TELEGRAM_TOKEN) && /\[telegram-bot#\d+\]/.test(secretHtml),
		{ total: secretPage.timelinePage.total, masked: /\[telegram-bot#\d+\]/.test(secretHtml) },
	);
	const emptyFilteredHtml = renderAgentPage(timelineView(bulk, "q=no-such-event-xyz"), filterContext);
	check(
		"a filtered miss renders an empty state and the zero counter",
		emptyFilteredHtml.includes("по фильтрам ничего не найдено") && emptyFilteredHtml.includes("показано 0 из 0"),
		/показано[^<]*/.exec(emptyFilteredHtml)?.[0],
	);

	section("run totals");
	// runA..runC are the legacy shape written by older runtimes (numeric `turns`).
	const allRuns: RunView[] = [
		toRunView(runA as unknown as RunRecord),
		toRunView(runB as unknown as RunRecord),
		toRunView(runC as unknown as RunRecord),
	];
	const totals = sumRuns(allRuns);
	check("input tokens summed", totals.input === 60, totals.input);
	check("output tokens summed", totals.output === 12, totals.output);
	check("cacheRead/cacheWrite summed", totals.cacheRead === 120 && totals.cacheWrite === 18, { cacheRead: totals.cacheRead, cacheWrite: totals.cacheWrite });
	check("cost summed", Math.abs(totals.cost - 0.06) < 1e-9, totals.cost);
	check("duration/active/idle summed", totals.durationMs === 32_000 && totals.activeMs === 20_000 && totals.idleMs === 12_000, totals);
	check(
		"outcomes map to sleep/idle/interrupted/error",
		runOutcome("slept").key === "sleep" &&
			runOutcome("stalled").key === "idle" &&
			runOutcome("interrupted").key === "interrupted" &&
			runOutcome("interrupted").key !== "error" &&
			runOutcome("error").key === "error",
	);

	section("prompt extraction");
	const runDetail = loadRunDetail(main, "run_c")!;
	check("run is found by id", runDetail.run.id === "run_c");
	check("system prompt is rebuilt with SOUL.md", runDetail.systemPrompt.text.includes("You are the root test agent."), runDetail.systemPrompt.text.slice(0, 80));
	check("system prompt includes CONTRACT.md", runDetail.systemPrompt.text.includes("Only test things."));
	check("system prompt says it is reconstructed", runDetail.systemPrompt.notes.some((note) => note.includes("reconstructed")), runDetail.systemPrompt.notes);
	check("the run's own prompt is extracted", runDetail.promptTurns.length === 1 && runDetail.promptTurns[0]!.text.includes("AWAKE #3"), runDetail.promptTurns.map((turn) => turn.text));
	check("another run's prompt is not mixed in", !runDetail.promptTurns.some((turn) => turn.text.includes("AWAKE #2")));
	check("prompt availability is reported", runDetail.promptAvailable === true);
	check("nudge prompt of the first run is retained inside that run", (loadRunDetail(main, "run_a")!.promptTurns.length ?? 0) === 2, loadRunDetail(main, "run_a")!.promptTurns.length);
	check("sleeping run has its own prompt only", (loadRunDetail(main, "run_b")!.promptTurns[0]?.text ?? "").includes("AWAKE #2"));
	const runCTurns = readSessionTurns(stateDir);
	check("only session messages inside the run window are used", turnsForRun(runCTurns, loadRunDetail(main, "run_c")!.run).length === 4, turnsForRun(runCTurns, loadRunDetail(main, "run_c")!.run).length);

	section("run detail: tools and errors");
	check("tool call gets a duration and short result", runDetail.toolCalls.length === 1 && runDetail.toolCalls[0]!.name === "grep" && runDetail.toolCalls[0]!.durationMs === 1_500 && runDetail.toolCalls[0]!.isError === true, runDetail.toolCalls);
	check("tool result text is present", runDetail.toolCalls[0]!.result.includes("no such file"), runDetail.toolCalls[0]!.result);
	check("model and tool errors are listed", runDetail.errors.some((error) => error.includes("provider timed out")) && runDetail.errors.some((error) => error.includes("grep")), runDetail.errors);
	const providerRun = loadRunDetail(main, "run_a")!;
	const providerLine = providerRun.errors.find((error) => error.startsWith("provider error:"));
	check("a provider error becomes one line in errors (#176)", providerLine !== undefined, providerRun.errors);
	check(
		"the provider error line carries status, request id, model and request composition",
		providerLine?.includes("status 400") === true &&
			providerLine.includes("request id req_provider_176") &&
			providerLine.includes("model atlas") &&
			providerLine.includes("12 messages / 18 image blocks (1.1 MB)") &&
			providerLine.includes("blocks text 2 / tool_use 1 / tool_result 0"),
		providerLine,
	);
	check(
		"the provider error line carries the bounded body and the retry flag",
		providerLine?.includes("body: this feature is not yet supported by atlas") === true &&
			providerLine.includes("retried without attachments") &&
			providerLine.length < 600,
		providerLine,
	);
	check("the provider error line has no image/base64 data", providerLine?.includes("data:image") !== true && providerLine?.includes("iVBOR") !== true, providerLine);
	check(
		"a run without providerError keeps its previous error list",
		loadRunDetail(main, "run_c")!.run.providerError === undefined &&
			loadRunDetail(main, "run_c")!.errors.every((error) => !error.startsWith("provider error:")),
		loadRunDetail(main, "run_c")!.errors,
	);
	const brokenRun = loadRunDetail(main, "run_b")!;
	check("a malformed providerError is ignored on read", brokenRun.run.providerError === undefined && brokenRun.errors.every((error) => !error.startsWith("provider error:")), brokenRun.run);
	let brokenViewOk = false;
	try {
		brokenViewOk = loadAgentDetail(main, { now }).runs.some((run) => run.id === "run_b" && run.providerError === undefined);
	} catch {
		brokenViewOk = false;
	}
	check("a malformed providerError does not break the agent/status view", brokenViewOk);
	check("missing run returns undefined", loadRunDetail(main, "run_missing") === undefined);
	check("run A tool duration is measured too", loadRunDetail(main, "run_a")!.toolCalls[0]!.durationMs === 2_000, loadRunDetail(main, "run_a")!.toolCalls);

	section("masking");
	const renderContext = { secrets: DEFAULT_SECRETS_CONFIG, env: {}, now, actionCsrfToken: "abort-csrf-token" };
	const indexHtml = renderIndexPage([mainSummary, writerSummary], renderContext);
	const agentHtml = renderAgentPage(detail, renderContext);
	const runHtml = renderRunPage(runDetail, renderContext);
	const providerRunHtml = renderRunPage(providerRun, renderContext);
	check(
		"the provider error line renders on the run page",
		providerRunHtml.includes("provider error:") &&
			providerRunHtml.includes("request id req_provider_176") &&
			providerRunHtml.includes("12 messages / 18 image blocks"),
		providerRunHtml.match(/provider error:[^<]*/)?.[0],
	);
	check(
		"the dashboard renders the context/cacheRead metric line (#170)",
		indexHtml.includes("context 82k · cacheRead/turn 50") && agentHtml.includes("context 82k · cacheRead/turn 50"),
		indexHtml.match(/context[^<]*/)?.[0],
	);
	const resetRunHtml = renderRunPage(loadRunDetail(main, "run_b")!, renderContext);
	check(
		"a run with a forced contextReset is marked on its page",
		resetRunHtml.includes("context reset</th>") && resetRunHtml.includes("soft at 160,000 tokens (limit 150,000)"),
		resetRunHtml.match(/context reset<\/th>[^<]*/)?.[0],
	);
	check("agents page never renders the agent token", !indexHtml.includes(GITHUB_TOKEN));
	check("agent page masks the fake token in an event/trigger title", !agentHtml.includes(GITHUB_TOKEN) && /\[github#\d+\]/.test(agentHtml), { hasMask: /\[github#\d+\]/.test(agentHtml), hasToken: agentHtml.includes(GITHUB_TOKEN) });
	check("run page masks the token in the model error", !runHtml.includes(TELEGRAM_TOKEN), runHtml.includes(TELEGRAM_TOKEN));
	check("run page masks the token in the prompt text", !runHtml.includes(OPENAI_KEY) && /\[openai#\d+\]/.test(runHtml), { hasMask: /\[openai#\d+\]/.test(runHtml), hasToken: runHtml.includes(OPENAI_KEY) });
	check("run page masks the token in the reconstructed system prompt", !runHtml.includes(GITHUB_TOKEN), runHtml.includes(GITHUB_TOKEN));
	check("masking keeps the prompt readable around the placeholder", runHtml.includes("AWAKE #3") && runHtml.includes("You are the root test agent."));
	check("run page states when the exact system prompt is unavailable", runHtml.includes("not persisted") && runHtml.includes("reconstructed"));

	section("operator abort-tool button and long-tool marker (#164)");
	check(
		"the agent page shows the running tool and its age",
		detail.activeTool?.name === "bash" && agentHtml.includes("current tool") && agentHtml.includes("bash") && agentHtml.includes("11m"),
		{ active: detail.activeTool, html: agentHtml.match(/current tool[\s\S]{0,300}/)?.[0] },
	);
	check("a tool past the threshold is marked visibly as long", detail.activeTool?.long === true && agentHtml.includes("tool long"), detail.activeTool);
	check(
		"the agent page has a CSRF-protected POST button to abort the tool",
		agentHtml.includes('action="/agent/main/abort-tool"') && agentHtml.includes('name="csrf" value="abort-csrf-token"') && agentHtml.includes("abort current tool"),
	);
	const liveRun = loadRunDetail(main, "run_c")!;
	const liveRunHtml = renderRunPage(liveRun, renderContext);
	check("the live run page carries the same tool marker and button", liveRun.liveTool?.name === "bash" && liveRunHtml.includes("tool long") && liveRunHtml.includes('action="/agent/main/abort-tool"') && liveRunHtml.includes('name="run" value="run_c"'));
	check("a historical run page does not claim the live tool", loadRunDetail(main, "run_a")!.liveTool === undefined && !renderRunPage(loadRunDetail(main, "run_a")!, renderContext).includes("tool long"));

	section("per-turn steps (#121)");
	const tracedProfile = findProfile(loadDashboard(loadRootConfig({ rootDir: tracedRoot })), "main")!;
	const traced = loadRunDetail(tracedProfile, "run_t1")!;
	check(
		"per-turn traces are read from the run record",
		traced.steps.recorded && traced.run.steps?.length === 3,
		traced.run.steps,
	);
	check("the turn count still comes from the record", traced.run.turns === 3, traced.run.turns);
	check("the step sum matches the aggregate", !traced.steps.mismatch && !traced.steps.partial, traced.steps);
	check(
		"sum of steps equals the stored usage",
		traced.steps.sum.input === 350 &&
			traced.steps.sum.output === 35 &&
			traced.steps.sum.cacheRead === 300 &&
			traced.steps.sum.cacheWrite === 6 &&
			Math.abs(traced.steps.sum.cost - 0.0042) < 1e-9,
		traced.steps.sum,
	);
	check(
		"top-3 steps are ordered by step cost",
		traced.steps.top.map((step) => step.index).join(",") === "2,1,3",
		traced.steps.top.map((step) => step.index),
	);
	check(
		"cache hit rate is cacheRead / (input + cacheRead)",
		traced.steps.cacheHitRate !== null && Math.abs(traced.steps.cacheHitRate - 300 / 650) < 1e-9,
		traced.steps.cacheHitRate,
	);
	const tracedHtml = renderRunPage(traced, renderContext);
	check(
		"the page renders a steps table with the right columns",
		tracedHtml.includes("steps (per-turn usage)") &&
			tracedHtml.includes("step cost") &&
			tracedHtml.includes("cacheRead") &&
			tracedHtml.includes("duration"),
		tracedHtml.includes("steps (per-turn usage)"),
	);
	check(
		"every step shows its tools",
		tracedHtml.includes("bash, edit") && tracedHtml.includes(">read<") && tracedHtml.includes("most expensive steps"),
		tracedHtml.includes("bash, edit"),
	);
	check(
		"the footer shows the step sum, the aggregate and a match",
		tracedHtml.includes("sum of steps") &&
			tracedHtml.includes("run aggregate (runs.jsonl)") &&
			tracedHtml.includes("match — the sum of the stored steps equals the run aggregate"),
		tracedHtml.match(/check[^<]*/)?.[0],
	);
	check("the page shows the run cache hit rate", tracedHtml.includes("cache hit rate 46.2%"), tracedHtml.match(/cache hit rate[^<]*/)?.[0]);
	const topSection = tracedHtml.split("most expensive steps")[1]?.split("<h2>trigger</h2>")[0] ?? "";
	check(
		"the top-3 table lists the priciest turns in order",
		topSection.includes("#2") &&
			topSection.indexOf("#2") < topSection.indexOf("#1") &&
			topSection.indexOf("#1") < topSection.indexOf("#3"),
		topSection.slice(0, 240),
	);

	const mismatched = loadRunDetail(tracedProfile, "run_t2")!;
	check("a deliberate mismatch is flagged", mismatched.steps.mismatch && !mismatched.steps.partial, mismatched.steps);
	const mismatchHtml = renderRunPage(mismatched, renderContext);
	check(
		"the page shows the mismatch instead of hiding it",
		mismatchHtml.includes("MISMATCH") && mismatchHtml.includes("input +2") && mismatchHtml.includes("total +2"),
		mismatchHtml.match(/MISMATCH[^<]*/)?.[0],
	);

	const legacy = loadRunDetail(tracedProfile, "run_t3")!;
	check(
		"old records have no per-turn trace but keep their turn count",
		legacy.run.steps === undefined && !legacy.steps.recorded && legacy.run.turns === 2,
		{ steps: legacy.run.steps, turns: legacy.run.turns },
	);
	check(
		"old records still report the aggregate cache hit rate",
		legacy.steps.cacheHitRate !== null && Math.abs(legacy.steps.cacheHitRate - 20 / 60) < 1e-9,
		legacy.steps.cacheHitRate,
	);
	const legacyHtml = renderRunPage(legacy, renderContext);
	check(
		"old runs say per-turn usage was not recorded",
		legacyHtml.includes("per-turn usage was not recorded") &&
			legacyHtml.includes("not comparable — per-turn usage was not recorded"),
		legacyHtml.match(/per-turn usage[^<]*/)?.[0],
	);
	check(
		"old runs show one dash row per known turn",
		(legacyHtml.match(/<td class="mono">[12]<\/td>\n<td class="mono">—<\/td>/g) ?? []).length === 2,
		legacyHtml.match(/<td class="mono">[12]<\/td>/g),
	);
	check(
		"old runs show — for the step sum instead of an invented 0",
		legacyHtml.includes('<th colspan="2">sum of steps</th><td class="num">—</td>'),
		legacyHtml.includes("sum of steps"),
	);
	const legacyTop = legacyHtml.split("most expensive steps")[1] ?? "";
	check(
		"old runs have no invented per-step costs",
		legacy.steps.top.length === 0 &&
			legacyTop.includes("No per-step cost: per-turn usage was not recorded for this run."),
		legacyTop.slice(0, 120),
	);

	const malformed = loadRunDetail(tracedProfile, "run_t4")!;
	check(
		"a malformed turns field is ignored, not fatal",
		malformed.run.steps === undefined && !malformed.steps.recorded && malformed.run.turns === 1,
		{ steps: malformed.run.steps, turns: malformed.run.turns },
	);
	const malformedHtml = renderRunPage(malformed, renderContext);
	check(
		"a malformed turns field still renders a complete page",
		malformedHtml.includes("steps (per-turn usage)") && malformedHtml.includes("per-turn usage was not recorded"),
		malformedHtml.slice(0, 80),
	);
	const mixed = loadRunDetail(tracedProfile, "run_t5")!;
	check(
		"garbage entries inside turns are skipped",
		mixed.run.steps?.length === 1 && mixed.run.steps[0]!.index === 1 && mixed.steps.recorded,
		mixed.run.steps,
	);
	check("a run with only valid entries still matches its aggregate", !mixed.steps.mismatch, mixed.steps);
	renderRunPage(mixed, renderContext);

	const truncated = loadRunDetail(tracedProfile, "run_t6")!;
	check(
		"a bounded trace is detected from its absolute turn indexes",
		truncated.steps.recorded &&
			truncated.steps.truncated &&
			truncated.steps.partial &&
			truncated.steps.firstIndex === 199 &&
			truncated.steps.lastIndex === 200,
		{ first: truncated.steps.firstIndex, last: truncated.steps.lastIndex },
	);
	check(
		"a bounded trace is not reported as a mismatch",
		!truncated.steps.mismatch,
		truncated.steps,
	);
	const truncatedHtml = renderRunPage(truncated, renderContext);
	check(
		"the page explains that the sums cover only the stored window",
		truncatedHtml.includes("partial — the stored trace covers turns 199–200") && !truncatedHtml.includes("MISMATCH"),
		truncatedHtml.match(/partial[^<]*/)?.[0],
	);

	section("run initiator and unsettled usage (#168)");
	const stoppedByOperator = loadRunDetail(tracedProfile, "run_t7")!;
	check(
		"toRunView exposes the initiator stored on the record",
		stoppedByOperator.run.stoppedBy === "stop" && stoppedByOperator.run.stoppedByInferred === false,
		{ stoppedBy: stoppedByOperator.run.stoppedBy, inferred: stoppedByOperator.run.stoppedByInferred },
	);
	check(
		"a legacy record's derived initiator is marked inferred",
		legacy.run.stoppedBy === "provider" && legacy.run.stoppedByInferred === true,
		{ stoppedBy: legacy.run.stoppedBy, inferred: legacy.run.stoppedByInferred },
	);
	check(
		"a recorded initiator is not marked inferred",
		stoppedByOperator.run.stoppedByInferred === false && traced.run.stoppedByInferred === true,
		{ recorded: stoppedByOperator.run.stoppedByInferred, legacy: traced.run.stoppedByInferred },
	);
	check(
		"the run view carries the usage-unsettled flag",
		stoppedByOperator.run.usageUnsettled === true && traced.run.usageUnsettled === false,
		{ operator: stoppedByOperator.run.usageUnsettled, traced: traced.run.usageUnsettled },
	);
	const stoppedHtml = renderRunPage(stoppedByOperator, renderContext);
	check(
		"the run page names the initiator and the unsettled usage",
		stoppedHtml.includes("stopped by stop") && stoppedHtml.includes("usage unsettled"),
		stoppedHtml.match(/stopped by[^<]*/)?.[0],
	);
	check(
		"an inferred initiator is never presented as fact",
		renderRunPage(legacy, renderContext).includes("stopped by provider (inferred)"),
		renderRunPage(legacy, renderContext).match(/stopped by[^<]*/)?.[0],
	);
	check(
		"a settled run page carries neither note",
		!renderRunPage(traced, renderContext).includes("usage unsettled") && !renderRunPage(traced, renderContext).includes("inferred"),
	);
	check(
		"describeRun adds the initiator only when it is not the outcome keyword",
		describeRun(runTraced as unknown as RunRecord).includes("· sleep ·") && !describeRun(runTraced as unknown as RunRecord).includes("stopped by"),
		describeRun(runTraced as unknown as RunRecord),
	);
	check(
		"describeRun names a recorded operator stop without 'inferred'",
		describeRun(runStoppedByOperator as unknown as RunRecord).includes("· stopped by stop ·") &&
			describeRun(runStoppedByOperator as unknown as RunRecord).includes("usage unsettled"),
		describeRun(runStoppedByOperator as unknown as RunRecord),
	);
	check(
		"describeRun labels a derived initiator as inferred",
		describeRun(runLegacy as unknown as RunRecord).includes("· stopped by provider (inferred)"),
		describeRun(runLegacy as unknown as RunRecord),
	);
	check(
		"an unsettled run invents no step",
		stoppedByOperator.run.turns === 0 && stoppedByOperator.run.steps === undefined && !stoppedByOperator.steps.recorded,
		{ turns: stoppedByOperator.run.turns, steps: stoppedByOperator.run.steps },
	);

	section("prompt composition (#121)");
	const promptProfile = findProfile(loadDashboard(loadRootConfig({ rootDir: promptRoot })), "main")!;
	const prompted = loadRunDetail(promptProfile, "run_p1")!;
	const promptBlocks = Object.fromEntries(prompted.promptComposition.blocks.map((block) => [block.key, block]));
	const promptSystemChars = prompted.systemPrompt.baseChars + prompted.systemPrompt.soulChars + prompted.systemPrompt.contractChars;
	const expectedHistoryChars = promptOneText.length + promptAssistantText.length + promptToolArgs.length;
	const expectedTotalChars = promptSystemChars + promptTwoText.length + expectedHistoryChars + promptToolResultText.length;
	check(
		"composition uses the last awake prompt in the window",
		prompted.promptComposition.available &&
			prompted.promptComposition.promptIndex === 2 &&
			prompted.promptComposition.promptCount === 2,
		prompted.promptComposition,
	);
	check(
		"base, SOUL and contract sizes come from the reconstructed system prompt",
		promptBlocks.base.chars === prompted.systemPrompt.baseChars &&
			promptBlocks.soul.chars === prompted.systemPrompt.soulChars &&
			promptBlocks.contract.chars === prompted.systemPrompt.contractChars &&
			promptBlocks.base.chars + promptBlocks.soul.chars + promptBlocks.contract.chars === prompted.systemPrompt.text.length,
		{ blocks: prompted.promptComposition.blocks, system: prompted.systemPrompt },
	);
	check(
		"summary.md and memory facts are measured from the prompt text",
		promptBlocks.summary.chars === summarySection.length &&
			promptBlocks.memory.chars === memorySection.length &&
			promptBlocks.summary.source === "measured" &&
			promptBlocks.memory.source === "measured",
		{ summary: promptBlocks.summary, memory: promptBlocks.memory },
	);
	check(
		"session history and tool results are measured from the transcript",
		promptBlocks.history.chars === expectedHistoryChars &&
			promptBlocks.toolResults.chars === promptToolResultText.length,
		{ history: promptBlocks.history, toolResults: promptBlocks.toolResults },
	);
	const expectedUnattributed = promptTwoText.length - summarySection.length - memorySection.length;
	check(
		"the rest of the prompt is reported as unattributed, not guessed",
		promptBlocks.unattributed.chars === expectedUnattributed &&
			expectedUnattributed > 0 &&
			promptBlocks.unattributed.source === "unattributed",
		{ unattributed: promptBlocks.unattributed, expectedUnattributed },
	);
	check(
		"tool schemas are explicitly not recorded",
		promptBlocks.toolSchemas.chars === null &&
			promptBlocks.toolSchemas.tokens === null &&
			promptBlocks.toolSchemas.share === null &&
			promptBlocks.toolSchemas.source === "not-recorded",
		promptBlocks.toolSchemas,
	);
	check(
		"the reconstructed total is the sum of the measured/reconstructed blocks",
		prompted.promptComposition.totalChars === expectedTotalChars &&
			prompted.promptComposition.blocks.every((block) => block.chars === null || block.tokens === estimatePromptTokens(block.chars)),
		{ total: prompted.promptComposition.totalChars, expectedTotalChars },
	);
	const measuredShares = prompted.promptComposition.blocks.filter((block) => block.share !== null);
	check(
		"shares are of the total and add up to 1",
		Math.abs(measuredShares.reduce((sum, block) => sum + (block.share ?? 0), 0) - 1) < 1e-9,
		measuredShares.map((block) => [block.key, block.share]),
	);

	section("prompt delta and cost pairing (#121)");
	const promptDelta = prompted.promptComposition.delta;
	const deltaRow = (key: string) => promptDelta.rows.find((row) => row.key === key);
	check(
		"first→last delta compares both transcript prompts",
		promptDelta.available && promptDelta.promptCount === 2 && promptDelta.firstAt === promptBase + 1_000 && promptDelta.lastAt === promptBase + 5_000,
		promptDelta,
	);
	check(
		"history and tool results are what grew",
		deltaRow("history")?.delta === expectedHistoryChars &&
			deltaRow("toolResults")?.delta === promptToolResultText.length &&
			(deltaRow("history")?.delta ?? 0) > 0 &&
			(deltaRow("toolResults")?.delta ?? 0) > 0,
		{ history: deltaRow("history"), toolResults: deltaRow("toolResults") },
	);
	check(
		"unchanged blocks have a zero delta and tool schemas stay —",
		deltaRow("summary")?.delta === 0 && deltaRow("memory")?.delta === 0 && deltaRow("toolSchemas")?.delta === null,
		{ summary: deltaRow("summary"), memory: deltaRow("memory"), toolSchemas: deltaRow("toolSchemas") },
	);
	const promptPairs = prompted.promptCostPairs.pairs;
	const stepPair = promptPairs.find((pair) => pair.turn === 1);
	const promptOnlyPair = promptPairs.find((pair) => pair.turn === null);
	check(
		"a recorded step pairs with the prompt that preceded it",
		promptPairs.length === 2 &&
			stepPair?.promptChars === promptOneText.length &&
			stepPair?.stepCost === 0.001,
		promptPairs,
	);
	check(
		"a prompt after the last step has no cost and renders —",
		promptOnlyPair?.promptChars === promptTwoText.length && promptOnlyPair?.stepCost === null,
		promptOnlyPair,
	);
	const promptedHtml = renderRunPage(prompted, renderContext);
	check(
		"the run page renders the composition, delta and prompt→cost sections",
		promptedHtml.includes("prompt composition") &&
			promptedHtml.includes("tokens (est.)") &&
			promptedHtml.includes("first → last prompt delta") &&
			promptedHtml.includes("prompt → step cost") &&
			promptedHtml.includes("unattributed") &&
			promptedHtml.includes("not recorded"),
		promptedHtml.match(/prompt composition[^<]*/)?.[0],
	);
	check(
		"the prompt→cost table shows both halves or —",
		promptedHtml.includes(`<td class="num">${promptOneText.length}</td>`) &&
			promptedHtml.includes("<td class=\"num\">—</td>"),
		promptedHtml.match(/prompt → step cost[\s\S]{0,600}/)?.[0],
	);
	check(
		"composition/first-last blocks stay masked",
		!promptedHtml.includes(OPENAI_KEY) && /\[openai#\d+\]/.test(promptedHtml),
		{ hasToken: promptedHtml.includes(OPENAI_KEY), masked: /\[openai#\d+\]/.test(promptedHtml) },
	);
	const noTranscriptComposition = loadRunDetail(tracedProfile, "run_t1")!.promptComposition;
	check(
		"without a transcript the delta is explicitly unavailable",
		!noTranscriptComposition.available &&
			!noTranscriptComposition.delta.available &&
			noTranscriptComposition.delta.notes.some((note) => note.includes("no user-role prompt")),
		noTranscriptComposition,
	);
	check(
		"without a transcript the non-system blocks are —, not zero-filled",
		noTranscriptComposition.blocks.filter((block) => block.key !== "base" && block.key !== "soul" && block.key !== "contract").every((block) => block.chars === null),
		noTranscriptComposition.blocks,
	);
	const noTranscriptHtml = renderRunPage(loadRunDetail(tracedProfile, "run_t1")!, renderContext);
	check(
		"the page says the delta is unavailable instead of inventing one",
		noTranscriptHtml.includes("first→last prompt delta not available.") &&
			noTranscriptHtml.includes("prompt text is not available for this run"),
		noTranscriptHtml.match(/first→last prompt delta[^<]*/)?.[0],
	);

	section("cost trend (#121)");
	const trendProfile = findProfile(loadDashboard(loadRootConfig({ rootDir: trendRoot })), "main")!;
	const trend = buildCostTrend(trendProfile, { now });
	const trendRow = (offset: number) => trend.days.find((day) => day.day === localDay(trendDay(offset)));
	check("the trend has exactly 14 local days, oldest first", trend.days.length === COST_TREND_DAYS && trend.days[13]?.day === localDay(now), trend.days.map((day) => day.day));
	check(
		"days covered by usage.json use its cost and run count",
		trendRow(0)?.source === "usage.json" &&
			trendRow(0)?.runs === 3 &&
			Math.abs((trendRow(0)?.cost ?? 0) - 0.3) < 1e-9 &&
			Math.abs((trendRow(1)?.avgCostPerRun ?? 0) - 0.05) < 1e-9,
		{ today: trendRow(0), yesterday: trendRow(1) },
	);
	check(
		"a day missing from usage.json is summed from runs.jsonl",
		trendRow(5)?.source === "runs.jsonl" && trendRow(5)?.runs === 1 && Math.abs((trendRow(5)?.cost ?? 0) - 0.07) < 1e-9,
		trendRow(5),
	);
	check(
		"a day with no runs is a zero row with — average, not interpolated",
		trendRow(2)?.runs === 0 && trendRow(2)?.cost === 0 && trendRow(2)?.avgCostPerRun === null && trendRow(2)?.source === "none",
		trendRow(2),
	);
	check("day 20 is outside the 14-day window", trendRow(20) === undefined);
	check(
		"the trend totals only the visible days",
		Math.abs(trend.totalCost - 0.47) < 1e-9 && trend.totalRuns === 6 && Math.abs((trend.avgCostPerRun ?? 0) - 0.47 / 6) < 1e-9 && Math.abs(trend.maxDayCost - 0.3) < 1e-9,
		trend,
	);
	const writerTrend = buildCostTrend(writer, { now });
	check(
		"without usage.json the whole trend falls back to runs.jsonl",
		writerTrend.days.every((day) => day.source !== "usage.json") &&
			writerTrend.days[13]?.source === "runs.jsonl" &&
			writerTrend.days[13]?.runs === 1 &&
			Math.abs((writerTrend.days[13]?.cost ?? 0) - 0.005) < 1e-9,
		writerTrend.days[13],
	);
	const trendHtml = renderAgentPage(loadAgentDetail(trendProfile, { now }), renderContext);
	check(
		"the agent page shows the 14-day trend above the timeline",
		trendHtml.includes("cost / run trend (last 14 days)") &&
			trendHtml.indexOf("cost / run trend") < trendHtml.indexOf("timeline (newest first)") &&
			trendHtml.includes("bar-fill") &&
			trendHtml.includes("avg / run"),
	);
	check(
		"a no-run day is visible in the rendered trend",
		trendHtml.includes(localDay(trendDay(2))) && trendHtml.includes("no runs"),
		trendHtml.match(/no runs[^<]*/)?.[0],
	);

	section("memory page");
	const memory = loadMemoryPage(main);
	check("memory path resolves to the profile's sqlite", memory.databasePath === memoryDbPath, memory.databasePath);
	check("facts are grouped into current + revision chains", memory.facts.groups.length === 3 && memory.facts.total === 4, { groups: memory.facts.groups.length, total: memory.facts.total });
	const deployGroup = memory.facts.groups.find((group) => group.current?.text.includes("15:30"));
	check("the current revision is the active fact", deployGroup?.current?.active === true, deployGroup?.current);
	check("the older revision is kept under the current one", deployGroup?.revisions.length === 1 && deployGroup.revisions[0]!.text.includes("14:00"), deployGroup?.revisions.map((fact) => fact.text));
	check("fact scopes and timestamps are preserved", deployGroup?.current?.scopes.includes("project:shared") === true && deployGroup.current.validFrom.length > 0 && deployGroup.current.createdAt.length > 0, deployGroup?.current);
	check("summary.md is read", memory.summary.item?.text.includes("deploy plan") === true, memory.summary);
	check("notes.json keys become notes", memory.notes.items.some((item) => item.title === "status" && item.text.includes("waiting on deploy")), memory.notes.items.map((item) => item.title));
	check("notes/ files are read too", memory.notes.items.some((item) => item.title === "plan.md" && item.text.includes("finish the memory page")), memory.notes.items.map((item) => item.title));
	check("journal entries are read newest first with dates", memory.journal.items[0]?.title.startsWith("2026-02-01") === true && memory.journal.items[0]!.text.includes("check deploy"), memory.journal.items.slice(0, 3));
	check("journal item cap reports showing X of Y", memory.journal.total === 207 && memory.journal.shown === MEMORY_MAX_ITEMS, { total: memory.journal.total, shown: memory.journal.shown });
	check("oversized note text is truncated", memory.notes.items.some((item) => item.title === "huge" && item.truncated && item.originalChars > MEMORY_MAX_TEXT_CHARS), memory.notes.items.find((item) => item.title === "huge"));

	const lower = loadMemoryPage(main, { query: "deploy" });
	const upper = loadMemoryPage(main, { query: "DEPLOY" });
	check("search filters facts case-insensitively", lower.facts.matches === 2 && upper.facts.matches === 2, { lower: lower.facts.matches, upper: upper.facts.matches });
	check("search keeps the matching current revision and its older revision", lower.facts.groups.length === 1 && lower.facts.groups[0]!.current?.text.includes("15:30") === true && lower.facts.groups[0]!.revisions.some((fact) => fact.text.includes("14:00")), lower.facts.groups);
	check("search filters notes", lower.notes.matches === 1 && lower.notes.items.length === 1 && lower.notes.items[0]!.title === "status", { matches: lower.notes.matches, items: lower.notes.items.map((item) => item.title) });
	check("search filters journal entries", lower.journal.matches === 1 && lower.journal.items.length === 1 && lower.journal.items[0]!.text.includes("check deploy"), { matches: lower.journal.matches, items: lower.journal.items });
	check("search counts summary occurrences", lower.summary.matches === 1, lower.summary.matches);
	const noMatch = loadMemoryPage(main, { query: "no-such-memory-term-xyz" });
	check("a miss returns empty sections", noMatch.facts.groups.length === 0 && noMatch.notes.items.length === 0 && noMatch.journal.items.length === 0 && noMatch.summary.item === undefined, { facts: noMatch.facts, notes: noMatch.notes.items.length });
	check("search terms are length-capped before reaching sqlite", loadMemoryPage(main, { query: "x".repeat(500) }).query.length === 200);

	const sqliteBefore = fs.readFileSync(memoryDbPath);
	const memoryHtml = renderMemoryPage(memory, renderContext);
	const searchHtml = renderMemoryPage(lower, renderContext);
	check("memory page renders the current fact prominently", memoryHtml.includes("deploy window is Friday 15:30") && memoryHtml.includes("current"), memoryHtml.includes("deploy window is Friday 15:30"));
	check("memory page renders older revisions collapsed in details", memoryHtml.includes("deploy window is Friday 14:00") && memoryHtml.includes("older revision") && memoryHtml.includes("<details"), memoryHtml.includes("older revision"));
	check("memory page renders summary, notes and journal", memoryHtml.includes("deploy plan lives here") && memoryHtml.includes("waiting on deploy") && memoryHtml.includes("finish the memory page") && memoryHtml.includes("check deploy"));
	check("memory page shows truncation notes", memoryHtml.includes("truncated: showing the first"));
	check("memory page shows the section cap", memoryHtml.includes(`showing ${MEMORY_MAX_ITEMS} of 207`), memoryHtml.match(/showing \d+ of \d+ journal/));
	check("search page shows match counts", searchHtml.includes("matches:") && searchHtml.includes("facts 2") && searchHtml.includes("journal 1"), searchHtml.match(/matches:[^<]+/));
	check("search page hides non-matching facts", !searchHtml.includes("unrelated coffee fact"), searchHtml.includes("unrelated coffee fact"));
	check("memory page masks a secret in a fact", !memoryHtml.includes(OPENAI_KEY) && /\[openai#\d+\]/.test(memoryHtml), /\[openai#\d+\]/.test(memoryHtml));
	check("memory page masks a secret in a note", !memoryHtml.includes(GITHUB_TOKEN) && /\[github#\d+\]/.test(memoryHtml), /\[github#\d+\]/.test(memoryHtml));
	check("memory page masks a secret in the journal", !memoryHtml.includes(TELEGRAM_TOKEN) && /\[telegram-bot#\d+\]/.test(memoryHtml), /\[telegram-bot#\d+\]/.test(memoryHtml));

	const readOnly = openMemoryDatabaseReadOnly(memoryDbPath);
	let writeRefused = false;
	try {
		readOnly.exec("INSERT INTO alive_memories (id, text, embedding, scopes, created_at, valid_from, active, supersedes) VALUES ('x', 'x', '[]', '[]', 'x', 'x', 1, '[]')");
	} catch {
		writeRefused = true;
	} finally {
		readOnly.close();
	}
	check("the memory sqlite handle refuses writes", writeRefused);
	check("reading memory did not modify the sqlite file", fs.readFileSync(memoryDbPath).equals(sqliteBefore));
	check("the agent page links to the memory page", agentHtml.includes(`/agent/main/memory`), agentHtml.includes("/memory"));

	// ------------------------------------------------------------------
	// settings (the dashboard's only write path)
	// ------------------------------------------------------------------
	createSettingsFixtures();
	let editor = reloadProfile("editor");
	const escaped = reloadProfile("escaped");
	const editorBackupDir = path.join(editorDir, "state", DASHBOARD_BACKUPS_DIR);

	section("settings page");
	const editorView = loadSettingsView(editor);
	check("settings page shows the configured model", editorView.model === "openai/gpt-test", editorView.model);
	check(
		"settings page shows the tool allowlist",
		editorView.allowlist.join(",") === "read,write,edit,bash,idle,sleep,retain,journal",
		editorView.allowlist,
	);
	check(
		"settings page shows workers/sandbox/browser permission flags",
		editorView.flags.some((flag) => flag.path === "workers.permissions.pullRequest" && flag.value === false) &&
			editorView.flags.some((flag) => flag.path === "sandbox.enabled" && flag.value === false) &&
			editorView.flags.some((flag) => flag.path === "modules.browser.enabled" && flag.value === false) &&
			editorView.flags.some((flag) => flag.path === "tools.bash" && flag.value === true),
		editorView.flags,
	);
	check(
		"prompt paths are resolved from the config, not hardcoded project-relative names",
		editorView.prompts.find((prompt) => prompt.key === "soul")?.path === editorSoulFile &&
			editorView.prompts.find((prompt) => prompt.key === "contract")?.path === editorContractFile &&
			editorView.prompts.find((prompt) => prompt.key === "summary")?.path === editorSummaryFile,
		editorView.prompts.map((prompt) => prompt.path),
	);
	check(
		"the editable JSON textarea is prefilled with the effective config",
		(JSON.parse(editorView.configJson) as { tools?: { allowlist?: string[] } }).tools?.allowlist?.includes("idle") === true,
		editorView.configJson.slice(0, 80),
	);
	check("the backup directory is inside the profile state dir", editorView.backupsDir === editorBackupDir, editorView.backupsDir);
	check(
		"a soul path outside the profile is flagged, not silently edited",
		loadSettingsView(escaped).prompts.find((prompt) => prompt.key === "soul")?.insideProfile === false,
		escaped.config.paths.soulPath,
	);
	check("path containment helper rejects siblings and traversal", !isInsideDirectory(editorDir, escapedSoulFile) && isInsideDirectory(editorDir, editorSoulFile));
	const escapedLocalConfig = path.join(escapedDir, "alive.config.local.json");
	writeJson(escapedLocalConfig, { name: "Escaped local" });
	check(
		"a machine-local override disables the config textarea",
		loadSettingsView(reloadProfile("escaped")).configDisabledReason?.includes("alive.config.local.json") === true,
		loadSettingsView(reloadProfile("escaped")).configDisabledReason,
	);
	expectSettingsError(
		"config edits are refused when alive.config.local.json overrides them",
		() => applySettingsEdit(reloadProfile("escaped"), { configText: JSON.stringify({ model: "openai/other" }), prompts: {} }),
		{ status: 400, includes: ["alive.config.local.json"] },
	);
	fs.rmSync(escapedLocalConfig);
	expectSettingsError(
		"a writable target outside the profile is refused",
		() => resolveWritableTarget(editorDir, escapedSoulFile),
		{ status: 400, includes: ["outside the profile directory"] },
	);
	const editorHtml = renderSettingsPage(editorView, renderContext, { csrfToken: "csrf-render-token" });
	check("the settings form is a plain POST form to the settings route", editorHtml.includes('method="post"') && editorHtml.includes('action="/agent/editor/settings"'), editorHtml.includes("<form"));
	check("the form carries the per-render CSRF token", editorHtml.includes('name="csrf" value="csrf-render-token"'));
	check("the page renders current values", editorHtml.includes("openai/gpt-test") && editorHtml.includes("read, write, edit, bash, idle") && editorHtml.includes("edit me."));
	check("the page names the real prompt paths", editorHtml.includes(editorSoulFile) && editorHtml.includes(editorSummaryFile));
	check("the page shows where backups go", editorHtml.includes(editorBackupDir));
	check("the page says secrets belong in .env", editorHtml.includes(".env") && editorHtml.toLowerCase().includes("secret"));
	check("the page masks secrets in prompt files", !editorHtml.includes(GITHUB_TOKEN) && /\[github#\d+\]/.test(editorHtml));
	check("the agent page links to the settings page", agentHtml.includes("/agent/main/settings"));

	section("settings CSRF tokens");
	const csrfStore = new CsrfTokenStore();
	const issued = csrfStore.issue("editor");
	check("a freshly issued token is accepted", csrfStore.consume("editor", issued) === true);
	check("a token is single-use", csrfStore.consume("editor", issued) === false);
	const bound = csrfStore.issue("editor");
	check("a token is bound to its agent id", csrfStore.consume("writer", bound) === false);
	check("a missing token is rejected", csrfStore.consume("editor", "") === false);
	const expired = csrfStore.issue("editor", 1_000);
	check("an expired token is rejected", csrfStore.consume("editor", expired, 1_000 + DASHBOARD_CSRF_TTL_MS + 1) === false);

	section("settings form parsing");
	const parsedForm = parseSettingsSubmission(
		new URLSearchParams("config=%7B%7D&prompt%3Asoul=hello%0D%0Aworld"),
	);
	check("textareas are normalised from CRLF to LF", parsedForm.prompts.soul === "hello\nworld", parsedForm.prompts.soul);
	check("an absent prompt field stays absent", parsedForm.prompts.contract === undefined);
	expectSettingsError(
		"unknown form fields are rejected",
		() => parseSettingsSubmission(new URLSearchParams("config=%7B%7D&evil=1")),
		{ status: 400, includes: ["unknown form field"] },
	);
	expectSettingsError(
		"duplicated form fields are rejected",
		() => parseSettingsSubmission(new URLSearchParams("config=%7B%7D&config=%7B%7D")),
		{ status: 400, includes: ["more than once"] },
	);
	expectSettingsError(
		"an empty submission is rejected",
		() => parseSettingsSubmission(new URLSearchParams("")),
		{ status: 400, includes: ["no settings"] },
	);

	section("settings validation (no write on rejection)");
	const untouchedTree = snapshotTree(editorDir);
	expectSettingsError(
		"invalid JSON is rejected",
		() => applySettingsEdit(editor, { configText: "{not json", prompts: {} }),
		{ status: 400, includes: ["not valid JSON"] },
	);
	expectSettingsError(
		"an unknown top-level config field is rejected",
		() => applySettingsEdit(editor, { configText: JSON.stringify({ surprise: true }), prompts: {} }),
		{ status: 400, includes: ["unknown config field: surprise"] },
	);
	expectSettingsError(
		"an unknown nested config field is rejected",
		() => applySettingsEdit(editor, { configText: JSON.stringify({ tools: { allowlist: ["read"], typo: 1 } }), prompts: {} }),
		{ status: 400, includes: ["unknown config field: tools.typo"] },
	);
	expectSettingsError(
		"a wrong value type is rejected",
		() => applySettingsEdit(editor, { configText: JSON.stringify({ sandbox: { enabled: "yes" } }), prompts: {} }),
		{ status: 400, includes: ["sandbox.enabled"] },
	);
	expectSettingsError(
		"the project's workers validator runs before writing",
		() => applySettingsEdit(editor, {
			configText: JSON.stringify({ workers: { enabled: true, models: ["openai/gpt-test"], permissions: { pullRequest: true } } }),
			prompts: {},
		}),
		{ status: 400, includes: ["pullRequest requires"] },
	);
	expectSettingsError(
		"the project's sandbox validator runs before writing",
		() => applySettingsEdit(editor, { configText: JSON.stringify({ sandbox: { networkAccess: "everything" } }), prompts: {} }),
		{ status: 400, includes: ["networkAccess"] },
	);
	expectSettingsError(
		"a secret-looking value is refused and .env is named",
		() => applySettingsEdit(editor, { configText: JSON.stringify({ model: OPENAI_KEY }), prompts: {} }),
		{ status: 400, includes: ["looks like a secret", ".env", "model"] },
	);
	expectSettingsError(
		"an unchanged config is not an edit",
		() => applySettingsEdit(editor, { configText: editorView.configJson, prompts: {} }),
		{ status: 400, includes: ["nothing to save"] },
	);
	expectSettingsError(
		"a write outside the profile directory is refused",
		() => applySettingsEdit(escaped, { prompts: { soul: "# Escaped edit\n" } }),
		{ status: 400, includes: ["outside the profile directory"] },
	);
	check("rejected edits left every file untouched", snapshotTree(editorDir) === untouchedTree);
	check("the outside file was not written", readText(escapedSoulFile) === "# Outside soul\n\nmust not be written.\n", readText(escapedSoulFile));
	check("the current contract still holds its secret", readText(editorContractFile).includes(GITHUB_TOKEN));
	const maskedContract = maskSecrets(readText(editorContractFile), DEFAULT_SECRETS_CONFIG, {}, createMaskContext());
	expectSettingsError(
		"a renderer-masked secret is not written back over the real value",
		() => applySettingsEdit(editor, { prompts: { contract: maskedContract } }),
		{ status: 400, includes: ["mask placeholder"] },
	);
	check("the masked round-trip wrote nothing", readText(editorContractFile) === `# Role: editor\n\nnever leak ${GITHUB_TOKEN}\n`);
	check(
		"secret detection reuses the project's masker",
		findSecretLikeValues({ model: OPENAI_KEY }, DEFAULT_SECRETS_CONFIG).join(",") === "model",
		findSecretLikeValues({ model: OPENAI_KEY }, DEFAULT_SECRETS_CONFIG),
	);

	section("settings edit: config");
	const configFile = path.join(editorDir, "alive.config.json");
	const originalConfigText = readText(configFile);
	const configEdit = applySettingsEdit(editor, {
		configText: JSON.stringify(
			{
				model: "anthropic/claude-edited",
				tools: { allowlist: ["read", "write", "idle"], bash: false },
				sandbox: { networkAccess: "unrestricted" },
				workers: { permissions: { worktree: true } },
			},
			null,
			2,
		),
		prompts: {},
	});
	const savedConfig = JSON.parse(readText(configFile)) as {
		model?: string;
		name?: string;
		stateDir?: string;
		tools?: { allowlist?: string[]; bash?: boolean };
		sandbox?: { networkAccess?: string };
		workers?: { permissions?: { worktree?: boolean } };
	};
	check("a valid config edit is written", configEdit.changed.some((change) => change.kind === "config"));
	check("the model is updated", savedConfig.model === "anthropic/claude-edited", savedConfig.model);
	check("the tool allowlist and bash flag are updated", savedConfig.tools?.allowlist?.join(",") === "read,write,idle" && savedConfig.tools?.bash === false, savedConfig.tools);
	check("nested sandbox/workers flags are updated", savedConfig.sandbox?.networkAccess === "unrestricted" && savedConfig.workers?.permissions?.worktree === true, { sandbox: savedConfig.sandbox, workers: savedConfig.workers });
	check("unrelated config fields are preserved", savedConfig.name === "Editor" && savedConfig.stateDir === "state", { name: savedConfig.name, stateDir: savedConfig.stateDir });
	const configBackups = listDashboardBackups(editor, configFile);
	check("the config edit made one backup", configBackups.length === 1, configBackups.map((backup) => backup.name));
	check("the config backup holds the previous version", readText(configBackups[0]!.path) === originalConfigText);
	check("the config backup path is under <profile>/state/dashboard-backups", path.dirname(configBackups[0]!.path) === editorBackupDir, configBackups[0]!.path);
	editor = reloadProfile("editor");
	check("the edited model is effective after reload", editor.config.config.model === "anthropic/claude-edited", editor.config.config.model);

	section("settings edit: prompt files");
	const previousSoul = readText(editorSoulFile);
	const promptEdit = applySettingsEdit(editor, { prompts: { soul: "# Editor soul\n\nedited by the dashboard.\n" } });
	check("a valid prompt edit is written", readText(editorSoulFile) === "# Editor soul\n\nedited by the dashboard.\n", readText(editorSoulFile));
	check("the edit reports the prompt it changed", promptEdit.changed.length === 1 && promptEdit.changed[0]!.kind === "soul", promptEdit.changed);
	const soulBackups = listDashboardBackups(editor, editorSoulFile);
	check("the prompt edit made one backup", soulBackups.length === 1, soulBackups.map((backup) => backup.name));
	check("the backup holds the previous content", readText(soulBackups[0]!.path) === previousSoul);
	check("the backup is named after the original file", soulBackups[0]!.originalName === "SOUL.md" && soulBackups[0]!.path.startsWith(editorBackupDir), soulBackups[0]);
	const afterEditView = loadSettingsView(editor);
	const afterEditHtml = renderSettingsPage(afterEditView, renderContext, { csrfToken: "t" });
	check("after an edit the page shows the new value", afterEditHtml.includes("edited by the dashboard."));
	check("the previous version is still in the backup", readText(soulBackups[0]!.path).includes("edit me."));
	check("the page lists the backup", afterEditHtml.includes(soulBackups[0]!.name), soulBackups[0]!.name);

	section("settings backups: cap");
	const capBase = base + 1_000_000;
	for (let index = 0; index < DASHBOARD_BACKUP_KEEP + 5; index += 1) {
		applySettingsEdit(
			reloadProfile("editor"),
			{ prompts: { summary: `# Summary\n\nrevision ${index}\n` } },
			{ now: capBase + index * 1_000 },
		);
	}
	const cappedBackups = listDashboardBackups(reloadProfile("editor"), editorSummaryFile);
	check(`backups are capped at ${DASHBOARD_BACKUP_KEEP}`, cappedBackups.length === DASHBOARD_BACKUP_KEEP, cappedBackups.length);
	check("the cap drops the oldest backup", !cappedBackups.some((backup) => readText(backup.path).includes("old summary")), cappedBackups.map((backup) => backup.name));
	check(
		"the newest backup holds the version before the last edit",
		readText(cappedBackups[cappedBackups.length - 1]!.path).includes(`revision ${DASHBOARD_BACKUP_KEEP + 3}`),
		readText(cappedBackups[cappedBackups.length - 1]!.path),
	);
	check("the profile kept editing after the cap", readText(editorSummaryFile).includes(`revision ${DASHBOARD_BACKUP_KEEP + 4}`));

	section("bind validation");
	check("accepts 127.0.0.1:7777", JSON.stringify(validateDashboardBind("127.0.0.1", 7777)) === JSON.stringify({ host: "127.0.0.1", port: 7777 }));
	check("normalises localhost to 127.0.0.1", validateDashboardBind("localhost", 1234).host === "127.0.0.1");
	for (const host of ["0.0.0.0", "::", "::1", "192.168.1.10", "example.com", ""]) {
		let refused = false;
		try {
			validateDashboardBind(host, 7777);
		} catch {
			refused = true;
		}
		check(`refuses non-loopback host "${host}"`, refused);
	}
	for (const port of [0, -1, 65_536, Number.NaN, 1.5]) {
		let refused = false;
		try {
			validateDashboardBind("127.0.0.1", port);
		} catch {
			refused = true;
		}
		check(`refuses port ${String(port)}`, refused);
	}
	check("tests may bind an ephemeral port explicitly", validateDashboardBind("127.0.0.1", 0, { allowEphemeralPort: true }).port === 0);

	section("routes");
	check("index route", resolveDashboardRoute("/").kind === "index");
	check("agent route", JSON.stringify(resolveDashboardRoute("/agent/writer")) === JSON.stringify({ kind: "agent", agentId: "writer" }));
	check("run route", JSON.stringify(resolveDashboardRoute("/run/main/run_c")) === JSON.stringify({ kind: "run", agentId: "main", runId: "run_c" }));
	check("memory route", JSON.stringify(resolveDashboardRoute("/agent/main/memory")) === JSON.stringify({ kind: "memory", agentId: "main" }));
	check("traversal-ish memory agent id is 404", resolveDashboardRoute("/agent/..%2fsecret/memory").kind === "not-found");
	check("unknown route is 404", resolveDashboardRoute("/nope").kind === "not-found");
	check("traversal-ish agent id is 404", resolveDashboardRoute("/agent/..%2fsecret").kind === "not-found");

	section("server (ephemeral loopback port)");
	const before = snapshotTree(stateDir);
	const dashboard = createDashboardServer({ rootDir: root, port: 0, allowEphemeralPort: true, now: () => now });
	const address = await dashboard.listen();
	let afterReadOnlyServing = "";
	try {
		const baseUrl = `http://${address.host}:${address.port}`;
		const indexResponse = await fetch(`${baseUrl}/`);
		const indexBody = await indexResponse.text();
		check("GET / is 200 and lists both agents", indexResponse.status === 200 && indexBody.includes("Root Alive") && indexBody.includes("Writer"), indexResponse.status);
		const agentResponse = await fetch(`${baseUrl}/agent/main`);
		const agentBody = await agentResponse.text();
		check("GET /agent/main is 200 with a timeline", agentResponse.status === 200 && agentBody.includes("timeline"), agentResponse.status);
		const runResponse = await fetch(`${baseUrl}/run/main/run_c`);
		const runBody = await runResponse.text();
		check("GET /run/main/run_c is 200 with the prompt section", runResponse.status === 200 && runBody.includes("system prompt"), runResponse.status);
		const memoryResponse = await fetch(`${baseUrl}/agent/main/memory`);
		const memoryBody = await memoryResponse.text();
		check("GET /agent/main/memory is 200 with facts and revisions", memoryResponse.status === 200 && memoryBody.includes("deploy window is Friday 15:30") && memoryBody.includes("deploy window is Friday 14:00"), memoryResponse.status);
		const searchResponse = await fetch(`${baseUrl}/agent/main/memory?q=DEPLOY`);
		const searchBody = await searchResponse.text();
		check("GET /agent/main/memory?q= filters case-insensitively", searchResponse.status === 200 && searchBody.includes("deploy window is Friday 15:30") && !searchBody.includes("unrelated coffee fact"), searchResponse.status);

		section("timeline filters over HTTP");
		const filteredResponse = await fetch(`${baseUrl}/agent/bulk?kind=event&period=7d&page=1`);
		const filteredBody = await filteredResponse.text();
		check(
			"GET /agent/bulk with filters is 200",
			filteredResponse.status === 200 && filteredBody.includes("timeline"),
			filteredResponse.status,
		);
		check("the filtered page renders 50 rows", feedRows(filteredBody) === 50, feedRows(filteredBody));
		check(
			"the filtered page shows the counter",
			filteredBody.includes("показано 50 из 80"),
			/показано[^<]*/.exec(filteredBody)?.[0],
		);
		check(
			"the filtered page carries the sticky filter panel and reset link",
			filteredBody.includes("position: sticky") && filteredBody.includes("сбросить") && filteredBody.includes("активные фильтры"),
		);
		const moreHref = decodeHref(/<a href="([^"]+)">показать ещё<\/a>/.exec(filteredBody)?.[1] ?? "");
		check(
			"the HTTP show-more link keeps the filters",
			moreHref.includes("kind=event") && moreHref.includes("period=7d") && moreHref.includes("page=2"),
			moreHref,
		);
		const filteredPageTwo = await fetch(`${baseUrl}${moreHref}`);
		const filteredPageTwoBody = await filteredPageTwo.text();
		check(
			"following the show-more link keeps the filter and shows the remainder",
			filteredPageTwo.status === 200 && feedRows(filteredPageTwoBody) === 30 && filteredPageTwoBody.includes("показано 30 из 80"),
			{ status: filteredPageTwo.status, rows: feedRows(filteredPageTwoBody) },
		);
		const secretSearch = await fetch(`${baseUrl}/agent/bulk?q=leaked`);
		const secretSearchBody = await secretSearch.text();
		check(
			"a filtered HTTP page masks a secret in an event title",
			secretSearch.status === 200 && !secretSearchBody.includes(TELEGRAM_TOKEN) && /\[telegram-bot#\d+\]/.test(secretSearchBody),
			{ status: secretSearch.status, masked: /\[telegram-bot#\d+\]/.test(secretSearchBody) },
		);
		const resetUrl = decodeHref(/<a class="reset" href="([^"]+)">сбросить<\/a>/.exec(filteredBody)?.[1] ?? "");
		check("the reset link points at the unfiltered page", resetUrl === "/agent/bulk", resetUrl);
		const resetResponse = await fetch(`${baseUrl}${resetUrl}`);
		const resetBody = await resetResponse.text();
		check(
			"reset returns the default paginated view",
			resetResponse.status === 200 && resetBody.includes("показано 50 из 120") && feedRows(resetBody) === 50,
			{ status: resetResponse.status, rows: feedRows(resetBody) },
		);
		const badPage = await fetch(`${baseUrl}/agent/bulk?page=not-a-number`);
		check("an invalid page parameter is still 200", badPage.status === 200, badPage.status);
		await badPage.text();
		const postAgentPage = await fetch(`${baseUrl}/agent/bulk`, { method: "POST" });
		check("POST on an agent page is still 405", postAgentPage.status === 405, postAgentPage.status);
		await postAgentPage.text();

		section("abort-tool over HTTP (#164)");
		const abortUrl = `${baseUrl}/agent/main/abort-tool`;
		const abortTokenFrom = (html: string): string => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
		const abortPage = await fetch(`${baseUrl}/agent/main`);
		const abortPageBody = await abortPage.text();
		const abortToken = abortTokenFrom(abortPageBody);
		check(
			"the agent page renders a CSRF-protected abort button",
			abortPage.status === 200 && abortPageBody.includes('action="/agent/main/abort-tool"') && abortToken.length >= 32,
			abortPage.status,
		);
		const abortNoToken = await fetch(abortUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ run: "run_c" }).toString(),
			redirect: "manual",
		});
		check("abort-tool POST without a CSRF token is 403", abortNoToken.status === 403, abortNoToken.status);
		await abortNoToken.text();
		// Since #212 the abort route also verifies that the pid is this profile's
		// runtime, so the fixture needs a real runtime-shaped process instead of
		// this test's own pid.
		const abortRuntimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "alive-dashboard-abort-runtime-"));
		const abortRuntimeMarker = path.join(abortRuntimeRoot, "ready");
		const abortRuntimeScript = path.join(abortRuntimeRoot, "index.js");
		fs.writeFileSync(
			abortRuntimeScript,
			`require("node:fs").writeFileSync(${JSON.stringify(abortRuntimeMarker)}, "ready");\nsetTimeout(() => {}, 60000);\n`,
			"utf8",
		);
		const abortRuntime = spawn(
			process.execPath,
			[abortRuntimeScript, "run", "--foreground", "--config", path.join(root, "alive.config.json")],
			{ cwd: root, stdio: "ignore" },
		);
		const runtimeFile = path.join(stateDir, "runtime.json");
		const runtimeBefore = fs.readFileSync(runtimeFile, "utf8");
		try {
			if (!(await waitForFile(abortRuntimeMarker))) throw new Error("abort runtime stub never became ready");
			fs.writeFileSync(runtimeFile, `${JSON.stringify({ ...JSON.parse(runtimeBefore), pid: abortRuntime.pid! }, null, 2)}\n`, "utf8");
			const abortOk = await fetch(abortUrl, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ csrf: abortToken, run: "run_c", return: "/run/main/run_c" }).toString(),
				redirect: "manual",
			});
			check(
				"a valid abort-tool POST redirects back to the run page",
				abortOk.status === 303 && (abortOk.headers.get("location") ?? "").includes("/run/main/run_c") && (abortOk.headers.get("location") ?? "").includes("aborted=requested"),
				{ status: abortOk.status, location: abortOk.headers.get("location") },
			);
			await abortOk.text();
			const abortFlag = readToolAbortRequest(stateDir, { now: Date.now(), runId: "run_c" });
			check(
				"the dashboard button writes a dashboard-sourced flag for the live run",
				abortFlag?.source === "dashboard" && abortFlag.runId === "run_c",
				abortFlag,
			);
			fs.rmSync(toolAbortRequestPath(stateDir), { force: true });
		} finally {
			fs.writeFileSync(runtimeFile, runtimeBefore, "utf8");
			try {
				process.kill(abortRuntime.pid!, "SIGKILL");
			} catch {
				// already gone
			}
			await sleep(25);
			fs.rmSync(abortRuntimeRoot, { recursive: true, force: true });
		}
		const missingMemory = await fetch(`${baseUrl}/agent/nobody/memory`);
		check("unknown agent memory page is 404", missingMemory.status === 404, missingMemory.status);
		const missing = await fetch(`${baseUrl}/agent/nobody`);
		check("unknown agent is 404", missing.status === 404, missing.status);
		const post = await fetch(`${baseUrl}/`, { method: "POST" });
		check("POST is refused outside the settings route", post.status === 405, post.status);
		const head = await fetch(`${baseUrl}/`, { method: "HEAD" });
		check("HEAD works without a body", head.status === 200 && (await head.text()) === "", head.status);

		// Read-only pages above must not have touched the profile tree.
		afterReadOnlyServing = snapshotTree(stateDir);

		section("settings over HTTP");
		const settingsUrl = `${baseUrl}/agent/editor/settings`;
		const tokenFrom = (html: string): string => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
		const csrfFromPage = async (url = settingsUrl): Promise<string> => tokenFrom(await (await fetch(url)).text());
		const postSettings = (fields: Record<string, string>, url = settingsUrl): Promise<Response> =>
			fetch(url, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(fields).toString(),
				redirect: "manual",
			});

		const settingsPage = await fetch(settingsUrl);
		const settingsPageBody = await settingsPage.text();
		check(
			"GET /agent/editor/settings is 200 with a form",
			settingsPage.status === 200 && settingsPageBody.includes('method="post"') && settingsPageBody.includes("save settings"),
			settingsPage.status,
		);
		check("the rendered settings page carries a per-render CSRF token", tokenFrom(settingsPageBody).length >= 32, tokenFrom(settingsPageBody).length);
		check(
			"the settings page CSP allows a same-origin form",
			(settingsPage.headers.get("content-security-policy") ?? "").includes("form-action 'self'"),
			settingsPage.headers.get("content-security-policy"),
		);
		check(
			"read-only pages without a filter form still forbid form actions",
			(indexResponse.headers.get("content-security-policy") ?? "").includes("form-action 'none'"),
			indexResponse.headers.get("content-security-policy"),
		);
		check(
			"the agent page CSP allows its same-origin filter and abort forms",
			(agentResponse.headers.get("content-security-policy") ?? "").includes("form-action 'self'") &&
				agentBody.includes('action="/agent/main/abort-tool"'),
			agentResponse.headers.get("content-security-policy"),
		);
		const rootSettingsPage = await fetch(`${baseUrl}/agent/main/settings`);
		const rootSettingsBody = await rootSettingsPage.text();
		check(
			"the root profile has an editable settings page too",
			rootSettingsPage.status === 200 && rootSettingsBody.includes("save settings") && !rootSettingsBody.includes("config is read-only here"),
			rootSettingsPage.status,
		);
		check(
			"each render gets a different CSRF token",
			tokenFrom(settingsPageBody) !== (await csrfFromPage()),
		);

		const beforeRejected = snapshotTree(editorDir);
		const soulBeforeRejected = readText(editorSoulFile);
		const noToken = await postSettings({ "prompt:soul": "# hijack\n" });
		check("POST without a CSRF token is 403", noToken.status === 403, noToken.status);
		const wrongToken = await postSettings({ csrf: "not-the-token", "prompt:soul": "# hijack\n" });
		const wrongTokenBody = await wrongToken.text();
		check("POST with a wrong CSRF token is 403", wrongToken.status === 403, wrongToken.status);
		check("the 403 page explains the CSRF problem", wrongTokenBody.includes("CSRF"), wrongTokenBody.slice(0, 120));
		const invalidJson = await postSettings({ csrf: await csrfFromPage(), config: "{not json", "prompt:soul": "# hijack\n" });
		const invalidJsonBody = await invalidJson.text();
		check("POST with invalid JSON is 400", invalidJson.status === 400 && invalidJsonBody.includes("not valid JSON"), invalidJson.status);
		const unknownField = await postSettings({ csrf: await csrfFromPage(), config: "{}", evil: "1" });
		check("POST with an unknown form field is 400", unknownField.status === 400 && (await unknownField.text()).includes("unknown form field"), unknownField.status);
		const unknownConfig = await postSettings({ csrf: await csrfFromPage(), config: JSON.stringify({ tools: { allowlist: ["read"], typo: true } }) });
		check("POST with an unknown config field is 400", unknownConfig.status === 400 && (await unknownConfig.text()).includes("unknown config field"), unknownConfig.status);
		const secretPost = await postSettings({ csrf: await csrfFromPage(), config: JSON.stringify({ model: OPENAI_KEY }) });
		const secretBody = await secretPost.text();
		check("POST with a secret-looking value is 400 and names .env", secretPost.status === 400 && secretBody.includes(".env"), secretPost.status);
		check("the rejected secret is never rendered back", !secretBody.includes(OPENAI_KEY));
		const escapedUrl = `${baseUrl}/agent/escaped/settings`;
		const outsidePost = await postSettings({ csrf: await csrfFromPage(escapedUrl), "prompt:soul": "# Escaped edit\n" }, escapedUrl);
		check(
			"POST editing a prompt outside the profile is 400",
			outsidePost.status === 400 && (await outsidePost.text()).includes("outside the profile directory"),
			outsidePost.status,
		);
		check("every rejected POST left the profile untouched", snapshotTree(editorDir) === beforeRejected);
		check("every rejected POST left the prompt file untouched", readText(editorSoulFile) === soulBeforeRejected);
		check("the outside file was not written over HTTP either", readText(escapedSoulFile) === "# Outside soul\n\nmust not be written.\n");

		const contractBefore = readText(editorContractFile);
		const okPost = await postSettings({
			csrf: await csrfFromPage(),
			config: JSON.stringify({ sandbox: { network: false } }),
			"prompt:contract": "# Role: editor\n\nwritten over HTTP.\n",
		});
		check(
			"a valid POST redirects back to the settings page",
			okPost.status === 303 && (okPost.headers.get("location") ?? "").includes("/agent/editor/settings"),
			{ status: okPost.status, location: okPost.headers.get("location") },
		);
		await okPost.text();
		check("the valid POST wrote the prompt file", readText(editorContractFile) === "# Role: editor\n\nwritten over HTTP.\n", readText(editorContractFile));
		const contractBackups = listDashboardBackups(reloadProfile("editor"), editorContractFile);
		check(
			"the valid POST backed up the previous prompt",
			readText(contractBackups[contractBackups.length - 1]?.path ?? "") === contractBefore,
			contractBackups.map((backup) => backup.name),
		);
		const savedPage = await fetch(`${settingsUrl}?saved=1`);
		const savedBody = await savedPage.text();
		check("after the edit the page shows the new value", savedBody.includes("written over HTTP."));
		check("the page shows the saved banner", savedBody.includes("saved."));
		const httpConfig = JSON.parse(readText(path.join(editorDir, "alive.config.json"))) as { sandbox?: { enabled?: boolean; network?: boolean } };
		check("the valid POST wrote the config change", httpConfig.sandbox?.network === false && httpConfig.sandbox?.enabled === false, httpConfig.sandbox);
		check("the page reflects the edited config JSON", savedBody.includes("&quot;network&quot;: false"), savedBody.includes("network"));

		const wrongType = await fetch(settingsUrl, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
		check("POST with the wrong content type is 415", wrongType.status === 415, wrongType.status);
		const oversized = await postSettings({ csrf: await csrfFromPage(), config: JSON.stringify({ model: "a".repeat(DASHBOARD_MAX_BODY_BYTES + 100) }) });
		check("an oversized POST body is 413", oversized.status === 413, oversized.status);
		const postMemory = await fetch(`${baseUrl}/agent/editor/memory`, { method: "POST" });
		check(
			"POST to a non-settings route is 405 with GET in Allow",
			postMemory.status === 405 && (postMemory.headers.get("allow") ?? "").includes("GET"),
			{ status: postMemory.status, allow: postMemory.headers.get("allow") },
		);
		await postMemory.text();
		const putSettings = await fetch(settingsUrl, { method: "PUT" });
		check(
			"PUT on settings is 405 with POST in Allow",
			putSettings.status === 405 && (putSettings.headers.get("allow") ?? "").includes("POST"),
			{ status: putSettings.status, allow: putSettings.headers.get("allow") },
		);
		await putSettings.text();
		const missingSettingsAgent = await fetch(`${baseUrl}/agent/nobody/settings`);
		check("unknown agent settings page is 404", missingSettingsAgent.status === 404, missingSettingsAgent.status);
		const missingSettingsPost = await fetch(`${baseUrl}/agent/nobody/settings`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: "csrf=x",
		});
		check("POST to an unknown agent settings route is 404", missingSettingsPost.status === 404, missingSettingsPost.status);
		const month = await fetch(`${baseUrl}/agent/editor?days=30`);
		check("spend history supports a 30 day window", (await month.text()).includes("last 30 days"));
		const foreign = await fetch(settingsUrl, {
			method: "POST", headers: { origin: "https://foreign.example" },
			body: new URLSearchParams({ csrf: await csrfFromPage(), control: "modules.telegram.enabled", value: "true" }),
			redirect: "manual",
		});
		check("loopback rejects foreign origins even with a valid token", foreign.status === 403);
		const edit = async (control: string, value: string) => postSettings({ csrf: await csrfFromPage(), control, value });
		const chats = await edit("modules.telegram.allowedChatIds", "-100123, 123, 123");
		check("Telegram chat IDs round-trip and deduplicate", chats.status === 303 &&
			reloadProfile("editor").config.config.modules.telegram.allowedChatIds.join(",") === "-100123,123");
		check("saved section reopens", (await (await fetch(new URL(chats.headers.get("location") ?? "/", baseUrl))).text())
			.includes('class="module" open><summary>Telegram'));
		check("out of range module port rejected", (await edit("modules.grafana.port", "65536")).status === 400);
		check("module form saves", (await edit("modules.grafana.port", "4329")).status === 303 &&
			reloadProfile("editor").config.config.modules.grafana.port === 4329);
		const key = "secret:GROQ_API_KEY";
		const envFile = path.join(editorDir, ".env");
		fs.writeFileSync(envFile, "OTHER=keep\nGROQ_API_KEY=old\n");
		check("reject arbitrary env writes", (await edit("secret:NODE_OPTIONS", "test")).status === 400);
		check("reject env injection", (await edit(key, "key\nOTHER=changed")).status === 400);
		const secret = "private-example-$&-#-value";
		check("rotate key privately", (await edit(key, secret)).status === 303 &&
			readText(envFile) === `OTHER=keep\nGROQ_API_KEY='${secret}'\n` &&
			(fs.statSync(envFile).mode & 0o777) === 0o600);
		const refreshed = await (await fetch(settingsUrl)).text();
		check("only key presence returns to browser", refreshed.includes("Set in .env") && !refreshed.includes("private-example"));
		check("key absent from config and backups", !readText(path.join(editorDir, "alive.config.json")).includes(secret) &&
			!fs.readdirSync(editorBackupDir).some(name => name.startsWith(".env-")));
		fs.unlinkSync(envFile);
		fs.symlinkSync(editorSoulFile, envFile);
		check("reject symlinked env file", (await edit(key, secret)).status === 400);
		fs.unlinkSync(envFile);
	} finally {
		await dashboard.close();
	}
	check("serving the read-only pages wrote nothing to the state dir", before === afterReadOnlyServing);

	section("summary");
	if (failures > 0) {
		process.stdout.write(`\n${failures} check(s) failed\n`);
		process.exitCode = 1;
		return;
	}
	process.stdout.write("\nall dashboard checks passed\n");
}

main().catch((error) => {
	process.stderr.write(`dashboard test crashed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
	process.exitCode = 1;
});
