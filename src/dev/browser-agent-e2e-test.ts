import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { DEFAULT_BROWSER_CONFIG } from "../modules/browser/config.js";
import { SharedBrowserHost } from "../modules/browser/shared-server.js";
import { openSharedContext } from "../modules/browser/shared-client.js";
import { ConversationAgentBrowser, snapshotRefMap, translatePlaywrightTextSelector } from "../modules/browser/agent-browser.js";
import { AgentCdpBridge } from "../modules/browser/agent-cdp.js";

// Minimal browser-global type for page.evaluate callbacks (Node-only tsconfig).
declare const document: { querySelector(selector: string): { textContent: string } | null };

// Pure selector/ref translation units (the live behaviour is exercised below).
assert.equal(translatePlaywrightTextSelector(`button:has-text("Пополнить")`), "xpath=//button[contains(normalize-space(.),'Пополнить')]");
assert.equal(translatePlaywrightTextSelector("button:text-is('Пополнить')"), "xpath=//button[normalize-space(.)='Пополнить']");
assert.equal(translatePlaywrightTextSelector("text=Пополнить"), "xpath=//*[contains(normalize-space(.),'Пополнить') and not(.//*[contains(normalize-space(.),'Пополнить')])]");
assert.equal(translatePlaywrightTextSelector(`button:has-text("it's")`), `xpath=//button[contains(normalize-space(.),"it's")]`);
for (const unchanged of ["#pay span", "@e12", "xpath=//button", "button.primary"]) assert.equal(translatePlaywrightTextSelector(unchanged), unchanged);
assert.deepEqual(snapshotRefMap({ refs: { e1: { role: "button", name: "Пополнить" }, e2: { role: "textbox", name: "Name" } } }), new Map([["e1", { role: "button", name: "Пополнить" }], ["e2", { role: "textbox", name: "Name" }]]));
assert.deepEqual(snapshotRefMap({ snapshot: '- button "Пополнить" [ref=e1]' }), new Map([["e1", { role: "button", name: "Пополнить" }]]));

