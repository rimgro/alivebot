import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { TelegramConfig, TelegramTranscriptionConfig } from "../../config.js";
import { SecretIntake } from "./secret-intake.js";
import { TelegramVault } from "./vault.js";
import { MAX_TRANSCRIPTION_RETRIES } from "../../config.js";
import { findManagedBotRequest, managedBotRequestStatus, validateAgentId, type ManagedAgent } from "../../agents.js";
import {
	cancelAgentTelegram,
	expireManagedBotRequests,
	finalizeManagedBotRequest,
	formatManagedBotStatus,
	managedBotKeyboardRemoval,
	managedBotNativeKeyboard,
	managedBotScope,
	managedBotStatus,
	parseManagedBotCallbackData,
} from "./managed-request.js";
import type { AliveModule, ModuleContext } from "../../events/api.js";
import type { HistoryAttachment } from "../../store/history.js";
import type { MessageFormat, OutgoingMessage } from "../../store/outbox.js";
import { ensureDir, iso, newId, sleep } from "../../util.js";
import { MaskContext, maskSecrets } from "../../secrets.js";
import { TelegramApi, TelegramApiError, TelegramFileTooLargeError, type SendMessageParams } from "./client.js";
import {
	TELEGRAM_IMAGE_MAX_BYTES,
	TELEGRAM_IMAGE_TIMEOUT_MS,
	imageAnnotation,
	imageFailureReason,
	imageMime,
	imageRelativePath,
	type InboundImageResult,
} from "./images.js";
import {
	TelegramAllowlistStore,
	TelegramDeliveryLedger,
	TelegramStateStore,
	telegramIdentityView,
	type TelegramPollerConflict,
	type TelegramState,
	type TelegramTranscriptionCooldown,
	type TelegramTranscriptionQuota,
} from "./state.js";
import { chatLabel, isParseModeError, splitMessage } from "./text.js";
import { htmlToPlainText, renderMarkdownToHtml, splitHtml } from "./markdown.js";
import {
	TELEGRAM_CAPTION_MAX_CHARS,
	AttachmentNotFoundError,
	assertAttachmentSize,
	attachmentKind,
	attachmentRelativePath,
	inspectHostAttachment,
	mimeForFile,
} from "../../runtime/attachments.js";
import { createTelegramTools, type TelegramToolHost } from "./tools.js";
import {
	buttonHistorySummary,
	buttonsToReplyMarkup,
	validateOutgoingButtons,
	type ButtonHistorySummary,
} from "./buttons.js";
import {
	CHOICE_ALREADY_ANSWER,
	CHOICE_REPLY_KEYBOARD_REMOVED_TEXT,
	CHOICE_STALE_ANSWER,
	TELEGRAM_CHOICE_CALLBACK_PREFIX,
	ChoiceStore,
	choiceEventText,
	choicePromptText,
	choicesToReplyMarkup,
	newChoiceSetId,
	parseChoiceCallbackData,
	replyKeyboardOptions,
	replyKeyboardRemoval,
	replyKeyboardToReplyMarkup,
	validateChoiceInputs,
	type ChoicePress,
	type ChoiceSet,
} from "./choices.js";
import { formatThread, isTelegramTarget, parseThread, resolveThreadRef } from "./threads.js";
import { TelegramMcpConfirmation, createTelegramMcpConfirmation } from "./mcp-confirmation.js";
import type { TelegramCallbackQuery, TelegramChat, TelegramSentMessage, TelegramUpdate } from "./types.js";
import { normalizeChoicePress, normalizeUpdate, type NormalizedInbound } from "./update.js";
import { acceptBrowserPairing } from "../browser/operator.js";
import { parseAbortToolCommand, writeToolAbortRequest } from "../../runtime/tool-abort.js";
import { snapshotRuntime } from "../../runtime/daemon.js";
import { classifyNetworkError, withRetries } from "../../retry.js";
import {
	GROQ_TRANSCRIPTION_MAX_RETRY_AFTER_MS,
	classifyTranscriptionFailure,
	transcribeWithGroq,
	type TranscriptionFailure,
} from "./voice-transcription.js";

const DEFAULT_ALLOWED_UPDATES = ["message", "edited_message", "channel_post", "edited_channel_post", "callback_query"];

/** Telegram's 409 description omits the cause; this is the actionable version. */
export const TELEGRAM_DUPLICATE_POLLER_MESSAGE =
	"another poller is using this bot token (duplicate agent/process or a shared token)";

/** Probe/delete and report a 409 at most once per five minutes for this token. */
const TELEGRAM_CONFLICT_WINDOW_MS = 5 * 60_000;

/**
 * Aggregation window for `getUpdates` failure logging (#282).
 *
 * A flaky route drops the long poll roughly every minute; each break used to
 * write its own warn line (plus one from the inner retry), so a day of ~850
 * short breaks buried everything else in the log. One loud line per window per
 * channel (retry line, outage line), the rest at debug with the same classified
 * reason — the poll keeps retrying either way, nothing is skipped or delayed.
 */
const TELEGRAM_POLL_NOTICE_WINDOW_MS = 60_000;

/**
 * Background `getMe` retry backoff: 2s, 5s, 15s, 60s, then every 5 min. Tests
 * inject a shorter list through {@link TelegramModuleOptions} instead of waiting.
 */
const IDENTITY_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 15_000, 60_000, 300_000];

/** Test-only seams; production uses the defaults and passes no options. */
export interface TelegramModuleOptions {
	/** Override the background `getMe` retry delays (the last entry repeats). */
	identityRetryDelaysMs?: readonly number[];
}

/** A validated attachment, loaded and ready for one Bot API upload. */
interface PreparedUpload {
	data: Buffer;
	name: string;
	mime?: string;
	kind: "photo" | "document";
	/** Workspace-relative path, recorded in the outbound history entry. */
	path: string;
}

/**
 * A burst of edits of the same Telegram message waiting for the debounce window
 * to go quiet. Only the latest version is delivered; `edits` counts the whole
 * burst so the event can say how many corrections it replaced.
 */
interface PendingEditBatch {
	/** `${chatId}:${messageId}` — one batch per message, independent of topic. */
	key: string;
	thread: string;
	latest: NormalizedInbound;
	edits: number;
	/** Timestamp (ms) of the first edit in the burst. */
	firstEditAt: number;
	timer?: NodeJS.Timeout;
}

/** Extra facts attached to a debounced edit event (absent for new messages). */
interface EditBatchMeta {
	edits: number;
	firstEditAt: number;
	editedAfterReply: boolean;
}

/** How often a debounced edit retries while a run is actively working on its thread. */
const TELEGRAM_EDIT_RUN_RETRY_MS = 250;

/**
 * Stable, secret-free class for a voice note that produced no transcript (#157).
 * The event annotation, the payload and the module counters all use this value.
 */
type VoiceFailureReasonClass =
	| "disabled"
	| "not_configured"
	| "timeout"
	| "network"
	| "auth"
	| "quota"
	| "rate_limit"
	| "unsupported"
	| "too_large"
	| "provider_unavailable"
	| "aborted"
	| "unknown";

type VoiceTranscriptionResult =
	| { status: "transcribed"; text: string }
	| { status: "disabled"; reasonClass: "disabled"; reason: string }
	| { status: "not_configured"; reasonClass: "not_configured"; reason: string }
	| { status: "too_large"; reasonClass: "too_large"; reason: string }
	/** The provider reported exhausted daily quota: no attempt was made (or it stopped here). */
	| { status: "quota_exhausted"; reasonClass: "quota"; reason: string }
	/** A provider rate limit paused transcription until `until` (epoch ms). */
	| { status: "rate_limited"; reasonClass: "rate_limit"; reason: string; until: number }
	| { status: "failed"; reasonClass: VoiceFailureReasonClass; reason: string };

/** In-memory transcription health (attempted/transcribed/failed), reset on process restart. */
interface TranscriptionCounters {
	attempted: number;
	transcribed: number;
	failed: number;
	lastFailureAt?: number;
	lastFailureReason?: VoiceFailureReasonClass;
}

/** Upper bound for one backoff wait between transcription attempts. */
const TRANSCRIPTION_BACKOFF_MAX_MS = 30_000;
/** A 429 without a usable `retry-after` still pauses the provider for this long (#136). */
const TRANSCRIPTION_DEFAULT_COOLDOWN_MS = 60_000;
/** While a cooldown forces skips, repeat the warning at most once per window (#136). */
const TRANSCRIPTION_COOLDOWN_NOTICE_MS = 10 * 60_000;
/** One attachment is attempted at most once per window, even if its update is replayed (#136). */
const TRANSCRIPTION_REPEAT_WINDOW_MS = 10 * 60_000;
/** Bound for the in-memory attachment attempt cache. */
const TRANSCRIPTION_REPEAT_CACHE_LIMIT = 100;

/**
 * The Bot API could not hand us a usable file for this voice note. Not a
 * provider failure: never retried, reported through the normal failure path.
 */
class VoiceAttachmentError extends Error {
	constructor(reason: string) {
		super(reason);
		this.name = "VoiceAttachmentError";
	}
}

/**
 * Full Telegram Bot API integration.
 *
 * Inbound: long polling (`getUpdates`) with a persisted offset, so restarts
 * resume instead of replaying. Every accepted update becomes a durable
 * `user_message` event (deduped by message id) and a record in the shared
 * conversation history. User allowlists and non-allowlisted or unaddressed bot
 * messages are filtered out before anything reaches the agent. Group messages
 * that are not addressed to the bot are kept (event + history) but marked
 * `wake: false`, so they never start a run by themselves (#116).
 *
 * Outbound: `send_message` to a `telegram:<chatId>[/<topicId>]` thread is split
 * across Telegram's 4096-character limit, replied to the message the agent chose
 * (`reply_to`), and recorded in history. Broken markup falls back to plain text
 * instead of losing the message.
 *
 * Tools: the `telegram` tool exposes the history, chat/member introspection,
 * reactions, pins, forwarding, file download and command registration.
 *
 * Telegram's Bot API gives bots no server-side chat history — the local history
 * written by this module (and readable through the `telegram` and `history`
 * tools) is what makes "read the chat history" possible.
 */
export class TelegramModule implements AliveModule {
	readonly name = "telegram";
	readonly kind = "chat" as const;

	private readonly config: TelegramConfig;
	private ctx?: ModuleContext;
	private api?: TelegramApi;
	private state?: TelegramStateStore;
	private choiceStore?: ChoiceStore;
	private allowlist?: TelegramAllowlistStore;
	private deliveryLedger?: TelegramDeliveryLedger;
	private readonly abort = new AbortController();
	private pollPromise?: Promise<void>;
	private stopped = false;
	private lastError?: string;
	private botId?: number;
	private botUsername?: string;
	private botName?: string;
	private readonly typing = new Map<string, { interval: NodeJS.Timeout; deadline: NodeJS.Timeout }>();
	private managedSweep?: NodeJS.Timeout;
	/**
	 * `getMe` is the only source of `botId`/`botUsername`, and group addressing
	 * (mentions, replies to our own messages) is impossible without them. A single
	 * network blip during startup used to leave the bot alive but unable to
	 * recognise itself, so identity is retried in the background until it lands.
	 */
	private identityRetry?: NodeJS.Timeout;
	private identityRetryAttempt = 0;
	private typingMaxMsValue = 5 * 60_000;
	/** #264 step B2: approval cards for the MCP proxy, undefined when disabled. */
	private mcpConfirmation?: TelegramMcpConfirmation;
	private intake?: SecretIntake;
	private vault?: TelegramVault;

	private transcriptionKey(name: string) {
		try {
			return (this.vault?.read(name) ?? process.env[name])?.trim();
		} catch { return undefined; }
	}
	private readonly counters = { updates: 0, inbound: 0, outbound: 0, errors: 0 };
	/** Debounced edit bursts, keyed by `${chatId}:${messageId}`. */
	private readonly pendingEdits = new Map<string, PendingEditBatch>();
	private consecutiveFailures = 0;
	private outageStartedAt?: number;
	private lastErrorAt?: number;
	private lastSuccessAt?: number;
	private lastErrorKind?: "network" | "api" | "duplicate-poller";
	private lastFailureNetwork = false;
	private pollerConflict?: TelegramPollerConflict;
	private lastConflictProbeAt = 0;
	private lastConflictNoticeAt = 0;
	/** Last loud `telegram getUpdates failed` line (#282): one per window. */
	private lastPollNoticeAt = 0;
	/** Last loud inner-retry line of the poll loop (#282): aggregated separately. */
	private lastPollRetryNoticeAt = 0;
	/** Recent voice results, keyed by message and by file id (10 min window, #136). */
	private readonly recentVoiceAttempts = new Map<string, { at: number; result: VoiceTranscriptionResult }>();
	/** Last loud line about a transcription cooldown; bounds the log to one per window. */
	private lastTranscriptionNoticeAt = 0;
	/**
	 * Transcription health counters (#157). Deliberately in-memory: a restarted
	 * process starts at zero instead of mixing old counters with the new config.
	 */
	private readonly transcriptionCounters: TranscriptionCounters = { attempted: 0, transcribed: 0, failed: 0 };

	private readonly identityRetryDelaysMs: readonly number[];

	constructor(config: TelegramConfig, options: TelegramModuleOptions = {}) {
		this.config = config;
		this.identityRetryDelaysMs =
			options.identityRetryDelaysMs && options.identityRetryDelaysMs.length > 0
				? options.identityRetryDelaysMs
				: IDENTITY_RETRY_DELAYS_MS;
	}

	handles(message: OutgoingMessage): boolean {
		return isTelegramTarget(message.thread);
	}

