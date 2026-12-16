import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BrowserContext, Locator, Page } from "playwright";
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
 * Commands the daemon performs by dispatching a real (trusted) mouse event at
 * the element centre. Verified live on agent-browser 0.27.0: `click` sends
 * pointerdown/mousedown/pointerup/mouseup/click with isTrusted=true — but it
 * does NOT scroll the element into view and does NOT check what is actually
 * under the click point, so a target clipped by a nested scroll container
 * (issue #295: BILLmgr's inner form scroll region, its payment-method
 * carousel) reports "Done" while the events land on whatever happens to be
 * painted at the centre point. These commands get a scroll-into-view plus a
 * hit-target check in {@link ConversationAgentBrowser.executeWithPrecheck}.
 */
const COORDINATE_COMMANDS = new Set(["click", "dblclick", "hover"]);
/** Selector commands that act on a focused/visible element; scroll only, no strict hit check. */
const SCROLL_FIRST_COMMANDS = new Set(["focus", "check", "uncheck", "type", "select"]);

/**
 * Daemon-fallback hit verdict from rectangles: the point the daemon will click
 * (the intended element's centre) landed on the intended element when the hit
 * element's rect is the intended rect or is contained within it (a descendant
 * such as a <span> inside a <button> — a real click there bubbles to the
 * target exactly as a human's would). Exported for unit tests.
 */
