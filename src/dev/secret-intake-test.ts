import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { ModuleContext, ModuleEventInput } from "../events/api.js";
import { SecretIntake } from "../modules/telegram/secret-intake.js";
import { TelegramVault, userSecretEnv } from "../modules/telegram/vault.js";
import { loadConfig } from "../config.js";
import { loadModules } from "../events/loader.js";
import { Logger } from "../log.js";

export async function testSecretIntake() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "alive-intake-"));
	const socket = createServer();
	await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
	const address = socket.address();
	assert(address && typeof address === "object");
	await new Promise<void>(resolve => socket.close(() => resolve()));
	const settings = {
		port: address.port, origin: "https://secrets.example.org", operatorId: "123",
		keyFile: path.join(root, "master"), moduleEnv: ["TEST_CUSTOM_SETTING", "TELEGRAM_API_HASH"],
	};
	const token = randomBytes(24).toString("hex");
	const value = randomBytes(16).toString("hex");
	const events: ModuleEventInput[] = [];
	let now = Date.now(), key = "";
	let intake: SecretIntake | undefined;
	try {
		fs.writeFileSync(settings.keyFile, randomBytes(32), { mode: 0o600 });
		const loaded = loadConfig({ cwd: root, migrateSecrets: false });
		loaded.config.modules.telegram.secretIntake = settings;
		const vault = new TelegramVault(settings, loaded.paths.stateDir);
		intake = new SecretIntake(settings, token, {
			sendMessage: async params => {
				const markup = params.reply_markup as { inline_keyboard: { web_app: { url: string } }[][] };
				const url = new URL(markup.inline_keyboard[0][0].web_app.url);
				assert.equal(url.origin, settings.origin);
				assert.equal(params.chat_id, settings.operatorId);
				key = new URLSearchParams(url.hash.slice(1)).get("aliveKey")!;
				return {} as never;
			},
		}, {
			paths: loaded.paths, currentThreads: () => ["telegram:123"], registerTools() {},
			event: (event: ModuleEventInput) => events.push(event),
		} as unknown as ModuleContext, () => now);
		await intake.start();
		const sign = (id: number, time = now) => {
			const auth_date = String(Math.floor(time / 1000)), user = JSON.stringify({ id });
			const secret = createHmac("sha256", "WebAppData").update(token).digest();
			const hash = createHmac("sha256", secret).update(`auth_date=${auth_date}\nuser=${user}`).digest("hex");
			return new URLSearchParams({ user, auth_date, hash }).toString();
		};
		const url = `http://127.0.0.1:${settings.port}/secret`;
		const post = (initData: string, input?: string, origin = settings.origin) => fetch(url, {
			method: "POST", headers: { origin, "content-type": "application/json" },
			body: JSON.stringify({ key, initData, value: input }),
		});
		assert.equal(await intake.request("TEST_CUSTOM_SETTING", "telegram:-99"), "denied");
		assert.equal(await intake.request("../TOKEN", "telegram:123"), "denied");
		assert.equal(await intake.request("TEST_CUSTOM_SETTING", "telegram:123"), "pending");
		assert.equal((await post(sign(456), value)).status, 403);
		assert.equal((await post(sign(123) + "&user=1", value)).status, 403);
		assert.equal((await post(sign(123, now - 700_000), value)).status, 403);
		assert.equal((await post(sign(123), value, "https://example.net")).status, 403);
		assert.equal((await post(sign(123))).status, 200);
		const results = await Promise.all([post(sign(123), value), post(sign(123), value)]);
		assert.deepEqual(results.map(r => r.status).sort(), [200, 403]);
		assert.equal(events.length, 1);
		assert(!JSON.stringify(events).includes(value) && !JSON.stringify(events).includes(key));
		assert(!fs.readFileSync(path.join(loaded.paths.stateDir, "telegram-vault", "TEST_CUSTOM_SETTING")).includes(value));
		assert.equal(vault.read("TEST_CUSTOM_SETTING"), value);
		assert.equal(process.env.TEST_CUSTOM_SETTING, undefined);
		fs.writeFileSync(path.join(root, "test.mjs"), `export default ({options})=>({
			name:"custom",start:async()=>{},stop:async()=>{},status:()=>({ready:!!options.apiKey})
		})`);
		loaded.config.modules.external = [{ name: "custom", path: "test.mjs", enabled: true, options: { apiKeyEnv: "TEST_CUSTOM_SETTING" } }];
		const modules = await loadModules(loaded, new Logger({ console: false }));
		assert.equal(modules.modules.find(m => m.name === "custom")?.status?.().ready, true);
		assert(!JSON.stringify(loaded.config).includes(value));
		vault.store("TELEGRAM_API_HASH", value);
		assert.equal(userSecretEnv(loaded, {}).TELEGRAM_API_HASH, value);
		vault.remove("TEST_CUSTOM_SETTING");
		assert.equal(vault.read("TEST_CUSTOM_SETTING"), undefined);
		assert.equal(await intake.request("OTHER_SETTING", "telegram:123"), "pending");
		now += 601_000;
		assert.equal((await post(sign(123), value)).status, 403);
		assert.equal(await intake.request("OTHER_SETTING", "telegram:123"), "pending");
		assert.equal((await post(sign(123), value)).status, 200);
		assert(vault.list().includes("OTHER_SETTING"));
		assert.equal(vault.read("OTHER_SETTING"), undefined);
		console.log("  ok    Mini App authentication, one-shot storage, TTL, module binding, isolation and deletion");
	} finally {
		intake?.stop();
		fs.rmSync(root, { force: true, recursive: true });
	}
}
