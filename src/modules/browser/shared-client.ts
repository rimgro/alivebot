import * as fs from "node:fs";
import * as path from "node:path";
import type { Browser, BrowserContext, BrowserType } from "playwright";
import type { BrowserConfig } from "./config.js";
import { writePrivateJson } from "./operator.js";

export interface SharedMetadata {
	protocol: 1; engine: string; browserVersion: string; fortressImage?: string; fortressCanvas?: import("./diagnostics.js").CanvasReport;
	signing?: { agentUrl: string; keyId: string; origins: string[] };
}
export interface SharedContext {
	context: BrowserContext; browser: Browser; metadata: SharedMetadata;
	checkpoint(): Promise<void>; close(): Promise<void>;
}

export function sharedOrigin(value: string): string {
	const url = new URL(value);
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new Error("Use an exact private HTTP(S) shared browser origin without credentials");
	return url.origin;
}

export function sharedToken(config: Pick<BrowserConfig, "sharedTokenFileEnv" | "sharedTokenEnv">): string {
	for (const name of [config.sharedTokenFileEnv, config.sharedTokenEnv]) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error("Invalid shared browser token variable name");
	let token = process.env[config.sharedTokenEnv] || "";
	const file = process.env[config.sharedTokenFileEnv];
	if (file) {
		if (!path.isAbsolute(file) || !fs.statSync(file).isFile() || (process.platform !== "win32" && (fs.statSync(file).mode & 0o077))) throw new Error("Shared browser token file must be absolute and private");
		token = fs.readFileSync(file, "utf8").trim();
	}
	if (!/^[A-Za-z0-9_-]{43,128}$/.test(token)) throw new Error("Configure a private shared browser token file or environment variable; no dedicated-browser fallback is allowed");
	return token;
}

export interface SharedDownloadInput {
	url: string;
	headers?: Record<string, string>;
	/** The client context's cookies; the host replays them in a temporary API request context. */
	cookies?: Array<Record<string, unknown>>;
}

export interface SharedDownload {
	status: number;
	headers: Record<string, string>;
	finalUrl: string;
	body: AsyncIterable<Uint8Array>;
	/** Cancel an unread body and release the transport. */
	dispose(): Promise<void>;
}

/** A binary download cannot cross the scoped Playwright protocol above its
 * bounded WebSocket message size, so the host runs the request with the
 * client's session cookies and streams the bytes back over authenticated HTTP.
 * This keeps the current session's authentication without exposing a raw
 * browser-wide CDP endpoint or host filesystem path.
 */
export async function sharedDownload(config: BrowserConfig, input: SharedDownloadInput, signal?: AbortSignal): Promise<SharedDownload> {
	let response: Response;
	try {
		response = await fetch(`${sharedOrigin(config.sharedUrl)}/v1/download`, {
			method: "POST", redirect: "error",
			headers: { Authorization: `Bearer ${sharedToken(config)}`, "content-type": "application/json" },
			body: JSON.stringify(input),
			signal: AbortSignal.any([AbortSignal.timeout(config.downloadTimeoutMs), ...(signal ? [signal] : [])]),
		});
	} catch (error) {
		if (signal?.aborted) throw error;
		if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw new Error(`Download did not finish within ${config.downloadTimeoutMs} ms; the browser session was kept`);
		throw new Error("Shared browser host is unavailable for the download");
	}
	if (!response.ok) {
		const detail = await response.json().then(value => typeof value === "object" && value && typeof (value as { error?: unknown }).error === "string" ? (value as { error: string }).error : "", () => "");
		await response.body?.cancel().catch(() => {});
		throw new Error(`Shared browser host refused the download${detail ? `: ${detail}` : ` (HTTP ${response.status})`}`);
	}
	const headers: Record<string, string> = {};
	const mime = response.headers.get("x-alive-mime"), disposition = response.headers.get("x-alive-content-disposition"), final = response.headers.get("x-alive-url");
	if (mime) headers["content-type"] = safeDecode(mime);
	if (disposition) headers["content-disposition"] = safeDecode(disposition);
	const declared = response.headers.get("content-length");
	if (declared !== null) headers["content-length"] = declared;
	const status = Number(response.headers.get("x-alive-status") || "0");
	const body = response.body ? responseBody(response.body) : emptyBody();
	return { status: Number.isFinite(status) ? status : 0, headers, finalUrl: final ? safeDecode(final) : input.url, body, dispose: async () => { await response.body?.cancel().catch(() => {}); } };
}