export function hitRectLandsOnTarget(intended: { x: number; y: number; width: number; height: number }, hit: { x: number; y: number; width: number; height: number }): boolean {
	const tolerance = 1.5;
	return hit.x >= intended.x - tolerance && hit.y >= intended.y - tolerance
		&& hit.x + hit.width <= intended.x + intended.width + tolerance
		&& hit.y + hit.height <= intended.y + intended.height + tolerance;
}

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
	/** The page the bridge last forwarded a daemon CDP command for; used only to
	 * verify click hit targets through Playwright when a selector can be
	 * resolved there (see {@link ConversationAgentBrowser.hitVerdict}). */
	private currentPage: Page | undefined;
	constructor(private readonly context: BrowserContext, select: (page: Page) => void, private readonly timeoutMs: number) {
		this.bridge = new AgentCdpBridge(context, page => {
			if (!page.isClosed()) this.currentPage = page;
			select(page);
		});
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
			const data = await this.executeWithPrecheck(translated, signal, timeoutMs, maxOutputChars);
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
		try { return await this.executeWithPrecheck(translated, signal, timeoutMs, maxOutputChars); }
		catch (retryError) {
			if (signal?.aborted) { await this.close(); throw retryError; }
			if (/unknown ref/i.test(retryError instanceof Error ? retryError.message : String(retryError))) throw stale();
			throw retryError;
		}
	}
	/**
	 * Run a command with the issue #295 pre-flight: scroll the target into view
	 * in every scrollable ancestor (the daemon's own `scrollintoview` uses the
	 * native algorithm, so nested vertical regions and horizontal carousels
	 * both work — verified live on 0.27.0), and for coordinate clicks verify
	 * that the centre point the daemon will click actually hits the intended
	 * element. A conclusive miss throws instead of letting the daemon report a
	 * false success; anything inconclusive (unresolvable selector, unknown ref
	 * after a daemon restart, no page yet) falls through to the plain command
	 * so its own error — or the #293 unknown-ref recovery — still applies.
	 */
	private async executeWithPrecheck(args: string[], signal?: AbortSignal, timeoutMs = this.timeoutMs, maxOutputChars?: number): Promise<Record<string, unknown>> {
		const command = args[0];
		const selector = typeof args[1] === "string" ? args[1] : undefined;
		if (selector && (COORDINATE_COMMANDS.has(command) || SCROLL_FIRST_COMMANDS.has(command) || command === "fill")) {
			try { await this.execute(["scrollintoview", selector], signal, timeoutMs); }
			catch (error) { if (signal?.aborted) throw error; /* not found / unknown ref: the command itself reports it */ }
		}
		if (selector && COORDINATE_COMMANDS.has(command)) {
			const verdict = await this.hitVerdict(selector, signal, timeoutMs);
			if (verdict === false) throw new Error(
				`The ${command} was not performed: "${selector}" cannot be reached at its centre after scrolling it into view ` +
				`(it is clipped by a scroll container, outside the viewport, or covered by another element), so the click would have missed it. ` +
				`Scroll the containing region into view, dismiss any covering element, or take a screenshot to see what is in the way, then retry.`);
		}
		const data = await this.execute(args, signal, timeoutMs, maxOutputChars);
		if (command === "fill" && selector) await this.verifyFilledValue(selector, typeof args[2] === "string" ? args[2] : "", signal, timeoutMs);
		return data;
	}
	private async hitVerdict(selector: string, signal?: AbortSignal, timeoutMs = this.timeoutMs): Promise<boolean | undefined> {
		const viaPage = await this.hitVerdictViaPage(selector, timeoutMs);
		if (viaPage !== undefined) return viaPage;
		if (signal?.aborted) throw signal.reason;
		return this.hitVerdictViaDaemon(selector, signal, timeoutMs);
	}
	/**
	 * Precise identity check through Playwright: resolve the (translated)
	 * selector — or, for an `@eN` ref, the unique element with the role+name
	 * from our cached snapshot — scroll it to the centre of every scrollable
	 * ancestor, then confirm `elementFromPoint(centre)` is the element or a
	 * descendant of it. Returns undefined when the selector cannot be resolved
	 * uniquely/documented here, so the caller can fall back or proceed.
	 */
	private async hitVerdictViaPage(selector: string, timeoutMs: number): Promise<boolean | undefined> {
		const page = this.currentPage && !this.currentPage.isClosed() ? this.currentPage : this.context.pages().find(candidate => !candidate.isClosed());
		if (!page) return undefined;
		let locator: Locator;
		const ref = selector.match(/^@(e\d+)$/)?.[1];
		if (ref) {
			const expected = this.lastRefs.get(ref);
			if (!expected?.role || !expected.name) return undefined;
			locator = page.getByRole(expected.role as Parameters<Page["getByRole"]>[0], { name: expected.name }).first();
			const count = await locator.count().catch(() => 0);
			if (count !== 1) return undefined;
		} else {
			locator = page.locator(selector).first();
			const count = await locator.count().catch(() => 0);
			if (count === 0) return undefined; // the daemon command will report "not found" itself
		}
		try {
			const verdict = Promise.resolve(locator.evaluate(element => {
				const view = element.ownerDocument.defaultView;
				if (!view) return false;
				element.scrollIntoView({ block: "center", inline: "center" });
				const rect = element.getBoundingClientRect();
				if (!rect.width || !rect.height) return false;
				const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
				if (cx < 0 || cy < 0 || cx > view.innerWidth || cy > view.innerHeight) return false;
				let hit: (typeof element & { shadowRoot?: { elementFromPoint(x: number, y: number): typeof element | null } | null }) | null = element.ownerDocument.elementFromPoint(cx, cy);
				// Pierce shadow roots so a control inside a component still matches.
				for (let depth = 0; hit && depth < 5; depth++) {
					const shadow = hit.shadowRoot;
					const inner = shadow?.elementFromPoint(cx, cy);
					if (!inner || inner === hit) break;
					hit = inner;
				}
				return hit === element || (!!hit && element.contains(hit));
			}));
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timedOut = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("hit check timed out")), timeoutMs); });
			try { return await Promise.race([verdict, timedOut]); }
			finally { if (timer) clearTimeout(timer); }
		} catch { return undefined; }
	}
	/**
	 * Fallback identity check using only daemon commands (works for `@eN` refs
	 * Playwright cannot resolve): read the element box, then ask the page what
	 * `elementFromPoint` returns at its centre. Conclusive only when the centre
	 * is outside the viewport, nothing is there, or a different element's rect
	 * neither equals nor sits inside the intended rect while not containing it
	 * either (an ancestor hit is inconclusive — e.g. iframe geometry — so the
	 * click proceeds rather than risking a false refusal).
	 */
	private async hitVerdictViaDaemon(selector: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<boolean | undefined> {
		try {
			const box = await this.execute(["get", "box", selector], signal, timeoutMs);
			const x = Number(box.x), y = Number(box.y), width = Number(box.width), height = Number(box.height);
			if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) return undefined;
			if (!width || !height) return false;
			const cx = x + width / 2, cy = y + height / 2;
			const script = `(()=>{const e=document.elementFromPoint(${cx},${cy});if(!e)return JSON.stringify({hit:false,vw:innerWidth,vh:innerHeight});const r=e.getBoundingClientRect();return JSON.stringify({hit:true,x:r.x,y:r.y,width:r.width,height:r.height,vw:innerWidth,vh:innerHeight})})()`;
			const data = await this.execute(["eval", script], signal, timeoutMs);
			const raw = typeof data.result === "string" ? data.result : typeof data.value === "string" ? data.value : undefined;
			if (!raw) return undefined;
			const first: unknown = JSON.parse(raw);
			const parsed = (typeof first === "string" ? JSON.parse(first) : first) as { hit?: boolean; x?: number; y?: number; width?: number; height?: number; vw?: number; vh?: number };
			if (typeof parsed.vw === "number" && typeof parsed.vh === "number" && (cx < 0 || cy < 0 || cx > parsed.vw || cy > parsed.vh)) return false;
			if (!parsed.hit || typeof parsed.x !== "number" || typeof parsed.y !== "number" || typeof parsed.width !== "number" || typeof parsed.height !== "number") return parsed.hit === false ? false : undefined;
			const hit = { x: parsed.x, y: parsed.y, width: parsed.width, height: parsed.height };
			if (hitRectLandsOnTarget({ x, y, width, height }, hit)) return true;
			// Hit element contains the intended rect: an ancestor (clipped target)
			// or an iframe box — inconclusive here, let the click proceed.
			if (hitRectLandsOnTarget(hit, { x, y, width, height })) return undefined;
			return false;
		} catch (error) {
			if (signal?.aborted) throw error;
			return undefined;
		}
	}
	/**
	 * Issue #295 also reported a fill that silently did not stick ("required
	 * field" on submit). The daemon's fill clears via a JS-set value plus an
	 * untrusted input event, then inserts the text trusted — verified live on
	 * 0.27.0 — which framework-controlled inputs may revert. If the field
	 * reads back empty, retry once with real keydown events (focus, select
	 * all, backspace, per-character `press`) and fail honestly if it is still
	 * empty. A
	 * non-empty value that differs from the requested text is accepted:
	 * masked/formatted inputs legitimately rewrite it.
	 */
	private async verifyFilledValue(selector: string, expected: string, signal?: AbortSignal, timeoutMs = this.timeoutMs): Promise<void> {
		if (!expected) return;
		const readValue = async (): Promise<string | undefined> => {
			try {
				const data = await this.execute(["get", "value", selector], signal, timeoutMs);
				return typeof data.value === "string" ? data.value : typeof data.text === "string" ? data.text : undefined;
			} catch (error) { if (signal?.aborted) throw error; return undefined; }
		};
		if ((await readValue()) !== "") return;
		try {
			await this.execute(["scrollintoview", selector], signal, timeoutMs).catch(error => { if (signal?.aborted) throw error; });
			await this.execute(["focus", selector], signal, timeoutMs).catch(error => { if (signal?.aborted) throw error; });
			await this.execute(["press", "Control+a"], signal, timeoutMs);
			await this.execute(["press", "Backspace"], signal, timeoutMs);
			// Per-character `press` dispatches real keydown events (verified live
			// on 0.27.0); both `type` and `keyboard type` are per-character
			// insertText, which keydown-driven controls never see. Long values
			// keep the insertText path rather than thousands of round trips.
			if (expected.length <= 512) {
				for (const character of expected) await this.execute(["press", character], signal, timeoutMs);
			} else await this.execute(["keyboard", "type", expected], signal, timeoutMs);
		} catch (error) { if (signal?.aborted) throw error; return; }
		if ((await readValue()) === "") throw new Error(
			`The fill of "${selector}" was not accepted: the field is still empty after re-typing it with real keystrokes. ` +
			`The control may reject keyboard input (custom masking/validation); inspect the field and enter the value manually.`);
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
