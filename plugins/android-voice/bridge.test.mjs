import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import createModule from "./bridge.mjs";

const TOKEN = "a".repeat(32);

function makeCtx(extra = {}) {
	const messages = [];
	const outbound = [];
	return {
		messages,
		outbound,
		ctx: {
			signal: new AbortController().signal,
			userMessage: m => messages.push(m),
			onOutbound: handler => {
				outbound.push(handler);
				return () => {};
			},
			...extra,
		},
	};
}

async function startBridge(t, ctx, options = {}) {
	process.env.ALIVE_VOICE_TOKEN = TOKEN;
	process.env.GROQ_API_KEY = "test";
	const bridge = createModule({ options: { port: 0, ...options } });
	await bridge.start(ctx);
	t.after(() => bridge.stop());
	return bridge;
}

function api(bridge) {
	// Captured before tests mock globalThis.fetch for Groq: client calls must stay real.
	const transport = globalThis.fetch;
	const base = `http://127.0.0.1:${bridge.status().port}/voice`;
	const headers = token => ({ authorization: `Bearer ${token}` });
	return {
		post: (body, token = TOKEN) => transport(base, {
			method: "POST", body,
			headers: { ...headers(token), "content-type": "audio/mp4" },
		}),
		get: async (query, token = TOKEN) =>
			transport(`${base}${query}`, { headers: headers(token) }),
		reply: async (id, token) => {
			const res = await transport(`${base}?reply=${encodeURIComponent(id)}`, { headers: headers(token ?? TOKEN) });
			return { status: res.status, body: res.status === 200 ? await res.json() : null };
		},
	};
}

test("overlay accepts a standalone screenshot or rear photo with speech and saves only the JPEG", async t => {
	const workspaceDir = mkdtempSync(path.join(tmpdir(), "alive-shot-"));
	t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
	const { ctx, messages } = makeCtx({ paths: { workspaceDir } });
	const bridge = await startBridge(t, ctx);
	const transport = globalThis.fetch;
	const groq = t.mock.method(globalThis, "fetch", async (_, { body }) => {
		assert.equal(await body.get("file").text(), "0000ftypM4A ");
		return Response.json({ text: "Что это?" });
	});
	const jpeg = Buffer.from("ffd8ffe000044142ffd9", "hex");
	const post = (name, data, audio) => {
		const body = new FormData();
		body.append("image", new Blob([data], { type: "image/jpeg" }), name);
		if (audio) body.append("audio", new Blob([audio], { type: "audio/mp4" }), "voice.m4a");
		return transport(`http://127.0.0.1:${bridge.status().port}/voice`, {
			method: "POST", body, headers: { authorization: `Bearer ${TOKEN}` },
		});
	};
	assert.equal((await post("photo.jpg", "invalid")).status, 400);
	assert.equal((await post("photo.jpg", jpeg, "invalid")).status, 400);
	const screen = await (await post("screen.jpg", jpeg)).json();
	assert.equal(screen.transcript, "Скриншот");
	assert.equal(groq.mock.callCount(), 0);
	const photo = await (await post("photo.jpg", jpeg, "0000ftypM4A ")).json();
	assert.equal(photo.transcript, "Фото: Что это?");
	assert.equal(groq.mock.callCount(), 1);
	assert.equal(messages.length, 2);
	for (const { payload, text } of messages) {
		assert.equal(payload.image.path, `android-images/${payload.voiceReplyId}.jpg`);
		assert.ok(text.includes(payload.image.path));
		assert.deepEqual(readFileSync(path.join(workspaceDir, payload.image.path)), jpeg);
	}
});

