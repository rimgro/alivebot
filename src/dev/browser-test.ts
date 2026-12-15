import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BrowserContext, BrowserType } from "playwright";
import { loadConfig } from "../config.js";
import { resolveCdpEndpoint } from "../modules/browser/connection.js";
import type { ModuleContext } from "../events/api.js";
import { ModuleHost } from "../events/host.js";
import { loadModules, describeModules } from "../events/loader.js";
import { Logger } from "../log.js";
import { BrowserIdentity } from "../modules/browser/identity.js";
import { BrowserModule } from "../modules/browser/module.js";
import { DEFAULT_BROWSER_CONFIG } from "../modules/browser/config.js";
import { EventStore } from "../store/events.js";
import { HistoryStore } from "../store/history.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "alive-browser-test-"));
const log = new Logger({ console: false, level: "error" });
const modules: BrowserModule[] = [];
const hosts: ModuleHost[] = [];

class FakePage extends EventEmitter {
	address = "about:blank";
	challenge = false;
	privateField = false;
	statusCode = 200;
	responseHeaders: Record<string, string> = {};
	inputs: unknown[] = [];
	gotos = 0;
	captures = 0;
	closed = false;
	textFocused = true;
	titleText = "Test page";
	screenshotBytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
	popupUrl?: string;
	openPopup?: (url: string) => FakePage;
	url() { return this.address; }
	isClosed() { return this.closed; }
	async close() { if (!this.closed) { this.closed = true; this.emit("close"); } }
	async bringToFront() {}
	mainFrame() { return this; }
	frames() { return [this]; }
	parentFrame() { return null; }
	viewportSize() { return { width: 900, height: 720 }; }
	async title() { return this.titleText; }
	async evaluate(fn: unknown, arg?: unknown) { const page = this; const __doc = { title: this.titleText, querySelectorAll: (selector: string) => { const el = (value = "") => ({ getBoundingClientRect: () => ({ width: 10, height: 10 }), value, disabled: false, readOnly: false }); if (selector === "#challenge-form") return page.challenge ? [el()] : []; if (selector.includes("#challenge-form button") || selector.includes("#challenge-form input")) return page.challenge ? [el()] : []; if (selector.includes('type="password"') || selector.includes("one-time-code")) return (page as unknown as { privateField?: boolean }).privateField ? [el()] : []; return []; } };
		const __prevDoc = (globalThis as unknown as Record<string, unknown>).document;
		const __prevStyle = (globalThis as unknown as Record<string, unknown>).getComputedStyle;
		(globalThis as unknown as Record<string, unknown>).document = __doc;
		(globalThis as unknown as Record<string, unknown>).getComputedStyle = () => ({ display: "block", visibility: "visible" });
		try { return typeof fn === "function" ? (fn as (...a: unknown[]) => unknown)(arg) : undefined; } finally {
			if (__prevDoc === undefined) delete (globalThis as unknown as Record<string, unknown>).document; else (globalThis as unknown as Record<string, unknown>).document = __prevDoc;
			if (__prevStyle === undefined) delete (globalThis as unknown as Record<string, unknown>).getComputedStyle; else (globalThis as unknown as Record<string, unknown>).getComputedStyle = __prevStyle;
		} }
	async goto(url: string) {
		this.address = url;
		this.gotos++;
		this.emit("response", { request: () => ({ isNavigationRequest: () => true }), frame: () => this, status: () => this.statusCode, headers: () => this.responseHeaders });
	}
	locator(selector: string) {
		const text = () => "Test page text";
		return {
			innerText: async () => text(),
			evaluate: async (fn: (element: unknown, arg: unknown) => unknown, arg: unknown) => fn({ innerText: text(), textContent: text() }, arg),
			ariaSnapshot: async () => '- text: "Test page text"',
			count: async () => selector === "body" ? 1 : selector.includes("input:focus") ? Number(this.textFocused) : selector.includes("#challenge-form") ? Number(this.challenge) : 0,
			nth: () => ({ isVisible: async () => this.challenge }),
			first: () => ({ innerText: async () => text(), evaluate: async (fn: (element: unknown, arg: unknown) => unknown, arg: unknown) => fn({ innerText: text(), textContent: text() }, arg), ariaSnapshot: async () => '- text: "Test page text"', isEditable: async () => this.textFocused, click: async () => {
				this.inputs.push("agent-click");
				// Models a real window.open/target=_blank click: the context creates a
				// popup page and Playwright emits its "page" event.
				if (this.popupUrl) { const url = this.popupUrl; this.popupUrl = undefined; this.openPopup?.(url); }
			}, fill: async (value: string) => { this.inputs.push(value); } }),
		};
	}
	async screenshot() { this.captures++; return this.screenshotBytes; }
	mouse = {
		move: async (x: number, y: number) => { this.inputs.push({ x, y }); },
		down: async () => { this.inputs.push("down"); }, up: async () => { this.inputs.push("up"); },
		wheel: async (_x: number, y: number) => { this.inputs.push({ wheel: y }); },
	};
	keyboard = { insertText: async (value: string) => { this.inputs.push(value); }, press: async (value: string) => { this.inputs.push(value); } };
}

