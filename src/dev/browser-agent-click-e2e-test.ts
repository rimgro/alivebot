import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { DEFAULT_BROWSER_CONFIG } from "../modules/browser/config.js";
import { SharedBrowserHost } from "../modules/browser/shared-server.js";
import { openSharedContext } from "../modules/browser/shared-client.js";
import { ConversationAgentBrowser, hitRectLandsOnTarget } from "../modules/browser/agent-browser.js";

// Minimal browser-global types for page.evaluate callbacks (Node-only tsconfig).
declare const document: { getElementById(id: string): { textContent: string; scrollTop: number; scrollLeft: number } };
declare const window: { __ev: string[] };

// Pure hit-rectangle verdict used by the daemon fallback (issue #295).
assert.equal(hitRectLandsOnTarget({ x: 10, y: 10, width: 100, height: 20 }, { x: 10, y: 10, width: 100, height: 20 }), true, "hit is the element itself");
assert.equal(hitRectLandsOnTarget({ x: 10, y: 10, width: 100, height: 20 }, { x: 40, y: 12, width: 30, height: 10 }), true, "hit is a descendant inside the element");
assert.equal(hitRectLandsOnTarget({ x: 10, y: 10, width: 100, height: 20 }, { x: 0, y: 0, width: 300, height: 200 }), false, "hit is an ancestor (target clipped away)");
assert.equal(hitRectLandsOnTarget({ x: 200, y: 10, width: 100, height: 20 }, { x: 10, y: 10, width: 100, height: 20 }), false, "hit is a neighbour");