test("authenticated M4A wakes Alive, returns {id}, and voice_reply answers the overlay poll", async t => {
	const { ctx, messages } = makeCtx();
	const bridge = await startBridge(t, ctx);
	const { post, get, reply } = api(bridge);
	const audio = Buffer.from("0000ftypM4A ");
	const realFetch = globalThis.fetch;
	const groq = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
	t.after(() => {
		globalThis.fetch = realFetch;
	});

	assert.equal((await post(audio, "wrong")).status, 401);
	assert.equal((await post("bad")).status, 400);
	assert.equal((await post(Buffer.alloc(4194305))).status, 413);
	assert.equal(groq.mock.callCount(), 0);
	assert.equal((await post(audio)).status, 502);
	assert.equal(messages.length, 0);

	groq.mock.mockImplementation(async (_, { body }) => {
		assert.deepEqual(Buffer.from(await body.get("file").arrayBuffer()), audio);
		return Response.json({ text: "Запиши задачу" });
	});

	assert.equal((await get("?reply=whatever", "wrong")).status, 401);
	assert.equal((await get("")).status, 404);
	assert.deepEqual(await reply("no-such-id"), { status: 200, body: { reply: null } });

	const created = await post(audio);
	assert.equal(created.status, 200);
	const { id, transcript } = await created.json();
	assert.equal(transcript, "Запиши задачу");
	assert.match(id, /^[0-9a-f-]{36}$/);
	assert.equal(messages.length, 1);
	assert.equal(messages[0].text, "Запиши задачу");
	assert.equal(messages[0].wake, true);
	assert.equal(messages[0].expectsReply, true);
	assert.equal(messages[0].thread, "android-voice:phone");
	assert.equal(messages[0].payload.voiceReplyId, id);
	assert.equal(messages[0].meta.voiceReplyId, id);
	assert.match(messages[0].dedupeKey, /^android-voice:[0-9a-f]{64}$/);

	assert.deepEqual(await reply(id), { status: 200, body: { reply: null } });

	const [tool] = bridge.tools(ctx);
	assert.equal(tool.name, "voice_reply");
	await assert.rejects(tool.execute("t1", { text: "  " }), /non-empty/);
	await assert.rejects(tool.execute("t1", { text: "x", id: "missing" }), /unknown or expired/);
	const answered = await tool.execute("t1", { text: "  Готово  ", id });
	assert.match(answered.content[0].text, new RegExp(id));
	assert.equal(answered.details.id, id);
	assert.deepEqual(await reply(id), { status: 200, body: { reply: "Готово" } });

	const locked = await tool.execute("t2", { text: "Передумал", id });
	assert.match(locked.content[0].text, /already has a voice_reply/);
	assert.deepEqual(await reply(id), { status: 200, body: { reply: "Готово" } });
	await assert.rejects(tool.execute("t3", { text: "ещё" }), /no pending/);

	// Idempotent retry of the same audio: same id, no second wake, no second Groq call.
	const callsBefore = groq.mock.callCount();
	const retried = await post(audio);
	assert.equal(retried.status, 200);
	assert.deepEqual(await retried.json(), { id, transcript });
	assert.equal(messages.length, 1);
	assert.equal(groq.mock.callCount(), callsBefore);
});

test("send_message to android-voice:phone answers the oldest unanswered note (FIFO)", async t => {
	const { ctx, outbound } = makeCtx();
	const bridge = await startBridge(t, ctx);
	const { post, reply } = api(bridge);
	const audioA = Buffer.from("0000ftypAAAA");
	const audioB = Buffer.from("0000ftypBBBB");
	const realFetch = globalThis.fetch;
	t.mock.method(globalThis, "fetch", async () => Response.json({ text: "Слушай" }));
	t.after(() => {
		globalThis.fetch = realFetch;
	});

	assert.equal(bridge.handles({ thread: "android-voice:phone" }), true);
	assert.equal(bridge.handles({ thread: "telegram:1" }), false);
	assert.equal(outbound.length, 1);

	const idA = (await (await post(audioA)).json()).id;
	const idB = (await (await post(audioB)).json()).id;
	assert.notEqual(idA, idB);

	const [deliver] = outbound;
	await deliver({ thread: "telegram:1", text: "чужой канал" });
	assert.deepEqual((await reply(idA)).body, { reply: null });

	await deliver({ thread: "android-voice:phone", text: "Первый ответ" });
	assert.deepEqual((await reply(idA)).body, { reply: "Первый ответ" });
	assert.deepEqual((await reply(idB)).body, { reply: null });

	await deliver({ thread: "android-voice:phone", text: "Второй ответ" });
	assert.deepEqual((await reply(idA)).body, { reply: "Первый ответ" });
	assert.deepEqual((await reply(idB)).body, { reply: "Второй ответ" });

	// voice_reply without id targets the oldest note not locked by a tool reply.
	const [tool] = bridge.tools(ctx);
	const result = await tool.execute("t1", { text: "Финальный" });
	assert.equal(result.details.id, idA);
	assert.deepEqual((await reply(idA)).body, { reply: "Финальный" });
});

