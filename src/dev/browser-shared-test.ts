import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import { randomBytes } from "node:crypto";
import { DEFAULT_BROWSER_CONFIG } from "../modules/browser/config.js";
import { sharedMetadata, sharedOrigin, sharedToken } from "../modules/browser/shared-client.js";
import { SharedProtocol } from "../modules/browser/shared-protocol.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "alive-shared-policy-"));
const file = path.join(root, "token"), token = randomBytes(32).toString("base64url");
const config = { ...DEFAULT_BROWSER_CONFIG, sharedTokenFileEnv: "ALIVE_SHARED_POLICY_FILE", sharedTokenEnv: "ALIVE_SHARED_POLICY_TOKEN", actionTimeoutMs: 1000 };
process.env.ALIVE_SHARED_POLICY_FILE = file;
fs.writeFileSync(file, token + "\n", { mode: 0o600 });
let requests = 0;
let mode = "redirect";
let payload: unknown = null;
const server = http.createServer((request, response) => {
	requests++; assert.equal(request.headers.authorization, `Bearer ${token}`);
	if (mode === "redirect") { response.writeHead(302, { location: "http://127.0.0.1:1/credential-must-not-be-forwarded" }); response.end(); }
	else if (mode === "401") { response.writeHead(401, { "content-type": "application/json" }); response.end(JSON.stringify({ error: "Unauthorized" })); }
	else if (mode === "503") { response.writeHead(503, { "content-type": "application/json" }); response.end(JSON.stringify({ ready: false })); }
	else if (mode === "500") { response.writeHead(500, { "content-type": "application/json" }); response.end(JSON.stringify({ error: "boom" })); }
	else if (mode === "malformed") { response.writeHead(200, { "content-type": "application/json" }); response.end("not json{"); }
	else if (mode === "json") { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(payload)); }
	else if (mode === "hang") { /* never respond: client actionTimeoutMs must fire */ }
	else { response.writeHead(500); response.end(); }
});
try {
	assert.equal(sharedOrigin("http://127.0.0.1:4330"), "http://127.0.0.1:4330");
	for (const value of ["http://operator:secret@host", "http://host/connect", "http://host?token=secret", "http://host/#secret", "file:///tmp/host"]) assert.throws(() => sharedOrigin(value));
	assert.equal(sharedToken(config), token);
	fs.chmodSync(file, 0o644); assert.throws(() => sharedToken(config), /private/); fs.chmodSync(file, 0o600);
	const guard = new SharedProtocol();
	guard.server({ method: "__create__", params: { guid: "browser-owned", type: "Browser" } });
	guard.server({ method: "__create__", params: { guid: "context-owned", type: "BrowserContext" } });
	guard.server({ method: "__create__", params: { guid: "cdp-owned", type: "CDPSession" } });
	guard.server({ method: "__create__", params: { guid: "frame-owned", type: "Frame" } });
	assert.throws(() => guard.client({ id: 20, guid: "frame-owned", method: "goto", params: { url: "file:///etc/passwd" } }), /HTTP/);
	assert.throws(() => guard.client({ id: 1, guid: "page-owned-by-another-client", method: "screenshot" }), /unavailable/);
	assert.throws(() => guard.client({ id: 2, guid: "browser-owned", method: "newBrowserCDPSession" }), /Browser-wide/);
	assert.throws(() => guard.client({ id: 3, guid: "browser-owned", method: "newContext", params: { acceptDownloads: "accept" } }), /downloads/);
	guard.client({ id: 4, guid: "browser-owned", method: "newContext", params: { acceptDownloads: "deny" } });
	assert.throws(() => guard.client({ id: 5, guid: "browser-owned", method: "newContext", params: { acceptDownloads: "deny" } }), /one isolated/);
	for (const method of ["Target.getTargets", "Target.attachToTarget", "Browser.close", "Storage.getCookies", "Network.getAllCookies", "Network.clearBrowserCookies", "DOM.setFileInputFiles", "Security.setIgnoreCertificateErrors"]) assert.throws(() => guard.client({ id: 6, guid: "cdp-owned", method: "send", params: { method } }), /CDP command/);
	guard.client({ id: 7, guid: "cdp-owned", method: "send", params: { method: "Page.startScreencast", params: { format: "jpeg" } } });
	guard.client({ id: 21, guid: "cdp-owned", method: "send", params: { method: "Runtime.evaluate", params: { expression: "document.title" } } });
	assert.throws(() => guard.client({ id: 22, guid: "cdp-owned", method: "send", params: { method: "Page.navigate", params: { url: "file:///etc/passwd" } } }), /HTTP/);
	assert.throws(() => guard.client({ id: 8, guid: "cdp-owned", method: "send", params: { method: "Browser.getWindowForTarget", params: { targetId: "foreign" } } }), /current page/);
	assert.throws(() => guard.client({ id: 9, guid: "cdp-owned", method: "send", params: { method: "Browser.setContentsSize", params: { windowId: 33, width: 500, height: 800 } } }), /does not belong/);
	guard.client({ id: 10, guid: "cdp-owned", method: "send", params: { method: "Browser.getWindowForTarget" } });
	guard.server({ id: 10, result: { value: { windowId: 33 } } });
	guard.client({ id: 11, guid: "cdp-owned", method: "send", params: { method: "Browser.setContentsSize", params: { windowId: 33, width: 500, height: 800 } } });
	assert.throws(() => guard.client({ id: 12, guid: "context-owned", method: "createTempFiles" }), /server-file/);
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	config.sharedUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	await assert.rejects(sharedMetadata(config), error => error instanceof Error && !error.message.includes(token));
	assert.equal(requests, 1, "The credential must never follow a redirect to another origin");
	// sharedMetadata failure classes (issue #291): distinct messages, token never leaked.
	const expectMetadataError = async (cfg: typeof config, pattern: RegExp) => {
		await assert.rejects(sharedMetadata(cfg), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, pattern);
			assert.ok(!error.message.includes(token), "token must not appear in error messages");
			assert.ok(error.message.includes("; no local browser was started"), `expected tail in: ${error.message}`);
			return true;
		});
	};
	const valid = { protocol: 1, engine: "chrome", browserVersion: "test-1" };
	mode = "json"; payload = valid;
	assert.deepEqual(await sharedMetadata(config), valid);
	mode = "401"; await expectMetadataError(config, /unauthorized|401/i);
	await assert.rejects(sharedMetadata(config), /check the shared browser token/);
	mode = "503"; await expectMetadataError(config, /not ready|503/);
	mode = "500"; await expectMetadataError(config, /refused with HTTP 500/);
	mode = "malformed"; await expectMetadataError(config, /malformed status response/);
	mode = "json"; payload = [1, 2, 3]; await expectMetadataError(config, /malformed status response/);
	payload = { protocol: 1, engine: "chrome" }; await expectMetadataError(config, /malformed status response/);
	payload = { ...valid, protocol: 2 }; await expectMetadataError(config, /protocol mismatch: expected 1 got 2/);
	payload = { ...valid, engine: "fortress" }; await expectMetadataError(config, /engine mismatch: expected chrome got fortress/);
	payload = { ...valid, engine: "firefox" }; await expectMetadataError(config, /engine mismatch: expected chrome got firefox/);
	payload = { ...valid, engine: "fortress", fortressImage: "other-image" };
	await expectMetadataError({ ...config, engine: "fortress" }, /fortress image mismatch/);
	const signingConfig = { ...config, signing: { enabled: true, agentUrl: "https://identity.test", keyFileEnv: "ALIVE_SHARED_POLICY_KEY", origins: ["https://api.test"] } };
	payload = valid; await expectMetadataError(signingConfig, /signing policy mismatch: host reports no signing identity/);
	payload = { ...valid, signing: { agentUrl: "https://other.test", keyId: "k", origins: ["https://api.test"] } };
	await expectMetadataError(signingConfig, /signing agentUrl mismatch: expected https:\/\/identity\.test got https:\/\/other\.test/);
	payload = { ...valid, signing: { agentUrl: "https://identity.test", keyId: "k", origins: ["https://other.test", "https://extra.test"] } };
	await assert.rejects(sharedMetadata(signingConfig), (error: unknown) => {
		assert.ok(error instanceof Error); assert.match(error.message, /signing origins mismatch/);
		assert.match(error.message, /missing \[https:\/\/api\.test\]/); assert.match(error.message, /extra \[https:\/\/other\.test, https:\/\/extra\.test\]/);
		assert.ok(!error.message.includes(token)); return true;
	});
	payload = { ...valid, signing: { agentUrl: "https://identity.test", keyId: "k", origins: "https://api.test" } };
	await expectMetadataError(signingConfig, /signing origins mismatch/);
	// Trailing-slash equivalence: client config with "/" vs server normalized origins without.
	const slashConfig = { ...config, signing: { enabled: true, agentUrl: "https://identity.test/", keyFileEnv: "ALIVE_SHARED_POLICY_KEY", origins: ["https://api.test/"] } };
	payload = { ...valid, signing: { agentUrl: "https://identity.test", keyId: "k", origins: ["https://api.test"] } };
	assert.deepEqual(await sharedMetadata(slashConfig), payload);
	// Duplicate origins in server list vs deduped config resolve.
	payload = { ...valid, signing: { agentUrl: "https://identity.test", keyId: "k", origins: ["https://api.test", "https://api.test/", "https://api.test"] } };
	assert.deepEqual(await sharedMetadata(signingConfig), payload);
	// Caller abort is rethrown unwrapped; invalid origin propagates before any request.
	const controller = new AbortController(); controller.abort();
	await assert.rejects(sharedMetadata(config, controller.signal), (error: unknown) => {
		assert.ok(error instanceof Error); assert.equal(error.name, "AbortError");
		assert.ok(!error.message.includes(token)); assert.ok(!error.message.includes("no local browser was started")); return true;
	});
	const beforeInvalid = requests;
	await assert.rejects(sharedMetadata({ ...config, sharedUrl: "http://user:pass@127.0.0.1" }), /without credentials/);
	assert.equal(requests, beforeInvalid, "invalid origin must fail before any request");
	// Connection refused: point at a closed ephemeral port.
	const closed = http.createServer();
	await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve));
	const closedPort = (closed.address() as { port: number }).port;
	await new Promise<void>(resolve => closed.close(() => resolve()));
	await assert.rejects(sharedMetadata({ ...config, sharedUrl: `http://127.0.0.1:${closedPort}` }), (error: unknown) => {
		assert.ok(error instanceof Error); assert.match(error.message, /unreachable/); assert.match(error.message, /ECONNREFUSED/);
		assert.ok(!error.message.includes(token)); assert.ok(error.message.includes("; no local browser was started")); return true;
	});
	mode = "hang"; await expectMetadataError(config, /timed out after 1000 ms/);
	console.log("shared-browser policy: private credentials, strict origins, redirect refusal, object/context/window scoping and global-CDP/filesystem denial passed");
	console.log("sharedMetadata failure classes: unauthorized/not-ready/malformed/protocol/engine/fortress/signing/unreachable/trailing-slash-equivalence passed");
} finally {
	server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
	delete process.env.ALIVE_SHARED_POLICY_FILE; fs.rmSync(root, { recursive: true, force: true });
}