	async start(ctx: ModuleContext): Promise<void> {
		this.ctx = ctx;
		// Upper bound for the typing indicator: a crashed run must not leave the bot
		// "typing" forever, but a live run is no longer cut at `runTimeoutMs` (#127),
		// so follow the soft warning horizon as well.
		this.typingMaxMsValue = Math.max(ctx.config.loop.runTimeoutMs, ctx.config.loop.runWarnMs) + 60_000;
		ctx.signal.addEventListener(
			"abort",
			() => {
				this.stopped = true;
				this.abort.abort();
			},
			{ once: true },
		);
		ctx.onOutbound(async (message) => {
			await this.send(message);
		});
		ctx.contributeStatus(() => this.status());

		const token = resolveToken(this.config);
		if (!token) {
			this.lastError = "no bot token configured";
			ctx.log.error(
				"telegram is enabled but has no token: set modules.telegram.token or the environment variable " +
					`${this.config.tokenEnv || "ALIVE_TELEGRAM_TOKEN"}`,
			);
			return;
		}

		const moduleDir = ctx.moduleDir();
		this.state = new TelegramStateStore(moduleDir);
		this.deliveryLedger = new TelegramDeliveryLedger(moduleDir);
		this.allowlist = new TelegramAllowlistStore(moduleDir);
		// #266: choice sets live at <stateDir>/telegram-choices and are swept on start.
		this.choiceStore = new ChoiceStore(ctx.paths.stateDir);
		this.choiceStore.prune();
		// Before the first getUpdates: a token swap must look like a fresh bot, not
		// like a poller resuming a foreign feed (#139).
		this.resetOnTokenChange(ctx, token);
		this.resetStaleTranscriptionQuota(ctx);
		this.api = new TelegramApi({ token, apiBase: this.config.apiBase });
		if (this.config.secretIntake) {
			try {
				this.vault = new TelegramVault(this.config.secretIntake, ctx.paths.stateDir);
				this.intake = new SecretIntake(this.config.secretIntake, token, this.api, ctx);
				await this.intake.start();
			} catch {
				this.intake?.stop();
				this.intake = undefined;
				ctx.log.error("Secret intake unavailable: check vault key and loopback port");
			}
		}
		// #264 step B2: only with an explicit option. Absent means no timer and
		// no ticket-directory read, exactly as before the feature existed.
		this.mcpConfirmation = createTelegramMcpConfirmation(this.config.mcpConfirmation, {
			stateDir: ctx.paths.stateDir,
			api: this.api,
			log: ctx.log,
		});
		this.mcpConfirmation?.start();
		this.managedSweep = setInterval(() => void this.sweepManagedRequests(), 15_000);
		this.managedSweep.unref?.();
		void this.sweepManagedRequests();

		// Polling must never depend on the identity handshake: a single network blip
		// during getMe used to leave the bot silently deaf until a restart. Start the
		// long-poll loop first, then treat identity as best-effort. A webhook is no
		// longer deleted unconditionally here: the 409 handler checks first.
		this.pollPromise = this.poll();

		let me: Awaited<ReturnType<TelegramApi["getMe"]>> | undefined;
		try {
			me = await this.api.getMe();
		} catch (err) {
			this.noteIdentityFailure(ctx, err);
		}

		if (me) {
			const mismatch = this.managedBotIdentityMismatch(ctx, me.id);
			if (mismatch) {
				const error = new Error(mismatch);
				this.lastError = mismatch;
				this.lastErrorAt = Date.now();
				this.lastErrorKind = "api";
				ctx.log.error("telegram bot identity mismatch; refusing to poll", { error: mismatch, botId: me.id });
				// The poll loop already started; a fatal identity mismatch must not leave
				// a second poller behind.
				await this.stop();
				throw error;
			}
			this.applyIdentity(ctx, me);
		} else {
			// Polling is already running, but without an identity every group mention
			// and reply-to-us reads as unaddressed. Keep asking in the background.
			this.scheduleIdentityRetry(ctx);
		}
	}

	/** Record a failed handshake and mark any previously known identity as stale. */
	private noteIdentityFailure(ctx: ModuleContext, err: unknown): void {
		const now = Date.now();
		this.lastError = message(err);
		this.lastErrorAt = now;
		this.lastErrorKind = isNetworkError(err) ? "network" : "api";
		this.lastFailureNetwork = isNetworkError(err);
		// A failed getMe invalidates whatever bot was recorded by an earlier run:
		// status must not keep presenting that identity as connected.
		const current = this.state?.load();
		if (current?.me) this.state?.patch({ me: { ...current.me, stale: true, staleAt: now } });
		ctx.log.warn("telegram getMe failed; polling anyway", { error: this.lastError });
	}

	/** Store the bot identity once (and only once it survived the mismatch check). */
	private applyIdentity(ctx: ModuleContext, me: NonNullable<Awaited<ReturnType<TelegramApi["getMe"]>>>): void {
		this.botId = me.id;
		this.botUsername = me.username;
		this.botName = [me.first_name, me.last_name].filter(Boolean).join(" ") || me.username || "bot";
		this.state?.patch({
			me: { id: me.id, username: me.username, firstName: me.first_name, verifiedAt: Date.now() },
		});
		ctx.log.info("telegram connected", { bot: this.botName, username: this.botUsername, id: this.botId });
	}

	/**
	 * Retry the identity handshake with backoff: 2s, 5s, 15s, 60s, then every 5 min.
	 * Nothing else in the module can substitute for it, so giving up is not an option
	 * while the process is alive.
	 */
	private scheduleIdentityRetry(ctx: ModuleContext): void {
		if (this.stopped || this.identityRetry) return;
		const delays = this.identityRetryDelaysMs;
		const delay = delays[Math.min(this.identityRetryAttempt, delays.length - 1)]!;
		this.identityRetryAttempt += 1;
		const timer = setTimeout(() => {
			this.identityRetry = undefined;
			void this.retryIdentity(ctx);
		}, delay);
		timer.unref?.();
		this.identityRetry = timer;
	}

