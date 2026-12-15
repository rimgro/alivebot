/**
 * Single-roundtrip browser challenge/private-entry detection.
 *
 * The old implementation issued ~17-20 Playwright locator operations per
 * probe (and ran the probe 2-3x per command plus a 1s monitor loop). Through
 * the patchright -> shared-host stack each locator op costs 200-600ms, so a
 * single browser tool call could take 10-150s. `page.evaluate` costs 2-50ms,
 * so all signals are now collected in the renderer in ONE evaluate call per
 * frame and interpreted in Node by pure functions below (unit-testable
 * without a browser).
 */

export interface BrowserProbeSignals {
	title: string;
	/** Any visible captcha widget whose response field is empty/missing. */
	captchaInteractive: boolean;
	challengeFormVisible: boolean;
	challengeFormHasVisibleControl: boolean;
	challengeRunningVisible: boolean;
	/** Main frame only (auxiliary frames are checked separately). */
	privateEntry: boolean;
}

export const PRIVATE_ENTRY_REASON = "The page requires private password or verification code entry by the operator";
export const VERIFICATION_REASON = "The page requires human verification";

/** Mirrors the automatic-check titles in the old `challengeKind`. */
export const AUTOMATIC_TITLE_RE = /^(just a moment[.!… ]*|checking your browser[.!… ]*|проверка браузера[.!… ]*|проверяем браузер[.!… ]*|проверка на бота[.!… ]*)$/i;
export const ACCESS_DENIED_TITLE_RE = /^(access denied|403 forbidden|доступ (временно )?ограничен)(\s*$|\s*[-—|:])/i;

export function isAutomaticTitle(title: string): boolean {
	return AUTOMATIC_TITLE_RE.test(title.trim());
}

export function isAccessDeniedTitle(title: string): boolean {
	return ACCESS_DENIED_TITLE_RE.test(title.trim());
}

/**
 * Pure interpretation of raw renderer signals. Mirrors the old locator-loop
 * `challengeKind` exactly, including the `automaticCheckHeader` interplay:
 * a visible #challenge-form is "automatic" only when the cf-mitigated header
 * was seen or the title is an automatic-check title AND it has no visible
 * controls; otherwise it is "interactive".
 */
export function challengeKindFromSignals(
	signals: Pick<BrowserProbeSignals, "title" | "captchaInteractive" | "challengeFormVisible" | "challengeFormHasVisibleControl" | "challengeRunningVisible">,
	automaticCheckHeader: boolean,
): "automatic" | "interactive" | undefined {
	if (signals.captchaInteractive) return "interactive";
	if (signals.challengeFormVisible) {
		if (!automaticCheckHeader && !isAutomaticTitle(signals.title)) return "interactive";
		if (signals.challengeFormHasVisibleControl) return "interactive";
		return "automatic";
	}
	if (signals.challengeRunningVisible) return "automatic";
	if (isAutomaticTitle(signals.title)) return "automatic";
	return undefined;
}

/** Assistance reason from one combined detection: private entry wins. */
export function assistanceReasonFromSignals(
	signals: BrowserProbeSignals,
	automaticCheckHeader: boolean,
): string | undefined {
	if (signals.privateEntry) return PRIVATE_ENTRY_REASON;
	if (challengeKindFromSignals(signals, automaticCheckHeader)) return VERIFICATION_REASON;
	return undefined;
}

interface ProbeElement {
	// Loose structural view; only the fields the extractor touches.
	getBoundingClientRect?: () => { width: number; height: number };
	value?: unknown;
	disabled?: unknown;
	readOnly?: unknown;
}

interface ProbeDocument {
	title?: unknown;
	querySelectorAll?: (selector: string) => ArrayLike<ProbeElement>;
}

interface ProbeWindow {
	document?: ProbeDocument;
	getComputedStyle?: (el: ProbeElement) => { display?: string; visibility?: string };
}

/**
 * Runs in the page (main frame). Self-contained on purpose: Playwright
 * serializes this function, so it may only reference globals and locals.
 * Visibility is a conservative approximation of Playwright's isVisible:
 * display:none / visibility:hidden|collapse / zero-size box => invisible;
 * anything doubtful => visible (the old code erred toward pausing).
 */
