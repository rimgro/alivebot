import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { AgentCdpBridge } from "./agent-cdp.js";

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** One element of the last snapshot: enough to tell whether an `@eN` ref still
 * denotes the same element after the daemon (and its in-memory refs) restart. */
export interface SnapshotRef { role: string; name: string }

/** Commands whose first argument is a selector (`click <sel>`, `fill <sel> <text>`, ...). */
const SELECTOR_FIRST_COMMANDS = new Set(["click", "fill", "wait", "hover", "focus", "dblclick", "check", "uncheck", "type", "select"]);
/** Commands whose third argument is a selector (`get text <sel>`, `is visible <sel>`). */
const SELECTOR_THIRD_COMMANDS = new Set(["get", "is"]);

/**
 * Extract ref → {role, name} from a snapshot response. agent-browser --json
 * returns `data.refs` as `{e1: {role, name}, ...}` (verified on 0.27.0 against
 * a live daemon); fall back to parsing the snapshot text lines
 * (`- button "Пополнить" [ref=e1]`) if a response ever omits that map.
 */
export function snapshotRefMap(data: Record<string, unknown>): Map<string, SnapshotRef> {
	const refs = new Map<string, SnapshotRef>();
	const raw = data.refs;
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		for (const [ref, value] of Object.entries(raw)) {
			if (!/^e\d+$/.test(ref) || !value || typeof value !== "object") continue;
			const entry = value as Record<string, unknown>;
			refs.set(ref, { role: normalizeRole(entry.role), name: normalizeName(entry.name) });
		}
	}
	if (!refs.size && typeof data.snapshot === "string") {
		for (const line of data.snapshot.split("\n")) {
			const match = line.match(/^\s*-\s*([A-Za-z][\w-]*)(?:\s+"((?:[^"\\]|\\.)*)")?[^[]*\[ref=(e\d+)\]/);
			if (match) refs.set(match[3], { role: normalizeRole(match[1]), name: normalizeName(match[2]?.replace(/\\(.)/g, "$1")) });
		}
	}
	return refs;
}

function normalizeRole(value: unknown): string { return typeof value === "string" ? value.trim().toLowerCase() : ""; }
function normalizeName(value: unknown): string { return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : ""; }

/** Unquote a Playwright text argument: `"Y"`, `'Y'` or bare `Y`. */
function unquoteText(value: string): string {
	const trimmed = value.trim();
	if (trimmed.length >= 2 && (trimmed.startsWith('"') || trimmed.startsWith("'")) && trimmed.endsWith(trimmed[0])) {
		return trimmed.slice(1, -1).replace(new RegExp(`\\\\${trimmed[0]}`, "g"), trimmed[0]).replace(/\\\\/g, "\\").trim();
	}
	return trimmed;
}

/** XPath 1.0 string literal for arbitrary text (quotes via concat when both appear). */
function xpathLiteral(text: string): string {
	if (!text.includes("'")) return `'${text}'`;
	if (!text.includes('"')) return `"${text}"`;
	return `concat(${text.split("'").map(part => `'${part}'`).join(`, "'", `)})`;
}

/** Parse a Playwright text selector into its text, exactness and leading tag (`*` when none). */
function playwrightText(selector: string): { text: string; exact: boolean; tag: string } | undefined {
	const trimmed = selector.trim();
	if (!trimmed || trimmed.startsWith("@") || /^xpath\s*=/i.test(trimmed)) return undefined;
	const pseudo = trimmed.match(/^([\s\S]*?):(has-text|text-is|text)\(([\s\S]*)\)$/);
	if (pseudo) {
		const text = unquoteText(pseudo[3]);
		if (!text) return undefined;
		const lastCompound = pseudo[1].split(/[\s>+~]+/).filter(Boolean).pop() || "";
		return { text, exact: pseudo[2] === "text-is", tag: lastCompound.match(/^([A-Za-z][\w-]*|\*)/)?.[1] || "*" };
	}
	const textEngine = trimmed.match(/^text\s*=\s*([\s\S]+)$/);
	if (textEngine) {
		const text = unquoteText(textEngine[1]);
		if (text) return { text, exact: false, tag: "*" };
	}
	return undefined;
}

