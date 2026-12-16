import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LoadedConfig } from "../../config.js";

export function validName(name: unknown): name is string {
	return typeof name === "string" && /^[A-Z][A-Z0-9_]{0,95}$/.test(name);
}

export interface SecretIntakeConfig {
	origin: string;
	port: number;
	operatorId: string;
	keyFile: string;
	tlsDir?: string;
	allow?: string[];
	moduleEnv: string[];
}

export function validateIntake(config: SecretIntakeConfig) {
	const invalid = new Error("Invalid modules.telegram.secretIntake: expected HTTPS origin, port, operatorId, absolute keyFile and allowed destinations");
	if (!config || typeof config.origin !== "string" || !config.origin.startsWith("https://") ||
		!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535 ||
		typeof config.operatorId !== "string" || !/^[1-9]\d{0,15}$/.test(config.operatorId) ||
		typeof config.keyFile !== "string" || !path.isAbsolute(config.keyFile) ||
		(config.tlsDir !== undefined && (typeof config.tlsDir !== "string" || !path.isAbsolute(config.tlsDir))) ||
		(config.allow !== undefined && (!Array.isArray(config.allow) || !config.allow.every(validName))) ||
		!Array.isArray(config.moduleEnv) || !config.moduleEnv.every(validName)) throw invalid;
	try {
		if (new URL(config.origin).origin !== config.origin) throw invalid;
	} catch { throw invalid; }
}

/** Provision a dedicated random 32-byte host key; never generate a replacement on read. */
export class TelegramVault {
	#key: Buffer;
	#dir: string;
	constructor(private config: SecretIntakeConfig, stateDir: string) {
		validateIntake(config);
		const keyFile = fs.realpathSync(config.keyFile);
		fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const state = fs.realpathSync(stateDir);
		const stat = fs.statSync(keyFile);
		if (keyFile.startsWith(state + path.sep) || !stat.isFile() || stat.nlink !== 1 ||
			(stat.mode & 0o077) || stat.size !== 32) throw new Error("Expected private 32-byte host key outside stateDir");
		this.#key = fs.readFileSync(keyFile);
		this.#dir = path.join(state, "telegram-vault");
		fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
		if (fs.realpathSync(this.#dir) !== this.#dir) throw new Error("Unexpected vault directory");
	}

	#file(name: string) {
		if (!validName(name)) throw new Error("Unknown secret destination");
		return path.join(this.#dir, name);
	}

	store(name: string, value: string) {
		if ((this.config.allow && !this.config.allow.includes(name)) || !value.trim() || value.length > 8192 ||
			value.includes("\0") || (name === "TELEGRAM_API_HASH" && !/^[a-f0-9]{32}$/i.test(value))) {
			throw new Error("Invalid secret");
		}
		const file = this.#file(name);
		const nonce = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
		cipher.setAAD(Buffer.from(file));
		const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
		const temp = `${file}.${randomBytes(12).toString("hex")}`;
		fs.writeFileSync(temp, Buffer.concat([nonce, cipher.getAuthTag(), encrypted]), { mode: 0o600, flag: "wx" });
		try { fs.renameSync(temp, file); } finally { fs.rmSync(temp, { force: true }); }
	}

	read(name: string): string | undefined {
		if (!this.config.moduleEnv.includes(name)) return undefined;
		const file = this.#file(name);
		if (!fs.existsSync(file)) return undefined;
		const data = fs.readFileSync(file);
		const cipher = createDecipheriv("aes-256-gcm", this.#key, data.subarray(0, 12));
		cipher.setAAD(Buffer.from(file));
		cipher.setAuthTag(data.subarray(12, 28));
		return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8");
	}

	list() {
		return fs.readdirSync(this.#dir).filter(validName);
	}

	remove(name: string) {
		fs.rmSync(this.#file(name), { force: true });
	}
}

/** Resolve only one explicitly granted name for a trusted host-side consumer. */
export function profileSecret({ config, paths }: LoadedConfig, name: string) {
	const settings = config.modules.telegram.secretIntake;
	if (!settings?.moduleEnv.includes(name)) return undefined;
	return new TelegramVault(settings, paths.stateDir).read(name);
}

/** Only this consumer sees the overlay. Never export to process.env or a child shell. */
export function userSecretEnv({ config, paths }: LoadedConfig, env: NodeJS.ProcessEnv) {
	const settings = config.modules.telegram;
	const name = settings.user?.apiHashEnv || "TELEGRAM_API_HASH";
	const hash = profileSecret({ config, paths }, name);
	return hash ? { ...env, [name]: hash } : env;
}
