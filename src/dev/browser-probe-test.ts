import assert from "node:assert/strict";
import {
	assistanceReasonFromSignals,
	browserProbeExtractor,
	challengeKindFromSignals,
	isAccessDeniedTitle,
	isAutomaticTitle,
	privateEntryExtractor,
	PRIVATE_ENTRY_REASON,
	VERIFICATION_REASON,
	type BrowserProbeSignals,
} from "../modules/browser/probe.js";

function signals(partial: Partial<BrowserProbeSignals> = {}): BrowserProbeSignals {
	return {
		title: "Fixture ready",
		captchaInteractive: false,
		challengeFormVisible: false,
		challengeFormHasVisibleControl: false,
		challengeRunningVisible: false,
		privateEntry: false,
		...partial,
	};
}

// --- pure interpretation: exact old challengeKind semantics ---
assert.equal(challengeKindFromSignals(signals(), false), undefined);
assert.equal(challengeKindFromSignals(signals({ captchaInteractive: true }), false), "interactive");
assert.equal(challengeKindFromSignals(signals({ challengeFormVisible: true }), false), "interactive", "form w/o header/title is interactive");
assert.equal(challengeKindFromSignals(signals({ challengeFormVisible: true }), true), "automatic", "form with cf header and no controls");
assert.equal(challengeKindFromSignals(signals({ challengeFormVisible: true, challengeFormHasVisibleControl: true }), true), "interactive");
assert.equal(challengeKindFromSignals(signals({ challengeFormVisible: true, title: "Just a moment..." }), false), "automatic");
assert.equal(challengeKindFromSignals(signals({ challengeFormVisible: true, title: "Checking your browser...", challengeFormHasVisibleControl: true }), false), "interactive");
assert.equal(challengeKindFromSignals(signals({ challengeRunningVisible: true }), false), "automatic");
assert.equal(challengeKindFromSignals(signals({ title: "Проверяем браузер" }), false), "automatic");
assert.equal(challengeKindFromSignals(signals({ title: "Just a moment!" }), false), "automatic");
assert.equal(challengeKindFromSignals(signals({ captchaInteractive: true, challengeRunningVisible: true }), false), "interactive", "captcha wins over running marker");

assert.equal(isAutomaticTitle("  just a moment… "), true);
assert.equal(isAutomaticTitle("Fixture"), false);
assert.equal(isAccessDeniedTitle("Access denied"), true);
assert.equal(isAccessDeniedTitle("403 Forbidden — site"), true);
assert.equal(isAccessDeniedTitle("Доступ ограничен — тест"), true);
assert.equal(isAccessDeniedTitle("Access deniedness"), false);

assert.equal(assistanceReasonFromSignals(signals({ privateEntry: true }), false), PRIVATE_ENTRY_REASON);
assert.equal(assistanceReasonFromSignals(signals({ privateEntry: true, captchaInteractive: true }), false), PRIVATE_ENTRY_REASON, "private wins");
assert.equal(assistanceReasonFromSignals(signals({ captchaInteractive: true }), false), VERIFICATION_REASON);
assert.equal(assistanceReasonFromSignals(signals({ challengeRunningVisible: true }), false), VERIFICATION_REASON, "automatic kind still counts as needing assistance in assistanceReason");
assert.equal(assistanceReasonFromSignals(signals(), false), undefined);

// --- renderer extractor against a fake document ---
interface FakeEl {
	value?: string;
	disabled?: boolean;
	readOnly?: boolean;
	_display?: string;
	_vis?: string;
	getBoundingClientRect: () => { width: number; height: number };
}
function el(partial: Partial<FakeEl> = {}): FakeEl {
	return { value: "", disabled: false, readOnly: false, getBoundingClientRect: () => ({ width: 10, height: 10 }), ...partial };
}

function withDoc(doc: { title: string; map: Record<string, FakeEl[]> }, fn: () => void): void {
	const g = globalThis as unknown as Record<string, unknown>;
	const prevDoc = g.document;
	const prevStyle = g.getComputedStyle;
	g.document = {
		title: doc.title,
		querySelectorAll: (sel: string) => doc.map[sel] ?? [],
	};
	g.getComputedStyle = (e: FakeEl) => ({ display: e._display ?? "block", visibility: e._vis ?? "visible" });
	try { fn(); } finally {
		if (prevDoc === undefined) delete g.document; else g.document = prevDoc;
		if (prevStyle === undefined) delete g.getComputedStyle; else g.getComputedStyle = prevStyle;
	}
}