async function fixture(options: { notify?: (url: string, reason: string) => Promise<void>; ttl?: number } = {}) {
	const page = new FakePage();
	page.address = "https://fixture.test/";
	const pages = [page];
	const requested: Array<{ url: string; options: unknown }> = [];
	const context = new EventEmitter() as EventEmitter & Record<string, unknown>;
	const openPopup = (url: string): FakePage => {
		const popup = new FakePage();
		popup.address = url;
		popup.titleText = `Popup ${pages.length}`;
		popup.screenshotBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, pages.length]);
		popup.openPopup = openPopup;
		pages.push(popup);
		context.emit("page", popup);
		return popup;
	};
	page.openPopup = openPopup;
	Object.assign(context, {
		pages: () => pages,
		newPage: async () => { const created = new FakePage(); created.openPopup = openPopup; pages.push(created); context.emit("page", created); return created; },
		setDefaultTimeout: () => {}, close: async () => { context.emit("close"); },
		request: { get: async (url: string, opts: unknown) => {
			requested.push({ url, options: opts });
			return { status: () => 302, headers: () => ({ location: "https://other.test/" }), text: async () => "Redirect", dispose: async () => {} };
		} },
	});
	const module = new BrowserModule({ port: 0, minActionIntervalMs: 0, minNavigationIntervalMs: 0, humanization: { enabled: false }, handoffTtlMs: options.ttl ?? 60_000 }, {
		launch: (async () => context as unknown as BrowserContext) as BrowserType["launchPersistentContext"], notify: options.notify,
	});
	const loaded = loadConfig({ cwd: fs.mkdtempSync(path.join(root, "instance-")) });
	const store = EventStore.open(loaded.paths.stateDir);
	const host = new ModuleHost({ config: loaded, log, transports: [], modules: [module], ingest: (e) => store.append(e), outbox: () => [], history: HistoryStore.open(loaded.paths.stateDir), runtimeStatus: () => ({}) });
	modules.push(module);
	hosts.push(host);
	await host.init();
	assert.equal(host.contributedTools().filter((tool) => tool.name === "browser").length, 1);
	assert.equal(host.contributedTools().filter((tool) => tool.name === "browser_share").length, 1);
	return { module, page, pages, openPopup, requested, store };
}

function post(base: string, endpoint: string, credential: string, body: unknown = {}, origin?: string) {
	return fetch(`${base}/browser/${endpoint}`, { method: "POST", headers: { Authorization: `Bearer ${credential}`, "content-type": "application/json", ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });
}

async function* packets(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
	const reader = body.getReader(); const decoder = new TextDecoder(); let pending = "";
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) return;
			pending += decoder.decode(chunk.value, { stream: true });
			for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n")) {
				const line = pending.slice(0, newline); pending = pending.slice(newline + 1);
				if (line) yield JSON.parse(line) as Record<string, unknown>;
			}
		}
	} finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