/**
 * Translate Playwright-style text selectors to the `xpath=` form the native
 * daemon actually resolves. Verified live on agent-browser 0.27.0: `text=Y`
 * (quoted or not, Cyrillic or English) and `:has-text(...)`/`:text(...)` all
 * return "Element not found" through the daemon, while `xpath=//button[...]`
 * clicks correctly — so `text=` cannot be passed through as the README suggests.
 * (`wait` is the exception: its resolver rejects xpath= entirely, so
 * translateSelectorArgs maps text waits to the daemon's native `--text`.)
 *
 * - `TAG:has-text("Y")` / `TAG:text("Y")` → `xpath=//TAG[contains(normalize-space(.),'Y')]`
 *   (the leading tag of the last compound is kept; class/id scoping of a complex
 *   prefix is dropped, matching the first-match behaviour callers already have).
 * - `TAG:text-is("Y")` → exact-text variant of the above.
 * - `text=Y`, `:has-text("Y")` (no usable tag) → deepest element containing Y,
 *   so a button wrapping a `<span>Y</span>` still receives the click via the span
 *   instead of matching an ancestor such as `<html>`.
 *
 * Everything else (CSS selectors, `@eN` refs, existing `xpath=`) is unchanged.
 */
export function translatePlaywrightTextSelector(selector: string): string {
	const parsed = playwrightText(selector);
	if (!parsed) return selector;
	const literal = xpathLiteral(parsed.text);
	if (parsed.tag === "*") return `xpath=//*[contains(normalize-space(.),${literal}) and not(.//*[contains(normalize-space(.),${literal})])]`;
	return parsed.exact
		? `xpath=//${parsed.tag}[normalize-space(.)=${literal}]`
		: `xpath=//${parsed.tag}[contains(normalize-space(.),${literal})]`;
}

/** Apply {@link translatePlaywrightTextSelector} only where the CLI expects a selector. */
function translateSelectorArgs(args: string[]): string[] {
	if (!args.length) return args;
	// The daemon's `wait` resolver does not understand xpath= at all (verified
	// live: every xpath form times out while CSS waits succeed), but it has a
	// native text wait — use it for Playwright text selectors. Tag scoping is
	// lost there; the timeout error is unchanged, so callers still see a
	// timed-out wait rather than a spurious match on an unrelated element.
	if (args[0] === "wait" && typeof args[1] === "string") {
		const parsed = playwrightText(args[1]);
		if (parsed) return ["wait", "--text", parsed.text];
	}
	const translated = [...args];
	if (SELECTOR_FIRST_COMMANDS.has(args[0]) && typeof translated[1] === "string") translated[1] = translatePlaywrightTextSelector(translated[1]);
	else if (SELECTOR_THIRD_COMMANDS.has(args[0]) && typeof translated[2] === "string") translated[2] = translatePlaywrightTextSelector(translated[2]);
	else if (args[0] === "snapshot") {
		const scope = translated.indexOf("-s");
		if (scope >= 0 && typeof translated[scope + 1] === "string") translated[scope + 1] = translatePlaywrightTextSelector(translated[scope + 1]);
	}
	return translated;
}

/** Native agent-browser performs agent navigation, snapshots and interaction.
 * SDK objects are retained only for isolation, persistence and the human pult.
 * No arbitrary argv/connection/profile overrides are accepted from the model.
 */