const root = fs.mkdtempSync(path.join(os.tmpdir(), "alive-agent-browser-e2e-"));
const token = randomBytes(32).toString("base64url"); process.env.ALIVE_AGENT_E2E_TOKEN = token;
const config = { ...DEFAULT_BROWSER_CONFIG, engine: process.env.ALIVE_BROWSER_TEST_FORTRESS === "1" ? "fortress" as const : "chrome" as const, channel: "chromium" as const, headless: true, sharedTokenEnv: "ALIVE_AGENT_E2E_TOKEN", actionTimeoutMs: 15000, viewport: { width: 900, height: 720 } };
const dockerClient = process.env.ALIVE_BROWSER_TEST_DOCKER_CLIENT === "1";
const host = new SharedBrowserHost({ config, directory: root, token, port: 0, ...(dockerClient ? { host: "0.0.0.0" } : {}) });
const opened: Awaited<ReturnType<typeof openSharedContext>>[] = [];
const agents: ConversationAgentBrowser[] = [];
let facade: AgentCdpBridge | undefined;
try {
	await host.start(); config.sharedUrl = host.endpoint().replace("0.0.0.0", "127.0.0.1");
	if (config.engine === "fortress") assert.ok(host.status().fortressCanvas, "OSS diagnostics must be reported without blocking the host");
	for (let i = 0; i < 2; i++) {
		const connection = await openSharedContext(config, path.join(root, String(i)), new AbortController().signal); opened.push(connection);
		await connection.context.route("https://agent-fixture.test/**", route => route.fulfill({ contentType: "text/html", body: `<meta charset=utf-8><title>Owner ${i}</title><label>Name<input id=name></label><button onclick="document.querySelector('#out').textContent=document.querySelector('input').value">Apply</button><button id=pay onclick="document.querySelector('#out').textContent='paid'"><span>Пополнить</span></button><button id=other onclick="document.querySelector('#out').textContent='other'">Другая кнопка</button><p id=out></p>` }));
		await connection.context.newPage();
		agents.push(new ConversationAgentBrowser(connection.context, () => {}, config.actionTimeoutMs));
	}
	await Promise.all(agents.map(agent => agent.run(["open", "https://agent-fixture.test/"])));
	const snapshot = await agents[0].run(["snapshot", "-i"]);
	assert.match(String(snapshot.snapshot), /textbox|Name/i);
	const ref = String(snapshot.snapshot).match(/(?:textbox|input)[^\n]*\[ref=(e\d+)\]/i)?.[1];
	assert.ok(ref, "Real agent-browser snapshots must provide native @eN refs");
	await agents[0].run(["fill", `@${ref}`, "Alice"]);
	await agents[0].run(["press", "Tab"]);
	await agents[0].run(["scroll", "down", "100"]);
	await agents[0].run(["click", "button"]);
	assert.equal((await agents[0].run(["get", "text", "#out"])).text, "Alice");
	assert.equal(await opened[1].context.pages()[0].inputValue("input"), "", "Another agent must retain its own page and input");
	assert.ok((await agents[0].screenshot()).length > 100);
	await agents[0].run(["wait", "#out"], undefined, 1000);
	await assert.rejects(agents[0].run(["wait", "#missing"], undefined, 100), /timeout|timed out/i);

	// Issue #293: Playwright-style text selectors must work through the daemon
	// (its native text= engine does not resolve, verified live), including
	// Cyrillic text inside a nested span.
	const ownerPage = opened[0].context.pages()[0];
	const outText = () => ownerPage.locator("#out").innerText();
	const resetOut = () => ownerPage.evaluate(() => { document.querySelector("#out")!.textContent = ""; });
	for (const selector of ["text=Пополнить", `text="Пополнить"`, `text='Пополнить'`, `button:has-text("Пополнить")`, `button:has-text('Пополнить')`, `:has-text("Пополнить")`]) {
		await resetOut();
		await agents[0].run(["click", selector]);
		assert.equal(await outText(), "paid", `text selector must click the Пополнить button: ${selector}`);
	}
	await agents[0].run(["wait", "text=Пополнить"], undefined, 1000);
	await assert.rejects(agents[0].run(["wait", "text=НетТакогоТекста"], undefined, 1000), /timed out/i);

	// Issue #293: refs must survive a daemon restart. run(["close"]) kills the
	// daemon only (the ConversationAgentBrowser, bridge and page stay alive);
	// the next run spawns a fresh daemon whose in-memory refs are empty.
	const refsNamed = (data: Record<string, unknown>, name: string) =>
		Object.entries(data.refs as Record<string, { role: string; name: string }>).find(([, value]) => value.name === name)?.[0];
	let snap = await agents[0].run(["snapshot", "-i", "-u"]);
	const payRef = refsNamed(snap, "Пополнить"), nameRef = refsNamed(snap, "Name");
	assert.ok(payRef && nameRef, "snapshot --json must expose refs with role/name for recovery checks");
	await resetOut();
	await agents[0].run(["close"]);
	await agents[0].run(["click", `@${payRef}`]);
	assert.equal(await outText(), "paid", "click @ref after daemon restart must be recovered and land on the same button");
	snap = await agents[0].run(["snapshot", "-i", "-u"]);
	await agents[0].run(["close"]);
	await agents[0].run(["fill", `@${nameRef}`, "Bob"]);
	assert.equal(await ownerPage.inputValue("input"), "Bob", "fill @ref after daemon restart must be recovered");

	// Issue #293: never click a different element. If after the restart the
	// same ref denotes another element (role/name changed), recovery must
	// refuse and tell the caller to take a fresh snapshot.
	snap = await agents[0].run(["snapshot", "-i", "-u"]);
	const payRefAgain = refsNamed(snap, "Пополнить");
	assert.ok(payRefAgain);
	await ownerPage.evaluate(() => { document.querySelector("#pay span")!.textContent = "Оплатить"; document.querySelector("#out")!.textContent = ""; });
	await agents[0].run(["close"]);
	await assert.rejects(agents[0].run(["click", `@${payRefAgain}`]), /no longer refers to button "Пополнить".*button "Оплатить".*not performed.*fresh snapshot/i);
	assert.equal(await outText(), "", "No click must land when the ref now denotes a different element");
	await ownerPage.evaluate(() => { document.querySelector("#pay span")!.textContent = "Пополнить"; });
	await agents[0].close();
	assert.equal((await agents[1].run(["get", "title"])).title, "Owner 1", "Closing one daemon must not stop another agent or the host");
	assert.equal(host.status().contexts, 2);
	await assert.rejects(agents[1].run(["wait", "#never-appears"], AbortSignal.timeout(100)), error => error instanceof Error && error.name === "TimeoutError");
	assert.equal(agents[1].isClosed, true, "Cancellation must revoke the daemon's page connection, not only kill the CLI");
	agents[1] = new ConversationAgentBrowser(opened[1].context, () => {}, config.actionTimeoutMs);
	assert.equal((await agents[1].run(["get", "title"])).title, "Owner 1", "A replacement daemon can reuse the preserved private context");

	if (dockerClient) {
		const result = await promisify(execFile)("docker", ["run", "--rm", "--add-host=host.docker.internal:host-gateway",
			"--mount", `type=bind,source=${process.cwd()},target=/work,readonly`, "--workdir", "/work",
			"-e", "ALIVE_AGENT_E2E_TOKEN", "-e", `ALIVE_AGENT_E2E_ENGINE=${config.engine}`,
			"-e", `ALIVE_AGENT_E2E_URL=http://host.docker.internal:${new URL(config.sharedUrl).port}`,
			"node:22-bookworm-slim", "node", "--import", "tsx", "src/dev/browser-agent-docker-client.ts"],
			{ timeout: 90000, maxBuffer: 1024 * 1024, env: process.env });
		assert.match(result.stdout, /no local browser process/); console.log(result.stdout.trim());
		const deadline = Date.now() + 5000;
		while (host.status().contexts !== 2 && Date.now() < deadline) await delay(50);
		assert.equal(host.status().contexts, 2, "The Docker client's context must be removed without affecting the other two");
	}

	// Exercise the facade independently of the CLI: synthetic IDs cannot be
	// exchanged between clients and even authenticated SDK clients cannot use
	// engine-wide CDP/filesystem operations.
	facade = new AgentCdpBridge(opened[0].context, () => {});
	const endpoint = await facade.start(), socket = new WebSocket(endpoint);
	await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
	let id = 0;
	const rpc = (method: string, params = {}, sessionId?: string) => new Promise<any>(resolve => { socket.once("message", raw => resolve(JSON.parse(raw.toString()))); socket.send(JSON.stringify({ id: ++id, method, params, ...(sessionId ? { sessionId } : {}) })); });
	const targets = await rpc("Target.getTargets"); assert.equal(targets.result.targetInfos.length, 1);
	assert.ok((await rpc("Target.attachToTarget", { targetId: "another-conversation", flatten: true })).error);
	assert.ok((await rpc("Browser.close")).error);
	const attached = await rpc("Target.attachToTarget", { targetId: targets.result.targetInfos[0].targetId, flatten: true });
	for (const method of ["Network.getAllCookies", "Network.clearBrowserCookies", "Storage.getCookies", "DOM.setFileInputFiles", "Target.createBrowserContext"]) assert.ok((await rpc(method, {}, attached.result.sessionId)).error, method);
	assert.ok((await rpc("Page.navigate", { url: "file:///etc/passwd" }, attached.result.sessionId)).error);
	socket.terminate();
	console.log(`agent-browser on ${config.engine}: real native CLI, @refs, navigation/read/fill/click/wait/screenshot, text selectors, daemon-restart ref recovery (incl. refusing a changed ref), isolated contexts/daemons, host survival and scoped CDP boundaries passed`);
} finally {
	await facade?.close(); for (const agent of agents) await agent.close();
	for (const connection of opened) await connection.close().catch(() => {});
	await host.close(); delete process.env.ALIVE_AGENT_E2E_TOKEN; fs.rmSync(root, { recursive: true, force: true });
}