function safeDecode(value: string): string {
	try { return decodeURIComponent(value); } catch { return value; }
}

async function* responseBody(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
	const reader = stream.getReader();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return;
			if (value) yield value;
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

async function* emptyBody(): AsyncGenerator<Uint8Array> {}

function errorCode(error: unknown): string | undefined {
	if (!error || typeof error !== "object") return undefined;
	const cause = (error as { cause?: unknown }).cause;
	if (cause && typeof cause === "object" && "code" in cause) { const code = (cause as { code?: unknown }).code; if (typeof code === "string" && code) return code; }
	if ("code" in error) { const code = (error as { code?: unknown }).code; if (typeof code === "string" && code) return code; }
	return undefined;
}

function isTimeoutError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	if ((error as { name?: unknown }).name === "TimeoutError") return true;
	const cause = (error as { cause?: unknown }).cause;
	return !!cause && typeof cause === "object" && (cause as { name?: unknown }).name === "TimeoutError";
}

function formatValue(value: unknown): string {
	if (value === undefined) return "undefined";
	if (typeof value === "string") return value;
	try { const text = JSON.stringify(value); return text === undefined ? String(value) : text; } catch { return String(value); }
}

function normalizedOrigin(value: unknown): string | undefined {
	if (typeof value !== "string" || !value) return undefined;
	try { const origin = new URL(value).origin; return origin && origin !== "null" ? origin : undefined; } catch { return undefined; }
}

function normalizedOriginSet(values: unknown): Set<string> | undefined {
	if (!Array.isArray(values)) return undefined;
	const set = new Set<string>();
	for (const value of values) set.add(normalizedOrigin(value) ?? (typeof value === "string" ? value : formatValue(value)));
	return set;
}

