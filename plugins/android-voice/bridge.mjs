import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import path from "node:path";
import { transcribeWithGroq } from "../../dist/modules/telegram/voice-transcription.js";
import { EventStore } from "../../dist/store/events.js";
import { HistoryStore } from "../../dist/store/history.js";

const digest = value => createHash("sha256").update(value).digest();
const maxBytes = 4 * 1024 * 1024;
const THREAD = "android-voice:phone";
const DEFAULT_REPLY_TTL_MS = 10 * 60_000;
const MAX_PENDING_REPLIES = 100;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const HISTORY_DEFAULT_LIMIT = 100;
const HISTORY_MAX_LIMIT = 500;
const OPERATOR_THREAD = id => `local:agent:${id}:operator`;
const SESSION_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const cleanSession = value => {
	const text = typeof value === "string" ? value.trim() : "";
	return SESSION_RE.test(text) ? text : "";
};

async function decodeNote(body, type) {
	let audio = body, jpeg, label, agent, session;
	if (type.startsWith("multipart/form-data;")) {
		const form = await new Response(body, { headers: { "content-type": type } }).formData();
		const image = form.get("image");
		if (image?.type !== "image/jpeg") return null;
		jpeg = Buffer.from(await image.arrayBuffer());
		if (jpeg.length < 6 || jpeg.readUIntBE(0, 3) !== 0xffd8ff || jpeg.readUInt16BE(jpeg.length - 2) !== 0xffd9) return null;
		label = image.name === "screen.jpg" ? "Скриншот" : "Фото";
		const recording = form.get("audio");
		audio = recording === null ? null : Buffer.from(await recording.arrayBuffer());
		const target = form.get("agent");
		agent = typeof target === "string" ? target.trim() : undefined;
		const thread = form.get("session");
		session = typeof thread === "string" ? thread.trim() : undefined;
	}
	if (audio && audio.toString("ascii", 4, 8) !== "ftyp") return null;
	return { audio, jpeg, label, agent, session };
}

async function saveImage(ctx, id, jpeg) {
	const relative = `android-images/${id}.jpg`;
	if (ctx.workspaceFiles) {
		await ctx.workspaceFiles.writeFile(path.posix.join(ctx.workspaceFiles.rootDir, relative), jpeg);
	} else {
		const file = path.join(ctx.paths.workspaceDir, relative);
		await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
		await writeFile(file, jpeg, { flag: "wx", mode: 0o600 });
	}
	return { path: relative, mime: "image/jpeg", bytes: jpeg.length };
}

