import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ModuleContext } from "../../events/api.js";
import { verifyTelegramOperator } from "../browser/telegram-auth.js";
import type { TelegramApi } from "./client.js";
import { TelegramVault, validName, type SecretIntakeConfig } from "./vault.js";

function page(nonce: string) {
	return `<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Alive · Передача секрета</title>
<style nonce="${nonce}">body{font:17px system-ui;color-scheme:light dark;background:Canvas;color:CanvasText;max-width:28rem;margin:10vh auto;padding:1.5rem}input,button{box-sizing:border-box;width:100%;padding:1rem;font:inherit;border:1px solid #888;border-radius:12px;margin:.6rem 0}button{background:#1764c5;color:white;border:0}small{opacity:.75}</style>
<h2>Alive · Передача секрета</h2><p id="status">Проверяем запрос…</p>
<form hidden autocomplete="off"><label for="secret"></label><input id="secret" type="password" required autocomplete="new-password" maxlength="8192" spellcheck="false">
<small>Значение заменит ранее сохранённое в хранилище профиля. Не вводите код входа или пароль Telegram.</small>
<button>Сохранить</button></form>
<script nonce="${nonce}">
const params=new URLSearchParams(location.hash.slice(1)), key=params.get('aliveKey'), initData=params.get('tgWebAppData');
history.replaceState(null,'',location.pathname);
const form=document.querySelector('form'), field=document.querySelector('input'), statusLine=document.querySelector('#status');
async function post(value){
 const res=await fetch(location.pathname,{method:'POST',credentials:'omit',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify({key,initData,value})});
 if(!res.ok) throw Error();return res.json();
}
let multiline;
field.onpaste=e=>{const text=e.clipboardData.getData('text');if(/[\\r\\n]/.test(text)){e.preventDefault();multiline=text;field.value='••••••••';statusLine.textContent='Вставлено многострочное значение.'}};
field.oninput=()=>{multiline=undefined};
function fail(){form.hidden=true;field.value='';multiline=undefined;statusLine.textContent='Не удалось подтвердить или сохранить. Запросите новую кнопку у бота.'}
form.onsubmit=async e=>{e.preventDefault();form.hidden=true;const pending=post(multiline??field.value);field.value='';multiline=undefined;
 try{await pending;statusLine.textContent='Сохранено. Можно закрыть окно.'}catch{fail()}};
post().then(({label})=>{document.querySelector('label').textContent=label;statusLine.textContent='Получатель подтверждён Telegram.';form.hidden=false}).catch(fail);
</script></html>`;
}