export async function sharedMetadata(config: BrowserConfig, signal?: AbortSignal): Promise<SharedMetadata> {
	const origin = sharedOrigin(config.sharedUrl);
	const token = sharedToken(config);
	let response: Response;
	try {
		response = await fetch(`${origin}/v1/status`, { headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.any([AbortSignal.timeout(config.actionTimeoutMs), ...(signal ? [signal] : [])]) });
	} catch (error) {
		if (signal?.aborted) throw error;
		if (isTimeoutError(error)) throw new Error(`Shared browser host timed out after ${config.actionTimeoutMs} ms; no local browser was started`);
		const code = errorCode(error);
		throw new Error(`Shared browser host unreachable${code ? ` (${code})` : ""}; no local browser was started`);
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		if (response.status === 401) throw new Error("Shared browser host unauthorized (HTTP 401): check the shared browser token; no local browser was started");
		if (response.status === 503) throw new Error("Shared browser host is up but not ready (HTTP 503): browser/signing/bridge not started or disconnected; no local browser was started");
		throw new Error(`Shared browser host refused with HTTP ${response.status}; no local browser was started`);
	}
	let raw: unknown;
	try {
		raw = await response.json();
	} catch (error) {
		if (signal?.aborted) throw error;
		if (isTimeoutError(error)) throw new Error(`Shared browser host timed out after ${config.actionTimeoutMs} ms; no local browser was started`);
		throw new Error("Shared browser host returned a malformed status response; no local browser was started");
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Shared browser host returned a malformed status response; no local browser was started");
	const metadata = raw as SharedMetadata;
	if (metadata.protocol !== 1) throw new Error(`Shared browser host protocol mismatch: expected 1 got ${formatValue(metadata.protocol)}; no local browser was started`);
	if (typeof metadata.browserVersion !== "string" || !metadata.browserVersion) throw new Error("Shared browser host returned a malformed status response; no local browser was started");
	if (!["chrome", "fortress"].includes(metadata.engine) || metadata.engine !== config.engine) throw new Error(`Shared browser host engine mismatch: expected ${config.engine} got ${formatValue(metadata.engine)}; no local browser was started`);
	if (config.engine === "fortress" && metadata.fortressImage !== config.fortressImage) throw new Error(`Shared browser host fortress image mismatch: expected ${config.fortressImage} got ${formatValue(metadata.fortressImage)}; no local browser was started`);
	if (config.signing.enabled) {
		if (!metadata.signing) throw new Error("Shared browser host signing policy mismatch: host reports no signing identity; no local browser was started");
		const expectedAgent = normalizedOrigin(config.signing.agentUrl);
		const gotAgent = normalizedOrigin(metadata.signing.agentUrl);
		if (!expectedAgent || !gotAgent || expectedAgent !== gotAgent) throw new Error(`Shared browser host signing agentUrl mismatch: expected ${config.signing.agentUrl} got ${formatValue(metadata.signing.agentUrl)}; no local browser was started`);
		const expectedOrigins = normalizedOriginSet(config.signing.origins) ?? new Set<string>();
		const gotOrigins = normalizedOriginSet(metadata.signing.origins);
		if (!gotOrigins || expectedOrigins.size !== gotOrigins.size || [...expectedOrigins].some(value => !gotOrigins.has(value))) {
			const missing = [...expectedOrigins].filter(value => !gotOrigins?.has(value));
			const extra = gotOrigins ? [...gotOrigins].filter(value => !expectedOrigins.has(value)) : [];
			const detail = gotOrigins ? `missing [${missing.join(", ")}] extra [${extra.join(", ")}]` : `expected [${[...expectedOrigins].join(", ")}] got ${formatValue(metadata.signing.origins)}`;
			throw new Error(`Shared browser host signing origins mismatch: ${detail}; no local browser was started`);
		}
	}
	return metadata;
}

/** Relay a freshly signed public directory without distributing the host's private key. */
export async function sharedDirectory(config: BrowserConfig): Promise<{ headers: Record<string, string>; body: string }> {
	try {
		const response = await fetch(`${sharedOrigin(config.sharedUrl)}/v1/identity-directory`, { headers: { Authorization: `Bearer ${sharedToken(config)}` }, redirect: "error", signal: AbortSignal.timeout(config.actionTimeoutMs) });
		if (!response.ok) throw new Error();
		const directory = await response.json() as { headers: Record<string, string>; body: string };
		if (typeof directory.body !== "string" || !directory.headers || typeof directory.headers.Signature !== "string") throw new Error();
		return directory;
	} catch { throw new Error("Shared host public identity directory is unavailable"); }
}

/** Each remote connection owns one incognito context. A dropped connection cleans up only its contexts. */
export async function openSharedContext(config: BrowserConfig, directory: string, signal: AbortSignal): Promise<SharedContext> {
	const metadata = await sharedMetadata(config, signal);
	const engine = (config.driver === "patchright" ? (await import("patchright")).chromium : (await import("playwright")).chromium) as unknown as BrowserType;
	const endpoint = new URL("/connect", sharedOrigin(config.sharedUrl)); endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
	let browser: Browser;
	try { browser = await engine.connect(endpoint.href, { headers: { Authorization: `Bearer ${sharedToken(config)}` }, timeout: config.actionTimeoutMs }); }
	catch { throw new Error("Cannot connect to the shared browser protocol; check host availability, credentials and matching driver versions"); }
	let context: BrowserContext;
	const file = path.join(directory, "shared-storage.json");
	try {
		signal.throwIfAborted();
		context = await browser.newContext({ viewport: config.viewport, acceptDownloads: false, ...(fs.existsSync(file) ? { storageState: JSON.parse(fs.readFileSync(file, "utf8")) } : {}) });
	} catch { await browser.close(); throw new Error("Cannot restore the private shared-browser context; the saved state was preserved"); }
	let stopped = false, saving: Promise<void> | undefined;
	const checkpoint = async () => {
		if (stopped || saving) return saving;
		saving = (async () => { const storage = await context.storageState({ indexedDB: true }); writePrivateJson(file, storage); })();
		try { await saving; } finally { saving = undefined; }
	};
	const timer = setInterval(() => { void checkpoint().catch(() => {}); }, 15_000); timer.unref();
	browser.once("disconnected", () => { clearInterval(timer); });
	if (signal.aborted) { clearInterval(timer); await context.close(); await browser.close(); signal.throwIfAborted(); }
	return { context, browser, metadata, checkpoint, close: async () => {
		clearInterval(timer);
		try { await checkpoint(); } finally { stopped = true; await context.close().catch(() => {}); await browser.close().catch(() => {}); }
	} };
}