const RECAPTCHA = 'iframe[src*="recaptcha"]';
const RECAPTCHA_RESP = 'textarea[name="g-recaptcha-response"]';
const SMART = '.smart-captcha, iframe[src*="smartcaptcha.cloud.yandex.ru"], iframe[src*="smartcaptcha.yandexcloud.net"]';
const SMART_RESP = 'input[name="smart-token"]';
const PASSWORD = 'input[type="password"], input[autocomplete="one-time-code"]';
const CONTROLS = '#challenge-form button, #challenge-form input:not([type="hidden"])';

// completed smartcaptcha: widget visible but response filled -> not interactive
withDoc({ title: "SmartCaptcha fixture", map: { [SMART]: [el()], [SMART_RESP]: [el({ value: "synthetic-completed" })] } }, () => {
	const s = browserProbeExtractor();
	assert.equal(s.title, "SmartCaptcha fixture");
	assert.equal(s.captchaInteractive, false);
	assert.equal(challengeKindFromSignals(s, false), undefined);
});

// empty recaptcha response -> interactive
withDoc({ title: "Fixture", map: { [RECAPTCHA]: [el()], [RECAPTCHA_RESP]: [el({ value: "  " })] } }, () => {
	assert.equal(browserProbeExtractor().captchaInteractive, true);
});

// hidden captcha (display:none) -> ignored
withDoc({ title: "Fixture", map: { [RECAPTCHA]: [el({ _display: "none" })] } }, () => {
	assert.equal(browserProbeExtractor().captchaInteractive, false);
});

// zero-size captcha -> invisible (conservative rect check)
withDoc({ title: "Fixture", map: { [RECAPTCHA]: [el({ getBoundingClientRect: () => ({ width: 0, height: 0 }) })] } }, () => {
	assert.equal(browserProbeExtractor().captchaInteractive, false);
});

// #challenge-form with cf title, no controls -> automatic; with control -> interactive
withDoc({ title: "Just a moment...", map: { "#challenge-form": [el()] } }, () => {
	const s = browserProbeExtractor();
	assert.equal(s.challengeFormVisible, true);
	assert.equal(s.challengeFormHasVisibleControl, false);
	assert.equal(challengeKindFromSignals(s, false), "automatic");
});
withDoc({ title: "Just a moment...", map: { "#challenge-form": [el()], [CONTROLS]: [el()] } }, () => {
	assert.equal(challengeKindFromSignals(browserProbeExtractor(), false), "interactive");
});

// running marker + automatic title
withDoc({ title: "Checking your browser...", map: { "#challenge-running": [el()] } }, () => {
	const s = browserProbeExtractor();
	assert.equal(s.challengeRunningVisible, true);
	assert.equal(challengeKindFromSignals(s, false), "automatic");
});

// private entry: visible editable password -> true; readonly/disabled/hidden -> false
withDoc({ title: "Private fixture", map: { [PASSWORD]: [el()] } }, () => {
	assert.equal(browserProbeExtractor().privateEntry, true);
	assert.equal(privateEntryExtractor(), true);
});
withDoc({ title: "Private fixture", map: { [PASSWORD]: [el({ readOnly: true })] } }, () => {
	assert.equal(privateEntryExtractor(), false);
});
withDoc({ title: "Private fixture", map: { [PASSWORD]: [el({ disabled: true })] } }, () => {
	assert.equal(privateEntryExtractor(), false);
});
withDoc({ title: "Private fixture", map: { [PASSWORD]: [el({ _vis: "hidden" })] } }, () => {
	assert.equal(privateEntryExtractor(), false);
});
withDoc({ title: "Fixture ready", map: {} }, () => {
	const s = browserProbeExtractor();
	assert.deepEqual(s, signals());
});

console.log("browser probe checks passed: challengeKind semantics, header/title interplay, completed/hidden captcha, form controls, private entry visibility/editability");