export function browserProbeExtractor(): BrowserProbeSignals {
	const view = globalThis as unknown as ProbeWindow;
	const doc = view.document as ProbeDocument;
	const title = typeof doc.title === "string" ? doc.title : "";

	const isVisible = (el: ProbeElement): boolean => {
		try {
			if (view.getComputedStyle) {
				const style = view.getComputedStyle(el);
				if (style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse")) return false;
			}
		} catch { /* doubtful => visible */ }
		try {
			if (typeof el.getBoundingClientRect === "function") {
				const rect = el.getBoundingClientRect();
				if (rect && rect.width === 0 && rect.height === 0) return false;
			}
		} catch { /* doubtful => visible */ }
		return true;
	};

	const all = (selector: string): ProbeElement[] => {
		try {
			const list = doc.querySelectorAll ? doc.querySelectorAll(selector) : [];
			const out: ProbeElement[] = [];
			for (let i = 0; i < list.length && out.length < 10; i++) out.push(list[i] as ProbeElement);
			return out;
		} catch { return []; }
	};
	const anyVisible = (selector: string): boolean => all(selector).some(el => isVisible(el));

	const groups = [
		{ selector: 'iframe[src*="recaptcha"]', response: 'textarea[name="g-recaptcha-response"]' },
		{ selector: 'iframe[src*="hcaptcha"]', response: 'textarea[name="h-captcha-response"], textarea[name="g-recaptcha-response"]' },
		{ selector: 'iframe[src*="challenges.cloudflare.com"]', response: 'input[name="cf-turnstile-response"]' },
		{ selector: '.smart-captcha, iframe[src*="smartcaptcha.cloud.yandex.ru"], iframe[src*="smartcaptcha.yandexcloud.net"]', response: 'input[name="smart-token"]' },
	];
	let captchaInteractive = false;
	for (const group of groups) {
		if (!anyVisible(group.selector)) continue;
		let completed = false;
		for (const el of all(group.response)) {
			const value = typeof el.value === "string" ? el.value : "";
			if (value.trim()) { completed = true; break; }
		}
		if (!completed) { captchaInteractive = true; break; }
	}

	return {
		title,
		captchaInteractive,
		challengeFormVisible: anyVisible("#challenge-form"),
		challengeFormHasVisibleControl: anyVisible('#challenge-form button, #challenge-form input:not([type="hidden"])'),
		challengeRunningVisible: anyVisible("#challenge-running"),
		privateEntry: privateEntryIn(doc, isVisible),
	};

	function privateEntryIn(document_: ProbeDocument, visible: (el: ProbeElement) => boolean): boolean {
		try {
			const list = document_.querySelectorAll ? document_.querySelectorAll('input[type="password"], input[autocomplete="one-time-code"]') : [];
			for (let i = 0; i < list.length && i < 20; i++) {
				const el = list[i] as ProbeElement;
				if (el.disabled || el.readOnly) continue;
				if (visible(el)) return true;
			}
		} catch { /* doubtful frame => treat as no signal here; main-frame errors still propagate via caller */ }
		return false;
	}
}

/** Runs in any single frame to detect a visible, editable private field. */
export function privateEntryExtractor(): boolean {
	const view = globalThis as unknown as ProbeWindow;
	const doc = view.document as ProbeDocument;
	const isVisible = (el: ProbeElement): boolean => {
		try {
			if (view.getComputedStyle) {
				const style = view.getComputedStyle(el);
				if (style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse")) return false;
			}
		} catch { /* doubtful => visible */ }
		try {
			if (typeof el.getBoundingClientRect === "function") {
				const rect = el.getBoundingClientRect();
				if (rect && rect.width === 0 && rect.height === 0) return false;
			}
		} catch { /* doubtful => visible */ }
		return true;
	};
	try {
		const list = doc.querySelectorAll ? doc.querySelectorAll('input[type="password"], input[autocomplete="one-time-code"]') : [];
		for (let i = 0; i < list.length && i < 20; i++) {
			const el = list[i] as ProbeElement;
			if (el.disabled || el.readOnly) continue;
			if (isVisible(el)) return true;
		}
	} catch { return false; }
	return false;
}