export class ConversationAgentBrowser {
	private readonly bridge: AgentCdpBridge;
	private readonly directory = fs.mkdtempSync(path.join(os.tmpdir(), "alive-ab-"));
	private endpoint = "";
	private started = false;
	private closed = false;
	private closing?: Promise<void>;
	private readonly cli: string;
	/** Refs of the most recent snapshot taken through this instance, keyed by `eN`. */
	private lastRefs = new Map<string, SnapshotRef>();
	constructor(context: BrowserContext, select: (page: Page) => void, private readonly timeoutMs: number) {
		this.bridge = new AgentCdpBridge(context, select);
		const require = createRequire(import.meta.url);
		this.cli = path.join(path.dirname(require.resolve("agent-browser/package.json")), "bin", "agent-browser.js");
	}
	async run(args: string[], signal?: AbortSignal, timeoutMs = this.timeoutMs, maxOutputChars?: number): Promise<Record<string, unknown>> {
		if (this.closed) throw new Error("Conversation agent-browser is closed");
		signal?.throwIfAborted();
		if (!this.endpoint) this.endpoint = await this.bridge.start();
		this.started = true;
		const translated = translateSelectorArgs(args);
		// A per-command timeout or protocol error fails this call only. Only a
		// genuine external cancellation revokes the daemon's page connection.
		try {
			const data = await this.execute(translated, signal, timeoutMs, maxOutputChars);
			if (translated[0] === "snapshot") this.lastRefs = snapshotRefMap(data);
			return data;
		} catch (error) {
			if (signal?.aborted) { await this.close(); throw error; }
			// Defense in depth on top of the unbounded daemon lifetime (below):
			// a daemon restart for any other reason loses its refs, which used
			// to surface as a bare "Unknown ref: eN" on the next click/fill.
			const recovered = await this.recoverUnknownRef(args, translated, error, signal, timeoutMs, maxOutputChars);
			if (recovered) return recovered;
			throw error;
		}
	}
	/**
	 * One verified retry after a daemon restart: re-snapshot through the (new)
	 * daemon and repeat the click/fill only if the same `@eN` now denotes an
	 * element with the same role+name as in our cached snapshot. Returns
	 * undefined when the failure is not an unknown-ref on a ref selector;
	 * throws a fresh-snapshot error instead of clicking when identity cannot
	 * be proven or the retry fails the same way.
	 */
	private async recoverUnknownRef(args: string[], translated: string[], error: unknown, signal: AbortSignal | undefined, timeoutMs: number, maxOutputChars?: number): Promise<Record<string, unknown> | undefined> {
		if (this.closed || (args[0] !== "click" && args[0] !== "fill")) return undefined;
		const ref = typeof translated[1] === "string" ? translated[1].match(/^@(e\d+)$/)?.[1] : undefined;
		if (!ref || !/unknown ref/i.test(error instanceof Error ? error.message : String(error))) return undefined;
		const stale = () => new Error(
			`Ref @${ref} is no longer known to the browser daemon and could not be verified against the last snapshot ` +
			`(take a fresh snapshot and use its refs instead): ${error instanceof Error ? error.message : String(error)}`);
		const expected = this.lastRefs.get(ref);
		if (!expected?.role || !expected.name) throw stale();
		let fresh: Map<string, SnapshotRef>;
		try {
			const data = await this.execute(["snapshot", "-i", "-u"], signal, timeoutMs, maxOutputChars);
			fresh = snapshotRefMap(data);
		} catch { if (signal?.aborted) { await this.close(); throw error; } throw stale(); }
		this.lastRefs = fresh;
		const actual = fresh.get(ref);
		if (!actual || actual.role !== expected.role || actual.name !== expected.name) {
			throw new Error(
				`Ref @${ref} no longer refers to ${expected.role} "${expected.name}"` +
				`${actual ? ` (it now refers to ${actual.role} "${actual.name}")` : " (it is absent from the current snapshot)"}; ` +
				`the ${args[0]} was not performed. Take a fresh snapshot and use its refs instead.`);
		}
		try { return await this.execute(translated, signal, timeoutMs, maxOutputChars); }
		catch (retryError) {
			if (signal?.aborted) { await this.close(); throw retryError; }
			if (/unknown ref/i.test(retryError instanceof Error ? retryError.message : String(retryError))) throw stale();
			throw retryError;
		}
	}
	private async execute(args: string[], signal?: AbortSignal, timeoutMs = this.timeoutMs, maxOutputChars?: number): Promise<Record<string, unknown>> {
		const output = await new Promise<string>((resolve, reject) => {
			execFile(process.execPath, [this.cli, "--session", "conversation", "--cdp", this.endpoint, "--json", ...(maxOutputChars ? ["--max-output", String(maxOutputChars)] : []), ...args], {
				cwd: this.directory, timeout: timeoutMs + 5000, maxBuffer: MAX_OUTPUT_BYTES, signal,
				// No user/project agent-browser config, saved profiles, providers or
				// inherited browser credentials may change this connection policy.
				// Deliberately no AGENT_BROWSER_IDLE_TIMEOUT_MS: the daemon's refs live
				// only in its memory, and an LLM pause between snapshot and click
				// easily exceeds any short idle limit (issue #293). The daemon's
				// lifetime is this object's lifetime instead — close()/dispose()
				// below is reached from release/stop/disconnect and on external
				// cancellation; if this process dies outright the daemon is left
				// attached to a dead bridge endpoint, unable to act on any page.
				env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: this.directory, USERPROFILE: this.directory,
					AGENT_BROWSER_SOCKET_DIR: this.directory, AGENT_BROWSER_DEFAULT_TIMEOUT: String(timeoutMs) },
			}, (error, stdout) => {
				if (signal?.aborted) { reject(signal.reason); return; }
				if (error && !stdout) { reject(commandError(error, timeoutMs)); return; }
				resolve(stdout);
			});
		});
		let response: { success?: boolean; data?: Record<string, unknown>; error?: string };
		try { response = JSON.parse(output); } catch {
			throw new Error(output.length >= MAX_OUTPUT_BYTES - 1024
				? "Conversation agent-browser output exceeded the transport buffer; the page text or snapshot was too large to transfer. Scope the read with a selector or lower maxSnapshotNodes"
				: "Invalid agent-browser response");
		}
		if (!response.success) throw new Error(String(response.error || "agent-browser command failed").replaceAll(this.endpoint, "[conversation browser]"));
		return response.data || {};
	}
	async screenshot(signal?: AbortSignal): Promise<Buffer> {
		const file = path.join(this.directory, "frame.png");
		try { await this.run(["screenshot", file], signal); return fs.readFileSync(file); }
		finally { fs.rmSync(file, { force: true }); }
	}
	get isClosed(): boolean { return this.closed; }
	close(): Promise<void> { return this.closing ??= this.dispose(); }
	private async dispose(): Promise<void> {
		this.closed = true;
		// Revoke the daemon's page connection first, including on cancellation.
		// Killing only the short-lived CLI would leave its daemon executing input.
		try { await this.bridge.close(); if (this.started) await this.execute(["close"], undefined, 2000).catch(() => {}); }
		finally { fs.rmSync(this.directory, { recursive: true, force: true }); }
	}
}

/** A readable, endpoint-free reason; the daemon session itself is left alive. */
function commandError(error: { code?: string | number | null; killed?: boolean; signal?: string | null; message: string }, timeoutMs: number): Error {
	const code = typeof error.code === "string" ? error.code : undefined;
	if (code === "ENOBUFS" || /maxBuffer/i.test(error.message)) {
		return new Error("Conversation agent-browser output exceeded the transport buffer; the page text or snapshot was too large to transfer. Lower maxPageTextChars or scope the read with a selector");
	}
	if (error.killed || error.signal === "SIGTERM" || code === "ETIMEDOUT") {
		return new Error(`Conversation agent-browser did not finish within ${timeoutMs + 5000} ms; the page may be too heavy. The browser session was kept`);
	}
	return new Error(`Conversation agent-browser command failed${code ? ` (${code})` : ""}; the browser session was kept`);
}