const PAGE = `<meta charset=utf-8><title>Click fixture</title>
<style>
#vscroll{height:200px;overflow-y:auto;border:1px solid}
#vinner{height:800px;position:relative}
#payNested{position:absolute;top:600px;left:20px}
#carousel{width:300px;overflow-x:auto;display:flex;border:1px solid}
.card{min-width:200px;height:100px;flex:0 0 auto}
#coveredWrap{position:relative;width:300px;height:80px}
#coveredBtn{position:absolute;left:10px;top:10px}
#coveredOverlay{position:absolute;left:0;top:0;width:300px;height:80px;background:red}
</style>
<div id=vscroll><div id=vinner><button id=payNested>Оплатить nested</button></div></div>
<div id=carousel><button class=card id=card1>Card1</button><button class=card id=cardTarget>CardTarget</button><button class=card id=card3>Card3</button></div>
<div id=coveredWrap><button id=coveredBtn>Covered</button><div id=coveredOverlay></div></div>
<button id=probe>Probe</button>
<label>Plain <input id=plain></label>
<label>Masked <input id=masked></label>
<p id=out></p><pre id=events></pre>
<script>
window.__ev=[];
function rec(s){window.__ev.push(s);document.getElementById('events').textContent=window.__ev.join("\\n");}
['pointerdown','pointerup','mousedown','mouseup','click'].forEach(function(t){document.getElementById('probe').addEventListener(t,function(e){rec(t+' trusted='+e.isTrusted);});});
document.getElementById('payNested').addEventListener('click',function(e){rec('nested trusted='+e.isTrusted);document.getElementById('out').textContent='nested-paid';});
document.querySelectorAll('.card').forEach(function(c){c.addEventListener('click',function(){document.getElementById('out').textContent='selected:'+c.id;});});
document.getElementById('coveredBtn').addEventListener('click',function(){document.getElementById('out').textContent='covered-paid';});
// Keydown-built controlled input: the DOM value is always reverted to component
// state on input, and only real keydown events advance that state. A plain
// JS/insertText fill therefore leaves it empty; per-key typing sticks.
var maskedState='';
var masked=document.getElementById('masked');
masked.addEventListener('keydown',function(e){
  if(e.key==='Backspace') maskedState=maskedState.slice(0,-1);
  else if(e.key.length===1) maskedState+=e.key;
  else return;
  e.preventDefault(); masked.value=maskedState; masked.dispatchEvent(new Event('input',{bubbles:true}));
});
masked.addEventListener('input',function(){masked.value=maskedState;});
</script>`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), "alive-agent-click-e2e-"));
const token = randomBytes(32).toString("base64url"); process.env.ALIVE_AGENT_CLICK_E2E_TOKEN = token;
const config = { ...DEFAULT_BROWSER_CONFIG, engine: "chrome" as const, channel: "chromium" as const, headless: true, sharedTokenEnv: "ALIVE_AGENT_CLICK_E2E_TOKEN", actionTimeoutMs: 15000, viewport: { width: 900, height: 720 } };
const host = new SharedBrowserHost({ config, directory: root, token, port: 0 });
let connection: Awaited<ReturnType<typeof openSharedContext>> | undefined;
let agent: ConversationAgentBrowser | undefined;
try {
	await host.start(); config.sharedUrl = host.endpoint().replace("0.0.0.0", "127.0.0.1");
	connection = await openSharedContext(config, path.join(root, "0"), new AbortController().signal);
	await connection.context.route("https://agent-click-fixture.test/**", route => route.fulfill({ contentType: "text/html", body: PAGE }));
	await connection.context.newPage();
	agent = new ConversationAgentBrowser(connection.context, () => {}, config.actionTimeoutMs);
	await agent.run(["open", "https://agent-click-fixture.test/"]);
	const page = connection.context.pages()[0];
	const outText = () => page.locator("#out").innerText();
	const resetOut = () => page.evaluate(() => { document.getElementById("out").textContent = ""; });
	const setScrolls = (v: number, h: number) => page.evaluate(([vv, hh]: number[]) => {
		document.getElementById("vscroll").scrollTop = vv; document.getElementById("carousel").scrollLeft = hh;
	}, [v, h]);

	// (c) The daemon's click is a real trusted mouse sequence — keep it that
	// way through the precheck (pointerdown/up + mousedown/up + click, all trusted).
	await agent.run(["click", "#probe"]);
	const events = (await page.evaluate(() => document.getElementById("events").textContent)).split("\n").filter(Boolean);
	for (const kind of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
		assert.ok(events.some(entry => entry === `${kind} trusted=true`), `probe must record a trusted ${kind}, got: ${events.join(", ")}`);
	}

	// (a) Button below the fold of a NESTED vertical scroll container: the
	// click itself must scroll it into view and actually fire (issue #295).
	await resetOut(); await setScrolls(0, 0);
	await agent.run(["click", "#payNested"]);
	assert.equal(await outText(), "nested-paid", "click must scroll the nested container and land on the button");
	assert.ok(await page.evaluate(() => document.getElementById("vscroll").scrollTop) > 0, "nested container must have scrolled");

	// Same button via an @ref taken from a snapshot (the BILLmgr final-step path).
	await resetOut(); await setScrolls(0, 0);
	const snap = await agent.run(["snapshot", "-i", "-u"]);
	const refs = snap.refs as Record<string, { role: string; name: string }>;
	const payRef = Object.entries(refs).find(([, value]) => value.name === "Оплатить nested")?.[0];
	assert.ok(payRef, "snapshot must expose the nested pay button ref");
	await agent.run(["click", `@${payRef}`]);
	assert.equal(await outText(), "nested-paid", "click @ref must scroll the nested container and land on the button");

	// Same button via a Playwright text selector (translated to xpath for the daemon).
	await resetOut(); await setScrolls(0, 0);
	await agent.run(["click", "text=Оплатить nested"]);
	assert.equal(await outText(), "nested-paid", "click text= must scroll the nested container and land on the button");

	// (b) Horizontally clipped card in an overflow-x carousel: the click must
	// bring the card into view and select THAT card — never a neighbour and
	// never a silent no-op reported as success.
	await resetOut(); await setScrolls(0, 0);
	await agent.run(["click", "#cardTarget"]);
	assert.equal(await outText(), "selected:cardTarget", "click must select the clipped target card, not a neighbour");
	assert.ok(await page.evaluate(() => document.getElementById("carousel").scrollLeft) > 0, "carousel must have scrolled");

	// Honest failure: a button fully covered by another element can never be
	// hit at its centre; the click must refuse instead of returning success.
	await resetOut();
	await assert.rejects(agent.run(["click", "#coveredBtn"]), /not performed.*cannot be reached/i);
	assert.equal(await outText(), "", "no click may land when the target is covered");

	// Fill regression + framework-style controlled input: a fill the control
	// reverts must be retried with real keystrokes rather than silently lost.
	await agent.run(["fill", "#plain", "hello"]);
	assert.equal(await page.inputValue("#plain"), "hello", "plain fill must keep working");
	await agent.run(["fill", "#masked", "789"]);
	assert.equal(await page.inputValue("#masked"), "789", "fill reverted by a controlled input must fall back to per-key typing");

	console.log("agent-browser click e2e (issue #295): trusted mouse sequence, nested-scroll @ref/text/CSS clicks, clipped carousel card, honest refusal on a covered target, and controlled-input fill fallback passed");
} finally {
	await agent?.close();
	await connection?.close().catch(() => {});
	await host.close(); delete process.env.ALIVE_AGENT_CLICK_E2E_TOKEN; fs.rmSync(root, { recursive: true, force: true });
}