export class SecretIntake {
	#pending = new Map<string, { name: string; expires: number; label: string }>();
	#server: ReturnType<typeof createServer> | ReturnType<typeof createTlsServer>;
	#token: string;
	#vault: TelegramVault;
	constructor(private settings: SecretIntakeConfig, token: string, private api: Pick<TelegramApi, "sendMessage">,
		private ctx: ModuleContext, private now = Date.now) {
		this.#token = token;
		this.#vault = new TelegramVault(settings, ctx.paths.stateDir);
		const handler = (req: IncomingMessage, res: ServerResponse) => {
			void this.#handle(req, res).catch(() => { res.statusCode = 403; res.end(); });
		};
		this.#server = settings.tlsDir ? createTlsServer({
			requestTimeout: 15_000, minVersion: "TLSv1.2",
			key: readFileSync(join(settings.tlsDir, "secret.key")),
			cert: readFileSync(join(settings.tlsDir, "secret.crt")),
		}, handler) : createServer({ requestTimeout: 15_000 }, handler);
	}

	async start() {
		await new Promise<void>((resolve, reject) => {
			this.#server.once("error", reject);
			this.#server.listen(this.settings.port, "127.0.0.1", () => {
				this.#server.off("error", reject);
				resolve();
			});
		});
		this.ctx.registerTools([defineTool({
			name: "secret_request", label: "Запросить секрет",
			description: `Request a named setting via a secure Mini App in the owner's active Telegram DM. Allowed: ${this.settings.allow?.join(", ") ?? "any UPPER_CASE name"}. Module bindings: ${this.settings.moduleEnv.join(", ")}. Other names are vault-only. Never ask for values in messages. Wait for stored event.`,
			parameters: Type.Object({
				name: Type.String({ pattern: "^[A-Z][A-Z0-9_]{0,95}$" }),
				prompt: Type.Optional(Type.String({ maxLength: 180, description: "What this setting is for. No values." })),
				thread: Type.String(),
			}),
			execute: async (_id, { name, thread, prompt }) => {
				const status = await this.request(name, thread, prompt);
				return { content: [{ type: "text" as const, text: JSON.stringify({ status, name }) }], details: {} };
			},
		})]);
	}

	stop() {
		this.#pending.clear();
		this.#server.close();
		this.#server.closeAllConnections();
	}

	async request(name: string, thread: string, prompt?: string) {
		const { operatorId, allow, origin } = this.settings;
		if (!validName(name) || (allow && !allow.includes(name)) || thread !== `telegram:${operatorId}` ||
			!this.ctx.currentThreads?.().includes(thread)) return "denied";
		for (const [key, request] of this.#pending) {
			if (request.expires <= this.now()) this.#pending.delete(key);
			else if (request.name === name) return "pending";
		}
		if (this.#pending.size >= 5) return "busy";
		const key = randomBytes(32).toString("base64url");
		const label = `${name} · ${this.settings.moduleEnv.includes(name) ? "Для модулей профиля" : "Только в хранилище"}`;
		this.#pending.set(key, { name, label, expires: this.now() + 600_000 });
		try {
			await this.api.sendMessage({
				chat_id: operatorId, text: `${label}\n${prompt ? `Запрос агента: ${prompt.slice(0, 180)}\n` : ""}Кнопка действует 10 минут. Не отправляйте значение сообщением.`,
				disable_web_page_preview: true,
				protect_content: true,
				reply_markup: { inline_keyboard: [[{ text: "Передать секрет", web_app: { url: `${origin}/secret#aliveKey=${key}` } }]] },
			});
			return "pending";
		} catch {
			this.#pending.delete(key);
			return "delivery_failed";
		}
	}

	async #handle(req: IncomingMessage, res: ServerResponse) {
		res.setHeader("Cache-Control", "no-store");
		res.setHeader("Referrer-Policy", "no-referrer");
		res.setHeader("X-Content-Type-Options", "nosniff");
		if (req.url !== "/secret") { res.statusCode = 404; res.end(); return; }
		if (req.method === "GET") {
			const nonce = randomBytes(18).toString("base64");
			res.setHeader("Content-Type", "text/html; charset=utf-8");
			res.setHeader("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors https://web.telegram.org https://*.telegram.org`);
			res.end(page(nonce));
			return;
		}
		if (req.method !== "POST" || req.headers.origin !== this.settings.origin ||
			req.headers["content-type"] !== "application/json") throw new Error();
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of req) {
			if ((size += chunk.length) > 65_536) throw new Error();
			chunks.push(chunk);
		}
		const { key, initData, value } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		const request = this.#pending.get(key);
		if (!request || request.expires <= this.now() ||
			!verifyTelegramOperator(initData, this.#token, this.settings.operatorId, this.now())) throw new Error();
		res.setHeader("Content-Type", "application/json");
		if (value === undefined) { res.end(JSON.stringify({ label: request.label })); return; }
		this.#pending.delete(key);
		if (typeof value !== "string") throw new Error();
		this.#vault.store(request.name, value);
		const receipt = { status: "stored", name: request.name };
		this.ctx.event({ text: JSON.stringify(receipt), thread: `telegram:${this.settings.operatorId}`, expectsReply: false, wake: true });
		res.end(JSON.stringify(receipt));
	}
}