	private async retryIdentity(ctx: ModuleContext): Promise<void> {
		if (this.stopped || !this.api) return;
		try {
			const me = await this.api.getMe();
			if (this.stopped) return;
			const mismatch = this.managedBotIdentityMismatch(ctx, me.id);
			if (mismatch) {
				this.lastError = mismatch;
				this.lastErrorAt = Date.now();
				this.lastErrorKind = "api";
				ctx.log.error("telegram bot identity mismatch; stopping identity retries", { error: mismatch, botId: me.id });
				return;
			}
			this.applyIdentity(ctx, me);
			ctx.log.info("telegram identity recovered after a failed handshake", {
				attempts: this.identityRetryAttempt,
				botId: me.id,
				username: me.username,
			});
			this.identityRetryAttempt = 0;
		} catch (err) {
			if (this.stopped) return;
			this.noteIdentityFailure(ctx, err);
			this.scheduleIdentityRetry(ctx);
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.abort.abort();
		this.mcpConfirmation?.stop();
		this.intake?.stop();
		this.intake = undefined;
		this.mcpConfirmation = undefined;
		if (this.managedSweep) clearInterval(this.managedSweep);
		this.managedSweep = undefined;
		if (this.identityRetry) clearTimeout(this.identityRetry);
		this.identityRetry = undefined;
		for (const thread of [...this.typing.keys()]) this.stopTyping(thread);
		// Deliver edits that were still inside their debounce window instead of
		// silently dropping them: the event and history writes are synchronous.
		for (const batch of [...this.pendingEdits.values()]) this.flushEditBatch(batch.key, true);
		this.pendingEdits.clear();
		await this.pollPromise?.catch(() => undefined);
		this.pollPromise = undefined;
	}

	tools(ctx: ModuleContext): ToolDefinition[] {
		if (!this.api) return [];
		return createTelegramTools(this.toolHost(ctx));
	}

	status(): Record<string, unknown> {
		const state = this.state?.load();
		const chats = this.ctx ? this.ctx.history.threads({ module: "telegram" }).length : 0;
		const messages = this.ctx ? this.ctx.history.stats().messages : 0;
		const identity = telegramIdentityView(state?.me);
		const conflict = this.pollerConflict ?? state?.pollerConflict;
		const networkProblem = Boolean(this.api) && this.consecutiveFailures > 0 && this.lastFailureNetwork;
		const connected =
			Boolean(this.api) &&
			!this.stopped &&
			identity.status === "verified" &&
			this.consecutiveFailures === 0 &&
			conflict === undefined;
		const moduleState = conflict
			? "duplicate-poller"
			: identity.status === "stale"
				? "identity-stale"
				: identity.status === "unknown" && this.api
					? "identity-unknown"
					: networkProblem
						? "network-error"
						: this.consecutiveFailures > 0
							? "error"
							: this.stopped
								? "stopped"
								: "connected";
		return {
			configured: Boolean(this.api),
			secretIntake: Boolean(this.intake),
			polling: Boolean(this.pollPromise),
			pollingBlocked: conflict !== undefined,
			state: moduleState,
			connected,
			reachable: Boolean(this.api) && !networkProblem,
			networkProblem,
			identity,
			bot: state?.me,
			duplicatePoller: conflict !== undefined,
			pollerConflict: conflict ? { ...conflict, state: "duplicate-poller" } : undefined,
			offset: state?.offset,
			lastPollAt: state?.lastPollAt,
			lastUpdateAt: state?.lastUpdateAt,
			lastSuccessAt: this.lastSuccessAt,
			lastError: this.lastError ?? conflict?.message ?? state?.lastError,
			lastErrorKind: this.lastErrorKind ?? (conflict ? "duplicate-poller" : undefined),
			lastErrorAt: this.lastErrorAt,
			consecutiveFailures: this.consecutiveFailures,
			outageMs: this.outageStartedAt ? Date.now() - this.outageStartedAt : 0,
			transcription: {
				enabled: this.config.transcription.enabled,
				// Configuration presence is reported even when the module is not started yet.
				configured:
					this.config.transcription.enabled &&
					Boolean(this.config.transcription.apiKeyEnv) &&
					Boolean(this.transcriptionKey(this.config.transcription.apiKeyEnv)),
				provider: "groq",
				model: this.config.transcription.model,
				retries: this.config.transcriptionRetries,
				retryDelayMs: this.config.transcriptionRetryDelayMs,
				// True while a daily-quota marker pauses transcription until the day changes.
				quotaExhausted: this.transcriptionQuotaBlock(this.config.transcription) !== undefined,
				// #136: epoch ms until the provider may be asked again after any 429.
				rateLimitedUntil: this.transcriptionCooldownBlock(this.config.transcription)?.until,
				// #157: in-memory health counters; reset on process restart.
				attempted: this.transcriptionCounters.attempted,
				transcribed: this.transcriptionCounters.transcribed,
				failed: this.transcriptionCounters.failed,
				lastFailureAt: this.transcriptionCounters.lastFailureAt ?? null,
				lastFailureReason: this.transcriptionCounters.lastFailureReason ?? null,
			},
			chats,
			historyMessages: messages,
			counters: { ...this.counters },
		};
	}

	// ------------------------------------------------------------------
	// polling
	// ------------------------------------------------------------------

	/**
	 * Retry-line logger for the poll loop (#282).
	 *
	 * The line itself is unchanged (`retry 2/2 after 0.9s: ECONNRESET`), only its
	 * level is aggregated: the first one per window stays a warn, repeats at the
	 * same rate become debug. It never touches `lastPollNoticeAt`, so the outage
	 * line still reports the first failure of an outage with its VPN/proxy hint.
	 */
	private pollRetryLogger(ctx: ModuleContext): { warn(message: string, data?: unknown): void } {
		return {
			warn: (message, data) => {
				const now = Date.now();
				if (now - this.lastPollRetryNoticeAt >= TELEGRAM_POLL_NOTICE_WINDOW_MS) {
					this.lastPollRetryNoticeAt = now;
					ctx.log.warn(message, data);
					return;
				}
				ctx.log.debug(message, data);
			},
		};
	}

	private async poll(): Promise<void> {
		const ctx = this.ctx;
		const api = this.api;
		const state = this.state;
		if (!ctx || !api || !state) return;
		let backoff = 1000;
		while (!this.stopped && !this.abort.signal.aborted) {
			try {
				const current = state.load();
				const updates = await withRetries(
					() =>
						api.getUpdates({
							offset: current.offset > 0 ? current.offset : undefined,
							limit: 100,
							timeout: this.config.pollTimeoutSec,
							allowed_updates: this.config.allowedUpdates.length > 0 ? this.config.allowedUpdates : DEFAULT_ALLOWED_UPDATES,
							signal: this.abort.signal,
						}),
					{
						attempts: 2,
						baseDelayMs: 500,
						maxDelayMs: 3_000,
						label: "telegram getUpdates",
						// Aggregated: a route that breaks every minute must not write a warn
						// line per retry. Details are still in the debug record (#282).
						log: this.pollRetryLogger(ctx),
						signal: this.abort.signal,
						// 409 is a duplicate-poller conflict, not a transient hiccup: leave it
						// to the existing #108 handler below without an inner retry.
						shouldRetry: (error) => !isPollerConflict(error) && classifyNetworkError(error).transient,
					},
				);
				const persistedOffset = current.offset;
				const batchMax = updates.reduce((max, update) => Math.max(max, update.update_id), -1);
				// #139: the API feed must be at or ahead of the stored offset. A batch that is
				// entirely behind it means the offset belongs to a foreign bot (or was restored
				// from another one); a small gap only warns, a large one resets.
				let effectiveOffset = persistedOffset;
				if (persistedOffset > 0 && updates.length > 0 && batchMax < persistedOffset) {
					const gap = persistedOffset - batchMax;
					if (gap > this.config.offsetGapReset) {
						effectiveOffset = batchMax + 1;
						ctx.log.warn("telegram offset is far ahead of the API feed; resetting it", {
							offset: persistedOffset,
							maxUpdateId: batchMax,
							gap,
							threshold: this.config.offsetGapReset,
							resetOffset: effectiveOffset,
						});
					} else {
						ctx.log.warn("telegram offset is ahead of the API feed; keeping it", {
							offset: persistedOffset,
							maxUpdateId: batchMax,
							gap,
							threshold: this.config.offsetGapReset,
						});
					}
				}
				let highest = effectiveOffset > 0 ? effectiveOffset - 1 : -1;
				let stale = 0;
				for (const update of updates) {
					// #136: Telegram re-delivered an update we already confirmed. Processing it again
					// is exactly how one voice note was transcribed 3000 times: skip it and keep the
					// offset where it is instead of replaying the batch.
					if (effectiveOffset > 0 && update.update_id < effectiveOffset) {
						stale += 1;
						continue;
					}
					try {
						await this.handleUpdate(update);
					} catch (err) {
						// One broken update must never pin the whole batch: log it, drop it and move on.
						this.counters.errors += 1;
						ctx.log.warn("telegram update failed; skipped without replaying the batch", {
							updateId: update.update_id,
							error: message(err),
						});
					}
					highest = Math.max(highest, update.update_id);
					// #136: persist the offset per update. A slow or failing update used to hold the
					// offset (and every attachment in the batch) until the whole loop finished.
					state.patch({ offset: highest + 1 });
				}
				// #136/#139: one line per cycle, so a stuck offset is visible without guessing.
				ctx.log.debug("telegram poll cycle", {
					offset: persistedOffset,
					first: updates.length > 0 ? updates[0]?.update_id : undefined,
					last: updates.length > 0 ? batchMax : undefined,
					size: updates.length,
					count: updates.length,
					firstUpdateIds: updates.slice(0, 5).map((update) => update.update_id),
					highest,
					stale,
				});
				state.patch({
					offset: highest + 1,
					lastPollAt: Date.now(),
					polls: current.polls + 1,
					updates: current.updates + updates.length,
					lastError: undefined,
					pollerConflict: undefined,
				});
				this.lastError = undefined;
				this.lastErrorKind = undefined;
				this.lastFailureNetwork = false;
				this.pollerConflict = undefined;
				this.lastSuccessAt = Date.now();
				backoff = 1000;
				if (this.consecutiveFailures > 0) {
					const outageMs = this.outageStartedAt ? Date.now() - this.outageStartedAt : 0;
					ctx.log.info("telegram polling recovered", { failures: this.consecutiveFailures, outageMs });
				}
				this.consecutiveFailures = 0;
				this.outageStartedAt = undefined;
				// Probe again immediately if a conflict returns after this recovery.
				this.lastConflictProbeAt = 0;
			} catch (err) {
				if (this.stopped || this.abort.signal.aborted) break;
				this.counters.errors += 1;
				this.consecutiveFailures += 1;
				this.lastErrorAt = Date.now();
				this.outageStartedAt ??= this.lastErrorAt;
				const current = state.load();
				const duplicatePoller = err instanceof TelegramApiError && err.errorCode === 409;

				if (duplicatePoller) {
					// 409 almost always means another process polls this token; deleting the
					// webhook every cycle cannot fix that and can destroy a real webhook.
					// Record the condition before the probe so status is never transiently
					// misreported as a generic error while getWebhookInfo is in flight.
					this.lastError = TELEGRAM_DUPLICATE_POLLER_MESSAGE;
					this.lastErrorKind = "duplicate-poller";
					this.lastFailureNetwork = false;
					this.pollerConflict = {
						since: current.pollerConflict?.since ?? this.pollerConflict?.since ?? this.lastErrorAt,
						message: TELEGRAM_DUPLICATE_POLLER_MESSAGE,
					};
					state.patch({ lastError: this.lastError, errors: current.errors + 1, pollerConflict: this.pollerConflict });
					// Probe once per window and delete only a webhook that is actually set.
					const probe = await this.probeConflictingWebhook(api);
					const detail = {
						error: this.lastError,
						state: "duplicate-poller",
						failures: this.consecutiveFailures,
						outageMs: Date.now() - (this.outageStartedAt ?? Date.now()),
						webhookChecked: probe.checked,
						webhookRemoved: probe.removed,
						...(probe.error ? { webhookCheckError: probe.error } : {}),
					};
					if (probe.removed) {
						ctx.log.info("telegram removed a webhook that was blocking polling", detail);
					} else if (this.lastErrorAt - this.lastConflictNoticeAt >= TELEGRAM_CONFLICT_WINDOW_MS) {
						this.lastConflictNoticeAt = this.lastErrorAt;
						ctx.log.warn(`telegram 409: ${TELEGRAM_DUPLICATE_POLLER_MESSAGE}`, detail);
					} else {
						ctx.log.debug("telegram is still blocked by a duplicate poller", detail);
					}
				} else {
					this.lastError = message(err);
					this.lastFailureNetwork = isNetworkError(err);
					this.lastErrorKind = this.lastFailureNetwork ? "network" : "api";
					state.patch({ lastError: this.lastError, errors: current.errors + 1 });
					if (err instanceof TelegramApiError && err.errorCode === 401) {
						ctx.log.error("telegram rejected the bot token; polling stopped", { error: this.lastError });
						break;
					}
					const retryAfter = err instanceof TelegramApiError ? err.retryAfterSec : undefined;
					const waitMs = retryAfter !== undefined ? retryAfter * 1000 : jitter(backoff);
					// #282: aggregate by time, not by failure count. A short break resets
					// `consecutiveFailures` on its own recovery, so "first failure of this
					// outage" was still one line per break; one line per window is not.
					const classification = classifyNetworkError(err);
					const loud = this.lastErrorAt - this.lastPollNoticeAt >= TELEGRAM_POLL_NOTICE_WINDOW_MS;
					if (loud) this.lastPollNoticeAt = this.lastErrorAt;
					const detail = {
						error: this.lastError,
						// Classified, secret-free: EAI_AGAIN / ECONNRESET / ETIMEDOUT / HTTP 500.
						reason: classification.reason,
						...(classification.code ? { code: classification.code } : {}),
						networkCode: err instanceof TelegramApiError ? err.networkCode : undefined,
						failures: this.consecutiveFailures,
						outageMs: Date.now() - (this.outageStartedAt ?? Date.now()),
						waitMs,
						// The VPN/proxy hint is only for a request that never reached Telegram.
						...(this.consecutiveFailures === 1 && this.lastFailureNetwork
							? { hint: "telegram is unreachable from this host; check the VPN/proxy route or point modules.telegram.apiBase at a local proxy" }
							: {}),
					};
					if (loud) ctx.log.warn("telegram getUpdates failed", detail);
					else ctx.log.debug("telegram getUpdates still failing", detail);
				}

				const retryAfter = err instanceof TelegramApiError ? err.retryAfterSec : undefined;
				const waitMs = retryAfter !== undefined ? retryAfter * 1000 : jitter(backoff);
				await sleep(waitMs, this.abort.signal);
				backoff = Math.min(backoff * 2, 60_000);
			}
		}
	}

	/**
	 * #139: a changed bot token means the stored offset and identity may belong to
	 * another bot's feed. Reset both before polling so the swapped token behaves
	 * like a fresh bot instead of replaying foreign updates. Only a SHA-256 hash is
	 * persisted and logged, never the token.
	 */
	private resetOnTokenChange(ctx: ModuleContext, token: string): void {
		const state = this.state;
		if (!state) return;
		const current = state.load();
		const tokenHash = telegramTokenHash(token);
		if (current.tokenHash === tokenHash) return;
		if (!current.tokenHash) {
			// First run for this state file: record the fingerprint, there is nothing to reset.
			state.patch({ tokenHash });
			return;
		}
		state.patch({ offset: 0, me: undefined, tokenHash });
		ctx.log.warn("telegram bot token changed; resetting the stored offset and identity", {
			previousTokenHash: current.tokenHash.slice(0, 12),
			tokenHash: tokenHash.slice(0, 12),
			offset: 0,
			identity: "reset",
		});
	}

	/**
	 * Guard against a managed agent accidentally reading somebody else's token:
	 * `telegram-managed-bot.json` records the bot Telegram assigned to this agent.
	 */
	private managedBotIdentityMismatch(ctx: ModuleContext, actualId: number): string | undefined {
		const file = path.join(ctx.paths.rootDir, "telegram-managed-bot.json");
		if (!fs.existsSync(file)) return undefined;
		try {
			const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { id?: unknown };
			const recordedId = Number(raw.id);
			if (!Number.isSafeInteger(recordedId) || recordedId <= 0) {
				ctx.log.warn("telegram-managed-bot.json has no valid bot id; skipping the identity check", { file });
				return undefined;
			}
			if (recordedId === actualId) return undefined;
			return (
				`telegram bot identity mismatch: getMe returned bot id ${actualId}, but telegram-managed-bot.json ` +
				`records bot id ${recordedId}; the config token does not belong to this agent`
			);
		} catch (err) {
			ctx.log.warn("telegram-managed-bot.json could not be read; skipping the identity check", { file, error: message(err) });
			return undefined;
		}
	}

	/**
	 * A 409 means another poller holds this token, but Telegram also reports it
	 * when a webhook is set. Check `getWebhookInfo` at most once per window and
	 * delete a webhook only if one is really configured. Never delete blindly.
	 */
	private async probeConflictingWebhook(
		api: TelegramApi,
	): Promise<{ checked: boolean; removed: boolean; error?: string }> {
		const now = Date.now();
		if (now - this.lastConflictProbeAt < TELEGRAM_CONFLICT_WINDOW_MS) {
			return { checked: false, removed: false };
		}
		this.lastConflictProbeAt = now;
		try {
			const info = await api.getWebhookInfo();
			if (!info.url?.trim()) return { checked: true, removed: false };
			await api.deleteWebhook({ drop_pending_updates: false });
			return { checked: true, removed: true };
		} catch (err) {
			return { checked: true, removed: false, error: message(err) };
		}
	}

	private async handleManagedBotCreated(update: TelegramUpdate): Promise<void> {
		const ctx = this.ctx;
		const api = this.api;
		const messageUpdate = update.message;
		const created = messageUpdate?.managed_bot_created?.bot;
		if (!ctx || !api || !messageUpdate || !created || !created.is_bot) return;
		// Managed-bot creation must be approved by the same private user who
		// initiated the local request. Never accept a bot shared in a group.
		if (messageUpdate.chat.type !== "private" || !messageUpdate.from || messageUpdate.chat.id !== messageUpdate.from.id) return;
		const scope = managedBotScope({ paths: ctx.paths, config: { modules: { telegram: this.config } } });
		// A late confirmation after the TTL is expired, not attached.
		await this.sweepManagedRequests();
		const request = findManagedBotRequest(scope.root, messageUpdate.chat.id);
		if (!request || managedBotRequestStatus(request, scope.ttlMs) !== "pending") return;
		const agentId = validateAgentId(request.agentId);
		const agentDirectory = path.join(ctx.paths.stateDir, "agents", agentId);
		const agent: ManagedAgent = {
			id: agentId,
			directory: agentDirectory,
			configPath: path.join(agentDirectory, "alive.config.json"),
		};
		const view = await finalizeManagedBotRequest({
			scope,
			api,
			request,
			agent: fs.existsSync(agent.configPath) ? agent : undefined,
			bot: { id: created.id, username: created.username },
		});
		if (view.status === "created") {
			ctx.log.info("managed Telegram bot attached to agent", { agentId, botId: created.id, username: created.username });
		} else {
			ctx.log.warn("managed Telegram bot was not attached", { agentId, botId: created.id, error: view.error });
		}
	}

	/**
	 * Inline "Create bot" press: send the one native reply-keyboard button that
	 * can start Telegram's managed-bot confirmation, then let `finalize` remove it.
	 * Returns false for ordinary agent buttons so they keep their existing path.
	 */
	private async handleManagedBotCallback(query: TelegramCallbackQuery): Promise<boolean> {
		const agentId = parseManagedBotCallbackData(query.data);
		if (!agentId) return false;
		const ctx = this.ctx;
		const api = this.api;
		if (!ctx || !api) return true;
		// Stop the client spinner for this internal button before doing any work.
		void api.answerCallbackQuery({ callback_query_id: query.id }).catch(() => undefined);
		const chatId = query.message?.chat.id;
		if (chatId === undefined) return true;
		const scope = managedBotScope({ paths: ctx.paths, config: { modules: { telegram: this.config } } });
		const request = findManagedBotRequest(scope.root, chatId);
		if (!request || request.agentId !== agentId || managedBotRequestStatus(request, scope.ttlMs) !== "pending") {
			await api
				.sendMessage({
					chat_id: chatId,
					text: `Заявка на создание бота для агента «${agentId}» уже неактуальна. Запроси её заново, кнопка убрана.`,
					...managedBotKeyboardRemoval(),
				})
				.catch(() => undefined);
			return true;
		}
		try {
			await api.sendMessage({
				chat_id: chatId,
				text:
					`Нажми «Create bot for ${agentId}» ниже и подтверди создание в Telegram. ` +
					"Это нативная кнопка Managed Bot; после создания, отмены или истечения заявки она будет убрана.",
				...managedBotNativeKeyboard(agentId),
			});
		} catch (err) {
			ctx.log.warn("managed-bot native button failed", { agentId, error: message(err) });
		}
		return true;
	}

	/**
	 * Resolve an `alive:ch:` inline press from the persisted set (#266).
	 *
	 * Returns true for every data starting with the namespace, valid or not, so
	 * no choice callback can fall through to `normalizeUpdate`. The first press
	 * answers, edits the message to drop its keyboard and emits one structured
	 * event; a repeat answers "уже выбрано" without an edit or an event; an
	 * unknown, expired, corrupt or foreign set answers "кнопка устарела".
	 */
	private async handleChoiceCallback(update: TelegramUpdate, query: TelegramCallbackQuery): Promise<boolean> {
		const data = query.data;
		if (!data || !data.startsWith(TELEGRAM_CHOICE_CALLBACK_PREFIX)) return false;
		const ctx = this.ctx;
		const api = this.api;
		const store = this.choiceStore;
		const answer = async (text: string): Promise<void> => {
			if (!api) return;
			try {
				await api.answerCallbackQuery({ callback_query_id: query.id, text });
			} catch {
				// The client spinner is best effort; the decision is made locally.
			}
		};
		const parsed = parseChoiceCallbackData(data);
		const pressedMessage = query.message;
		if (!ctx || !api || !store || !parsed || !pressedMessage) {
			await answer(CHOICE_STALE_ANSWER);
			return true;
		}
		const set = store.get(parsed.setId);
		const option = set?.options.find((entry) => entry.id === parsed.optionId);
		const foreignChat = set !== undefined && set.chatId !== String(pressedMessage.chat.id);
		if (!set || !option || set.source !== "inline" || foreignChat) {
			await answer(CHOICE_STALE_ANSWER);
			return true;
		}
		const messageId = set.messageId ?? pressedMessage.message_id;
		const press: ChoicePress = {
			set: set.setId,
			optionId: option.id,
			label: option.label,
			messageId,
			thread: set.thread,
			source: "inline",
		};
		const inbound = normalizeChoicePress({
			updateId: update.update_id,
			chat: pressedMessage.chat,
			thread: set.thread,
			messageId,
			from: query.from,
			set: set.setId,
			optionId: option.id,
			label: option.label,
			source: "inline",
			callbackQueryId: query.id,
			topicId: pressedMessage.message_thread_id !== undefined ? String(pressedMessage.message_thread_id) : undefined,
		});
		// A press from a user outside the allowlist must not become an event and
		// must not consume the one choice.
		if (!this.allowed(inbound)) {
			await answer(CHOICE_STALE_ANSWER);
			return true;
		}
		if (set.chosen) {
			await answer(CHOICE_ALREADY_ANSWER);
			return true;
		}
		await answer(`выбрано: ${option.label}`);
		// Persist first: an edit failure (deleted/too old message) must still mark
		// the set chosen and still deliver the press.
		try {
			store.choose(set.setId, option, String(query.from.id));
		} catch (err) {
			ctx.log.warn("telegram choice state could not be saved", { setId: set.setId, error: message(err) });
		}
		const editedText = `${set.text}\n\n✅ ${option.label}`;
		const editParams = {
			chat_id: set.chatId,
			message_id: messageId,
			text: editedText,
			...(set.parseMode ? { parse_mode: set.parseMode } : {}),
			// Removing the keyboard is part of the contract, not a cosmetic detail.
			reply_markup: { inline_keyboard: [] },
		};
		try {
			await api.editMessageText(editParams);
		} catch (err) {
			if (set.parseMode && isParseModeError(err)) {
				// The chunk was rendered for a parse mode; an edited line can make the
				// markup invalid. Mirror the normal send path: one plain-text retry.
				const plainText = set.parseMode === "HTML" ? htmlToPlainText(editedText) : editedText;
				ctx.log.warn("telegram rejected the choice markup; editing as plain text", {
					setId: set.setId,
					messageId,
					parseMode: set.parseMode,
				});
				try {
					await api.editMessageText({ ...editParams, text: plainText, parse_mode: undefined });
				} catch (retryErr) {
					ctx.log.warn("telegram choice message edit failed", {
						setId: set.setId,
						messageId,
						error: message(retryErr),
					});
				}
			} else {
				ctx.log.warn("telegram choice message edit failed", {
					setId: set.setId,
					messageId,
					error: message(err),
				});
			}
		}
		await this.processInbound(inbound);
		return true;
	}

	/**
	 * Turn an exact reply-keyboard label into a choice event (#266).
	 *
	 * Only an unanswered set in this chat matches; a repeated press therefore
	 * falls through to the ordinary message path. `remove_keyboard` goes out as a
	 * direct Bot API call so it never becomes a second event or history row.
	 */
	private async applyReplyKeyboardChoice(inbound: NormalizedInbound, rawText: string | undefined): Promise<boolean> {
		const store = this.choiceStore;
		const api = this.api;
		const ctx = this.ctx;
		if (!store || !api || !ctx || rawText === undefined) return false;
		const set = store.findReplySet(inbound.chatId, rawText, inbound.thread);
		const option = set?.options.find((entry) => entry.label === rawText);
		if (!set || !option) return false;
		const press: ChoicePress = {
			set: set.setId,
			optionId: option.id,
			label: option.label,
			messageId: Number(inbound.messageId),
			thread: inbound.thread,
			source: "reply_keyboard",
		};
		try {
			store.choose(set.setId, option, inbound.author?.id ?? inbound.chatId);
		} catch (err) {
			ctx.log.warn("telegram choice state could not be saved", { setId: set.setId, error: message(err) });
		}
		try {
			await api.sendMessage({
				chat_id: inbound.chatId,
				text: CHOICE_REPLY_KEYBOARD_REMOVED_TEXT,
				message_thread_id: inbound.topicId !== undefined ? Number(inbound.topicId) : undefined,
				reply_markup: replyKeyboardRemoval(),
			});
		} catch (err) {
			ctx.log.warn("telegram reply keyboard removal failed", { setId: set.setId, error: message(err) });
		}
		inbound.text = choiceEventText(press);
		inbound.promptText = choicePromptText(press);
		inbound.payload = {
			...inbound.payload,
			choice: {
				set: press.set,
				optionId: press.optionId,
				label: press.label,
				messageId: press.messageId,
				source: press.source,
			},
		};
		inbound.eventTitle = `choice "${option.label}" from ${inbound.author?.name ?? "unknown"} in ${inbound.chatLabel}`;
		inbound.expectsReply = true;
		inbound.addressedToBot = true;
		await this.processInbound(inbound);
		return true;
	}

	/** Expire overdue managed-bot requests and remove their stale keyboards. */
	private async sweepManagedRequests(): Promise<void> {
		const ctx = this.ctx;
		const api = this.api;
		if (!ctx || !api) return;
		try {
			const expired = await expireManagedBotRequests(managedBotScope({ paths: ctx.paths, config: { modules: { telegram: this.config } } }), api, {
				log: (error, request) => ctx.log.warn("managed-bot expiry message failed", { agentId: request.agentId, error: message(error) }),
			});
			if (expired.length > 0) ctx.log.info("managed-bot requests expired", { agents: expired.map((view) => view.agentId) });
		} catch (error) {
			ctx.log.warn("managed-bot expiry sweep failed", { error: message(error) });
		}
	}

	private async handleUpdate(update: TelegramUpdate): Promise<void> {
		if (update.message?.managed_bot_created) {
			await this.handleManagedBotCreated(update);
			return;
		}
		const ctx = this.ctx;
		const api = this.api;
		const state = this.state;
		if (!ctx || !api || !state) return;
		if (update.callback_query && (await this.handleManagedBotCallback(update.callback_query))) return;
		// #264 B2: the MCP confirmation card is internal too. Swallow every
		// `alive_tgmcp:` press before normalizeUpdate so it never wakes the agent.
		if (update.callback_query && (await this.mcpConfirmation?.handleCallback(update.callback_query))) return;
		// #266: every `alive:ch:` press is resolved from the persisted set before
		// normalizeUpdate, so a stale/foreign button never becomes a model event.
		if (update.callback_query && (await this.handleChoiceCallback(update, update.callback_query))) return;
		if (update.message?.text?.match(/^\/browser_pair(?:@[A-Za-z0-9_]+)?(?:\s|$)/)) {
			const operator = acceptBrowserPairing(ctx.paths.modulesDir, update.message, this.config.allowedChatIds);
			if (operator) this.allowlist?.add(operator.userId);
			await api.sendMessage({ chat_id: update.message.chat.id, text: operator
				? "Телефон привязан для локальных демонстраций. В обычном Alive помощь браузеру приходит в личный чат пользователя, который поставил задачу."
				: "Привязка не выполнена. Запустите alive browser pair и отправьте новую команду боту в личном чате. Настроенный список разрешённых чатов также должен допускать этот чат." });
			// Pairing capabilities must never enter history, events or model context.
			return;
		}
		const inbound = normalizeUpdate(update, {
			botId: this.botId,
			botUsername: this.botUsername,
			allowedBotIds: this.config.allowedBotIds,
			requireMentionInGroups: this.config.requireMentionInGroups,
			ingestEdits: this.config.ingestEdits,
			editExpectsReply: this.config.editExpectsReply,
			// #279: a reply-keyboard press arrives as plain text without a mention,
			// so the group mention filter must let an exact label of a live keyboard
			// through to `applyReplyKeyboardChoice` below. Edits are never presses.
			isReplyKeyboardPress: ({ chatId, thread, text, isEdit }) => {
				if (isEdit || text === undefined) return false;
				const found = this.choiceStore?.findReplySet(chatId, text, thread);
				if (!found) return false;
				return (
					found.source === "reply_keyboard" &&
					found.chosen === null &&
					found.chatId === chatId &&
					found.thread === thread &&
					found.options.some((option) => option.label === text)
				);
			},
		});
		if (!inbound) return;
		if (update.callback_query) {
			void api.answerCallbackQuery({ callback_query_id: update.callback_query.id }).catch(() => undefined);
		}
		if (!this.allowed(inbound)) {
			ctx.log.debug("telegram update denied by allowlist", { chatId: inbound.chatId, author: inbound.author?.id });
			// #279: a reply-keyboard label can pass the group mention filter without
			// addressing the bot, so an unaddressed group message must stay silent:
			// otherwise any member could make the bot post the deny/whitelist text.
			const isGroup = inbound.chat.type === "group" || inbound.chat.type === "supergroup";
			if (inbound.author?.id && (inbound.addressedToBot || !isGroup)) {
				const text =
					`⛔ Доступ не разрешён. Ваш Telegram ID: ${inbound.author.id}.\n` +
					`Чтобы добавить себя в вайтлист, попросите владельца выполнить в консоли: alive telegram whitelist add ${inbound.author.id}`;
				void api.sendMessage({
					chat_id: inbound.chatId,
					text,
					message_thread_id: inbound.topicId !== undefined ? Number(inbound.topicId) : undefined,
				}).catch((err) => ctx.log.warn("telegram deny message failed", { chatId: inbound.chatId, error: message(err) }));
			}
			return;
		}

		// Owner-only control command (#164): abort only the tool that is running
		// now. It never reaches the agent's context and never stops the run.
		if (parseAbortToolCommand(inbound.text) && this.isOwnerPrivateChat(inbound)) {
			await this.handleAbortToolCommand(inbound);
			return;
		}
		// #266: a reply-keyboard label arrives as ordinary text. Only an exact
		// match against an unanswered set in this chat turns it into a choice
		// event; a repeat press falls through as a normal message.
		if (!inbound.isEdit && (await this.applyReplyKeyboardChoice(inbound, update.message?.text))) return;
		// Edits are corrections, not new questions (#113): debounce them per message
		// and deliver one merged event for the whole burst instead of one run per
		// keystroke. `processInbound` receives the burst metadata for `meta.edits`.
		if (inbound.isEdit) {
			this.queueEdit(inbound);
			return;
		}
		await this.processInbound(inbound);
	}

	/** The operator is the human in their own private chat, never a group/channel. */
	private isOwnerPrivateChat(inbound: NormalizedInbound): boolean {
		return inbound.chat.type === "private" && !!inbound.author && String(inbound.author.id) === inbound.chatId;
	}

	/**
	 * `/abort_tool` from the owner: write the one-shot flag and answer in the
	 * same thread. The runtime consumes it on its next poll and returns the tool
	 * error to the agent; the run, its context and `stoppedBy` are untouched.
	 */
	private async handleAbortToolCommand(inbound: NormalizedInbound): Promise<void> {
		const ctx = this.ctx;
		const api = this.api;
		if (!ctx || !api) return;
		const runtime = snapshotRuntime(ctx.paths.stateDir);
		let text: string;
		if (!runtime?.alive) {
			text = "Агент не запущен: абортить нечего. Запрос не записан.";
		} else {
			const active = runtime.state.activeTool;
			writeToolAbortRequest(ctx.paths.stateDir, {
				source: "telegram",
				by: `telegram:${inbound.author?.id ?? inbound.chatId}`,
				...(runtime.state.runId ? { runId: runtime.state.runId } : {}),
			});
			text = active
				? `Запросил аборт текущего инструмента «${active.name}». Run продолжится: агент получит ошибку тула и пойдёт дальше.`
				: "Запросил аборт. Сейчас ни один инструмент не выполняется — запрос будет проигнорирован, run не тронут.";
		}
		await api.sendMessage({
			chat_id: inbound.chatId,
			text,
			message_thread_id: inbound.topicId !== undefined ? Number(inbound.topicId) : undefined,
		}).catch((error) => ctx.log.warn("telegram abort-tool reply failed", { chatId: inbound.chatId, error: message(error) }));
	}

	/**
	 * Is the agent actually being spoken to? (#116)
	 *
	 * Private chats and channels always are. In a group or supergroup only an
	 * explicit mention, a reply to one of the bot's messages, a command or an
	 * allowlisted peer-bot message counts; that is exactly what
	 * `expectsReply`/`addressedToBot` already encode in `normalizeUpdate`.
	 *
	 * `requireMentionInGroups: true` stays the stricter option: such messages are
	 * dropped before this point (no event *and* no history record). With the
	 * default `false` they are kept, but they never start a run.
	 */
	private addressedToAgent(inbound: NormalizedInbound): boolean {
		const group = inbound.chat.type === "group" || inbound.chat.type === "supergroup";
		if (!group) return true;
		return inbound.expectsReply || inbound.addressedToBot;
	}

	/**
	 * Persist one normalized inbound update as history + a durable event.
	 *
	 * Edits arrive here only through the debounce batch below, so `edit` is set
	 * when several corrections of one message collapsed into this event.
	 */
	private async processInbound(inbound: NormalizedInbound, edit?: EditBatchMeta): Promise<void> {
		const ctx = this.ctx;
		const api = this.api;
		const state = this.state;
		if (!ctx || !api || !state) return;

		try {
			let eventText = inbound.promptText;
			let historyText = inbound.text;
			let payload: Record<string, unknown> = inbound.payload;
			const photo = inbound.attachments.find((attachment) => attachment.kind === "photo");
			if (photo) {
				if (this.config.typingIndicator && inbound.expectsReply) this.startTyping(inbound.thread);
				const image = await this.saveInboundImage(photo, inbound.messageId, api, ctx);
				const annotation = imageAnnotation(image);
				eventText = `${eventText}\n\n${annotation}`;
				// The saved path is durable knowledge for later searches; transient failures
				// stay in the event text only.
				if (image.status === "saved") {
					historyText = `${historyText}\n\n${annotation}`;
					payload = { ...payload, image: { path: image.path, mime: image.mime, bytes: image.bytes } };
				}
			}

			const voice = inbound.attachments.find((attachment) => attachment.kind === "voice");
			if (voice) {
				if (this.config.typingIndicator && inbound.expectsReply) this.startTyping(inbound.thread);
				const transcriptionConfig = this.config.transcription;
				let transcription: VoiceTranscriptionResult;
				try {
					transcription = await this.transcribeVoice(voice, `${inbound.chatId}:${inbound.messageId}`, api, ctx, transcriptionConfig);
				} catch (err) {
					// Defence in depth: even an unexpected bug in the transcription pipeline
					// must leave the agent a marker instead of a voiceless event (#157).
					ctx.log.warn("telegram voice transcription failed", {
						attempts: 0,
						class: "unknown",
						reason: "transcription pipeline failed",
					});
					transcription = { status: "failed", reasonClass: "unknown", reason: "transcription pipeline failed" };
				}
				this.recordTranscriptionOutcome(transcription);
				const annotation = voiceAnnotation(transcription, transcriptionConfig);
				eventText = `${eventText}\n\n${annotation}`;
				// #157: history must carry the same marker as the event, otherwise an agent
				// reading the thread later sees only "(voice)" and may guess its content.
				historyText = `${historyText}\n\n${annotation}`;
				payload = {
					...payload,
					transcription: {
						provider: "groq",
						model: transcriptionConfig.model,
						status: transcription.status,
						...(transcription.status === "transcribed"
							? { text: transcription.text }
							: { reasonClass: transcription.reasonClass, reason: transcription.reason }),
					},
				};
			}

			const wake = this.addressedToAgent(inbound);
			if (!wake) {
				// #116: unaddressed group traffic stays durable (history + inbox) so the
				// agent can read the conversation later, but it must not spend a
				// full-context run on it. The runtime never wakes for `wake: false`.
				ctx.log.debug("unaddressed group message stored without waking the agent", {
					thread: inbound.thread,
					messageId: inbound.messageId,
				});
			}
			const event = ctx.userMessage({
				text: eventText,
				thread: inbound.thread,
				title: inbound.eventTitle,
				author: inbound.author?.name,
				authorId: inbound.author?.id,
				expectsReply: inbound.expectsReply,
				// Only an unaddressed group message opts out of starting a run; every
				// other event keeps the default (wake-worthy).
				...(wake ? {} : { wake: false }),
				// The store supports priorities and the prompt shows them. Edits are
				// deliberately low: a correction should join the pending batch rather
				// than compete with fresh human requests.
				priority: inbound.isEdit ? "low" : "normal",
				dedupeKey: inbound.dedupeKey,
				ts: inbound.ts,
				payload,
				meta: {
					chatId: inbound.chatId,
					chatTitle: inbound.chatLabel,
					chatType: inbound.chat.type,
					topicId: inbound.topicId,
					messageId: inbound.messageId,
					updateId: inbound.updateId,
					updateType: inbound.updateType,
					edited: inbound.isEdit,
					replyTo: inbound.replyToMessageId,
					...(edit
						? { edits: edit.edits, firstEditAt: edit.firstEditAt, editedAfterReply: edit.editedAfterReply }
						: {}),
				},
			});
			ctx.history.append({
				id: inbound.historyId,
				thread: inbound.thread,
				module: "telegram",
				direction: "inbound",
				ts: inbound.ts,
				author: inbound.author?.name,
				authorId: inbound.author?.id,
				text: historyText,
				messageId: inbound.messageId,
				replyTo: inbound.replyToMessageId,
				attachments: inbound.attachments,
				meta: {
					eventId: event.id,
					chatId: inbound.chatId,
					chatType: inbound.chat.type,
					chatTitle: inbound.chatLabel,
					username: inbound.chat.username,
					topicId: inbound.topicId,
					updateId: inbound.updateId,
					updateType: inbound.updateType,
					edited: inbound.isEdit,
					...(edit ? { edits: edit.edits, firstEditAt: edit.firstEditAt, editedAfterReply: edit.editedAfterReply } : {}),
				},
			});
			this.maybePrune(inbound.thread);
			ctx.history.upsertThread({
				thread: inbound.thread,
				module: "telegram",
				title: inbound.chatLabel,
				participants: inbound.author ? [inbound.author.name] : [],
				meta: {
					chatId: inbound.chatId,
					chatType: inbound.chat.type,
					chatTitle: inbound.chat.title,
					username: inbound.chat.username,
					topicId: inbound.topicId,
					lastMessageId: inbound.messageId,
				},
			});

			if (this.config.ackReaction && inbound.expectsReply && inbound.updateType === "message") {
				void api
					.setMessageReaction({
						chat_id: inbound.chatId,
						message_id: Number(inbound.messageId),
						reaction: [{ type: "emoji", emoji: this.config.ackReaction }],
					})
					.catch((err) => ctx.log.debug("telegram ack reaction failed", { error: message(err) }));
			}
			if (this.config.typingIndicator && inbound.expectsReply) this.startTyping(inbound.thread);

			this.counters.updates += 1;
			this.counters.inbound += 1;
			const current = state.load();
			state.patch({ inbound: current.inbound + 1, lastUpdateAt: Date.now() });
		} catch (err) {
			this.counters.errors += 1;
			ctx.log.error("telegram update handling failed", { updateId: inbound.updateId, error: message(err) });
		}
	}

	// ------------------------------------------------------------------
	// edit debouncing (#113)
	// ------------------------------------------------------------------

	/**
	 * Add one edit to its message's batch and (re)start the quiet window.
	 *
	 * Debounce is trailing-edge: every correction restarts the timer, so a burst
	 * of edits separated by less than `editDebounceMs` becomes one event that
	 * carries the final text. `editDebounceMs: 0` flushes after each edit while
	 * still tagging the event as an edit.
	 */
	private queueEdit(inbound: NormalizedInbound): void {
		const key = `${inbound.chatId}:${inbound.messageId}`;
		const existing = this.pendingEdits.get(key);
		if (existing) {
			existing.latest = inbound;
			existing.edits += 1;
			this.scheduleEditFlush(existing);
			return;
		}
		const batch: PendingEditBatch = {
			key,
			thread: inbound.thread,
			latest: inbound,
			edits: 1,
			firstEditAt: inbound.ts,
		};
		this.pendingEdits.set(key, batch);
		this.scheduleEditFlush(batch);
	}

	private scheduleEditFlush(batch: PendingEditBatch): void {
		if (batch.timer) clearTimeout(batch.timer);
		const delay = this.config.editDebounceMs;
		if (delay <= 0) {
			batch.timer = undefined;
			void this.flushEditBatch(batch.key);
			return;
		}
		batch.timer = setTimeout(() => {
			batch.timer = undefined;
			void this.flushEditBatch(batch.key);
		}, delay);
		batch.timer.unref?.();
	}

	/**
	 * Emit the merged batch once the quiet window elapsed.
	 *
	 * While a run is actively working on this thread the batch is not emitted
	 * yet: it keeps merging and retries in a moment. Once the run goes idle the
	 * event lands in the same durable pending batch and is claimed by that run's
	 * `idle`, so a second parallel run never starts (the runtime is single-run by
	 * construction). Edits are also emitted as `priority: "low"` — the store
	 * records the field and the prompt shows it, while the pending queue itself
	 * is still strict FIFO. `force` is used from `stop()` to flush instead of
	 * losing the last window.
	 */
	private async flushEditBatch(key: string, force = false): Promise<void> {
		const batch = this.pendingEdits.get(key);
		if (!batch) return;
		if (batch.timer) clearTimeout(batch.timer);
		batch.timer = undefined;
		if (this.stopped && !force) {
			this.pendingEdits.delete(key);
			return;
		}
		if (!force && this.threadHasWorkingRun(batch.thread)) {
			this.retryEditFlush(batch);
			return;
		}
		this.pendingEdits.delete(key);
		const { inbound, edit } = this.mergeEditBatch(batch);
		await this.processInbound(inbound, edit);
	}

	private retryEditFlush(batch: PendingEditBatch): void {
		batch.timer = setTimeout(() => {
			batch.timer = undefined;
			void this.flushEditBatch(batch.key);
		}, TELEGRAM_EDIT_RUN_RETRY_MS);
		batch.timer.unref?.();
	}

	/** Is the runtime currently running the model for this thread (not idling)? */
	private threadHasWorkingRun(thread: string): boolean {
		const ctx = this.ctx;
		if (!ctx) return false;
		const status = ctx.runtimeStatus();
		if (status.status !== "working") return false;
		return (ctx.currentThreads?.() ?? []).includes(thread);
	}

	/** Latest text of the batch plus the counters and the after-answer marker. */
	private mergeEditBatch(batch: PendingEditBatch): { inbound: NormalizedInbound; edit: EditBatchMeta } {
		const inbound: NormalizedInbound = { ...batch.latest, payload: { ...batch.latest.payload } };
		const editedAfterReply = this.hasRepliedTo(batch.thread, inbound.messageId);
		if (editedAfterReply) {
			inbound.promptText += "\n(правка после ответа: это сообщение изменено после того, как агент уже ответил; отвечай только если новая версия явно адресована боту)";
			// An edit after the answer is a correction, never a renewed obligation.
			// Only an explicit mention / reply-to-bot keeps `expectsReply` true.
			if (!inbound.addressedToBot) inbound.expectsReply = false;
		}
		const edit: EditBatchMeta = { edits: batch.edits, firstEditAt: batch.firstEditAt, editedAfterReply };
		inbound.payload = {
			...inbound.payload,
			edits: edit.edits,
			firstEditAt: edit.firstEditAt,
			editedAfterReply: edit.editedAfterReply,
		};
		return { inbound, edit };
	}

	/**
	 * Did the agent already send a message that is a Telegram reply to this one?
	 *
	 * The outbound history record keeps `replyTo` as the Telegram message id when
	 * `send_message` used `reply_to` (a raw id or an event id resolved through
	 * history), which is the only durable evidence that the answer belongs to
	 * this exact message.
	 */
	private hasRepliedTo(thread: string, messageId: string): boolean {
		const history = this.ctx?.history;
		if (!history) return false;
		return history
			.query({ thread, direction: "outbound", limit: 200, order: "desc" })
			.some((record) => record.replyTo === messageId);
	}

	/**
	 * Save the largest photo of an incoming message into the workspace so the agent
	 * can read it without spending a tool round-trip on `download_file`.
	 *
	 * Photos only: documents (including image PDFs), stickers and voice notes keep
	 * their existing on-demand behaviour. A failure here is reported in the event
	 * text but never drops the message.
	 */
	private async saveInboundImage(
		photo: HistoryAttachment,
		messageId: string,
		api: TelegramApi,
		ctx: ModuleContext,
	): Promise<InboundImageResult> {
		if (!photo.fileId) return { status: "failed", reason: "Telegram photo attachment has no file id" };
		if (photo.size !== undefined && photo.size > TELEGRAM_IMAGE_MAX_BYTES) return { status: "too_large" };
		const mime = imageMime(photo);
		// One budget for the metadata call and the streamed download, aborted with the module.
		const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(TELEGRAM_IMAGE_TIMEOUT_MS)]);
		const fileId = photo.fileId;
		try {
			const file = await this.retryRead("telegram getFile", signal, () =>
				api.getFile({ file_id: fileId }, { timeoutMs: TELEGRAM_IMAGE_TIMEOUT_MS, signal }),
			);
			if (file.file_size !== undefined && file.file_size > TELEGRAM_IMAGE_MAX_BYTES) return { status: "too_large" };
			const filePath = file.file_path;
			if (!filePath) return { status: "failed", reason: "Telegram did not provide a file path" };
			const data = await this.retryRead("telegram downloadFile", signal, () =>
				api.downloadFile(filePath, { maxBytes: TELEGRAM_IMAGE_MAX_BYTES, signal }),
			);
			const relativePath = imageRelativePath(messageId, photo.fileUniqueId, mime);
			if (ctx.workspaceFiles) {
				await ctx.workspaceFiles.writeFile(path.posix.join(ctx.workspaceFiles.rootDir, relativePath), data);
			} else {
				const target = path.join(ctx.paths.workspaceDir, relativePath);
				ensureDir(path.dirname(target));
				fs.writeFileSync(target, data);
			}
			return { status: "saved", path: relativePath, mime, bytes: data.length };
		} catch (err) {
			// The byte cap also fires while streaming, after the metadata size check.
			if (err instanceof TelegramFileTooLargeError) return { status: "too_large" };
			const reason = imageFailureReason(err);
			ctx.log.warn("telegram image save failed", { reason, messageId });
			return { status: "failed", reason };
		}
	}

	/**
	 * Download one voice note and transcribe it, with a bounded retry policy.
	 *
	 * Only transient failures are retried (`transcriptionRetries`, default 2 →
	 * at most three attempts) with exponential backoff and jitter. Auth errors,
	 * exhausted quota, unsupported audio and size problems fail on the first
	 * attempt. A provider daily-quota error also persists a marker so the rest of
	 * the day's voice notes are delivered without a transcript (#117).
	 *
	 * Logging contract: per-attempt detail is `debug` only; one message produces
	 * exactly one `warn` summary line (or one quota-pause/cooldown line), and
	 * model, key or audio never appear in it.
	 *
	 * Any 429 (not only the daily quota) pauses the provider for the whole process
	 * until `retry-after` (#136): a replayed update, a restarted worker or the next
	 * voice note then costs no request at all. One attachment is attempted at most
	 * once per window, so a replayed message never re-downloads or re-transcribes.
	 */
	private async transcribeVoice(
		voice: HistoryAttachment,
		messageKey: string,
		api: TelegramApi,
		ctx: ModuleContext,
		config: TelegramTranscriptionConfig,
	): Promise<VoiceTranscriptionResult> {
		// An explicit switch plus an explicit key keep voice audio from leaving the host
		// just because some unrelated feature happens to export the same env variable.
		if (!config.enabled) {
			return { status: "disabled", reasonClass: "disabled", reason: "modules.telegram.transcription.enabled=false" };
		}
		if (!config.apiKeyEnv) {
			return { status: "disabled", reasonClass: "disabled", reason: "modules.telegram.transcription.apiKeyEnv is empty" };
		}
		const apiKey = this.transcriptionKey(config.apiKeyEnv);
		if (!apiKey) {
			return { status: "not_configured", reasonClass: "not_configured", reason: `set ${config.apiKeyEnv} in the host environment` };
		}
		if (!voice.fileId) {
			return { status: "failed", reasonClass: "unsupported", reason: "Telegram voice attachment has no file id" };
		}
		if (voice.size !== undefined && voice.size > config.maxBytes) {
			return { status: "too_large", reasonClass: "too_large", reason: `file exceeds the ${mibLabel(config.maxBytes)} limit` };
		}

		// #136: a replayed update must not buy a second download or a second request.
		const previous = this.recentVoiceAttempt(messageKey, voice.fileId);
		if (previous) {
			ctx.log.debug("telegram voice transcription skipped: this attachment was already attempted", {
				messageId: messageKey,
				status: previous.status,
			});
			return previous;
		}

		// The provider already said "daily quota is gone" today: every further
		// request would burn attempts and degrade the API for everyone.
		if (this.transcriptionQuotaBlock(config)) {
			ctx.log.debug("telegram voice transcription skipped: provider daily quota is exhausted", {
				day: this.transcriptionQuotaDay(),
			});
			return { status: "quota_exhausted", reasonClass: "quota", reason: "provider daily quota exhausted; skipped until the quota resets" };
		}

		// #136: any 429 pauses the provider globally, so this skip costs no request.
		const cooldown = this.transcriptionCooldownBlock(config);
		if (cooldown) {
			this.noteTranscriptionCooldownSkip(ctx, cooldown);
			return { status: "rate_limited", reasonClass: "rate_limit", reason: "provider rate limit", until: cooldown.until };
		}

		const maxAttempts = 1 + Math.max(0, Math.min(this.config.transcriptionRetries, MAX_TRANSCRIPTION_RETRIES));
		const baseDelayMs = this.config.transcriptionRetryDelayMs;
		let attempt = 0;
		let audio: Uint8Array | undefined;
		let failure: TranscriptionFailure = { class: "unknown", reason: "request failed", retryable: false, dailyQuota: false };

		while (attempt < maxAttempts) {
			attempt += 1;
			// One timeout budget per attempt: retries must not be squeezed into the
			// budget of the first request.
			const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(config.timeoutMs)]);
			try {
				if (!audio) {
					const fileId = voice.fileId;
					const file = await this.retryRead("telegram getFile", signal, () =>
						api.getFile({ file_id: fileId }, { timeoutMs: config.timeoutMs, signal }),
					);
					if (file.file_size !== undefined && file.file_size > config.maxBytes) {
						return { status: "too_large", reasonClass: "too_large", reason: `file exceeds the ${mibLabel(config.maxBytes)} limit` };
					}
					const filePath = file.file_path;
					if (!filePath) throw new VoiceAttachmentError("Telegram did not provide a file path");
					audio = await this.retryRead("telegram downloadFile", signal, () =>
						api.downloadFile(filePath, { maxBytes: config.maxBytes, signal }),
					);
				}
				const text = await transcribeWithGroq({
					apiKey,
					audio,
					mimeType: voice.mime,
					model: config.model,
					maxBytes: config.maxBytes,
					signal,
					timeoutMs: config.timeoutMs,
				});
				// The provider answered again: the recorded pause is over.
				this.clearTranscriptionCooldown(config, ctx);
				return this.rememberVoiceAttempt(messageKey, voice.fileId, { status: "transcribed", text });
			} catch (err) {
				// The byte cap also fires while streaming, after the update's own size check.
				if (err instanceof TelegramFileTooLargeError) {
					return { status: "too_large", reasonClass: "too_large", reason: `file exceeds the ${mibLabel(config.maxBytes)} limit` };
				}
				if (err instanceof VoiceAttachmentError) {
					failure = { class: "unsupported", reason: err.message, retryable: false, dailyQuota: false };
					break;
				}
				failure = this.classifyVoiceFailure(err);
				if (failure.dailyQuota) {
					// Record the stop before returning: later messages skip the provider.
					this.markTranscriptionQuota(config, ctx, failure);
					return { status: "quota_exhausted", reasonClass: "quota", reason: failure.reason };
				}
				// #136: any 429 pauses the provider for the whole process, even when this
				// message will not retry it.
				const cooldownUntil = failure.class === "rate_limit" ? this.markTranscriptionCooldown(config, ctx, failure) : undefined;
				const retryAfterMs = failure.retryAfterMs;
				const retrying =
					failure.retryable &&
					attempt < maxAttempts &&
					!this.abort.signal.aborted &&
					(retryAfterMs === undefined || retryAfterMs <= GROQ_TRANSCRIPTION_MAX_RETRY_AFTER_MS);
				if (!retrying) {
					// A rate limit is a pause, not a lost transcript: say when it can be retried.
					if (cooldownUntil !== undefined) {
						return { status: "rate_limited", reasonClass: "rate_limit", reason: failure.reason, until: cooldownUntil };
					}
					break;
				}
				const waitMs =
					retryAfterMs !== undefined
						? Math.min(Math.max(retryAfterMs, 0), GROQ_TRANSCRIPTION_MAX_RETRY_AFTER_MS)
						: jitter(Math.min(baseDelayMs * 2 ** (attempt - 1), TRANSCRIPTION_BACKOFF_MAX_MS));
				// Per-attempt detail is debug-only: the incident was 7959 identical
				// warning lines for one recording.
				ctx.log.debug("telegram voice transcription attempt failed", {
					attempt,
					attempts: maxAttempts,
					class: failure.class,
					reason: failure.reason,
					retryInMs: waitMs,
				});
				await sleep(waitMs, this.abort.signal);
				// A shutdown during the backoff must not start one more request.
				if (this.abort.signal.aborted) break;
			}
		}

		ctx.log.warn("telegram voice transcription failed", {
			attempts: attempt,
			class: failure.class,
			reason: failure.reason,
		});
		return this.rememberVoiceAttempt(messageKey, voice.fileId, {
			status: "failed",
			reasonClass: failureReasonClass(failure.class),
			reason: failure.reason,
		});
	}

	/** Classify one failed attempt: provider errors carry their own classification. */
	private classifyVoiceFailure(err: unknown): TranscriptionFailure {
		if (err instanceof TelegramApiError) {
			const reason = err.errorCode !== undefined ? `Telegram returned HTTP/API ${err.errorCode}` : "Telegram file download failed";
			// A request that never reached Telegram (reset, DNS, timeout) is transient.
			if (err.network) return { class: "network", reason, retryable: true, dailyQuota: false };
			if (err.errorCode === 429 || (err.errorCode !== undefined && err.errorCode >= 500)) {
				return {
					class: err.errorCode === 429 ? "rate_limit" : "provider_unavailable",
					reason,
					retryable: true,
					dailyQuota: false,
					retryAfterMs: err.retryAfterSec !== undefined ? err.retryAfterSec * 1000 : undefined,
				};
			}
			return { class: "unsupported", reason, retryable: false, dailyQuota: false };
		}
		return classifyTranscriptionFailure(err, { aborted: this.abort.signal.aborted });
	}

	/** UTC day key: provider daily quotas reset on the UTC day, not the local one. */
	private transcriptionQuotaDay(now = Date.now()): string {
		return new Date(now).toISOString().slice(0, 10);
	}

	/** Fingerprint of the transcription settings a quota stop was recorded with. */
	private transcriptionQuotaSignature(config: TelegramTranscriptionConfig): string {
		return [
			this.config.transcriptionRetries,
			this.config.transcriptionRetryDelayMs,
			config.apiKeyEnv,
			config.model,
			config.maxBytes,
			config.timeoutMs,
		].join("|");
	}

	/**
	 * The active quota marker, if any. A marker from an earlier day or from a
	 * different transcription configuration is stale: it is dropped so the next
	 * voice note is attempted again (reset on day change / config change).
	 */
	private transcriptionQuotaBlock(config: TelegramTranscriptionConfig): TelegramTranscriptionQuota | undefined {
		const state = this.state;
		if (!state) return undefined;
		let marker: TelegramTranscriptionQuota | undefined;
		try {
			marker = state.load().transcriptionQuota;
		} catch {
			return undefined;
		}
		if (!marker || typeof marker.day !== "string" || typeof marker.signature !== "string") return undefined;
		if (marker.day === this.transcriptionQuotaDay() && marker.signature === this.transcriptionQuotaSignature(config)) return marker;
		try {
			state.patch({ transcriptionQuota: undefined });
		} catch {
			// Best effort: an unreadable state file must not block transcription.
		}
		return undefined;
	}

	/** Persist the day-long stop and say so exactly once. */
	private markTranscriptionQuota(config: TelegramTranscriptionConfig, ctx: ModuleContext, failure: TranscriptionFailure): void {
		const marker: TelegramTranscriptionQuota = {
			day: this.transcriptionQuotaDay(),
			at: Date.now(),
			signature: this.transcriptionQuotaSignature(config),
			reason: failure.reason,
		};
		// The one loud line for this event: the earlier attempts were debug-only.
		ctx.log.warn("telegram voice transcription paused until the provider quota resets", {
			day: marker.day,
			class: failure.class,
			reason: failure.reason,
		});
		try {
			this.state?.patch({ transcriptionQuota: marker });
		} catch (err) {
			ctx.log.warn("telegram voice transcription quota marker could not be persisted", { error: message(err) });
		}
	}

	/** Drop a quota marker left by an earlier day or by older transcription settings. */
	private resetStaleTranscriptionQuota(ctx: ModuleContext): void {
		const marker = this.state?.load().transcriptionQuota;
		if (!marker) return;
		if (marker.day === this.transcriptionQuotaDay() && marker.signature === this.transcriptionQuotaSignature(this.config.transcription)) return;
		try {
			this.state?.patch({ transcriptionQuota: undefined });
			ctx.log.debug("telegram voice transcription quota marker reset", { day: marker.day });
		} catch {
			// Best effort: the marker is re-read on the next voice note anyway.
		}
	}

	/**
	 * The active provider cooldown, if any (#136).
	 *
	 * Unlike the day-long quota marker this one expires at `until`, which is the
	 * provider's `retry-after` (an hourly audio budget resets within the hour).
	 * An expired or foreign-configuration marker is dropped on read.
	 */
	private transcriptionCooldownBlock(config: TelegramTranscriptionConfig): TelegramTranscriptionCooldown | undefined {
		const state = this.state;
		if (!state) return undefined;
		let marker: TelegramTranscriptionCooldown | undefined;
		try {
			marker = state.load().transcriptionCooldown;
		} catch {
			return undefined;
		}
		if (!marker || typeof marker.until !== "number" || typeof marker.signature !== "string") return undefined;
		if (marker.until > Date.now() && marker.signature === this.transcriptionQuotaSignature(config)) return marker;
		try {
			state.patch({ transcriptionCooldown: undefined });
		} catch {
			// Best effort: an unreadable state file must not block transcription.
		}
		return undefined;
	}

	/**
	 * Start or extend the shared provider cooldown and report it at a bounded rate.
	 *
	 * The loud line is emitted once when the pause starts and then at most once per
	 * `TRANSCRIPTION_COOLDOWN_NOTICE_MS`; every other skip is debug (#136). Without
	 * that bound the incident produced thousands of identical warnings.
	 */
	private markTranscriptionCooldown(config: TelegramTranscriptionConfig, ctx: ModuleContext, failure: TranscriptionFailure): number {
		const now = Date.now();
		const durationMs = failure.retryAfterMs !== undefined ? Math.max(failure.retryAfterMs, 1_000) : TRANSCRIPTION_DEFAULT_COOLDOWN_MS;
		let existing: TelegramTranscriptionCooldown | undefined;
		try {
			existing = this.state?.load().transcriptionCooldown;
		} catch {
			existing = undefined;
		}
		const active = existing !== undefined && existing.until > now ? existing : undefined;
		const marker: TelegramTranscriptionCooldown = {
			until: Math.max(now + durationMs, active?.until ?? 0),
			at: active?.at ?? now,
			reason: failure.reason,
			signature: this.transcriptionQuotaSignature(config),
			kind: "rate_limit",
		};
		try {
			this.state?.patch({ transcriptionCooldown: marker });
		} catch (err) {
			ctx.log.warn("telegram voice transcription cooldown could not be persisted", { error: message(err) });
		}
		const detail = {
			class: failure.class,
			reason: failure.reason,
			waitMs: marker.until - now,
			until: iso(marker.until),
		};
		if (now - this.lastTranscriptionNoticeAt >= TRANSCRIPTION_COOLDOWN_NOTICE_MS) {
			this.lastTranscriptionNoticeAt = now;
			ctx.log.warn("telegram voice transcription paused by the provider rate limit", detail);
		} else {
			ctx.log.debug("telegram voice transcription rate limit extended", detail);
		}
		return marker.until;
	}

	/** One bounded line while the cooldown keeps skipping voice notes. */
	private noteTranscriptionCooldownSkip(ctx: ModuleContext, cooldown: TelegramTranscriptionCooldown): void {
		const now = Date.now();
		const detail = { until: iso(cooldown.until), remainingMs: Math.max(0, cooldown.until - now), reason: cooldown.reason };
		if (now - this.lastTranscriptionNoticeAt < TRANSCRIPTION_COOLDOWN_NOTICE_MS) {
			ctx.log.debug("telegram voice transcription skipped: provider rate limit cooldown is active", detail);
			return;
		}
		this.lastTranscriptionNoticeAt = now;
		ctx.log.warn("telegram voice transcription still paused by the provider rate limit", detail);
	}

	/** The provider accepted a request again: drop the pause recorded for this configuration. */
	private clearTranscriptionCooldown(config: TelegramTranscriptionConfig, ctx: ModuleContext): void {
		let marker: TelegramTranscriptionCooldown | undefined;
		try {
			marker = this.state?.load().transcriptionCooldown;
		} catch {
			return;
		}
		if (!marker || marker.signature !== this.transcriptionQuotaSignature(config)) return;
		try {
			this.state?.patch({ transcriptionCooldown: undefined });
			ctx.log.debug("telegram voice transcription cooldown cleared", { until: iso(marker.until) });
		} catch {
			// Best effort: the marker is re-read on the next voice note anyway.
		}
	}

	/** Update #157 transcription health. A success never overwrites failure fields. */
	private recordTranscriptionOutcome(result: VoiceTranscriptionResult): void {
		if (result.status === "transcribed") {
			this.transcriptionCounters.attempted += 1;
			this.transcriptionCounters.transcribed += 1;
			return;
		}
		if (result.status === "disabled") return;
		this.transcriptionCounters.attempted += 1;
		this.transcriptionCounters.failed += 1;
		this.transcriptionCounters.lastFailureAt = Date.now();
		this.transcriptionCounters.lastFailureReason = result.reasonClass;
	}

	/** Outcome of a recent voice attempt, keyed by message first and by file id second. */
	private recentVoiceAttempt(messageKey: string, fileId: string | undefined): VoiceTranscriptionResult | undefined {
		const now = Date.now();
		for (const [key, entry] of this.recentVoiceAttempts) {
			if (now - entry.at > TRANSCRIPTION_REPEAT_WINDOW_MS) this.recentVoiceAttempts.delete(key);
		}
		return this.recentVoiceAttempts.get(`m:${messageKey}`)?.result ?? (fileId ? this.recentVoiceAttempts.get(`f:${fileId}`)?.result : undefined);
	}

	/**
	 * Remember a settled attempt for a bounded window so a replay costs nothing (#136).
	 *
	 * Only a transcript or a real failure is cached: a pause (`rate_limited`,
	 * `quota_exhausted`) is already enforced by its persisted marker, and once that
	 * pause expires the recording should be attempted again.
	 */
	private rememberVoiceAttempt(messageKey: string, fileId: string | undefined, result: VoiceTranscriptionResult): VoiceTranscriptionResult {
		const at = Date.now();
		this.recentVoiceAttempts.set(`m:${messageKey}`, { at, result });
		if (fileId) this.recentVoiceAttempts.set(`f:${fileId}`, { at, result });
		while (this.recentVoiceAttempts.size > TRANSCRIPTION_REPEAT_CACHE_LIMIT) {
			const oldest = this.recentVoiceAttempts.keys().next().value;
			if (oldest === undefined) break;
			this.recentVoiceAttempts.delete(oldest);
		}
		return result;
	}

	private allowed(inbound: NormalizedInbound): boolean {
		if (this.config.allowedChatIds.length > 0) {
			const allowed = this.config.allowedChatIds.map(String);
			if (!allowed.includes(inbound.chatId)) return false;
		}
		if (!inbound.author) return false;
		if (inbound.author.isBot) {
			return this.config.allowedBotIds.map(String).includes(inbound.author.id) && inbound.expectsReply;
		}
		const allowed = new Set([
			...this.config.allowedUserIds.map(String),
			...(this.allowlist?.list() ?? []),
		]);
		return allowed.has(inbound.author.id);
	}

	// ------------------------------------------------------------------
	// outbound
	// ------------------------------------------------------------------

	private async send(message: OutgoingMessage): Promise<TelegramSentMessage[]> {
		const ctx = this.ctx;
		if (!ctx) throw new Error("telegram module is not started");
		// One masking context per message: repeated secrets share an id across text,
		// caption and the follow-up remainder.
		const context = new MaskContext();
		const text = maskSecrets(message.text, ctx.config.secrets, process.env, context);
		// `format` is an explicit opt-in. Without it the message goes out exactly
		// as before: the configured parse mode sees the text untouched.
		const format = message.format;
		const rendered = format === "markdown" ? renderMarkdownToHtml(text) : text;
		const parseMode = format === "markdown" || format === "html" ? "HTML" : format === "plain" ? undefined : this.config.parseMode || undefined;
		const plainFallback = (value: string): string => (format === "markdown" || format === "html" ? htmlToPlainText(value) : value);
		const ref = resolveThreadRef(message.thread);
		const api = this.requireApi();
		const topicId = ref.topicId !== undefined ? Number(ref.topicId) : undefined;
		const threadId = Number.isFinite(topicId) ? topicId : undefined;
		const replyTo = this.resolveReplyTo(message);
		// Reply surfaces are validated before the first API call too: an oversize
		// callback payload, a mixing of buttons/choices/keyboard or a disallowed
		// group link must not leave half a message behind.
		validateChoiceInputs({ choices: message.choices, buttons: message.buttons, keyboard: message.keyboard });
		validateOutgoingButtons(message.buttons, {
			thread: message.thread,
			chatType: ctx.history.thread(message.thread)?.meta?.chatType as string | undefined,
			allowUrlButtonsInGroups: this.config.allowUrlButtonsInGroups,
		});
		const choiceOptions = message.choices ?? (message.keyboard ? replyKeyboardOptions(message.keyboard) : undefined);
		const choiceSource = message.choices ? "inline" : message.keyboard ? "reply_keyboard" : undefined;
		const choiceSetId = choiceOptions ? newChoiceSetId() : undefined;
		const replyMarkup = message.choices && choiceSetId
			? choicesToReplyMarkup(choiceSetId, message.choices)
			: message.keyboard
				? replyKeyboardToReplyMarkup(message.keyboard)
				: buttonsToReplyMarkup(message.buttons);
		const buttonSummary = buttonHistorySummary(message.buttons);
		// Attachments are read and limit-checked before the first API call: an
		// unreadable or oversize file must not leave half a message in the chat.
		const uploads = await this.prepareAttachments(ctx, message.attachments);
		// Split before persisting the set: the keyboard rides on the last chunk, and
		// the stored text must be that chunk, not the whole (possibly long) message.
		const htmlFormat = format === "markdown" || format === "html";
		const textChunks = htmlFormat
			? splitHtml(rendered, this.config.maxMessageChars)
			: splitMessage(text, this.config.maxMessageChars);
		const captions = uploads.length > 0
			? htmlFormat
				? splitHtml(rendered, TELEGRAM_CAPTION_MAX_CHARS)
				: splitMessage(text, TELEGRAM_CAPTION_MAX_CHARS)
			: [];
		const followUps = captions.slice(1);
		// The keyboard is attached to the last follow-up chunk, else the last (only)
		// upload caption, else the last text chunk.
		const lastUploadCaption = uploads.length === 1 ? (captions[0] ?? "") : "";
		const keyboardText = uploads.length > 0
			? followUps.length > 0
				? (followUps[followUps.length - 1] ?? "")
				: lastUploadCaption
			: (textChunks[textChunks.length - 1] ?? "");
		// Persist the set before the send so a press that lands immediately after
		// the API accepted the message can still be resolved. `messageId` is filled
		// in once Telegram returns it.
		let choiceSet: ChoiceSet | undefined;
		if (choiceSetId && choiceOptions && choiceSource) {
			choiceSet = this.choiceStore?.create({
				setId: choiceSetId,
				chatId: ref.chatId,
				thread: message.thread,
				text: keyboardText,
				...(parseMode ? { parseMode } : {}),
				options: choiceOptions,
				source: choiceSource,
			});
		}
		const sent: Array<{
			result: TelegramSentMessage;
			text: string;
			attachment?: PreparedUpload;
			buttons?: ButtonHistorySummary;
		}> = [];
		let replyUsed = false;
		const nextReplyTo = () => (replyUsed ? undefined : ((replyUsed = true), replyTo));
		// One stable idempotency key per outbox message part. Recovery of a message
		// whose first attempt crashed must not send an already-accepted part again.
		const idempotencyBase = message.deliveryKey ?? message.id ?? `${message.runId}:${message.ts}`;
		const partKey = (index: number) => `${idempotencyBase}:${index}`;

		if (uploads.length > 0) {
			// Telegram captions are limited to 1024 characters; the remainder becomes
			// ordinary text messages so no part of the reply is lost. Only the first
			// attachment carries the caption (one file per `send_message` today).
			for (const [index, upload] of uploads.entries()) {
				const caption = index === 0 ? captions[0] ?? "" : "";
				const carriesButtons = index === uploads.length - 1 && followUps.length === 0 && replyMarkup !== undefined;
				const params = {
					chat_id: ref.chatId,
					file: { data: upload.data, name: upload.name, mime: upload.mime },
					field: upload.kind,
					caption: caption || undefined,
					message_thread_id: threadId,
					reply_to_message_id: nextReplyTo(),
					reply_markup: carriesButtons ? replyMarkup : undefined,
				};
				const result = await this.sendPart(partKey(index), ref.chatId, message.thread, async () => {
					try {
						return await api.sendFile({ ...params, parse_mode: parseMode });
					} catch (err) {
						if (parseMode && isParseModeError(err)) {
							ctx.log.warn("telegram rejected the caption markup; resending as plain text", {
								thread: message.thread,
								format: format ?? "config",
								parseMode,
								snippet: messageSnippet(text),
							});
							return api.sendFile({ ...params, caption: params.caption ? plainFallback(params.caption) : params.caption, parse_mode: undefined });
						}
						throw err;
					}
				}, "telegram sendFile");
				if (result) {
					sent.push({
						result,
						text: caption || `[${upload.kind}: ${upload.name}]`,
						attachment: upload,
						...(carriesButtons && buttonSummary ? { buttons: buttonSummary } : {}),
					});
				}
			}
			for (const [index, chunk] of followUps.entries()) {
				const carriesButtons = index === followUps.length - 1 && replyMarkup !== undefined;
				const result = await this.sendPart(partKey(uploads.length + index), ref.chatId, message.thread, () =>
					this.sendTextChunk(ctx, api, ref.chatId, threadId, chunk, nextReplyTo(), carriesButtons ? replyMarkup : undefined, parseMode, text, format),
					"telegram sendMessage",
				);
				if (result) sent.push({ result, text: chunk, ...(carriesButtons && buttonSummary ? { buttons: buttonSummary } : {}) });
			}
		} else {
			for (const [index, chunk] of textChunks.entries()) {
				const carriesButtons = index === textChunks.length - 1 && replyMarkup !== undefined;
				const result = await this.sendPart(partKey(index), ref.chatId, message.thread, () =>
					this.sendTextChunk(ctx, api, ref.chatId, threadId, chunk, nextReplyTo(), carriesButtons ? replyMarkup : undefined, parseMode, text, format),
					"telegram sendMessage",
				);
				if (result) sent.push({ result, text, ...(carriesButtons && buttonSummary ? { buttons: buttonSummary } : {}) });
			}
		}

		this.stopTyping(message.thread);
		if (choiceSet && sent.length > 0) {
			const keyboardMessageId = sent[sent.length - 1]!.result.message_id;
			try {
				this.choiceStore?.setMessageId(choiceSet.setId, keyboardMessageId);
			} catch (err) {
				ctx.log.warn("telegram choice set message id could not be saved", {
					setId: choiceSet.setId,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		const outboundAt = Date.now();
		for (const [index, entry] of sent.entries()) {
			ctx.history.append({
				id: `telegram:${ref.chatId}:${entry.result.message_id}`,
				thread: message.thread,
				module: "telegram",
				direction: "outbound",
				ts: outboundAt,
				author: this.botName ?? "agent",
				authorId: this.botId !== undefined ? String(this.botId) : undefined,
				text: entry.text,
				messageId: String(entry.result.message_id),
				replyTo: index === 0 && replyTo !== undefined ? String(replyTo) : undefined,
				...(entry.attachment ? { attachments: [historyAttachment(entry.attachment)] } : {}),
				meta: {
					agentMessageId: message.id,
					part: index + 1,
					parts: sent.length,
					chatId: ref.chatId,
					topicId: ref.topicId,
					...(entry.buttons ? { buttons: entry.buttons } : {}),
				},
			});
		}
		this.counters.outbound += sent.length;
		const state = this.state;
		if (state) {
			const current = state.load();
			state.patch({ outbound: current.outbound + sent.length });
		}
		ctx.log.info("telegram message sent", {
			thread: message.thread,
			parts: sent.length,
			chars: text.length,
			format: format ?? "config",
			attachments: uploads.map((upload) => `${upload.kind}:${upload.name}`),
			// Button labels/kind are safe; callback payload values are never logged.
			buttons: message.buttons?.reduce((total, row) => total + row.length, 0) ?? 0,
			choices: message.choices?.length ?? 0,
			keyboardRows: message.keyboard?.rows.length ?? 0,
		});
		return sent.map((entry) => entry.result);
	}

	/**
	 * Send one message part at most once across a crash.
	 *
	 * The Bot API offers no idempotency key, so `sending` is persisted before the
	 * call. A crash leaves the part `sending`; recovery logs and skips it instead
	 * of risking a duplicate in the chat. Definite API rejections and network
	 * failures that never reached Telegram are marked `failed` and stay retryable.
	 */
	private async sendPart(
		key: string,
		chatId: string,
		thread: string,
		send: () => Promise<TelegramSentMessage>,
		label = "telegram send",
	): Promise<TelegramSentMessage | undefined> {
		const ledger = this.deliveryLedger;
		const prior = ledger?.shouldSkip(key);
		if (prior) {
			this.ctx?.log.warn("telegram suppressed a duplicate message part after an interrupted delivery", {
				thread,
				part: key,
				state: prior.state,
				messageId: prior.messageId,
			});
			return undefined;
		}
		ledger?.markSending(key, chatId);
		try {
			// A send is retried only when Telegram certainly did not accept it
			// (transport failure) or explicitly asked to slow down (429): repeating a
			// 5xx after a possible write could post a duplicate. `retry_after` is
			// honoured by the shared classifier.
			const sent = await withRetries(send, {
				attempts: 3,
				baseDelayMs: 500,
				maxDelayMs: 5_000,
				label,
				log: this.ctx?.log,
				signal: this.abort.signal,
				shouldRetry: shouldRetryTelegramSend,
			});
			ledger?.markSent(key, chatId, sent.message_id);
			return sent;
		} catch (err) {
			const network = err instanceof TelegramApiError && err.network;
			const rejected = err instanceof TelegramApiError && !err.network && err.errorCode !== undefined && err.errorCode < 500;
			// Anything else is ambiguous (e.g. a 5xx after the write): leaving it
			// `sending` chooses no duplicate over possible loss.
			if (network || rejected) ledger?.markFailed(key, chatId, message(err));
			throw err;
		}
	}

	/**
	 * Retry a read-only Bot API call (`getFile`, `downloadFile`).
	 *
	 * Reads have no side effects, so network hiccups, 429 and 5xx are repeatable.
	 * Abort (module stop or the per-call timeout) is never retried.
	 */
	private retryRead<T>(label: string, signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
		return withRetries(operation, {
			attempts: 2,
			baseDelayMs: 500,
			maxDelayMs: 2_000,
			label,
			log: this.ctx?.log,
			signal,
		});
	}

	/** One text chunk of an outbound message, with the plain-text fallback for broken markup. */
	private async sendTextChunk(
		ctx: ModuleContext,
		api: TelegramApi,
		chatId: string,
		threadId: number | undefined,
		text: string,
		replyTo: number | undefined,
		replyMarkup?: unknown,
		parseMode?: string,
		sourceText = "",
		format?: MessageFormat,
	): Promise<TelegramSentMessage> {
		const base: SendMessageParams = {
			chat_id: chatId,
			text,
			message_thread_id: threadId,
			disable_web_page_preview: !this.config.linkPreview,
			reply_to_message_id: replyTo,
			allow_sending_without_reply: true,
			...(replyMarkup !== undefined ? { reply_markup: replyMarkup } : {}),
		};
		try {
			return await api.sendMessage({ ...base, parse_mode: parseMode });
		} catch (err) {
			if (parseMode && isParseModeError(err)) {
				// The failure is almost always one broken entity, not the whole message.
				// Log a short piece of the source so the culprit can be found without
				// dumping the whole reply into the log.
				ctx.log.warn("telegram rejected the message markup; resending as plain text", {
					thread: `telegram:${chatId}`,
					format: format ?? "config",
					parseMode,
					snippet: messageSnippet(sourceText || text),
				});
				const plain = format === "markdown" || format === "html" ? htmlToPlainText(text) : text;
				return api.sendMessage({ ...base, text: plain, parse_mode: undefined });
			}
			throw err;
		}
	}

	/**
	 * Read every attachment and apply Telegram's limits before any API call.
	 *
	 * Host-side validation (realpath containment, regular file, size) runs
	 * whenever the host can see the workspace. Inside a sandbox it usually cannot,
	 * so a missing host file is deferred and the bridge read proves existence.
	 */
	private async prepareAttachments(ctx: ModuleContext, attachments: OutgoingMessage["attachments"]): Promise<PreparedUpload[]> {
		const uploads: PreparedUpload[] = [];
		const bridge = ctx.workspaceFiles;
		const workspace = path.resolve(bridge?.rootDir ?? ctx.paths.workspaceDir);
		for (const attachment of attachments ?? []) {
			if (!attachment || typeof attachment.path !== "string" || !attachment.path.trim()) continue;
			const requestedKind = attachment.kind;
			const relativePath = attachmentRelativePath(attachment.path);
			let inspected: ReturnType<typeof inspectHostAttachment> | undefined;
			try {
				inspected = inspectHostAttachment(workspace, relativePath, requestedKind);
			} catch (err) {
				// A sandbox workspace is not visible on the host; only that case may defer.
				if (!bridge || !(err instanceof AttachmentNotFoundError)) throw err;
			}
			const name = uploadName(attachment.name, relativePath);
			const mime = mimeForFile(name);
			const kind = attachmentKind(mime, requestedKind);
			if (attachment.size !== undefined) assertAttachmentSize(kind, attachment.size, name);
			if (inspected?.size !== undefined) assertAttachmentSize(kind, inspected.size, name);
			let data: Buffer;
			if (bridge) {
				try {
					data = await bridge.readFile(path.posix.join(bridge.rootDir, relativePath));
				} catch (err) {
					if (isMissingFileError(err)) throw new AttachmentNotFoundError(relativePath);
					throw new Error(`attachment not readable in the workspace: ${relativePath} (${message(err)})`);
				}
			} else {
				data = fs.readFileSync(inspected!.absolutePath);
			}
			assertAttachmentSize(kind, data.length, name);
			uploads.push({ data, name, mime, kind, path: relativePath });
		}
		return uploads;
	}

	/** Send used by the `telegram` tool (proactive messages to any chat). */
	private async sendText(input: { thread: string; text: string; replyTo?: number }): Promise<TelegramSentMessage[]> {
		const id = newId("msg");
		const message: OutgoingMessage = {
			id,
			deliveryKey: id,
			runId: "tool",
			thread: input.thread,
			text: input.text,
			ts: Date.now(),
			replyTo: input.replyTo !== undefined ? String(input.replyTo) : undefined,
		};
		return this.send(message);
	}

	/**
	 * Upload a file from the agent workspace. Paths outside the workspace are
	 * refused: the agent should not be able to exfiltrate arbitrary host files.
	 */
	private async sendFile(input: {
		thread: string;
		filePath: string;
		caption?: string;
		as?: "document" | "photo" | "audio" | "video";
		replyTo?: number;
	}): Promise<TelegramSentMessage> {
		const ctx = this.requireCtx();
		const ref = parseThread(input.thread);
		if (!ref) throw new Error(`not a telegram thread: ${input.thread}`);
		const api = this.requireApi();
		const filePaths = ctx.workspaceFiles ? path.posix : path;
		const workspace = filePaths.resolve(ctx.workspaceFiles?.rootDir ?? ctx.paths.workspaceDir);
		const resolved = filePaths.resolve(workspace, input.filePath);
		if (resolved !== workspace && !resolved.startsWith(`${workspace}${filePaths.sep}`)) {
			throw new Error(`send_file can only read files inside the workspace (${workspace})`);
		}
		const maxBytes = 50 * 1024 * 1024;
		let data: Buffer;
		if (ctx.workspaceFiles) {
			data = await ctx.workspaceFiles.readFile(resolved);
		} else {
			const stat = fs.statSync(resolved);
			if (!stat.isFile()) throw new Error(`not a file: ${resolved}`);
			if (stat.size > maxBytes) throw new Error(`file is ${stat.size} bytes, over the ${maxBytes} byte upload limit`);
			data = fs.readFileSync(resolved);
		}
		if (data.length > maxBytes) throw new Error(`file is ${data.length} bytes, over the ${maxBytes} byte upload limit`);
		const name = filePaths.basename(resolved);
		const field = input.as ?? guessFileField(name);
		const replyTo = input.replyTo;
		const caption = input.caption === undefined
			? undefined
			: maskSecrets(input.caption, ctx.config.secrets, process.env, new MaskContext());
		const sent = await withRetries(
			() =>
				api.sendFile({
					chat_id: ref.chatId,
					file: { data, name, mime: mimeForFile(name) },
					field,
					caption,
					parse_mode: this.config.parseMode || undefined,
					message_thread_id: ref.topicId !== undefined ? Number(ref.topicId) : undefined,
					reply_to_message_id: replyTo,
				}),
			{
				attempts: 3,
				baseDelayMs: 500,
				maxDelayMs: 5_000,
				label: "telegram sendFile",
				log: ctx.log,
				signal: this.abort.signal,
				shouldRetry: shouldRetryTelegramSend,
			},
		);
		this.stopTyping(input.thread);
		ctx.history.append({
			id: `telegram:${ref.chatId}:${sent.message_id}`,
			thread: input.thread,
			module: "telegram",
			direction: "outbound",
			ts: Date.now(),
			author: this.botName ?? "agent",
			text: caption ? `${caption} [file: ${name}]` : `[file: ${name}]`,
			messageId: String(sent.message_id),
			replyTo: replyTo !== undefined ? String(replyTo) : undefined,
			attachments: [{ kind: field, name, mime: mimeForFile(name), size: data.length }],
			meta: { agentMessageId: "tool", chatId: ref.chatId, topicId: ref.topicId, uploadedPath: resolved },
		});
		this.counters.outbound += 1;
		ctx.log.info("telegram file sent", { thread: input.thread, name, bytes: data.length, field });
		return sent;
	}

	private resolveReplyTo(message: OutgoingMessage): number | undefined {
		const raw = message.replyTo;
		if (!raw) return undefined;
		if (/^\d+$/.test(raw)) return Number(raw);
		const history = this.ctx?.history;
		if (!history) return undefined;
		const record =
			history.get(raw) ??
			history.query({ thread: message.thread, limit: 200, order: "desc" }).find((entry) => entry.meta?.eventId === raw);
		const id = record?.messageId;
		return id !== undefined && /^\d+$/.test(id) ? Number(id) : undefined;
	}

	private requireApi(): TelegramApi {
		if (!this.api) throw new Error(this.lastError ?? "telegram module has no API client (no token or startup failed)");
		return this.api;
	}

	private requireCtx(): ModuleContext {
		if (!this.ctx) throw new Error("telegram module is not started");
		return this.ctx;
	}

	// ------------------------------------------------------------------
	// typing indicator
	// ------------------------------------------------------------------

	private startTyping(thread: string): void {
		if (this.typing.has(thread)) return;
		const ref = parseThread(thread);
		const api = this.api;
		if (!ref || !api) return;
		const tick = () => {
			void api
				.sendChatAction({
					chat_id: ref.chatId,
					action: "typing",
					message_thread_id: ref.topicId !== undefined ? Number(ref.topicId) : undefined,
				})
				.catch(() => undefined);
		};
		tick();
		const interval = setInterval(tick, 4500);
		interval.unref?.();
		const deadline = setTimeout(() => this.stopTyping(thread), this.typingMaxMs());
		deadline.unref?.();
		this.typing.set(thread, { interval, deadline });
	}

	private stopTyping(thread: string): void {
		const entry = this.typing.get(thread);
		if (!entry) return;
		clearInterval(entry.interval);
		clearTimeout(entry.deadline);
		this.typing.delete(thread);
	}

	private typingMaxMs(): number {
		// Bound the indicator so a crashed run cannot leave the bot "typing" forever.
		return this.typingMaxMsValue;
	}

	private maybePrune(thread: string): void {
		const limit = this.config.historyLimitPerThread;
		if (limit <= 0 || !this.ctx) return;
		const info = this.ctx.history.thread(thread);
		if (info && info.messageCount > limit + 64) {
			const dropped = this.ctx.history.prune(thread, limit);
			this.ctx.log.debug("telegram history pruned", { thread, dropped, limit });
		}
	}

	// ------------------------------------------------------------------
	// tool host
	// ------------------------------------------------------------------

	private toolHost(ctx: ModuleContext): TelegramToolHost {
		return {
			api: this.requireApi(),
			history: ctx.history,
			workspaceDir: ctx.workspaceFiles?.rootDir ?? ctx.paths.workspaceDir,
			writeWorkspaceFile: ctx.workspaceFiles?.writeFile,
			readWorkspaceFile: ctx.workspaceFiles?.readFile,
			defaultParseMode: this.config.parseMode,
			maxMessageChars: this.config.maxMessageChars,
			sendText: (input) => this.sendText(input),
			sendFile: (input) => this.sendFile(input),
			upsertChat: (chat: TelegramChat) => this.upsertChat(chat),
			typing: (thread: string) => this.startTyping(thread),
			botIdentity: () => ({ id: this.botId, username: this.botUsername, name: this.botName }),
			snapshot: () => this.status(),
			managedStatus: (agentId) => formatManagedBotStatus(managedBotStatus(managedBotScope({ paths: ctx.paths, config: { modules: { telegram: this.config } } }), agentId)),
			cancelManagedRequest: async (agentId) => {
				const view = await cancelAgentTelegram(managedBotScope({ paths: ctx.paths, config: { modules: { telegram: this.config } } }), this.requireApi(), agentId);
				return view
					? `Cancelled pending managed-bot request for ${view.agentId} in chat ${view.chatId}.`
					: `No pending managed-bot request for ${agentId}.`;
			},
		};
	}

	upsertChat(chat: TelegramChat): void {
		this.ctx?.history.upsertThread({
			thread: formatThread(chat.id),
			module: "telegram",
			title: chatLabel(chat),
			meta: {
				chatId: String(chat.id),
				chatType: chat.type,
				chatTitle: chat.title,
				username: chat.username,
				description: chat.description,
				isForum: chat.is_forum,
			},
		});
	}
}

/** A short, whitespace-collapsed excerpt for a markup-failure log line. */
function messageSnippet(text: string, max = 80): string {
	const compact = text.replace(/\s+/g, " ").trim();
	return compact.length > max ? `${compact.slice(0, max)}…` : compact;
}

/** Environment wins over the config file so tokens do not have to be committed. */
export function resolveToken(config: TelegramConfig, env: NodeJS.ProcessEnv = process.env): string {
	const fromEnv = config.tokenEnv ? env[config.tokenEnv] : undefined;
	return (fromEnv ?? "").trim() || (config.token ?? "").trim();
}

/** Non-reversible token fingerprint for token-change detection (#139); safe to persist/log. */
export function telegramTokenHash(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Transport-level failure (never reached Telegram): reset, timeout, DNS, TLS. */
function isNetworkError(err: unknown): boolean {
	return err instanceof TelegramApiError && err.network;
}

/** Telegram returns 409 when another poller or a leftover webhook owns the token. */
function isPollerConflict(err: unknown): boolean {
	return err instanceof TelegramApiError && err.errorCode === 409;
}

/**
 * A Bot API write may be repeated only when it certainly did not take effect:
 * a transport failure ("never reached Telegram") or an explicit 429. A 5xx is
 * ambiguous (the message may have been accepted before the response was lost),
 * so it is left `sending` by the delivery ledger and never re-sent here.
 */
function shouldRetryTelegramSend(err: unknown): boolean {
	if (!(err instanceof TelegramApiError)) return false;
	return err.network || err.errorCode === 429;
}

/** Spread retries so a fleet of bots does not reconnect in lockstep. */
function jitter(ms: number): number {
	return Math.round(ms * (0.8 + Math.random() * 0.4));
}

/** Pick the Bot API upload field from the file extension. */
function guessFileField(name: string): "document" | "photo" | "audio" | "video" {
	const ext = path.extname(name).toLowerCase();
	if ([".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext)) return "photo";
	if ([".mp3", ".m4a", ".ogg", ".flac", ".wav"].includes(ext)) return "audio";
	if ([".mp4", ".mov", ".webm", ".mkv"].includes(ext)) return "video";
	return "document";
}

/** Upload file name: the recorded one, reduced to a bare name, or the path's basename. */
function uploadName(recorded: string | undefined, relativePath: string): string {
	const base = path.posix.basename((recorded ?? "").trim());
	if (base && base !== "." && base !== "..") return base;
	return path.posix.basename(relativePath);
}

/** Bridge read failed because the file is not in the (possibly sandboxed) workspace. */
function isMissingFileError(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR" || message(err).includes("ENOENT");
}

/** Outbound history keeps the attachment path next to the provider metadata. */
function historyAttachment(upload: PreparedUpload): HistoryAttachment {
	return {
		kind: upload.kind,
		name: upload.name,
		...(upload.mime ? { mime: upload.mime } : {}),
		size: upload.data.length,
		meta: { path: upload.path },
	};
}

/** Map a provider failure class to the stable annotation/counter class (#157). */
function failureReasonClass(failureClass: TranscriptionFailure["class"]): VoiceFailureReasonClass {
	switch (failureClass) {
		case "daily_quota":
			return "quota";
		case "rate_limit":
			return "rate_limit";
		case "provider_unavailable":
			return "provider_unavailable";
		case "timeout":
		case "network":
		case "auth":
		case "unsupported":
		case "too_large":
		case "aborted":
			return failureClass;
		default:
			return "unknown";
	}
}

const VOICE_REASON_LABEL: Record<VoiceFailureReasonClass, string> = {
	disabled: "disabled",
	not_configured: "not configured",
	timeout: "timeout",
	network: "network",
	auth: "auth",
	quota: "quota",
	rate_limit: "rate limit",
	unsupported: "unsupported",
	too_large: "too large",
	provider_unavailable: "provider unavailable",
	aborted: "interrupted",
	unknown: "unknown",
};

/** Human-readable, secret-free annotation appended to the event and history text. */
function voiceAnnotation(result: VoiceTranscriptionResult, config: TelegramTranscriptionConfig): string {
	switch (result.status) {
		case "transcribed":
			return `voice transcript (${config.model} via Groq):\n${result.text || "(no speech recognized)"}`;
		case "disabled":
			return `voice transcription unavailable: disabled (${result.reason})`;
		case "not_configured":
			return `voice transcription unavailable: not configured (${result.reason})`;
		case "too_large":
			return `voice transcription unavailable: too large (${result.reason})`;
		case "quota_exhausted":
			return `voice transcription unavailable: quota (${result.reason})`;
		case "rate_limited":
			return `voice transcription unavailable: rate limit (${result.reason}; no request is made until ${iso(result.until)}; resend or forward the recording after that)`;
		case "failed":
			return `voice transcription unavailable: ${VOICE_REASON_LABEL[result.reasonClass]} (${result.reason})`;
	}
}

function mibLabel(bytes: number): string {
	return bytes > 0 && bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} bytes`;
}

export type { TelegramState };