async function until(reader: AsyncGenerator<Record<string, unknown>>, predicate: (packet: Record<string, unknown>) => boolean, label: string): Promise<Record<string, unknown>> {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const next = await reader.next();
		if (next.done) break;
		if (predicate(next.value)) return next.value;
	}
	throw new Error(`Timed out waiting for ${label}`);
}

try {
	assert.equal(resolveCdpEndpoint({ cdpEndpointEnv: "" }), undefined);
	assert.equal(resolveCdpEndpoint({ cdpEndpointEnv: "TEST_CDP" }, { TEST_CDP: "http://127.0.0.1:9222" }), "http://127.0.0.1:9222/");
	assert.equal(resolveCdpEndpoint({ cdpEndpointEnv: "TEST_CDP" }, { TEST_CDP: "ws://[::1]:9222/devtools/browser/example" }), "ws://[::1]:9222/devtools/browser/example");
	assert.throws(() => resolveCdpEndpoint({ cdpEndpointEnv: "TEST_CDP" }, {}), /Set TEST_CDP/);
	assert.throws(() => resolveCdpEndpoint({ cdpEndpointEnv: "bad-name" }), /variable name/);
	for (const value of ["http://example.com:9222", "ws://127.0.0.1:9222/?token=secret", "http://user:secret@localhost:9222", "file:///tmp/browser", "not a url"]) {
		assert.throws(() => resolveCdpEndpoint({ cdpEndpointEnv: "TEST_CDP" }, { TEST_CDP: value }), error => error instanceof Error && !error.message.includes("secret"));
	}
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const keyPath = path.join(root, "key.pem");
	fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
	const settings = { enabled: true, agentUrl: "https://agent.test", keyFileEnv: "TEST_KEY_FILE", origins: ["https://authorized.test"] };
	const identity = new BrowserIdentity(settings, { TEST_KEY_FILE: keyPath });
	const headers = identity.requestHeaders("https://authorized.test/path?q=test", 1_700_000_000_000);
	const params = headers["Signature-Input"].slice("sig1=".length);
	const base = `"@authority": authorized.test\n"@method": GET\n"@path": /path\n"@query": ?q=test\n"signature-agent": "https://agent.test"\n"@signature-params": ${params}`;
	const signature = Buffer.from(headers.Signature.slice("sig1=:".length, -1), "base64");
	assert.ok(verify(null, Buffer.from(base), publicKey, signature));
	assert.ok(!verify(null, Buffer.from(base.replace("/path", "/other")), publicKey, signature));
	assert.match(params, /created=1700000000;expires=1700000060/);
	assert.notEqual(headers.Signature, identity.requestHeaders("https://authorized.test/path?q=test", 1_700_000_000_000).Signature);
	assert.throws(() => identity.requestHeaders("https://other.test/"), /not authorized/);
	assert.throws(() => identity.requestHeaders("http://authorized.test/"), /not authorized/);
	assert.throws(() => new BrowserIdentity({ ...settings, agentUrl: "http://agent.test" }, { TEST_KEY_FILE: keyPath }), /HTTPS/);
	const directory = identity.directory(1_700_000_000_000);
	const jwk = JSON.parse(directory.body).keys[0];
	assert.equal(jwk.d, undefined);
	assert.equal(identity.keyId, createHash("sha256").update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x })).digest("base64url"));
	const directoryParams = directory.headers["Signature-Input"].slice(5);
	assert.ok(verify(null, Buffer.from(`"@authority";req: agent.test\n"@signature-params": ${directoryParams}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(directory.headers.Signature.slice(6, -1), "base64")));
	assert.equal(directory.headers["Content-Type"], "application/http-message-signatures-directory+json");

	const { module, page, requested, store } = await fixture();
	await module.command({ action: "navigate", url: "https://authorized.test/" });
	assert.equal(module.status().paused, false);
	await assert.rejects(() => module.command({ action: "navigate", url: "file:///etc/passwd" }), /HTTP/);
	await module.command({ action: "request", url: "https://authorized.test/" });
	assert.equal((requested[0].options as { maxRedirects: number }).maxRedirects, 0);
	assert.equal(requested.length, 1, "signed/unsigned requests must not follow redirects");
	const handoff = await module.command({ action: "handoff", reason: "Test assistance" });
	const link = new URL(handoff.details.operatorUrl as string);
	const token = link.hash.slice(1);
	const origin = link.origin;
	assert.ok(!JSON.stringify(module.status()).includes(token));
	assert.ok(!JSON.stringify(store.peekPending(100)).includes(token));
	assert.equal((await fetch(`${origin}/browser/frame`)).status, 401);
	assert.equal((await fetch(`${origin}/browser/stream`)).status, 401);
	assert.equal((await fetch(`${origin}/browser/stream`, { headers: { Authorization: `Bearer ${token}` } })).status, 401, "Stream requires a claimed credential");
	assert.equal((await post(origin, "claim", token, {}, "https://attacker.test")).status, 403);
	const before = page.inputs.length;
	const sharedClick = await module.command({ action: "click", selector: "button" });
	assert.equal(sharedClick.details.paused, false, "Sharing an ordinary page must not pause agent work");
	assert.equal(page.inputs.length, before + 1, "The agent may interact while the controller is shared");
	page.challenge = true;
	assert.equal((await module.command({ action: "handoff", mode: "shared" })).details.paused, true, "Shared mode cannot override verification detection");
	const denied = await module.command({ action: "click", selector: "button" });
	assert.equal(page.inputs.length, before + 1, "Verification still stops automated input");
	assert.match(denied.details.error as string, /paused/);
	page.challenge = false;
	const claim = await post(origin, "claim", token);
	assert.equal(claim.status, 200);
	const credential = (await claim.json() as { credential: string }).credential;
	assert.notEqual(credential, token);
	assert.equal((await post(origin, "claim", token)).status, 401);
	assert.equal((await fetch(`${origin}/browser/frame`, { headers: { Authorization: `Bearer ${token}` } })).status, 401);
	const frame = await fetch(`${origin}/browser/frame`, { headers: { Authorization: `Bearer ${credential}` } });
	assert.equal(frame.status, 200);
	assert.equal(frame.headers.get("cache-control"), "no-store");
	assert.equal(frame.headers.get("content-type"), "image/jpeg");
	const stream = await fetch(`${origin}/browser/stream`, { headers: { Authorization: `Bearer ${credential}` } });
	assert.equal(stream.status, 200);
	assert.equal(stream.headers.get("content-type"), "application/x-ndjson");
	assert.equal(stream.headers.get("x-accel-buffering"), "no");
	assert.equal(stream.headers.get("cache-control"), "no-store");
	const reader = stream.body!.getReader();
	const firstFrame = JSON.parse(new TextDecoder().decode((await reader.read()).value).split("\n")[0]);
	assert.equal(Buffer.from(firstFrame.frame, "base64").equals(await page.screenshot()), true);
	const idlePacket = JSON.parse(new TextDecoder().decode((await reader.read()).value).split("\n")[0]);
	assert.equal(idlePacket.type, "state", "An unchanged compatible stream sends a small keepalive instead of another JPEG");
	assert.equal(idlePacket.frame, undefined);
	assert.equal((await fetch(`${origin}/browser/stream`, { headers: { Authorization: `Bearer ${credential}` } })).status, 409, "Only one bounded stream may capture a session");
	assert.equal((await post(origin, "input", credential, { type: "down", x: 901, y: 10 })).status, 400);
	assert.equal((await post(origin, "input", credential, { type: "key", key: "F12" })).status, 400);
	assert.equal((await post(origin, "input", credential, { type: "text", text: "x".repeat(4097) })).status, 400);
	assert.equal((await post(origin, "input", credential, { type: "text", text: "x".repeat(20_000) })).status, 413);
	const malformed = await fetch(`${origin}/browser/input`, { method: "POST", headers: { Authorization: `Bearer ${credential}`, "content-type": "application/json" }, body: "[1]" });
	assert.equal(malformed.status, 400);
	page.textFocused = false;
	assert.equal((await post(origin, "input", credential, { type: "text", text: "must not disappear" })).status, 409);
	assert.equal(page.inputs.includes("must not disappear"), false);
	page.textFocused = true;
	assert.equal((await post(origin, "input", credential, { type: "text", text: "Ручной ввод" })).status, 200);
	assert.ok(page.inputs.includes("Ручной ввод"));
	page.challenge = true;
	assert.equal((await post(origin, "resume", credential)).status, 409);
	page.challenge = false;
	assert.equal((await post(origin, "resume", credential)).status, 200);
	let ended = false;
	while (!ended) { const chunk = await reader.read(); ended = chunk.done; }
	reader.releaseLock();
	assert.equal((await fetch(`${origin}/browser/stream`, { headers: { Authorization: `Bearer ${credential}` } })).status, 401, "Resume revokes streaming access");
	assert.equal(module.status().paused, false);
	assert.equal((await post(origin, "input", credential, { type: "text", text: "after resume" })).status, 401);
	page.challenge = true; await new Promise(resolve => setTimeout(resolve, 1100));
	assert.equal(module.status().handoff, undefined, "An idle completed session must not send help again when a provider token expires");
	assert.equal(module.status().paused, false); page.challenge = false;

	page.statusCode = 403;
	await module.command({ action: "navigate", url: "https://authorized.test/denied" });
	assert.equal(module.status().paused, true);
	const count = page.gotos;
	await module.command({ action: "navigate", url: "https://authorized.test/retry" });
	assert.equal(page.gotos, count, "403 cannot trigger an automatic retry");
	const renewed = await module.command({ action: "handoff", renew: true });
	const replacement = new URL(renewed.details.operatorUrl as string).hash.slice(1);
	const claimedAgain = await post(origin, "claim", replacement);
	const credential2 = (await claimedAgain.json() as { credential: string }).credential;
	assert.equal((await post(origin, "resume", credential2)).status, 409, "a persistent access denial cannot be resumed");
	page.statusCode = 429;
	page.responseHeaders = { "retry-after": "60" };
	await page.goto("https://authorized.test/limited");
	page.statusCode = 200;
	page.responseHeaders = {};
	await page.goto("https://authorized.test/okay");
	assert.equal((await post(origin, "resume", credential2)).status, 409, "Retry-After must still apply after a successful navigation");
	assert.equal((await post(origin, "input", credential2, { type: "reload" })).status, 409, "Operator reload also respects the cooldown");
	const oldStream = await fetch(`${origin}/browser/stream`, { headers: { Authorization: `Bearer ${credential2}` } });
	await module.command({ action: "handoff", renew: true });
	await oldStream.text();
	assert.equal((await fetch(`${origin}/browser/stream`, { headers: { Authorization: `Bearer ${credential2}` } })).status, 401, "Renewal revokes a running stream");
	assert.equal((await post(origin, "input", credential2, { type: "key", key: "Tab" })).status, 401, "renewal revokes the previous controller");

	let notifications = 0;
	let notifiedLink = "";
	const notified = await fixture({ notify: async (url) => { notifications++; if (notifications === 1) throw new Error("offline"); notifiedLink = url; } });
	const failed = await notified.module.command({ action: "handoff" });
	assert.equal(failed.details.notificationFailed, true);
	assert.equal(failed.details.operatorUrl, undefined, "Telegram links must not enter the agent transcript");
	const retried = await notified.module.command({ action: "handoff" });
	assert.equal(retried.details.notificationFailed, false);
	await notified.module.command({ action: "handoff" });
	assert.equal(notifications, 2, "successful notification is not repeated");
	assert.ok(!JSON.stringify(notified.store.peekPending(100)).includes(new URL(notifiedLink).hash.slice(1)));

	const expires = await fixture({ ttl: 1000 });
	expires.page.challenge = true;
	const expiringLink = new URL((await expires.module.command({ action: "handoff" })).details.operatorUrl as string);
	const expiringClaim = await post(expiringLink.origin, "claim", expiringLink.hash.slice(1));
	const expiringCredential = (await expiringClaim.json() as { credential: string }).credential;
	const expiringStream = await fetch(`${expiringLink.origin}/browser/stream`, { headers: { Authorization: `Bearer ${expiringCredential}` } });
	assert.match(await expiringStream.text(), /Link expired/);
	await new Promise((resolve) => setTimeout(resolve, 1100));
	assert.equal((await post(expiringLink.origin, "claim", expiringLink.hash.slice(1))).status, 410);
	assert.equal(expires.module.status().paused, true, "expiration must never auto-resume the agent");
	assert.equal(expires.module.status().open, false, "Expired assistance must release the browser context");
	assert.equal(expires.module.status().handoff, undefined, "Expired assistance must erase its capability");
	const sharedExpiry = await fixture({ ttl: 1000 });
	const sharedLease = await sharedExpiry.module.command({ action: "handoff" });
	assert.equal(sharedLease.details.paused, false);
	await new Promise(resolve => setTimeout(resolve, 1200));
	assert.equal(sharedExpiry.module.status().open, true, "A viewer's expiry must not cancel the agent's ongoing work");
	assert.equal(sharedExpiry.module.status().handoff, undefined);
	assert.equal(sharedExpiry.module.status().paused, false);
	assert.equal((await sharedExpiry.module.command({ action: "read" })).details.text, "Test page text");
	const manual = await fixture();
	assert.equal((await manual.module.command({ action: "handoff", mode: "assistance", reason: "Private entry in a nonstandard form" })).details.paused, true);
	assert.match((await manual.module.command({ action: "read" })).details.error as string, /paused/, "Explicit manual mode must block reads even for an unrecognized widget");
	const empty = await fixture(); empty.page.address = "about:blank";
	await assert.rejects(() => empty.module.command({ action: "handoff" }), /no loaded website/);
	const prepared = await empty.module.command({ action: "handoff", url: "https://fixture.test/loaded", reason: "Load before sharing" });
	assert.equal(prepared.details.url, "https://fixture.test/loaded");
	assert.equal(empty.page.gotos, 1, "Sharing a requested URL must navigate before handing off");
	const preparedLink = new URL(prepared.details.operatorUrl as string);
	const preparedClaim = await post(preparedLink.origin, "claim", preparedLink.hash.slice(1));
	const preparedCredential = (await preparedClaim.json() as { credential: string }).credential;
	assert.equal((await empty.module.command({ action: "read" })).details.text, "Test page text", "Claiming a normal shared page must not lock agent reads");
	await post(preparedLink.origin, "input", preparedCredential, { type: "down", x: 20, y: 20 });
	assert.match((await empty.module.command({ action: "click", selector: "button" })).details.error as string, /gesture/);
	await post(preparedLink.origin, "input", preparedCredential, { type: "up", x: 20, y: 20 });
	assert.equal((await empty.module.command({ action: "click", selector: "button" })).details.error, undefined, "Agent input resumes after the human gesture finishes");
	empty.page.challenge = true;
	const reclaimed = await empty.module.command({ action: "reclaim" });
	assert.equal(reclaimed.details.reclaimed, true);
	assert.equal(empty.module.status().open, true, "Reclaim must preserve the page and context");
	assert.equal(reclaimed.details.paused, true, "Reclaim must not claim that an incomplete CAPTCHA passed");
	assert.equal((await post(preparedLink.origin, "input", preparedCredential, { type: "key", key: "Enter" })).status, 401);
	await new Promise(resolve => setTimeout(resolve, 1100));
	assert.equal(empty.module.status().handoff, undefined, "A revoked CAPTCHA must not automatically create another pult");
	empty.page.challenge = false;
	await empty.module.command({ action: "navigate", url: "https://fixture.test/next" });
	assert.equal(empty.module.status().paused, false, "After reclaim the agent may abandon the old page and navigate away");
	const cancel = await fixture();
	cancel.page.challenge = true;
	const cancelLink = new URL((await cancel.module.command({ action: "handoff" })).details.operatorUrl as string);
	const cancelCredential = (await (await post(cancelLink.origin, "claim", cancelLink.hash.slice(1))).json() as { credential: string }).credential;
	const cancelled = await fetch(`${cancelLink.origin}/browser/stream`, { headers: { Authorization: `Bearer ${cancelCredential}` } });
	const cancelledReader = cancelled.body!.getReader();
	await cancelledReader.read(); await cancelledReader.cancel();
	await new Promise(resolve => setTimeout(resolve, 300));
	const capturesAfterCancel = cancel.page.captures;
	await new Promise(resolve => setTimeout(resolve, 300));
	assert.equal(cancel.page.captures, capturesAfterCancel, "Disconnect must stop browser capture");
	assert.equal(cancel.module.status().paused, true, "Closing the stream must not resume the agent");

	// Popup/new-tab handoff: the fixture click models window.open/target=_blank by
	// creating a page and emitting the same context "page" event Playwright does.
	const tabbed = await fixture();
	tabbed.page.screenshotBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x01]);
	tabbed.page.titleText = "Main fixture";
	tabbed.page.popupUrl = "https://popup.test/oauth";
	await tabbed.module.command({ action: "navigate", url: "https://fixture.test/" });
	const oneTab = (await tabbed.module.command({ action: "tabs" })).details.tabs as Array<{ id: string; url: string; title: string; active: boolean }>;
	assert.equal(oneTab.length, 1, "A single-page session exposes exactly one tab");
	assert.deepEqual({ url: oneTab[0].url, title: oneTab[0].title, active: oneTab[0].active }, { url: "https://fixture.test/", title: "Main fixture", active: true });
	const mainId = oneTab[0].id;
	const tabHandoff = await tabbed.module.command({ action: "handoff", reason: "Popup visibility" });
	const tabLink = new URL(tabHandoff.details.operatorUrl as string);
	const tabCredential = (await (await post(tabLink.origin, "claim", tabLink.hash.slice(1))).json() as { credential: string }).credential;
	const tabStream = await fetch(`${tabLink.origin}/browser/stream`, { headers: { Authorization: `Bearer ${tabCredential}` } });
	const tabReader = packets(tabStream.body!);
	const initialFrame = await until(tabReader, packet => typeof packet.frame === "string", "initial single-page frame");
	assert.deepEqual(Buffer.from(initialFrame.frame as string, "base64"), tabbed.page.screenshotBytes);

	await tabbed.module.command({ action: "click", selector: "#open-popup" });
	const popup = tabbed.pages[1];
	assert.ok(popup, "The fixture must create a popup page");
	assert.equal(tabbed.module.status().url, "https://popup.test/oauth", "A popup becomes the active page automatically");
	const twoTabs = (await tabbed.module.command({ action: "tabs" })).details.tabs as Array<{ id: string; url: string; title: string; active: boolean }>;
	assert.deepEqual(twoTabs.map(tab => ({ url: tab.url, active: tab.active })), [
		{ url: "https://fixture.test/", active: false },
		{ url: "https://popup.test/oauth", active: true },
	], "tabs lists both pages and marks only the popup active");
	const popupId = twoTabs[1].id;
	assert.notEqual(popupId, mainId);
	const popupFrame = await until(tabReader, packet => typeof packet.frame === "string" && Buffer.from(packet.frame as string, "base64").equals(popup.screenshotBytes), "popup frame");
	assert.ok(popupFrame);
	assert.equal((await until(tabReader, packet => packet.type === "state" && packet.url === "https://popup.test/oauth", "popup state URL")).url, "https://popup.test/oauth");
	const control = await (await fetch(`${tabLink.origin}/browser`)).text();
	assert.ok(control.includes(JSON.stringify("https://popup.test/oauth")), "The control page renders the active popup URL");
	assert.ok(!control.includes(JSON.stringify("https://fixture.test/")), "A switched control page must not keep the previous host");

	const switched = await tabbed.module.command({ action: "switch_tab", tab: mainId });
	assert.equal(switched.details.url, "https://fixture.test/", "switch_tab moves the active page");
	await until(tabReader, packet => typeof packet.frame === "string" && Buffer.from(packet.frame as string, "base64").equals(tabbed.page.screenshotBytes), "main frame after switch");
	assert.equal((await until(tabReader, packet => packet.type === "state" && packet.url === "https://fixture.test/", "main state URL after switch")).url, "https://fixture.test/");
	const switchedTabs = (await tabbed.module.command({ action: "tabs" })).details.tabs as Array<{ url: string; active: boolean }>;
	assert.deepEqual(switchedTabs.map(tab => ({ url: tab.url, active: tab.active })), [
		{ url: "https://fixture.test/", active: true },
		{ url: "https://popup.test/oauth", active: false },
	], "switch_tab updates the active flag");
	await tabbed.module.command({ action: "switch_tab", tab: popupId });
	await until(tabReader, packet => typeof packet.frame === "string" && Buffer.from(packet.frame as string, "base64").equals(popup.screenshotBytes), "popup frame after switching back");

	await popup.close();
	assert.equal(tabbed.module.status().url, "https://fixture.test/", "Closing the active tab falls back to the previous live tab");
	await until(tabReader, packet => typeof packet.frame === "string" && Buffer.from(packet.frame as string, "base64").equals(tabbed.page.screenshotBytes), "fallback frame");
	assert.equal((await until(tabReader, packet => packet.type === "state" && packet.url === "https://fixture.test/", "fallback state URL")).url, "https://fixture.test/");
	const afterClose = (await tabbed.module.command({ action: "tabs" })).details.tabs as Array<{ url: string; active: boolean }>;
	assert.deepEqual(afterClose.map(tab => ({ url: tab.url, active: tab.active })), [{ url: "https://fixture.test/", active: true }], "A closed tab is removed from the list");

	await tabReader.return({});
	await tabbed.page.close();
	assert.equal(tabbed.module.status().url, undefined, "A session with no pages reports no active URL");
	assert.deepEqual((await tabbed.module.command({ action: "tabs" })).details.tabs, [], "No closed pages remain in the tab list");
	const recreated = await tabbed.module.command({ action: "navigate", url: "https://fixture.test/again" });
	assert.equal(recreated.details.url, "https://fixture.test/again", "With every page closed the next action opens a new page");

	const defaults = loadConfig({ cwd: root });
	assert.equal(defaults.config.modules.browser?.enabled, false);
	assert.equal(describeModules(defaults.config).find((item) => item.name === "browser")?.enabled, false);
	defaults.config.modules.browser = { ...DEFAULT_BROWSER_CONFIG, enabled: true, port: 0 };
	assert.ok((await loadModules(defaults, log)).modules.some((item) => item.name === "browser"));
	await assert.rejects(() => new BrowserModule({ host: "0.0.0.0" }).start({} as ModuleContext), /HTTPS/);
	console.log("browser identity, handoff, authorization, rate limit and lifecycle tests passed");
} finally {
	for (const host of hosts) await host.stop();
	fs.rmSync(root, { recursive: true, force: true });
}