test("GET ?agents=1 lists the root profile and managed agents with real runtime activity", async t => {
	const root = mkdtempSync(path.join(tmpdir(), "alive-voice-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const now = 1_800_000_000_000;
	const stateDir = path.join(root, ".alive");
	const writeJson = (file, value) => {
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(value));
	};
	const agent = (id, config, runtime, lastRun) => {
		const dir = path.join(stateDir, "agents", id);
		writeJson(path.join(dir, "alive.config.json"), config);
		if (runtime) writeJson(path.join(dir, "state", "runtime.json"), runtime);
		if (lastRun) {
			mkdirSync(path.join(dir, "state", "runs"), { recursive: true });
			writeFileSync(
				path.join(dir, "state", "runs", "runs.jsonl"),
				`${JSON.stringify({ index: 1, stopReason: "slept", finishedAt: now - 9000, events: [] })}\n${JSON.stringify(lastRun)}\n`,
			);
		}
	};

	agent("dev", { name: "Разработчик", stateDir: path.join(stateDir, "agents", "dev", "state"), enabled: true },
		{ pid: process.pid, status: "idle", runIndex: 5, idleSince: now - 600_000, lastTickAt: now, pending: 0 },
		{ index: 5, stopReason: "slept", finishedAt: now - 1000, events: [{ kind: "user_message", thread: "telegram:1", title: "Пришлите отчёт" }] });
	agent("analyst", { name: "Аналитик", stateDir: path.join(stateDir, "agents", "analyst", "state"), enabled: true },
		{ pid: 424242, status: "working", runIndex: 9, lastTickAt: now - 3_600_000 });
	agent("sleeper", { name: "Спящий", stateDir: path.join(stateDir, "agents", "sleeper", "state"), enabled: true },
		{ pid: 424243, status: "stopped", runIndex: 2, lastTickAt: now - 86_400_000 });
	agent("disabled-one", { name: "Выключенный", stateDir: path.join(stateDir, "agents", "disabled-one", "state"), enabled: false },
		{ pid: 424244, status: "stopped", runIndex: 1 });
	agent("main", { name: "Тень главного", stateDir: path.join(stateDir, "agents", "main", "state"), enabled: true },
		{ pid: process.pid, status: "working", runIndex: 1 });
	mkdirSync(path.join(stateDir, "agents", "no-config"), { recursive: true });
	assert.equal(existsSync(path.join(stateDir, "agents", "no-config", "alive.config.json")), false);

	const { ctx } = makeCtx({
		config: { name: "Slava", agentsDirectory: "", rootConfigPath: "", enabled: true },
		paths: { rootDir: root, stateDir, configPath: path.join(root, "alive.config.json") },
		runtimeStatus: () => ({
			status: "working", currentRunId: "run-7", runIndex: 7, pendingEvents: 2,
			openThreads: ["android-voice:phone"], idling: false,
			activeTool: { name: "bash", startedAt: now - 120_000 },
		}),
	});
	const bridge = await startBridge(t, ctx, { now: () => now, pidAlive: pid => pid === process.pid });
	const { get } = api(bridge);

	assert.equal((await get("?agents=1", "wrong")).status, 401);
	const res = await get("?agents=1");
	assert.equal(res.status, 200);
	const { agents } = await res.json();
	assert.deepEqual(agents.map(a => a.id), ["main", "analyst", "dev", "disabled-one", "sleeper"]);
	for (const entry of agents) {
		assert.deepEqual(Object.keys(entry).sort(), ["activity", "id", "name", "status"]);
		for (const value of Object.values(entry)) assert.equal(typeof value, "string");
	}
	const byId = Object.fromEntries(agents.map(a => [a.id, a]));
	assert.equal(byId.main.name, "Slava");
	assert.equal(byId.main.status, "running");
	assert.match(byId.main.activity, /bash/);
	assert.match(byId.main.activity, /событий: 2/);
	assert.equal(byId.dev.name, "Разработчик");
	assert.equal(byId.dev.status, "idle");
	assert.match(byId.dev.activity, /#5/);
	assert.match(byId.dev.activity, /Пришлите отчёт/);
	assert.equal(byId.analyst.status, "error");
	assert.equal(byId.sleeper.status, "offline");
	assert.equal(byId["disabled-one"].status, "offline");
	assert.match(byId["disabled-one"].activity, /отключён/);
});

test("agents falls back to own runtime.json when runtimeStatus is unavailable", async t => {
	const root = mkdtempSync(path.join(tmpdir(), "alive-voice-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const now = 1_800_000_000_000;
	const stateDir = path.join(root, ".alive");
	mkdirSync(stateDir, { recursive: true });
	writeFileSync(path.join(stateDir, "runtime.json"), JSON.stringify({
		pid: process.pid, status: "paused-budget", runIndex: 3, lastTickAt: now,
	}));
	const { ctx } = makeCtx({
		config: { name: "Slava", agentsDirectory: "", rootConfigPath: "" },
		paths: { rootDir: root, stateDir, configPath: path.join(root, "alive.config.json") },
	});
	const bridge = await startBridge(t, ctx, { now: () => now, pidAlive: pid => pid === process.pid });
	const res = await api(bridge).get("?agents=1");
	const { agents } = await res.json();
	assert.equal(agents.length, 1);
	assert.equal(agents[0].id, "main");
	assert.equal(agents[0].status, "idle");
	assert.match(agents[0].activity, /бюджет/);
});

test("pending replies expire after replyTtlMs and the same audio can be posted again", async t => {
	let now = 1_800_000_000_000;
	const { ctx, messages } = makeCtx();
	const bridge = await startBridge(t, ctx, { now: () => now, replyTtlMs: 60_000 });
	const { post, reply } = api(bridge);
	const audio = Buffer.from("0000ftypM4A ");
	const realFetch = globalThis.fetch;
	t.mock.method(globalThis, "fetch", async () => Response.json({ text: "Привет" }));
	t.after(() => {
		globalThis.fetch = realFetch;
	});

	const first = (await (await post(audio)).json()).id;
	now += 61_000;
	assert.deepEqual((await reply(first)).body, { reply: null });
	const [tool] = bridge.tools(ctx);
	await assert.rejects(tool.execute("t1", { text: "поздно", id: first }), /unknown or expired/);

	const second = (await (await post(audio)).json()).id;
	assert.notEqual(second, first);
	assert.equal(messages.length, 2);
	assert.equal(messages[1].payload.voiceReplyId, second);
});

test("agents endpoint degrades to the own profile with a minimal ctx", async t => {
	const { ctx } = makeCtx();
	const bridge = await startBridge(t, ctx);
	const res = await api(bridge).get("?agents=1");
	assert.equal(res.status, 200);
	const { agents } = await res.json();
	assert.deepEqual(agents, [{ id: "main", name: "Slava", status: "idle", activity: "Ожидает" }]);
});

test("voice history survives a bridge restart with transcripts, replies and agent filters", async t => {
	const root = mkdtempSync(path.join(tmpdir(), "alive-voice-history-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const stateDir = path.join(root, ".alive");
	const { ctx, messages } = makeCtx({
		config: { name: "Slava", agentsDirectory: "", rootConfigPath: "" },
		paths: { rootDir: root, stateDir, configPath: path.join(root, "alive.config.json") },
	});
	const transport = globalThis.fetch;
	t.mock.method(globalThis, "fetch", async () => Response.json({ text: "Позвони маме" }));
	const first = createModule({ options: { port: 0 } });
	process.env.ALIVE_VOICE_TOKEN = TOKEN;
	process.env.GROQ_API_KEY = "test";
	await first.start(ctx);
	const audio = Buffer.from("0000ftypHIST");
	const created = await transport(`http://127.0.0.1:${first.status().port}/voice`, {
		method: "POST", body: audio,
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "audio/mp4" },
	});
	assert.equal(created.status, 200);
	const { id, transcript } = await created.json();
	assert.equal(transcript, "Позвони маме");
	assert.equal(messages.length, 1);
	const [tool] = first.tools(ctx);
	await tool.execute("t1", { text: "Сделано", id });
	const before = await (await transport(`http://127.0.0.1:${first.status().port}/voice?history=1`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	})).json();
	assert.equal(before.messages.length, 1);
	assert.equal(before.messages[0].id, id);
	assert.equal(before.messages[0].transcript, "Позвони маме");
	assert.equal(before.messages[0].reply, "Сделано");
	assert.equal(before.messages[0].agent, "main");
	await first.stop();

	const second = createModule({ options: { port: 0 } });
	process.env.ALIVE_VOICE_TOKEN = TOKEN;
	process.env.GROQ_API_KEY = "test";
	await second.start(ctx);
	t.after(() => second.stop());
	const after = await (await transport(`http://127.0.0.1:${second.status().port}/voice?history=1&agent=main&limit=5`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	})).json();
	assert.equal(after.messages.length, 1);
	assert.equal(after.messages[0].id, id);
	assert.equal(after.messages[0].transcript, "Позвони маме");
	assert.equal(after.messages[0].reply, "Сделано");
	assert.ok(after.messages[0].replyAt > 0);
	const other = await (await transport(`http://127.0.0.1:${second.status().port}/voice?history=1&agent=dev`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	})).json();
	assert.deepEqual(other.messages, []);
});

test("X-Alive-Agent routes a voice note to a managed agent inbox and reads its reply from history", async t => {
	const root = mkdtempSync(path.join(tmpdir(), "alive-voice-agent-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const stateDir = path.join(root, ".alive");
	const devDir = path.join(stateDir, "agents", "dev");
	const devState = path.join(devDir, "state");
	mkdirSync(devDir, { recursive: true });
	writeFileSync(path.join(devDir, "alive.config.json"), JSON.stringify({
		name: "Разработчик", stateDir: devState, enabled: true,
	}));
	const { ctx, messages } = makeCtx({
		config: { name: "Slava", agentsDirectory: "", rootConfigPath: "" },
		paths: { rootDir: root, stateDir, configPath: path.join(root, "alive.config.json") },
	});
	const transport = globalThis.fetch;
	t.mock.method(globalThis, "fetch", async () => Response.json({ text: "Посмотри логи" }));
	const bridge = await startBridge(t, ctx);
	const base = `http://127.0.0.1:${bridge.status().port}/voice`;
	const audio = Buffer.from("0000ftypDEVA");
	const response = await transport(base, {
		method: "POST", body: audio,
		headers: {
			authorization: `Bearer ${TOKEN}`, "content-type": "audio/mp4", "x-alive-agent": "dev",
		},
	});
	assert.equal(response.status, 200);
	const { id, transcript } = await response.json();
	assert.equal(transcript, "Посмотри логи");
	assert.equal(messages.length, 0);

	const inbox = readFileSync(path.join(devState, "inbox", "events.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
	assert.equal(inbox.length, 1);
	assert.equal(inbox[0].kind, "user_message");
	assert.equal(inbox[0].thread, "local:agent:dev:operator");
	assert.equal(inbox[0].text, "Посмотри логи");
	assert.equal(inbox[0].expectsReply, true);
	assert.equal(inbox[0].wake, true);
	assert.equal(inbox[0].payload.voiceReplyId, id);
	assert.equal(inbox[0].meta.recipientAgentId, "dev");

	const thread = "local:agent:dev:operator";
	const replyRecord = {
		id: "reply-1", thread, module: "local", direction: "outbound",
		ts: Date.now() + 5, author: "Разработчик", authorId: "dev", text: "Логи чистые",
	};
	mkdirSync(path.join(devState, "history"), { recursive: true });
	writeFileSync(path.join(devState, "history", "messages.jsonl"), `${JSON.stringify(replyRecord)}\n`);
	const reply = await (await transport(`${base}?reply=${encodeURIComponent(id)}`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	})).json();
	assert.deepEqual(reply, { reply: "Логи чистые" });
	const all = await (await transport(`${base}?history=1`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	})).json();
	assert.equal(all.messages.length, 1);
	assert.equal(all.messages[0].agent, "dev");
	assert.equal(all.messages[0].agentName, "Разработчик");
	assert.equal(all.messages[0].transcript, "Посмотри логи");
	assert.equal(all.messages[0].reply, "Логи чистые");

	const unknown = await transport(base, {
		method: "POST", body: Buffer.from("0000ftypNOPE"),
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "audio/mp4", "x-alive-agent": "ghost" },
	});
	assert.equal(unknown.status, 404);
	const main = await transport(base, {
		method: "POST", body: audio,
		headers: { authorization: `Bearer ${TOKEN}`, "content-type": "audio/mp4", "x-alive-agent": "main" },
	});
	assert.equal(main.status, 200);
	const mainId = (await main.json()).id;
	assert.notEqual(mainId, id);
	assert.equal(messages.length, 1);
});

test("X-Alive-Session separates dedupe and history filters by session", async t => {
	const root = mkdtempSync(path.join(tmpdir(), "alive-voice-session-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const stateDir = path.join(root, ".alive");
	const { ctx } = makeCtx({
		config: { name: "Slava", agentsDirectory: "", rootConfigPath: "" },
		paths: { rootDir: root, stateDir, configPath: path.join(root, "alive.config.json") },
	});
	const transport = globalThis.fetch;
	t.mock.method(globalThis, "fetch", async () => Response.json({ text: "Проверь почту" }));
	const bridge = await startBridge(t, ctx);
	const base = `http://127.0.0.1:${bridge.status().port}/voice`;
	const audio = Buffer.from("0000ftypSESS");
	const post = session => transport(base, {
		method: "POST", body: audio,
		headers: {
			authorization: `Bearer ${TOKEN}`, "content-type": "audio/mp4", "x-alive-session": session,
		},
	});
	const first = await (await post("sess-1")).json();
	const again = await (await post("sess-1")).json();
	const second = await (await post("sess-2")).json();
	assert.equal(again.id, first.id);
	assert.notEqual(second.id, first.id);
	const list = await (await transport(`${base}?history=1&session=sess-1`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	})).json();
	assert.equal(list.messages.length, 1);
	assert.equal(list.messages[0].id, first.id);
	assert.equal(list.messages[0].session, "sess-1");
	const other = await (await transport(`${base}?history=1&session=sess-2`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	})).json();
	assert.equal(other.messages.length, 1);
	assert.equal(other.messages[0].id, second.id);
	const bad = await transport(`${base}?history=1&session=${encodeURIComponent("bad session!")}`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	assert.equal(bad.status, 400);
});