function oneLine(value, max = 160) {
	const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
	return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

function formatAgeRu(ms) {
	if (!Number.isFinite(ms) || ms < 0) return "";
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds} с`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes} мин`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours} ч`;
	return `${Math.floor(hours / 24)} д`;
}

function readJsonSafe(file) {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** Pid liveness with a recycled-pid guard, mirroring `snapshotRuntime` in the core daemon. */
function pidLooksLikeRuntime(pid, configPath) {
	let cmdline;
	try {
		cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean);
	} catch {
		return true; // No procfs (or unreadable): cannot tell, keep the historical pid-only answer.
	}
	if (cmdline.length === 0) return true;
	const isEntry = arg => {
		const base = path.basename(arg);
		return base === "index.js" || base === "index.ts";
	};
	if (!cmdline.some(isEntry)) return false;
	if (!configPath) return true;
	const wanted = path.resolve(configPath);
	const flagIndex = cmdline.indexOf("--config");
	const inline = cmdline.find(arg => arg.startsWith("--config="));
	const configured = flagIndex >= 0 ? cmdline[flagIndex + 1] : inline?.slice("--config=".length);
	if (configured !== undefined) {
		if (!configured) return false;
		if (path.isAbsolute(configured)) return path.resolve(configured) === wanted;
		try {
			return path.resolve(realpathSync(`/proc/${pid}/cwd`), configured) === wanted;
		} catch {
			return true;
		}
	}
	try {
		const cwd = realpathSync(`/proc/${pid}/cwd`);
		let wantedDir = path.dirname(wanted);
		try {
			wantedDir = realpathSync(wantedDir);
		} catch {}
		return cwd === wantedDir;
	} catch {
		return true;
	}
}

function defaultPidAlive(pid, configPath) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
	} catch (err) {
		if (err?.code !== "EPERM") return false;
	}
	return pidLooksLikeRuntime(pid, configPath);
}

function readRuntimeState(stateDir) {
	if (!stateDir) return null;
	const runtime = readJsonSafe(path.join(stateDir, "runtime.json"));
	return runtime && Number.isInteger(runtime.pid) ? runtime : null;
}

/** Last completed run record, read from a bounded tail of runs.jsonl (never the whole file). */
function readLastRun(stateDir) {
	if (!stateDir) return null;
	const file = path.join(stateDir, "runs", "runs.jsonl");
	try {
		const { size } = statSync(file);
		if (size === 0) return null;
		const length = Math.min(size, 256 * 1024);
		const buffer = Buffer.alloc(length);
		const fd = openSync(file, "r");
		try {
			readSync(fd, buffer, 0, length, size - length);
		} finally {
			closeSync(fd);
		}
		const lines = buffer.toString("utf8").split("\n");
		for (let i = lines.length - 1; i >= 0; i--) {
			if (!lines[i]?.trim()) continue;
			try {
				const parsed = JSON.parse(lines[i]);
				return parsed && typeof parsed === "object" ? parsed : null;
			} catch {
				// Partial first line of the tail window (or a torn write): keep scanning older lines.
			}
		}
		return null;
	} catch {
		return null;
	}
}

function lastRunPart(lastRun) {
	if (!lastRun || !Number.isFinite(lastRun.index)) return "";
	const events = Array.isArray(lastRun.events) ? lastRun.events : [];
	const title = oneLine(events.at(-1)?.title, 80);
	const detail = title || oneLine(typeof lastRun.stopReason === "string" ? lastRun.stopReason : "", 80);
	return detail ? `, последний запуск #${lastRun.index}: ${detail}` : "";
}

/**
 * Map one profile's runtime snapshot onto the Android contract vocabulary
 * (`running|idle|offline|error`, see HomeActivity's status switch).
 */
function deriveAgentView({ id, name, runtime, alive, enabled, lastRun, now }) {
	const view = (status, activity) => ({ id, name, status, activity: oneLine(activity, 200) });
	if (enabled === false) return view("offline", "Не в сети, отключён");
	if (!runtime) return view("offline", "Не в сети");
	if (!alive) {
		return runtime.status === "stopped"
			? view("offline", `Не в сети${lastRunPart(lastRun)}`)
			: view("error", oneLine(runtime.error, 120) || "Ошибка, процесс не запущен");
	}
	if (runtime.status === "error") return view("error", oneLine(runtime.error, 120) || "Ошибка запуска");
	const stalled = runtime.status === "stalled" ? runtime.runStalled : undefined;
	const isStalled = runtime.status === "stalled" || !!runtime.runStalled;
	if (isStalled) {
		const age = formatAgeRu(stalled?.ageMs);
		return view("error", `Завис run #${runtime.runIndex ?? "?"}${age ? `: нет тиков ${age}` : ""}`);
	}
	if (runtime.status === "paused-budget") return view("idle", "Пауза: бюджет");
	if (runtime.status === "starting") return view("running", "Запускается…");
	if (runtime.idling === true || runtime.status === "idle") {
		const waited = Number.isFinite(runtime.idleSince) ? formatAgeRu(now - runtime.idleSince) : "";
		return view("idle", `Ожидает${waited ? `, ${waited}` : ""}${lastRunPart(lastRun)}`);
	}
	const parts = [];
	if (runtime.activeTool && typeof runtime.activeTool.name === "string" && runtime.activeTool.name) {
		const age = Number.isFinite(runtime.activeTool.startedAt) ? formatAgeRu(now - runtime.activeTool.startedAt) : "";
		parts.push(`В работе: ${oneLine(runtime.activeTool.name, 60)}${age ? `, ${age}` : ""}`);
	} else {
		parts.push(Number.isFinite(runtime.runIndex) ? `run #${runtime.runIndex} в работе` : "В работе");
	}
	if (Number.isFinite(runtime.pending) && runtime.pending > 0) parts.push(`событий: ${runtime.pending}`);
	if (Number.isFinite(runtime.openThreads) && runtime.openThreads > 0) parts.push(`открытых тредов: ${runtime.openThreads}`);
	return view("running", parts.join(", "));
}

/** Normalize `ctx.runtimeStatus()` (the loop's live snapshot) to the runtime.json-like shape. */
function runtimeFromStatus(status) {
	if (!status || typeof status !== "object") return null;
	return {
		status: typeof status.status === "string" ? status.status : undefined,
		runId: status.currentRunId ?? status.runId,
		runIndex: status.runIndex,
		idling: status.idling === true,
		idleSince: status.idleSince,
		pending: Number.isFinite(status.pendingEvents) ? status.pendingEvents : status.pending,
		openThreads: Array.isArray(status.openThreads) ? status.openThreads.length : status.openThreads,
		activeTool: status.activeTool,
		runStalled: status.runStalled,
		error: status.error,
	};
}

export default function createModule({ options: { port = 4338, tlsDir, replyTtlMs, now, pidAlive } = {} } = {}) {
	const nowMs = typeof now === "function" ? now : Date.now;
	const replyTtl = Number.isFinite(replyTtlMs) && replyTtlMs > 0 ? replyTtlMs : DEFAULT_REPLY_TTL_MS;
	const checkPidAlive = typeof pidAlive === "function" ? pidAlive : defaultPidAlive;
	let server;
	let ctxRef;
	let remoteTimer;

	// Ephemeral (in-memory) reply store: the Android overlay polls for ~30 s, so a
	// reply only has to survive inside this process. A restart drops unclaimed
	// replies — the durable record of what the agent said stays in the outbox.
	const pendingById = new Map();
	const pendingByDedupe = new Map();
	const usedRemoteReplies = new Set();

	// Durable chat-like voice history (transcripts, replies and image paths).
	const historyRecords = new Map();
	let historyLoaded = false;
	let historyPathResolved;

	function historyPath() {
		if (historyPathResolved !== undefined) return historyPathResolved;
		const ctx = ctxRef ?? {};
		if (typeof ctx.moduleDir === "function") {
			try {
				historyPathResolved = path.join(ctx.moduleDir(), "history.jsonl");
			} catch {
				historyPathResolved = null;
			}
		} else if (ctx.paths?.stateDir) {
			historyPathResolved = path.join(ctx.paths.stateDir, "modules", "android-voice", "history.jsonl");
		} else {
			historyPathResolved = null;
		}
		return historyPathResolved;
	}

	function loadHistory() {
		if (historyLoaded) return;
		historyLoaded = true;
		const file = historyPath();
		if (!file || !existsSync(file)) return;
		try {
			for (const line of readFileSync(file, "utf8").split("\n")) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				try {
					const record = JSON.parse(trimmed);
					if (record && typeof record.id === "string") historyRecords.set(record.id, record);
				} catch {
					// Skip a torn line; other records stay readable.
				}
			}
		} catch {
			// A missing/unreadable history file starts empty.
		}
	}

	function persistHistory(record) {
		loadHistory();
		historyRecords.set(record.id, record);
		const file = historyPath();
		if (!file) return;
		try {
			mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
			appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
		} catch {
			// History is best-effort; never fail a voice delivery on a disk write.
		}
	}

	function rememberNote(pending, extras) {
		persistHistory({
			id: pending.id,
			ts: pending.createdAt,
			agent: pending.agent,
			agentName: pending.agentName,
			session: pending.session || null,
			transcript: pending.transcript,
			reply: pending.reply,
			replyAt: pending.replyAt ?? null,
			image: extras.image ?? null,
			label: extras.label ?? null,
		});
	}

	function rememberReply(id, text) {
		loadHistory();
		const record = historyRecords.get(id);
		if (!record) return;
		persistHistory({ ...record, reply: text, replyAt: nowMs() });
	}

	function listHistory(agentFilter, sessionFilter, limitInput) {
		loadHistory();
		const limit = Math.max(1, Math.min(HISTORY_MAX_LIMIT, Number.parseInt(limitInput ?? "", 10) || HISTORY_DEFAULT_LIMIT));
		let records = [...historyRecords.values()];
		if (agentFilter) records = records.filter(record => record.agent === agentFilter);
		if (sessionFilter) records = records.filter(record => record.session === sessionFilter);
		records.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
		return records.slice(-limit);
	}

	function prunePending() {
		const at = nowMs();
		for (const [id, pending] of pendingById) {
			if (at - pending.createdAt > replyTtl) {
				pendingById.delete(id);
				if (pendingByDedupe.get(pending.dedupeKey) === id) pendingByDedupe.delete(pending.dedupeKey);
			}
		}
		while (pendingById.size > MAX_PENDING_REPLIES) {
			const oldestId = pendingById.keys().next().value;
			const oldest = pendingById.get(oldestId);
			pendingById.delete(oldestId);
			if (oldest && pendingByDedupe.get(oldest.dedupeKey) === oldestId) pendingByDedupe.delete(oldest.dedupeKey);
		}
	}

	/** First tool reply locks a note; send_message replies may be overwritten by a later tool reply. */
	function setReply(id, text, source) {
		prunePending();
		const pending = pendingById.get(id);
		if (!pending) return false;
		if (pending.replySource === "tool") return true;
		if (pending.reply === text && pending.replySource === source) return true;
		pending.reply = text;
		pending.replySource = source;
		pending.replyAt = nowMs();
		rememberReply(id, text);
		return true;
	}

	function oldestPendingId(unlockedOnly) {
		prunePending();
		for (const [id, pending] of pendingById) {
			if (!unlockedOnly || pending.replySource !== "tool") return id;
		}
		return undefined;
	}

	/** Oldest note with no reply yet — the target of a bare send_message to the phone thread. */
	function oldestUnansweredId() {
		prunePending();
		for (const [id, pending] of pendingById) {
			if (pending.reply === null && !pending.remote) return id;
		}
		return undefined;
	}

	/**
	 * Managed agents answer voice notes in their operator thread; the reply lands in
	 * that agent's local history file. Attach the newest unattached outbound record
	 * to the oldest matching pending note.
	 */
	function refreshRemoteReplies() {
		const ctx = ctxRef ?? {};
		const roots = agentsRoots(ctx);
		const managed = discoverManagedAgents(roots);
		const byAgent = new Map();
		for (const [id, pending] of pendingById) {
			if (!pending.remote || pending.reply !== null) continue;
			const list = byAgent.get(pending.agent) ?? [];
			list.push(pending);
			byAgent.set(pending.agent, list);
		}
		for (const [agentId, notes] of byAgent) {
			const agent = managed.get(agentId);
			if (!agent) continue;
			notes.sort((a, b) => a.createdAt - b.createdAt);
			const earliest = notes[0].createdAt;
			let records;
			try {
				records = HistoryStore.open(agent.stateDir).query({
					thread: OPERATOR_THREAD(agentId),
					module: "local",
					direction: "outbound",
					since: earliest - 50,
					order: "asc",
					limit: 200,
				});
			} catch {
				continue;
			}
			for (const record of records) {
				if (!record?.id || usedRemoteReplies.has(record.id)) continue;
				const text = typeof record.text === "string" ? record.text.trim() : "";
				if (!text) continue;
				const target = notes.find(note => note.reply === null && (Number(record.ts) || 0) >= note.createdAt - 50);
				if (!target) continue;
				usedRemoteReplies.add(record.id);
				setReply(target.id, text, "agent");
			}
		}
	}

	const voiceReplyTool = {
		name: "voice_reply",
		label: "Voice reply (phone overlay)",
		description:
			"Fast answer to the Slava Companion phone overlay (android-voice). Stores text as the reply the phone " +
			"polls after a voice note, without waiting for a chat delivery round-trip. Pass `id` from the event " +
			"payload (`voiceReplyId`) when several notes are pending; without `id` it answers the oldest pending note. " +
			"Send one concise final answer, the first voice_reply locks the note. `send_message` to thread " +
			`${THREAD} also delivers here and settles the thread; if you use voice_reply, call close_thread afterwards.`,
		parameters: {
			type: "object",
			properties: {
				text: { type: "string", description: "The short answer shown in the phone overlay." },
				id: { type: "string", description: "Pending voice note id (payload voiceReplyId). Omit for the oldest pending note." },
			},
			required: ["text"],
			additionalProperties: false,
		},
		execute: async (_toolCallId, params) => {
			const text = typeof params?.text === "string" ? params.text.trim() : "";
			if (!text) throw new Error("voice_reply requires non-empty text");
			prunePending();
			const requested = typeof params?.id === "string" && params.id.trim() ? params.id.trim() : null;
			const id = requested ?? oldestPendingId(true);
			if (!id || !pendingById.has(id)) {
				throw new Error(requested
					? `voice_reply: unknown or expired voice note id ${requested}`
					: "voice_reply: no pending phone voice note");
			}
			const alreadyLocked = pendingById.get(id).replySource === "tool";
			setReply(id, text, "tool");
			return {
				content: [{
					type: "text",
					text: alreadyLocked
						? `Phone overlay note ${id} already has a voice_reply; the first tool reply wins.`
						: `Reply stored for the phone overlay (id ${id}). Close thread ${THREAD} if you have not answered it with send_message.`,
				}],
				details: { id, overlay: true, alreadyAnswered: alreadyLocked },
			};
		},
	};

	function agentsRoots(ctx) {
		const roots = [];
		const add = root => {
			if (root && !roots.includes(root)) roots.push(root);
		};
		const cfg = ctx?.config ?? {};
		const paths = ctx?.paths ?? {};
		const configured = typeof cfg.agentsDirectory === "string" && cfg.agentsDirectory.trim() ? cfg.agentsDirectory.trim() : "";
		if (configured) add(path.resolve(paths.rootDir ?? ".", configured));
		const rootConfigPath = typeof cfg.rootConfigPath === "string" && cfg.rootConfigPath.trim() ? cfg.rootConfigPath.trim() : "";
		if (rootConfigPath) {
			// A managed profile's own agentsRoot() points at its private state dir;
			// the shared registry lives with the root profile (see agent-messaging).
			const absolute = path.resolve(paths.rootDir ?? ".", rootConfigPath);
			const rootDir = path.dirname(absolute);
			const rootConfig = readJsonSafe(absolute);
			if (typeof rootConfig?.agentsDirectory === "string" && rootConfig.agentsDirectory.trim()) {
				add(path.resolve(rootDir, rootConfig.agentsDirectory.trim()));
			} else if (typeof rootConfig?.stateDir === "string" && rootConfig.stateDir.trim()) {
				add(path.join(path.resolve(rootDir, rootConfig.stateDir.trim()), "agents"));
			} else {
				add(path.join(rootDir, ".alive", "agents"));
			}
		}
		if (paths.stateDir) add(path.join(paths.stateDir, "agents"));
		return roots;
	}

	function selfAgentId(ctx, roots) {
		const cfg = ctx?.config ?? {};
		if (!(typeof cfg.rootConfigPath === "string" && cfg.rootConfigPath.trim())) return "main";
		const wanted = ctx?.paths?.configPath ? path.resolve(ctx.paths.configPath) : null;
		if (wanted) {
			for (const root of roots) {
				let entries;
				try {
					entries = readdirSync(root, { withFileTypes: true });
				} catch {
					continue;
				}
				for (const entry of entries) {
					if (entry.isDirectory() && path.resolve(path.join(root, entry.name, "alive.config.json")) === wanted) return entry.name;
				}
			}
		}
		return "main";
	}

	function discoverManagedAgents(roots) {
		const byId = new Map();
		for (const root of roots) {
			let entries;
			try {
				entries = readdirSync(root, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (!entry.isDirectory() || !AGENT_ID_RE.test(entry.name) || byId.has(entry.name)) continue;
				const directory = path.join(root, entry.name);
				const configPath = path.join(directory, "alive.config.json");
				if (!existsSync(configPath)) continue;
				const cfg = readJsonSafe(configPath) ?? {};
				const stateDir = typeof cfg.stateDir === "string" && cfg.stateDir.trim()
					? path.resolve(directory, cfg.stateDir.trim())
					: path.join(directory, "state");
				byId.set(entry.name, {
					id: entry.name,
					name: typeof cfg.name === "string" && cfg.name.trim() ? cfg.name.trim() : entry.name,
					configPath,
					stateDir,
					enabled: cfg.enabled !== false,
				});
			}
		}
		return byId;
	}

	function ownDisplayName(ctx, ownId) {
		const cfg = ctx?.config ?? {};
		return typeof cfg.name === "string" && cfg.name.trim() ? cfg.name.trim() : (ownId === "main" ? "Slava" : ownId);
	}

	function resolveTarget(ctx, requested) {
		const roots = agentsRoots(ctx);
		const ownId = selfAgentId(ctx, roots);
		const raw = typeof requested === "string" ? requested.trim() : "";
		const id = raw || ownId;
		if (!AGENT_ID_RE.test(id)) return { error: 400 };
		if (id === ownId || (id === "main" && ownId === "main")) {
			return { id: ownId, name: ownDisplayName(ctx, ownId), local: true };
		}
		const agent = discoverManagedAgents(roots).get(id);
		if (!agent) return { error: 404 };
		return { id, name: agent.name, local: false, agent };
	}

	function listAgents() {
		const ctx = ctxRef ?? {};
		const at = nowMs();
		const roots = agentsRoots(ctx);
		const ownId = selfAgentId(ctx, roots);
		const cfg = ctx.config ?? {};
		const ownName = ownDisplayName(ctx, ownId);
		let ownRuntime = null;
		try {
			ownRuntime = runtimeFromStatus(ctx.runtimeStatus?.());
		} catch {
			ownRuntime = null;
		}
		let ownAlive = true;
		if (!ownRuntime && ctx.paths?.stateDir) {
			ownRuntime = readRuntimeState(ctx.paths.stateDir);
			ownAlive = ownRuntime ? checkPidAlive(ownRuntime.pid, ctx.paths.configPath) : false;
		}
		const views = new Map();
		views.set(ownId, ownRuntime
			? deriveAgentView({
				id: ownId, name: ownName, runtime: ownRuntime, alive: ownAlive,
				enabled: cfg.enabled !== false, lastRun: readLastRun(ctx.paths?.stateDir), now: at,
			})
			: { id: ownId, name: ownName, status: "idle", activity: "Ожидает" });
		const managed = discoverManagedAgents(roots);
		for (const id of [...managed.keys()].sort()) {
			if (id === "main" || id === ownId) continue; // the root profile owns the `main` id
			const agent = managed.get(id);
			const runtime = readRuntimeState(agent.stateDir);
			views.set(id, deriveAgentView({
				id: agent.id, name: agent.name, runtime,
				alive: runtime ? checkPidAlive(runtime.pid, agent.configPath) : false,
				enabled: agent.enabled, lastRun: readLastRun(agent.stateDir), now: at,
			}));
		}
		return [...views.values()].sort((a, b) => {
			if (a.id === "main") return -1;
			if (b.id === "main") return 1;
			return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
		});
	}

	function deliverToAgent(ctx, target, { id, dedupeKey, text, image }) {
		const deliveredText = image
			? `${text}\n[image saved: ${image.path} (read this local file to see the image)]`
			: text;
		if (target.local) {
			ctx.userMessage({
				text: deliveredText,
				thread: THREAD,
				author: "Slava Companion",
				expectsReply: true,
				wake: true,
				payload: {
					...(image ? { image } : {}),
					voiceReplyId: id,
					replyInstruction: `Answer fast in the phone overlay: call voice_reply with id=${id} and then close_thread, or send_message to thread ${THREAD}.`,
				},
				meta: { voiceReplyId: id },
				dedupeKey,
			});
			return null;
		}
		const stateDir = target.agent.stateDir;
		const thread = OPERATOR_THREAD(target.id);
		const eventId = `voice-${randomUUID()}`;
		const event = EventStore.open(stateDir).append({
			id: eventId,
			ts: nowMs(),
			kind: "user_message",
			source: "android-voice",
			priority: "normal",
			title: "message from Slava Companion",
			text: deliveredText,
			thread,
			expectsReply: true,
			wake: true,
			payload: {
				...(image ? { image } : {}),
				voiceReplyId: id,
				agentId: target.id,
				replyInstruction: "Answer briefly with send_message to this thread; the phone overlay reads your reply.",
			},
			meta: { author: "Slava Companion", module: "android-voice", recipientAgentId: target.id, voiceReplyId: id },
			dedupeKey,
		});
		try {
			HistoryStore.open(stateDir).append({
				id: eventId,
				thread,
				module: "local",
				direction: "inbound",
				ts: event.ts,
				author: "Slava Companion",
				authorId: "main",
				text: deliveredText,
				messageId: eventId,
				meta: { channel: "local", senderId: "main", recipientAgentId: target.id, voiceReplyId: id },
			});
			HistoryStore.open(stateDir).upsertThread({
				thread,
				module: "local",
				title: `Operator ↔ ${target.name}`,
				participants: ["main", target.id],
				meta: { recipientAgentId: target.id },
			});
		} catch {
			// History is a convenience; the inbox append already delivered the note.
		}
		return eventId;
	}

	return {
		name: "android-voice",
		kind: "chat",
		status: () => ({ port: server?.address()?.port, pendingVoiceReplies: pendingById.size }),
		handles: message => message?.thread === THREAD,
		tools: () => [voiceReplyTool],
		async start(ctx) {
			ctxRef = ctx;
			historyLoaded = false;
			historyPathResolved = undefined;
			remoteTimer = setInterval(() => {
				try {
					refreshRemoteReplies();
				} catch {
					// Polling never kills the bridge; the next request retries.
				}
			}, 1500);
			remoteTimer.unref?.();
			ctx.onOutbound?.(async message => {
				if (message?.thread !== THREAD) return;
				const text = typeof message.text === "string" ? message.text.trim() : "";
				if (!text) return;
				const id = oldestUnansweredId();
				if (id) setReply(id, text, "message");
			});
			const token = process.env.ALIVE_VOICE_TOKEN?.trim();
			const apiKey = process.env.GROQ_API_KEY?.trim();
			if (!token || token.length < 32 || !apiKey) {
				throw new Error("Set ALIVE_VOICE_TOKEN (32+ characters) and GROQ_API_KEY");
			}
			const expected = digest(`Bearer ${token}`);
			const settings = { requestTimeout: 30000 };
			server = tlsDir ? createSecureServer({
				...settings, key: readFileSync(`${tlsDir}/voice.key`), cert: readFileSync(`${tlsDir}/voice.crt`),
			}) : createServer(settings);
			server.on("request", async (req, res) => {
				const end = status => res.writeHead(status, { connection: "close" }).end();
				const json = (status, body) => res.writeHead(status, {
					"content-type": "application/json", connection: "close",
				}).end(JSON.stringify(body));
				let url;
				try {
					url = new URL(req.url ?? "/", "http://127.0.0.1");
				} catch {
					return end(404);
				}
				if (url.pathname !== "/voice") return end(404);
				if (!timingSafeEqual(expected, digest(req.headers.authorization ?? ""))) return end(401);
				if (req.method === "GET") {
					if (url.searchParams.has("reply")) {
						prunePending();
						try {
							refreshRemoteReplies();
						} catch {
							// Keep the local reply state even if an agent history is unreadable.
						}
						const pending = pendingById.get(url.searchParams.get("reply") ?? "");
						return json(200, { reply: pending?.reply ?? null });
					}
					if (url.searchParams.get("history") === "1") {
						try {
							refreshRemoteReplies();
						} catch {
							// History still serves what is already stored.
						}
						const agent = url.searchParams.get("agent")?.trim() || "";
						if (agent && !AGENT_ID_RE.test(agent)) return end(400);
						const requestedSession = url.searchParams.get("session")?.trim() || "";
						const session = cleanSession(requestedSession);
						if (requestedSession && !session) return end(400);
						return json(200, { messages: listHistory(agent, session, url.searchParams.get("limit")) });
					}
					if (url.searchParams.get("agents") === "1") {
						try {
							return json(200, { agents: listAgents() });
						} catch {
							return json(200, { agents: [] });
						}
					}
					return end(404);
				}
				if (req.method !== "POST") return end(404);
				const type = req.headers["content-type"] ?? "";
				if (type !== "audio/mp4" && !type.startsWith("multipart/form-data;")) return end(415);
				if (Number(req.headers["content-length"]) > maxBytes) return end(413);
				try {
					const chunks = [];
					let size = 0;
					for await (const chunk of req.iterator({ destroyOnReturn: false })) {
						size += chunk.length;
						if (size > maxBytes) return end(413);
						chunks.push(chunk);
					}
					const body = Buffer.concat(chunks);
					const note = await decodeNote(body, type).catch(() => null);
					if (!note) return end(400);
					const { audio, jpeg, label } = note;
					const requestedAgent = url.searchParams.get("agent") ?? req.headers["x-alive-agent"] ?? note.agent ?? "";
					const target = resolveTarget(ctx, requestedAgent);
					if (target.error) return end(target.error);
					const session = cleanSession(url.searchParams.get("session") ?? req.headers["x-alive-session"] ?? note.session ?? "");
					const ownId = selfAgentId(ctx, agentsRoots(ctx));
					const bodyHash = digest(body).toString("hex");
					const dedupeKey = target.local && target.id === ownId && !session
						? `android-voice:${bodyHash}`
						: `android-voice:${target.id}${session ? `:${session}` : ""}:${bodyHash}`;
					prunePending();
					const existingId = pendingByDedupe.get(dedupeKey);
					const existing = pendingById.get(existingId);
					if (existing) return json(200, { id: existingId, transcript: existing.transcript });
					const speech = audio ? await transcribeWithGroq({ audio, apiKey, mimeType: "audio/mp4", signal: ctx.signal }) : "";
					const text = jpeg ? [label, speech].filter(Boolean).join(": ") : speech;
					ctx.signal.throwIfAborted();
					const id = randomUUID();
					const image = jpeg ? await saveImage(ctx, id, jpeg) : null;
					const pending = {
						id, dedupeKey, transcript: text, createdAt: nowMs(), reply: null, replySource: null,
						replyAt: null, agent: target.id, agentName: target.name, remote: !target.local,
						session,
					};
					pendingById.set(id, pending);
					pendingByDedupe.set(dedupeKey, id);
					prunePending();
					try {
						deliverToAgent(ctx, target, { id, dedupeKey, text, image });
						rememberNote(pending, { image, label: label ?? null });
					} catch (err) {
						pendingById.delete(id);
						if (pendingByDedupe.get(dedupeKey) === id) pendingByDedupe.delete(dedupeKey);
						throw err;
					}
					return json(200, { id, transcript: text });
				} catch {
					return end(502);
				}
			});
			server.listen(port, "127.0.0.1");
			await once(server, "listening");
		},
		async stop() {
			if (remoteTimer) {
				clearInterval(remoteTimer);
				remoteTimer = undefined;
			}
			if (!server?.listening) return;
			await new Promise(resolve => {
				server.close(resolve);
				server.closeAllConnections();
			});
		},
	};
}
