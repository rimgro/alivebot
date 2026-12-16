import * as fs from "node:fs";
import * as path from "node:path";
import { configureAgentTelegram, createAgent, disableManagedAgent, enableManagedAgent, ensureAdminAgent, getAgentEnabled, listAgents, restartManagedAgent, startManagedAgent, stopManagedAgent, updateManagedAgentProfile, validateAgentId } from "./agents.js";
import type { AliveConfig, LoadedConfig } from "./config.js";
import { loadConfig, profileSecretDefaults, redactSecretFields, writeDefaultConfig, migrateConfigSecrets } from "./config.js";
import { Logger } from "./log.js";
import { createMaskContext, maskSecrets } from "./secrets.js";
import { EventStore, type EventPriority } from "./store/events.js";
import { ReminderStore } from "./store/reminders.js";
import { PolicyStore, type NotifyMode } from "./store/policy.js";
import { ThreadStore } from "./store/threads.js";
import { detectRunStall, RunLog, readRuntimeState, runTurnCount } from "./store/runs.js";
import { HistoryStore, type HistoryDirection, type HistoryQuery } from "./store/history.js";
import { Outbox } from "./store/outbox.js";
import { listLocalMessages, operatorAgentThread, sendLocalAgentMessage } from "./runtime/agent-messaging.js";
import { runAgentConsole } from "./tui/agent-console.js";
import { describeModules } from "./events/loader.js";
import { TelegramApi, TelegramApiError } from "./modules/telegram/client.js";
import {
	cancelAgentTelegram,
	formatManagedBotStatus,
	managedBotScope,
	managedBotStatus,
	requestAgentTelegram,
} from "./modules/telegram/managed-request.js";
import { resolveToken } from "./modules/telegram/module.js";
import { browserCommand } from "./modules/browser/cli.js";
import { TelegramAllowlistStore, TelegramStateStore, telegramIdentityView } from "./modules/telegram/state.js";
import { DEFAULT_TELEGRAM_MCP_CONFIG } from "./modules/telegram/mcp/config.js";
import { TelegramMcpServer } from "./modules/telegram/mcp/server.js";
import { TelegramMcpTokenStore } from "./modules/telegram/mcp/tokens.js";
import { AliveRuntime } from "./runtime/loop.js";
import { writeToolAbortRequest } from "./runtime/tool-abort.js";
import {
	DEFAULT_SESSION_KEEP,
	DEFAULT_SESSION_MAX_SIZE_MB,
	DEFAULT_SESSION_OLDER_THAN_DAYS,
	formatActiveSessionLine,
	measureActiveSession,
	measureSessionArchives,
	measureSessionStats,
	measureSessions,
	rotateSessionArchives,
	runSessionGc,
	type ActiveSessionStats,
	type SessionArchiveUsage,
	type SessionGcResult,
	type SessionRotateResult,
	type SessionStatsResult,
} from "./runtime/session-retention.js";
import { readHeartbeatStatus } from "./heartbeat.js";
import {
	parseDeferredAfter,
	runDeferredRestart,
	sweepOrphanSnapshots,
	type DeferredRestartDeps,
	type DeferredScope,
} from "./runtime/deferred-restart.js";
import { snapshotRuntime, spawnBackground, stopRuntime, waitForRuntime, type StopInitiator, type StopResult } from "./runtime/daemon.js";
import {
	HARNESS_ENV_MARKER,
	detectHarnessEnvironment,
	interruptWarningLine,
	restartRefusalText,
} from "./runtime/harness-guard.js";
import { LOG_SOURCES, followFile, readLogTail, renderLogLine, resolveLogSource } from "./logs.js";
import { findProfile, loadDashboard, loadRootConfig, cacheReadPerTurn, contextMetricsText, deriveAgentHealth, hasLaunchHistory } from "./dashboard/state.js";
import { DEFAULT_USAGE_DAYS, buildUsageReport, renderUsageReport } from "./usage/report.js";
import { WorkerStore, validateWorkerId, workerLabel, worktreesRoot } from "./workers/store.js";
import { gitDiff, gitState, isGitRepository } from "./workers/worktree.js";
import { createHostWorkerEnvironment, createWorkerEnvironment } from "./workers/environment.js";
import { DEFAULT_WORKTREE_KEEP, measureWorktrees, pruneWorkerWorktrees, workerWorktreesRoot, type WorktreePruneResult } from "./workers/prune.js";
import type { SandboxManager } from "./sandbox/manager.js";
import { checkRepositoryIntegrity } from "./git/integrity.js";
import { renderWorkerRecord } from "./workers/manager.js";
import { term } from "./term.js";
import { createExecRunner, runUpdate } from "./update.js";
import {
	formatBytes,
	formatDuration,
	iso,
	oneLine,
	parseDurationMs,
	parseTimeSpec,
	parseTimestamp,
	tailLines,
	truncate,
} from "./util.js";

interface ParsedArgs {
	command: string;
	positionals: string[];
	flags: Record<string, string | boolean>;
}

/**
 * The start/stop side of `alive restart`, behind a seam so CLI tests can drive
 * the command with a fake service control instead of real processes.
 */
export interface ServiceControl {
	/**
	 * `initiator` says whether this is a stop or a restart: both send SIGTERM, so
	 * it travels to the runtime through the stop-intent marker (#168).
	 */
	stop(config: LoadedConfig, flags: Record<string, string | boolean>, initiator?: StopInitiator): Promise<StopResult>;
	/** Returns the exit code of the start (0 = the runtime came up). */
	start(config: LoadedConfig, flags: Record<string, string | boolean>): Promise<number>;
}

export interface CliOptions {
	/** Environment the harness guard inspects; defaults to `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** Pid of this process for the harness guard; defaults to `process.pid`. */
	selfPid?: number;
	/** Service start/stop seam; defaults to the real background runtime control. */
	service?: ServiceControl;
	/** Deferred-restart (systemctl/systemd-run) seam; defaults to the real service manager. */
	deferred?: DeferredRestartDeps;
}

export function parseArgs(argv: string[]): ParsedArgs {
	const command = argv[0] ?? "help";
	const positionals: string[] = [];
	const flags: Record<string, string | boolean> = {};
	for (let i = 1; i < argv.length; i += 1) {
		const token = argv[i]!;
		if (token.startsWith("--") || (token.startsWith("-") && token.length === 2 && !/^-\d/.test(token))) {
			const key = token.replace(/^--?/, "");
			const eq = key.indexOf("=");
			if (eq >= 0) {
				flags[key.slice(0, eq)] = key.slice(eq + 1);
				continue;
			}
			const next = argv[i + 1];
			if (next !== undefined && !next.startsWith("-")) {
				flags[key] = next;
				i += 1;
			} else {
				flags[key] = true;
			}
			continue;
		}
		positionals.push(token);
	}
	return { command, positionals, flags };
}

function flagString(flags: Record<string, string | boolean>, key: string): string | undefined {
	const value = flags[key];
	return typeof value === "string" ? value : undefined;
}

function flagBool(flags: Record<string, string | boolean>, key: string): boolean {
	return flags[key] === true || flags[key] === "true" || flags[key] === "1";
}

/**
 * Usage for the service commands. `--help` on `alive stop|restart|status` must
 * print this and touch nothing: the commands act on the running harness, and an
 * agent asking for help must never stop the run that asked.
 */
const SERVICE_USAGE: Record<"stop" | "restart" | "status", string> = {
	stop:
		"usage: alive stop [--timeout DURATION] [--force] [--config CONFIG]\n" +
		"\n" +
		"  --timeout DURATION  graceful SIGTERM window before SIGKILL (default loop.shutdownGraceMs + 5s)\n" +
		"  --force, --kill     do not wait for the graceful drain; close the run now\n" +
		"  --config CONFIG     config file (default ./alive.config.json)\n" +
		"\n" +
		"Stops the background runtime of the current project. One warning line always\n" +
		"states that the run in progress is interrupted; stop is never refused, so it\n" +
		"remains the way to shut the harness down from inside.\n",
	restart:
		"usage: alive restart [--yes] [--deferred [--after SECONDS] [--user]] [--timeout DURATION]\n" +
		"                      [--force] [--config CONFIG] [--model MODEL] [--verbose]\n" +
		"\n" +
		"  --yes, -y           restart even from inside the harness (ends this run)\n" +
		"  --deferred [SECONDS] schedule the restart with systemd-run instead of doing it now;\n" +
		"                      allowed from inside the harness (default 5s, max 3600)\n" +
		"  --after SECONDS     delay for --deferred (--deferred=SECONDS works too)\n" +
		"  --user              use the systemd user manager (--user on systemctl and systemd-run)\n" +
		"  --timeout DURATION  graceful SIGTERM window before SIGKILL (default loop.shutdownGraceMs + 5s)\n" +
		"  --force, --kill     do not wait for the graceful drain; close the old run now\n" +
		"  --config CONFIG     config file (default ./alive.config.json)\n" +
		"  --model MODEL       model for the restarted runtime\n" +
		"  --verbose           verbose logging for the restarted runtime\n" +
		"\n" +
		"Stops the running instance, then starts a fresh one in the background. Refused\n" +
		"when this process runs inside the harness (ALIVE_RUNTIME, or systemd's\n" +
		"INVOCATION_ID/SYSTEMD_EXEC_PID/JOURNAL_STREAM when they belong to the harness\n" +
		"unit), because the restart would kill the run that issued it.\n" +
		"\n" +
		"--deferred is the way out: it schedules `alive restart` as a transient systemd\n" +
		"unit and returns immediately, so the current run is interrupted only when that\n" +
		"unit fires. Every request gets a fresh unit name (alive-restart-<epoch>); an\n" +
		"active alive-restart* unit refuses a second request, finished or failed ones are\n" +
		"cleaned up with `systemctl reset-failed`, and every unit is started with\n" +
		"--collect so systemd does not keep it around.\n" +
		"\n" +
		"When the profile runs under a systemd unit, the unit restarts that supervisor\n" +
		"(systemctl [--user] restart <unit>): environment and profile come from the unit,\n" +
		"so --config is refused and --force/--timeout/--model/--verbose are ignored.\n" +
		"Otherwise it runs `alive restart` with an absolute --config and a 0600\n" +
		"environment snapshot (EnvironmentFile, removed when the unit finishes).\n" +
		"\n" +
		"Raw equivalent (unique unit, --collect):\n" +
		"  systemd-run --on-active=5 --collect --unit=alive-restart-$(date +%s) --working-directory=\"$PWD\" /path/to/alive restart\n" +
		"  systemd-run --user --on-active=5 --collect --unit=alive-restart-$(date +%s) --working-directory=\"$PWD\" /path/to/alive restart\n" +
		"  sudo systemctl restart alive.service            # from a shell outside the service\n",
	status:
		"usage: alive status [--json] [--config CONFIG]\n" +
		"\n" +
		"  --json           machine-readable snapshot\n" +
		"  --config CONFIG  config file (default ./alive.config.json)\n" +
		"\n" +
		"Reads state only: it never starts, stops or restarts anything.\n",
};

/** Print the usage and report true when `--help`/`-h` was given; does nothing else. */
function printServiceHelp(command: "stop" | "restart" | "status", flags: Record<string, string | boolean>): boolean {
	// Presence, not truthiness: `alive restart --help` must never restart, even
	// if a stray token made the flag parser read `--help` as taking a value.
	if (flags.help === undefined && flags.h === undefined) return false;
	process.stdout.write(`${SERVICE_USAGE[command]}\n`);
	return true;
}

export function createServiceControl(): ServiceControl {
	return {
		stop: (config, flags, initiator = "restart") => {
			const timeoutFlag = flagString(flags, "timeout");
			// Give the runtime's graceful drain (`loop.shutdownGraceMs`) room to
			// finish before this command escalates to SIGKILL. An explicit --timeout
			// still wins.
			const drainTimeoutMs = config.config.loop.shutdownGraceMs + 5_000;
			return stopRuntime(config.paths.stateDir, {
				timeoutMs: timeoutFlag ? parseDurationMs(timeoutFlag) : drainTimeoutMs,
				force: flagBool(flags, "force") || flagBool(flags, "kill"),
				initiator,
			});
		},
		start: (config, flags) => startBackground(config, flags),
	};
}

export async function main(argv: string[], options: CliOptions = {}): Promise<number> {
	const { command, positionals, flags } = parseArgs(argv);
	const cwd = process.cwd();

	try {
		switch (command) {
			case "config": {
				return configCommand(cwd, flags, positionals);
			}
			case "init": {
				const { configPath, soulPath } = writeDefaultConfig(cwd);
				const admin = ensureAdminAgent(loadConfig({ cwd, configPath }));
				process.stdout.write(`created ${path.relative(cwd, configPath) || configPath}\n`);
				process.stdout.write(`created ${path.relative(cwd, soulPath) || soulPath}\n`);
				process.stdout.write(`administrator agent: ${admin.id} (${admin.configPath})\n`);
				process.stdout.write(`next: npm run run   (or: npm run dev -- run)\n`);
				return 0;
			}
			case "run": {
				return await runCommand(cwd, flags);
			}
			case "agents": {
				return agentsCommand(cwd, flags, positionals);
			}
			case "workers": {
				return workersCommand(cwd, flags, positionals);
			}
			case "sessions": {
				return await sessionsCommand(flags, positionals);
			}
			case "sandbox": {
				if (positionals.length && positionals[0] !== "status") throw new Error("usage: alive sandbox status [--config CONFIG]");
				const config = loadForCli(flags);
				if (!config.config.sandbox.enabled) { process.stdout.write('sandbox disabled (host execution explicitly enabled)\n'); return 0; }
				const { SandboxManager } = await import("./sandbox/manager.js");
				const manager = new SandboxManager(config, makeLogger(config));
				try { process.stdout.write(`${JSON.stringify(await manager.control("status"), null, 2)}\n`); }
				finally { await manager.close(); }
				return 0;
			}
			case "stop": {
				if (printServiceHelp("stop", flags)) return 0;
				process.stderr.write(`${interruptWarningLine("stop")}\n`);
				return await stopCommand(cwd, flags, options);
			}
			case "abort-tool": {
				if (flagBool(flags, "help") || flagBool(flags, "h")) {
					process.stdout.write(
						"usage: alive abort-tool <agent> [--config CONFIG]\n\n" +
							"Aborts only the tool call the agent is running right now. The run stays\n" +
							"alive, keeps its context, and the agent receives the tool error\n" +
							"\"aborted by operator: tool <name>\" and continues with the next step.\n" +
							"<agent> is a managed agent id or `main` for the root profile.\n",
					);
					return 0;
				}
				return abortToolCommand(cwd, flags, positionals);
			}
			case "restart": {
				if (printServiceHelp("restart", flags)) return 0;
				process.stderr.write(`${interruptWarningLine("restart")}\n`);
				return await restartCommand(cwd, flags, options);
			}
			case "update": {
				const usage =
					"usage: alive update [--check] [--tag vX.Y.Z] [--force] | alive update --rollback [--force] | alive update --status | alive update --auto";
				if (flagBool(flags, "help") || flagBool(flags, "h")) {
					process.stdout.write(
						`${usage}\n\n` +
							"  --check          report the current ref, latest stable tag, marker and dist/; change nothing\n" +
							"  --rollback       restore previousRef from the marker and dist.prev/ (no network needed)\n" +
							"  --status         report the current ref, marker contents and dist/dist.prev presence\n" +
							"  --auto           unattended: run the guards and apply only if they all allow it\n" +
							"                   (updates.auto, updates.window, an idle runtime, a newer tag)\n" +
							"  --tag vX.Y.Z     target an explicit stable tag instead of the latest one\n" +
							"  --force          allow apply/rollback with a dirty working tree (local changes are kept)\n\n" +
							"Exit codes with --auto: 0 = nothing to do, 1 = failed and rolled back,\n" +
							"10 = updated; restart me (the marker has restartRequested: true).\n" +
							"The update is applied without --check. Neither mode restarts the running harness;\n" +
							"with --auto an external watchdog restarts it after exit 10.\n",
					);
					return 0;
				}
				const known = new Set(["check", "dry-run", "apply", "rollback", "status", "auto", "tag", "force", "help", "h"]);
				const unknown = Object.keys(flags).filter((key) => !known.has(key));
				if (unknown.length > 0) throw new Error(`unknown flag${unknown.length === 1 ? "" : "s"}: --${unknown.join(", --")} (${usage})`);
				if (positionals.length > 0) throw new Error(usage);
				if (flags["tag"] === true) throw new Error("--tag requires a value (vX.Y.Z)");

				const check = flagBool(flags, "check") || flagBool(flags, "dry-run");
				const apply = flagBool(flags, "apply");
				const rollback = flagBool(flags, "rollback");
				const status = flagBool(flags, "status");
				const auto = flagBool(flags, "auto");
				if ([check, apply, rollback, status, auto].filter(Boolean).length > 1) {
					throw new Error("choose one of --check, --apply, --rollback, --status, --auto");
				}
				if ((rollback || status || auto) && flagString(flags, "tag") !== undefined) {
					throw new Error("--tag cannot be combined with --rollback, --status or --auto");
				}
				if ((status || auto) && flagBool(flags, "force")) throw new Error("--force is only used with apply or --rollback");

				if (auto) {
					const config = loadForCli(flags);
					const now = Date.now();
					const heartbeat = readHeartbeatStatus(config.paths.stateDir, config.config.updates.heartbeatStaleMs, now);
					const runtime = readRuntimeState(config.paths.stateDir);
					return await runUpdate(
						{ cwd, auto: true },
						{
							run: createExecRunner(),
							auto: {
								updates: config.config.updates,
								heartbeatAgeMs: heartbeat.ageMs,
								runtimeStatus: runtime?.status,
								runtimeRunId: runtime?.runId,
								now: new Date(now),
							},
						},
					);
				}

				return await runUpdate(
					{
						cwd,
						check,
						rollback,
						status,
						tag: flagString(flags, "tag"),
						force: flagBool(flags, "force"),
					},
					{ run: createExecRunner() },
				);
			}
			case "logs":
			case "log": {
				return await logsCommand(cwd, flags, positionals);
			}
			case "say": {
				return sayCommand(cwd, flags, positionals.join(" "));
			}
			case "emit": {
				return emitCommand(cwd, flags, positionals.join(" "));
			}
			case "remind": {
				return remindCommand(cwd, flags, positionals.join(" "));
			}
			case "reminders": {
				return remindersCommand(cwd, flags);
			}
			case "status": {
				if (printServiceHelp("status", flags)) return 0;
				return statusCommand(cwd, flags);
			}
			case "heartbeat": {
				return heartbeatCommand(flags, positionals);
			}
			case "runs": {
				return runsCommand(cwd, flags);
			}
			case "usage": {
				return usageCommand(cwd, flags);
			}
			case "wakes": {
				return runsCommand(cwd, flags);
			}
			case "policy": {
				return policyCommand(cwd, positionals);
			}
			case "modules": {
				return modulesCommand(cwd, flags);
			}
			case "history": {
				return historyCommand(cwd, flags, positionals);
			}
			case "telegram": {
				return await telegramCommand(cwd, flags, positionals);
			}
			case "secrets": {
				const loaded = loadForCli(flags, { migrateSecrets: false });
				const settings = loaded.config.modules.telegram.secretIntake;
				if (!settings) throw new Error("Configure modules.telegram.secretIntake first");
				const { TelegramVault } = await import("./modules/telegram/vault.js");
				const vault = new TelegramVault(settings, loaded.paths.stateDir);
				const [action, name] = positionals;
				if (action === "list") {
					process.stdout.write(`${JSON.stringify(vault.list())}\n`);
				} else if (action === "remove" && name) {
					vault.remove(name);
				} else throw new Error("usage: alive secrets list | remove NAME");
				return 0;
			}
			case "telegram-mcp": {
				return await telegramMcpCommand(flags, positionals);
			}
			case "browser": {
				return await browserCommand(loadForCli(flags), positionals[0] ?? "help", flags);
			}
			case "thoughts": {
				return thoughtsCommand(cwd, flags);
			}
			case "dashboard": {
				return await dashboardCommand(cwd, flags);
			}
			case "git-check": {
				return await gitCheckCommand(cwd, flags);
			}
			default: {
				printHelp();
				return command === "help" || command === "--help" || command === "-h" ? 0 : 1;
			}
		}
	} catch (err) {
		process.stderr.write(`${term.red("error:")} ${err instanceof Error ? err.message : String(err)}\n`);
		return 1;
	}
}

function loadForCli(
	flags: Record<string, string | boolean>,
	options: { migrateSecrets?: boolean } = {},
): LoadedConfig {
	const overrides: Partial<AliveConfig> = {};
	const model = flagString(flags, "model");
	if (model) overrides.model = model;
	const thinking = flagString(flags, "thinking");
	if (thinking) overrides.thinkingLevel = thinking;
	if (flagBool(flags, "verbose")) overrides.verbose = true;
	return loadConfig({
		cwd: process.cwd(),
		configPath: flagString(flags, "config"),
		overrides,
		migrateSecrets: options.migrateSecrets,
		configWarn: (line) => process.stderr.write(`${line}\n`),
	});
}

function configCommand(cwd: string, flags: Record<string, string | boolean>, positionals: string[]): number {
	const action = positionals[0] ?? "show";
	const configPath = flagString(flags, "config")
		? path.resolve(flagString(flags, "config")!)
		: path.join(cwd, "alive.config.json");
	if (action === "migrate-secrets") {
		if (!fs.existsSync(configPath)) throw new Error(`config not found: ${configPath}`);
		const localConfigPath = path.join(path.dirname(configPath), "alive.config.local.json");
		const json = flagBool(flags, "json");
		const dryRun = flagBool(flags, "dry-run");
		const profile = profileSecretDefaults(configPath);
		const report = migrateConfigSecrets({
			configPaths: [configPath, localConfigPath],
			envPath: path.join(path.dirname(configPath), ".env"),
			defaults: profile.defaults,
			profile: profile.profile,
			dryRun,
			log: json ? () => undefined : (line) => process.stdout.write(`${line}\n`),
			warn: json ? () => undefined : (line) => process.stderr.write(`${line}\n`),
		});
		if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return 0;
	}
	if (action !== "show") throw new Error("usage: alive config [show [--json]] | alive config migrate-secrets [--dry-run] [--json] [--config CONFIG]");
	const loaded = loadForCli(flags, { migrateSecrets: false });
	const safe = redactSecretFields(loaded.config);
	process.stdout.write(`${JSON.stringify(safe, null, 2)}\n`);
	return 0;
}

function makeLogger(config: LoadedConfig, quiet = true): Logger {
	return new Logger({
		file: config.paths.logFile,
		level: config.config.verbose ? "debug" : "info",
		console: !quiet,
		scope: "alive",
		secrets: config.config.secrets,
	});
}

async function runCommand(cwd: string, flags: Record<string, string | boolean>): Promise<number> {
	// Every child of this process (agent tools, workers, the TUI) inherits the
	// marker, which is how `alive restart` notices it would kill its own run.
	process.env[HARNESS_ENV_MARKER] = "1";
	const config = loadForCli(flags);
	// A direct deferred restart removes its 0600 environment snapshot in
	// ExecStopPost, but that cleanup is not guaranteed: on 24.11 the unit sat in
	// `deactivating/stop-sigterm` with the snapshot still on disk for ~50s. Sweep
	// snapshots older than any legitimate delay at every harness start, so
	// secrets do not depend on a transient unit ever reaching its stop phase.
	// Best effort: a failed sweep must never stop the harness.
	try {
		sweepOrphanSnapshots({
			stateDir: config.paths.stateDir,
			log: (line) => process.stderr.write(`${term.gray(`note: ${line}`)}\n`),
		});
	} catch {
		// The sweep already swallows its own I/O errors; this is the last guard.
	}
	if (!config.config.enabled) {
		process.stderr.write(`${term.red("agent is disabled:")} ${config.config.name}; enable it before starting\n`);
		return 1;
	}
	// `--once` is a one-shot debug run, so it stays attached; everything else goes
	// to the background and is managed with stop/restart/logs/status.
	const once = flagBool(flags, "once");
	if (!once && !flagBool(flags, "foreground") && !flagBool(flags, "fg") && !flagBool(flags, "attach")) {
		return startBackground(config, flags);
	}

	const log = makeLogger(config, false);
	let runtime: AliveRuntime;
	try {
		runtime = await AliveRuntime.create({ config, log, force: flagBool(flags, "force") });
	} catch (error) {
		return failBoot(log, error);
	}

	let stopping = false;
	const onSignal = (initiator?: StopInitiator) => {
		if (stopping) return;
		stopping = true;
		// SIGINT is an operator at the terminal (`stop`); SIGTERM/SIGHUP are a
		// service manager or a closed terminal (`restart`). The intent marker
		// written by `alive stop|restart` outranks neither: an explicit initiator
		// wins, so Ctrl+C on a foreground run is never mislabelled a restart.
		void runtime.stop("signal", initiator ? { initiator } : {});
	};
	process.on("SIGINT", () => onSignal("stop"));
	process.on("SIGTERM", () => onSignal());
	// Closing the terminal (SIGHUP) should shut down gracefully, not leave the inbox
	// marked mid-run and force an "interrupted run" recovery on the next start.
	process.on("SIGHUP", () => onSignal());

	try {
		if (once) {
			await runtime.init();
			if (runtime.haltedByInitFailures) {
				// A one-shot command has nothing to stay alive for: only the
				// long-lived runtime waits in status=error to break a restart loop.
				const recorded = readRuntimeState(config.paths.stateDir)?.error;
				return failBoot(log, new Error(recorded ?? "init failed repeatedly; see runtime.json"));
			}
			const record = await runtime.runOnce();
			await runtime.stop("once");
			return record ? 0 : 0;
		}
		await runtime.run();
		return 0;
	} catch (error) {
		// `init()` already wrote `status: "error"` and the inbox event (#173). A
		// live pid with `status: "starting"` and no ticks looks healthy to systemd,
		// so a failed boot must end the process with a non-zero code and let
		// `Restart=` bring it back.
		return failBoot(log, error);
	}
}

/**
 * Report a failed runtime boot and terminate with a non-zero exit code (#173).
 *
 * The process is ended explicitly: module hosts, sandbox handles and timers
 * started before the failure can keep the event loop alive, and returning an
 * exit code alone would leave exactly the "alive but dead" process this issue
 * is about.
 */
function failBoot(log: Logger, error: unknown): number {
	const message = error instanceof Error ? error.message : String(error);
	log.error("runtime failed to start; exiting so the service manager restarts it", { error: message });
	process.stderr.write(`${term.red("runtime failed to start:")} ${message}\n`);
	process.exit(1);
	return 1;
}

/** Flags the detached child must inherit to behave like the command just typed. */
function forwardedRunFlags(flags: Record<string, string | boolean>): string[] {
	const forwarded: string[] = [];
	const config = flagString(flags, "config");
	if (config) forwarded.push("--config", config);
	const model = flagString(flags, "model");
	if (model) forwarded.push("--model", model);
	const thinking = flagString(flags, "thinking");
	if (thinking) forwarded.push("--thinking", thinking);
	if (flagBool(flags, "verbose")) forwarded.push("--verbose");
	if (flagBool(flags, "force")) forwarded.push("--force");
	return forwarded;
}

function printLogTail(file: string, lines: number): void {
	const tail = readLogTail(file, lines);
	if (tail.length === 0) {
		process.stderr.write(`${term.gray(`(no output in ${file})`)}\n`);
		return;
	}
	process.stderr.write(`${term.gray(`last ${tail.length} line(s) of ${file}:`)}\n`);
	for (const line of tail) {
		const rendered = renderLogLine("stdout", line);
		if (rendered) process.stderr.write(`${rendered}\n`);
	}
}

async function startBackground(config: LoadedConfig, flags: Record<string, string | boolean>): Promise<number> {
	// Identity-checked: a pid left over from a crashed VM may belong to an
	// unrelated process, which must not read as "already running" (#207).
	const existing = snapshotRuntime(config.paths.stateDir, { configPath: config.paths.configPath });
	if (existing?.alive) {
		if (!flagBool(flags, "force")) {
			process.stderr.write(
				`${term.yellow("already running")} — pid ${existing.pid}, ${existing.state.status}` +
					`${existing.suspended ? term.red(", SUSPENDED (serves nothing)") : ""}, up ${formatDuration(existing.uptimeMs)}\n` +
					`${term.dim("alive restart        replace it\nalive logs -f        watch it\nalive stop           stop it")}\n`,
			);
			return 1;
		}
		process.stderr.write(
			`${term.yellow("warning:")} starting a second runtime while pid ${existing.pid} is alive — cursors will race\n`,
		);
	} else if (existing && !existing.cleanStop) {
		process.stderr.write(
			`${term.gray(`stale runtime state (pid ${existing.pid}, ${existing.state.status}) — recovering`)}${existing.suspended ? term.red(" (was suspended)") : ""}\n`,
		);
	}

	const handle = spawnBackground({ paths: config.paths, args: forwardedRunFlags(flags) });
	const snapshot = await waitForRuntime(config.paths.stateDir, handle.pid, { child: handle.child });
	if (!snapshot) {
		process.stderr.write(`${term.red("failed to start:")} pid ${handle.pid} did not come up\n`);
		printLogTail(handle.logFile, 15);
		return 1;
	}
	if (snapshot.state.status === "error") {
		// Repeated init failures (#178): the process is alive on purpose so the
		// service manager cannot restart it in a loop, but the agent did not start.
		process.stderr.write(
			`${term.red("failed to start:")} ${config.config.name} is alive in status=error ` +
				`(repeated init failures, restart loop stopped)\n` +
				`  ${oneLine(snapshot.state.error ?? "no error recorded", 300)}\n` +
				`  ${term.dim(`pid ${handle.pid} stays up until stopped; see alive status and ${path.relative(config.paths.rootDir, handle.logFile)}`)}` +
				"\n",
		);
		return 1;
	}

	const logPath = path.relative(config.paths.rootDir, handle.logFile) || handle.logFile;
	process.stdout.write(
		`${term.green("started")} ${config.config.name} in background (pid ${handle.pid}, mode ${snapshot.state.mode ?? "background"})\n` +
			`  alive logs -f     follow ${path.relative(config.paths.rootDir, config.paths.logFile) || config.paths.logFile}\n` +
			`  ${term.dim(`process stdout: ${logPath}`)}\n` +
			`  alive status      state, inbox, threads\n` +
			`  alive stop        graceful stop (SIGTERM, then SIGKILL)\n`,
	);
	return 0;
}

/**
 * `alive abort-tool <agent>` (#164): write the one-shot flag for the tool the
 * target profile is running right now. This is deliberately not `alive stop`:
 * it never signals the process and never closes the run.
 */
function abortToolCommand(
	cwd: string,
	flags: Record<string, string | boolean>,
	positionals: string[],
): number {
	const base = loadForCli(flags);
	const target = positionals[0]?.trim();
	if (positionals.length > 1) throw new Error("usage: alive abort-tool <agent> [--config CONFIG]");
	let config = base;
	let label = "main";
	if (target && target !== "main") {
		const agent = findManagedAgent(base, target);
		config = loadConfig({ cwd: base.paths.rootDir, configPath: agent.configPath });
		label = agent.id;
	}
	const runtime = snapshotRuntime(config.paths.stateDir, { configPath: config.paths.configPath });
	if (!runtime?.alive) {
		process.stderr.write(`${term.yellow("not running")} — ${label} has no live runtime; nothing to abort\n`);
		return 1;
	}
	const active = runtime.state.activeTool;
	if (!active) {
		process.stderr.write(`${term.yellow("no tool is running")} — ${label} is between tool calls; the run was not touched\n`);
		return 1;
	}
	writeToolAbortRequest(config.paths.stateDir, {
		source: "cli",
		by: process.env.USER?.trim() ? `cli:${process.env.USER.trim()}` : "cli",
		...(runtime.state.runId ? { runId: runtime.state.runId } : {}),
	});
	process.stdout.write(
		`abort requested for ${label}: tool ${active.name} (running ${formatDuration(Math.max(0, Date.now() - active.startedAt))})\n` +
			term.dim("the run continues; the agent receives a tool error and moves to the next step\n"),
	);
	return 0;
}

async function stopCommand(cwd: string, flags: Record<string, string | boolean>, options: CliOptions = {}): Promise<number> {
	return await stopWithConfig(loadForCli(flags), flags, options, "stop");
}

async function stopWithConfig(
	config: LoadedConfig,
	flags: Record<string, string | boolean>,
	options: CliOptions = {},
	initiator: StopInitiator = "restart",
): Promise<number> {
	const service = options.service ?? createServiceControl();
	const result = await service.stop(config, flags, initiator);

	if (result.alreadyStopped) {
		process.stdout.write(`not running${result.pid ? term.gray(` (last pid ${result.pid})`) : ""}\n`);
		return 0;
	}
	if (!result.stopped) {
		process.stderr.write(`${term.red("failed to stop:")} ${result.error ?? "unknown reason"}\n`);
		return 1;
	}
	const how = result.forceKilled ? "SIGKILL" : "SIGTERM";
	const woke = result.wasSuspended ? ", was suspended" : "";
	process.stdout.write(`${term.green("stopped")} pid ${result.pid} (${how}${woke})\n`);
	return 0;
}

async function restartCommand(cwd: string, flags: Record<string, string | boolean>, options: CliOptions = {}): Promise<number> {
	// `--deferred` schedules a systemd unit and touches nothing in this process,
	// so it is the one restart form allowed from inside the harness.
	if (flags.deferred !== undefined) return await deferredRestartCommand(cwd, flags, options);

	const config = loadForCli(flags);
	const env = options.env ?? process.env;
	const harnessPid = snapshotRuntime(config.paths.stateDir)?.pid;
	const detection = detectHarnessEnvironment(env, { harnessPid, selfPid: options.selfPid });

	if (detection.inside) {
		if (!flagBool(flags, "yes") && !flagBool(flags, "y")) {
			process.stderr.write(restartRefusalText(detection));
			return 1;
		}
		process.stderr.write(
			`${term.yellow("warning:")} --yes given — restarting from inside the harness ends this run\n`,
		);
	} else if (detection.outsideReason) {
		// e.g. the update watchdog unit, or the recommended systemd-run form.
		process.stderr.write(`${term.gray(`note: ${detection.outsideReason}`)}\n`);
	}

	const service = options.service ?? createServiceControl();
	const stopped = await stopWithConfig(config, flags, options, "restart");
	if (stopped !== 0) return stopped;
	return service.start(config, flags);
}

/**
 * Flags the scheduled unit's own `alive restart` inherits: everything that says
 * *which* restart to perform. `--deferred`, `--after`, `--user` and `--help` are
 * scheduling concerns and must not leak into the unit (they would either
 * re-defer forever or change the scope the unit already runs in).
 */
function forwardedRestartArgs(flags: Record<string, string | boolean>): string[] {
	const args: string[] = [];
	const config = flagString(flags, "config");
	if (config !== undefined) args.push("--config", config);
	if (flagBool(flags, "force") || flagBool(flags, "kill")) args.push("--force");
	const timeout = flagString(flags, "timeout");
	if (timeout !== undefined) args.push("--timeout", timeout);
	const model = flagString(flags, "model");
	if (model !== undefined) args.push("--model", model);
	if (flagBool(flags, "verbose")) args.push("--verbose");
	return args;
}

/**
 * `alive restart --deferred [--after SECONDS] [--user]`: ask systemd to run
 * `alive restart` a few seconds from now instead of replacing this process.
 *
 * All the work (lingering-unit hygiene, the `--collect` start) lives in
 * `runtime/deferred-restart.ts`; this function only validates the flags and
 * formats the result.
 */
async function deferredRestartCommand(
	cwd: string,
	flags: Record<string, string | boolean>,
	options: CliOptions,
): Promise<number> {
	const inline = typeof flags.deferred === "string" ? flags.deferred : undefined;
	const after = parseDeferredAfter(flagString(flags, "after") ?? inline);
	if (!after.ok) {
		process.stderr.write(`${term.red("error:")} ${after.error}\n`);
		return 1;
	}

	const scope: DeferredScope = flagBool(flags, "user") ? "user" : "system";
	const deps = options.deferred ?? { run: createExecRunner(), now: () => new Date() };
	// The supervisor check needs the harness pid and the state dir. A broken or
	// missing config must not stop the direct fallback, so this is best effort.
	let stateDir: string | undefined;
	let harnessPid: number | undefined;
	try {
		const config = loadForCli(flags);
		stateDir = config.paths.stateDir;
		harnessPid = snapshotRuntime(stateDir)?.pid;
	} catch {
		// No config: the direct strategy still resolves ./alive.config.json.
	}
	const result = await runDeferredRestart(
		{
			cwd,
			afterSec: after.seconds,
			scope,
			restartArgs: forwardedRestartArgs(flags),
			harnessPid,
			stateDir,
			env: options.env ?? process.env,
			...(deps.cgroupText === undefined ? {} : { cgroupText: deps.cgroupText }),
		},
		deps,
	);
	const requestedSystemctl = scope === "user" ? "systemctl --user" : "systemctl";

	if (result.outcome === "blocked") {
		const lines = [`${term.red("refused:")} a deferred restart is already pending`];
		for (const unit of result.pending) {
			lines.push(`  ${unit.unit} is ${unit.active}/${unit.sub}`);
			lines.push(`  inspect: ${requestedSystemctl} status ${unit.unit}`);
			lines.push(`  stop:    ${requestedSystemctl} stop ${unit.unit}`);
		}
		lines.push("Nothing new was scheduled; that unit restarts the harness when it fires.");
		process.stderr.write(`${lines.join("\n")}\n`);
		return 1;
	}
	if (result.outcome === "failed" || !result.unit) {
		process.stderr.write(`${term.red("error:")} ${result.error ?? "deferred restart failed"}\n`);
		return 1;
	}

	for (const unit of result.reset) {
		process.stdout.write(`${term.gray(`note: reset stale unit ${unit.unit} (was ${unit.active}/${unit.sub})`)}\n`);
	}
	for (const warning of result.warnings) {
		process.stderr.write(`${term.yellow("warning:")} ${warning}\n`);
	}
	for (const note of result.notes) {
		process.stderr.write(`${term.gray(`note: ${note}`)}\n`);
	}

	const journal = scope === "user" ? `journalctl --user -u ${result.unit}` : `journalctl -u ${result.unit}`;
	const via =
		result.strategy === "supervisor" && result.supervisor
			? `via supervisor unit ${result.supervisor.unit} (${result.supervisor.scope === "user" ? "systemctl --user" : "systemctl"} restart)`
			: "via alive restart (environment snapshot)";
	process.stdout.write(
		`${term.green("deferred restart scheduled:")} ${result.unit}\n` +
			`  ${via}\n` +
			`  restart in ${result.afterSec}s — the current run will be interrupted in ${result.afterSec}s\n` +
			`  watch it with: ${journal}\n`,
	);
	return 0;
}

async function logsCommand(
	cwd: string,
	flags: Record<string, string | boolean>,
	positionals: string[] = [],
): Promise<number> {
	const config = loadForCli(flags);
	if (positionals.length > 1) throw new Error("usage: alive logs [<source>]");
	// Default is the structured log: on a systemd deployment the process stdout
	// goes to journald, so the stdout file can be a dead October leftover (#285).
	const requested = flagString(flags, "file") ?? flagString(flags, "source") ?? positionals[0] ?? "alive";
	const { source, file } = resolveLogSource(config.paths, requested);
	const json = flagBool(flags, "json");
	const render = (line: string): string | undefined => (json ? line : renderLogLine(source, line));
	// `-n 0` means "no history, only new lines" — hence an explicit 0 check.
	const requestedLines = flagString(flags, "n") ?? flagString(flags, "lines");
	const limit = flagBool(flags, "all")
		? Number.MAX_SAFE_INTEGER
		: requestedLines === undefined
			? 50
			: Math.max(0, Number(requestedLines) || 0);

	const tail = readLogTail(file, limit);
	for (const line of tail) {
		const rendered = render(line);
		if (rendered) process.stdout.write(`${rendered}\n`);
	}

	if (!flagBool(flags, "follow") && !flagBool(flags, "f")) {
		if (tail.length === 0) {
			process.stderr.write(`${term.gray(`nothing logged yet at ${file} (sources: ${LOG_SOURCES.join(", ")})`)}\n`);
		}
		return 0;
	}

	process.stdout.write(`${term.gray(`-- following ${file} (Ctrl+C to stop) --`)}\n`);
	const controller = new AbortController();
	const onSignal = () => controller.abort();
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);
	await followFile(
		file,
		(line) => {
			const rendered = render(line);
			if (rendered) process.stdout.write(`${rendered}\n`);
		},
		{ signal: controller.signal },
	);
	return 0;
}

async function agentsCommand(cwd: string, flags: Record<string, string | boolean>, positionals: string[]): Promise<number> {
	const base = loadForCli(flags);
	const action = positionals[0] ?? "list";
	if (action === "tui") {
		await runAgentConsole({
			listAgents: async () => listAgents(base).map((agent) => {
				const loaded = loadConfig({ cwd, configPath: agent.configPath });
				return {
					id: agent.id,
					name: loaded.config.name,
					enabled: getAgentEnabled(agent),
					running: snapshotRuntime(loaded.paths.stateDir, { configPath: loaded.paths.configPath })?.alive ?? false,
				};
			}),
			listMessages: async (id) => {
				const agent = findManagedAgent(base, id);
				const loaded = loadConfig({ cwd, configPath: agent.configPath });
				return HistoryStore.open(loaded.paths.stateDir).query({ module: "local", thread: operatorAgentThread(id), limit: 300, order: "asc" });
			},
			send: async (id, text) => {
				await sendLocalAgentMessage({ config: base, outbox: new Outbox(base.paths.stateDir), to: id, text, runId: `tui-${Date.now()}`, senderId: "operator", senderName: "Operator" });
			},
			start: async (id) => { await startManagedAgent(base, id); },
			stop: async (id) => { await stopManagedAgent(base, id); },
		});
		return 0;
	}
	if (action === "list") {
		const agents = listAgents(base);
		if (!agents.length) process.stdout.write("no agents; create one with: alive agents create <id>\n");
		for (const agent of agents) {
			const loaded = loadConfig({ cwd, configPath: agent.configPath });
			const snapshot = snapshotRuntime(loaded.paths.stateDir, { configPath: loaded.paths.configPath });
			const running = snapshot?.alive ? `running pid=${snapshot.pid}` : "stopped";
			const enabled = getAgentEnabled(agent) ? "enabled" : "disabled";
			process.stdout.write(`${agent.id.padEnd(20)} ${loaded.config.name}  ${enabled}  ${running}  workspace=${loaded.paths.workspaceDir}\n`);
		}
		return 0;
	}
	if (action === "send" || action === "message") {
		const recipientId = positionals[1];
		const text = positionals.slice(2).join(" ");
		if (!recipientId || !text.trim()) throw new Error("usage: alive agents send <agent-id> <message text>");
		const message = await sendLocalAgentMessage({
			config: base,
			outbox: new Outbox(base.paths.stateDir),
			to: recipientId,
			text,
			runId: `cli-${Date.now()}`,
			senderId: "operator",
			senderName: flagString(flags, "from") ?? "Operator",
		});
		process.stdout.write(`message ${message.id} delivered to ${message.recipientAgentId} (thread ${message.thread})\n`);
		return 0;
	}
	if (action === "inbox" || action === "read") {
		const agent = findManagedAgent(base, positionals[1]);
		const target = loadConfig({ cwd, configPath: agent.configPath });
		const thread = flagString(flags, "thread");
		const limit = Math.max(1, Math.min(Number(flagString(flags, "n") ?? 30) || 30, 1000));
		const messages = listLocalMessages(target, limit, thread);
		if (!messages.length) {
			process.stdout.write(`no local messages for ${agent.id}\n`);
			return 0;
		}
		for (const message of messages) {
			process.stdout.write(`${new Date(message.ts).toISOString()} ${message.direction} ${message.author ?? message.authorId ?? "unknown"} [${message.thread}]: ${message.text}\n`);
		}
		return 0;
	}
	if (["enable", "disable", "edit", "permissions"].includes(action)) {
		const id = positionals[1];
		if (!id) throw new Error(`usage: alive agents ${action} <id>`);
		const agent = findManagedAgent(base, id);
		if (action === "enable") {
			await enableManagedAgent(base, agent.id);
			process.stdout.write(`enabled ${agent.id}; start it with: alive agents start ${agent.id}\n`);
			return 0;
		}
		if (action === "disable") {
			await disableManagedAgent(base, agent.id);
			process.stdout.write(`disabled and stopped ${agent.id}\n`);
			return 0;
		}
		const updates: { name?: string; role?: string; contract?: string; toolAllowlist?: string[]; management?: import("./config.js").AgentManagementPermissions; sandbox?: Partial<import("./sandbox/config.js").SandboxConfig> } = {};
		if (action === "edit") {
			const name = flagString(flags, "name");
			const role = flagString(flags, "role");
			const contract = flagString(flags, "contract");
			const contractFile = flagString(flags, "contract-file");
			const tools = flagString(flags, "tools");
			const sandboxFile = flagString(flags, "sandbox-file");
			if (sandboxFile) updates.sandbox = JSON.parse((await import("node:fs")).readFileSync(path.resolve(cwd, sandboxFile), "utf8"));
			if (name !== undefined) updates.name = name;
			if (role !== undefined) updates.role = role;
			if (contract !== undefined && contractFile !== undefined) throw new Error("use only one of --contract or --contract-file");
			if (contract !== undefined) updates.contract = contract;
			if (contractFile !== undefined) updates.contract = (await import("node:fs")).readFileSync(path.resolve(cwd, contractFile), "utf8");
			if (tools !== undefined) updates.toolAllowlist = tools.split(",").map((tool) => tool.trim()).filter(Boolean);
		}
		const permissionFile = flagString(flags, "permissions-file");
		if (permissionFile) {
			updates.management = JSON.parse((await import("node:fs")).readFileSync(path.resolve(cwd, permissionFile), "utf8"));
		}
		if (!Object.keys(updates).length) throw new Error(`usage: alive agents ${action} ${agent.id} --name NAME --role ROLE --contract TEXT --tools read,write ... --permissions-file JSON`);
		await updateManagedAgentProfile(base, agent.id, updates);
		process.stdout.write(`updated ${agent.id}; security-sensitive changes are active\n`);
		return 0;
	}
	if (action === "create") {
		const id = positionals[1];
		if (!id) throw new Error("usage: alive agents create <id> [--name <name>]");
		const sandboxFile = flagString(flags, "sandbox-file");
		const sandbox = sandboxFile ? JSON.parse((await import("node:fs")).readFileSync(path.resolve(cwd, sandboxFile), "utf8")) : undefined;
		const agent = createAgent(base, id, flagString(flags, "name"), { sandbox });
		process.stdout.write(`created agent ${agent.id}\nconfig: ${agent.configPath}\nworkspace: ${path.join(agent.directory, "workspace")}\nstart: alive agents start ${agent.id}\n`);
		return 0;
	}
	if (action === "request-telegram") {
		const agent = findManagedAgent(base, positionals[1]);
		const chatValue = flagString(flags, "chat");
		if (!chatValue) throw new Error("usage: alive agents request-telegram <id> --chat <private-chat-id>");
		const request = await requestAgentTelegram(base, agent, chatValue);
		process.stdout.write(
			`Managed Bot request for ${agent.id}: ${request.status}, expires ${iso(request.expiresAt)} (chat ${request.chatId}). ` +
				"Approve it in Telegram; the master bot will attach the token when Telegram returns the created bot.\n",
		);
		return 0;
	}
	if (action === "telegram") {
		const agent = findManagedAgent(base, positionals[1]);
		const tokenEnv = configureAgentTelegram(agent, flagString(flags, "token-env"));
		process.stdout.write(`Telegram enabled for ${agent.id} using $${tokenEnv}; restart the agent to apply.\n`);
		return 0;
	}
	if (action === "start" || action === "stop" || action === "restart" || action === "status") {
		const agent = findManagedAgent(base, positionals[1]);
		if (action === "start") {
			const started = await startManagedAgent(base, agent.id);
			process.stdout.write(`started ${agent.id} (pid ${started.pid})\n`);
			return 0;
		}
		if (action === "stop") {
			await stopManagedAgent(base, agent.id);
			process.stdout.write(`stopped ${agent.id}\n`);
			return 0;
		}
		if (action === "restart") {
			const started = await restartManagedAgent(base, agent.id);
			process.stdout.write(`restarted ${agent.id} (pid ${started.pid})\n`);
			return 0;
		}
		return statusCommand(cwd, { ...flags, config: agent.configPath });
	}
	throw new Error(`unknown agents action: ${action} (use list, create, edit, permissions, enable, disable, send, inbox, start, stop, restart, status, telegram, request-telegram)`);
}

function findManagedAgent(base: LoadedConfig, idInput: string | undefined) {
	if (!idInput) throw new Error("agent id is required");
	const id = validateAgentId(idInput);
	const agent = listAgents(base).find((item) => item.id === id);
	if (!agent) throw new Error(`unknown agent: ${id}`);
	return agent;
}

function sayCommand(cwd: string, flags: Record<string, string | boolean>, text: string): number {
	const config = loadForCli(flags);
	if (!text.trim()) throw new Error("usage: alive say <text> [--thread console] [--no-reply]");
	const store = EventStore.open(config.paths.stateDir);
	const thread = flagString(flags, "thread") ?? "console";
	const expectsReply = !flagBool(flags, "no-reply");
	const event = store.append({
		kind: "user_message",
		source: "cli",
		priority: (flagString(flags, "priority") as EventPriority | undefined) ?? "normal",
		title: `message from ${flagString(flags, "from") ?? thread}`,
		text,
		thread,
		expectsReply,
		meta: { from: flagString(flags, "from") ?? thread, via: "cli" },
	});
	process.stdout.write(`queued ${event.id} (seq ${event.seq}) for thread "${thread}"${runningHint(config)}\n`);
	return 0;
}

function emitCommand(cwd: string, flags: Record<string, string | boolean>, text: string): number {
	const config = loadForCli(flags);
	const json = flagString(flags, "json");
	let payload: unknown;
	if (json) {
		try {
			payload = JSON.parse(json);
		} catch {
			throw new Error("--json must be valid JSON");
		}
	}
	if (!text.trim() && payload === undefined) throw new Error("usage: alive emit <text> [--json '<payload>']");
	const store = EventStore.open(config.paths.stateDir);
	const kind = (flagString(flags, "kind") as never) ?? "observability";
	const event = store.append({
		kind,
		source: "cli",
		priority: (flagString(flags, "priority") as EventPriority | undefined) ?? "normal",
		title: flagString(flags, "title") ?? oneLine(text || JSON.stringify(payload), 80),
		text: text.trim() ? text : JSON.stringify(payload, null, 2),
		payload,
		thread: flagString(flags, "thread"),
		expectsReply: flagBool(flags, "expects-reply"),
		dedupeKey: flagString(flags, "dedupe"),
	});
	process.stdout.write(`queued ${event.id} (seq ${event.seq}) kind=${event.kind}${runningHint(config)}\n`);
	return 0;
}

function remindCommand(cwd: string, flags: Record<string, string | boolean>, text: string): number {
	const config = loadForCli(flags);
	if (!text.trim()) throw new Error("usage: alive remind <text> --in 5m | --at <ISO>");
	const inFlag = flagString(flags, "in");
	const atFlag = flagString(flags, "at");
	const dueAt = inFlag ? Date.now() + parseDurationMs(inFlag) : atFlag ? parseTimestamp(atFlag) : undefined;
	if (!dueAt) throw new Error("one of --in <duration> or --at <timestamp> is required");
	const reminders = new ReminderStore(config.paths.stateDir);
	const reminder = reminders.add({ text, dueAt, thread: flagString(flags, "thread") });
	process.stdout.write(`reminder ${reminder.id} scheduled for ${iso(dueAt)} (in ${formatDuration(dueAt - Date.now())})\n`);
	return 0;
}

function remindersCommand(cwd: string, _flags: Record<string, string | boolean>): number {
	const config = loadForCli(_flags);
	const reminders = new ReminderStore(config.paths.stateDir);
	const all = reminders.list(flagBool(_flags, "all") ? { includeInactive: true } : {});
	if (all.length === 0) {
		process.stdout.write("no reminders\n");
		return 0;
	}
	for (const reminder of all) {
		const status = reminder.firedAt ? "fired" : reminder.cancelledAt ? "cancelled" : "pending";
		process.stdout.write(
			`${reminder.id}  ${iso(reminder.dueAt)}  [${status}]${reminder.thread ? ` thread=${reminder.thread}` : ""}  ${reminder.text}\n`,
		);
	}
	return 0;
}

function statusCommand(cwd: string, flags: Record<string, string | boolean>): number {
	const config = loadForCli(flags);
	const store = EventStore.open(config.paths.stateDir);
	const reminders = new ReminderStore(config.paths.stateDir);
	const threads = new ThreadStore(config.paths.stateDir);
	const policy = new PolicyStore(config.paths.stateDir);
	const runs = new RunLog(config.paths.stateDir);
	const runtime = readRuntimeState(config.paths.stateDir);
	// Identity-checked: a recycled pid must not read as this profile's runtime (#207/#212).
	const snapshot = snapshotRuntime(config.paths.stateDir, { configPath: config.paths.configPath });
	const usage = runs.usageToday();
	const storeStatus = store.status();
	const running = snapshot?.alive ?? false;
	const heartbeat = readHeartbeatStatus(config.paths.stateDir, config.config.updates.heartbeatStaleMs);
	// Process-level health (#175): a dead pid without a clean stop, a live pid whose
	// heartbeat went silent, or no runtime and no heartbeat at all. The existing
	// working/waiting/sleeping state remains separate (`alive status` shows the
	// runtime status while the process is alive).
	const health = deriveAgentHealth(runtime, {
		configPath: config.paths.configPath,
		heartbeatAgeMs: heartbeat.ageMs,
		silentMs: config.config.health.silentMs,
		unitStatus: heartbeat.heartbeat?.unitStatus,
		startLoop: heartbeat.startLoop ?? heartbeat.heartbeat?.startLoop,
		// A profile that never ran has no runtime for a normal reason: the mark of a
		// launch lives in usage.json / runs.jsonl / logs / heartbeat.json (#190).
		launchHistory: hasLaunchHistory(config.paths.stateDir),
	});
	// An open run whose `lastTickAt` is older than `loop.runStallMs` is stalled
	// (#173). Derived at read time, so a frozen process is visible even though it
	// can no longer write runtime.json itself.
	const stall = running && runtime
		? detectRunStall({
				runId: runtime.runId,
				lastTickAt: runtime.lastTickAt,
				now: Date.now(),
				thresholdMs: config.config.loop.runStallMs,
			})
		: undefined;
	// Telegram keeps its identity/conflict state on disk so `alive status` can
	// report a stale bot or a duplicate poller even while the runtime is busy.
	const telegramState = config.config.modules.telegram.enabled
		? new TelegramStateStore(path.join(config.paths.modulesDir, "telegram")).load()
		: undefined;
	const telegramIdentity = telegramState ? telegramIdentityView(telegramState.me) : undefined;
	const telegramConflict = telegramState?.pollerConflict;
	const telegramReport =
		telegramIdentity && (telegramConflict || telegramState?.me)
			? {
					identity: telegramIdentity,
					...(telegramConflict ? { pollerConflict: { ...telegramConflict, state: "duplicate-poller" } } : {}),
				}
			: undefined;
	const last = runs.last();
	const cachePerTurn = last ? cacheReadPerTurn(last.usage ?? { cacheRead: 0 }, runTurnCount(last)) : null;
	// Current context is written by the runtime into runtime.json (#170); the
	// cacheRead/turn metric is derived from the last recorded run, never invented.
	const contextMetric = contextMetricsText({ contextTokens: runtime?.contextTokens, cacheReadPerTurn: cachePerTurn });
	// Worktrees can be tens of gigabytes; never let `status` hang on a full scan.
	// Sandboxed worktrees live inside the guest VM and are not host-visible.
	const workerWorktrees = config.config.workers.enabled && !config.config.sandbox.enabled
		? measureWorktrees(worktreesRoot(config.paths, config.config.workers.worktreesDirectory), { timeoutMs: 2_000 })
		: undefined;
	// Same budget for the pi transcripts (#222): they reached 886 MB on one
	// profile. `state/sessions` is a host state directory even for a sandboxed
	// profile — only the workspace lives in the guest VM — so it is always
	// measured from here rather than guessed.
	const sessions = measureSessions(config.paths.sessionsDir, { timeoutMs: 2_000 });

	if (flagBool(flags, "json")) {
		process.stdout.write(
			`${JSON.stringify(
				{
					config: redactSecrets(config.config),
					paths: config.paths,
					runtime: runtime && running ? runtime : null,
					staleRuntime: runtime && !running ? runtime : null,
					health,
					inbox: storeStatus,
					reminders: reminders.list(),
					threads: threads.all(),
					policy: policy.load(),
					modules: describeModules(config.config),
					...(telegramReport ? { telegram: telegramReport } : {}),
					workers: config.config.workers.enabled ? new WorkerStore(config.paths).list() : undefined,
					...(workerWorktrees ? { workerWorktrees } : {}),
					sessions,
					usageToday: usage,
					lastRun: last,
					context: { tokens: runtime?.contextTokens, cacheReadPerTurn: cachePerTurn },
					...(stall ? { runStalled: stall } : {}),
				},
				null,
				2,
			)}\n`,
		);
		return 0;
	}

	const line = (label: string, value: string) => process.stdout.write(`${label.padEnd(12)} ${value}\n`);
	line("agent", config.config.name);
	if (health.state === "dead") {
		line("status", `${term.red("dead")} — ${health.reason ?? "no signs of life"}`);
	} else if (health.state === "stopped" && health.neverStarted) {
		// Never started is neither running nor failing: say so instead of "not running" (#190).
		line("status", "sleeping (never started)");
	} else {
		line("status", running && runtime ? `${stall ? term.red("stalled") : runtime.status} (pid ${runtime.pid})` : "not running");
	}
	if (stall && runtime) {
		line(
			"stalled",
			term.red(
				`run #${runtime.runIndex} has not ticked for ${formatDuration(stall.ageMs)}` +
					` (threshold ${formatDuration(stall.thresholdMs)}); the run is still open`,
			),
		);
	}
	if (running && runtime && runtime.status === "error") {
		// A halted boot stays alive on purpose (#178); say why instead of only
		// showing the status word.
		line("error", term.red(oneLine(runtime.error ?? "unknown error", 300)));
	}
	const startLoop = heartbeat.startLoop ?? heartbeat.heartbeat?.startLoop;
	if (startLoop?.warn) {
		// Repeated starts are a process-level signal, visible even when the current
		// boot is otherwise healthy (#178).
		line("restart loop:", `${startLoop.starts} starts in 10m`);
	}
	if (running && runtime) {
		line("mode", `${runtime.mode ?? "foreground"}${snapshot?.suspended ? term.red(" — SUSPENDED (SIGSTOP/Ctrl+Z), serves nothing") : ""}`);
		line("uptime", formatDuration(Date.now() - runtime.startedAt));
		line("model", runtime.model ?? "(default)");
		line("session", runtime.sessionFile ?? "(none)");
		line("idle", runtime.idling ? `yes since ${iso(runtime.idleSince ?? runtime.lastTickAt)}` : "no");
		line("sleeps", String(runtime.sleeps ?? 0));
		line("logs", `${term.dim("alive logs -f")}  ${path.relative(config.paths.rootDir, config.paths.logFile)}`);
	} else if (snapshot && !snapshot.cleanStop) {
		line("stale", `runtime state for pid ${snapshot.pid} (${snapshot.state.status}) — start with ${term.dim("alive run")}`);
	}
	line("inbox", `pending ${storeStatus.pending} (acked ${storeStatus.ackedSeq} of ${storeStatus.totalEvents})`);
	const open = threads.unsettled(config.config.loop.maxNudges);
	line("threads", open.length > 0 ? open.map((t) => `${t.thread}(${t.attempts}x)`).join(", ") : "none open");
	const pendingReminders = reminders.list();
	line(
		"reminders",
		pendingReminders.length > 0
			? `${pendingReminders.length}, next in ${formatDuration((pendingReminders[0]?.dueAt ?? 0) - Date.now())}`
			: "none",
	);
	line("policy", `${policy.load().defaultMode} default, ${policy.load().rules.length} rule(s)`);
	const modules = describeModules(config.config);
	const enabledModules = modules.filter((m) => m.enabled);
	line("modules", enabledModules.length > 0 ? enabledModules.map((m) => m.name).join(", ") : `none (${modules.length} available)`);
	if (telegramReport) {
		line(
			"telegram",
			telegramConflict
				? `duplicate poller: ${telegramConflict.message} (since ${iso(telegramConflict.since)})`
				: telegramIdentity!.text,
		);
	}
	line("budget", `$${usage.cost.toFixed(4)} today, ${usage.runs} runs, ${usage.turns} turns`);
	line("context", contextMetric);
	line("last run", last ? `#${last.index} ${formatDuration(last.durationMs)} ${last.stopReason}${last.contextReset ? ` (context reset: ${last.contextReset.reason})` : ""}` : "never");
	line(
		"sessions",
		`${sessions.files} file(s), ${sessions.bytes === null ? "size n/a (scan timed out)" : formatBytes(sessions.bytes)}` +
			`  (${term.dim("alive sessions gc")})`,
	);
	line("workspace", config.paths.workspaceDir);
	line("journal", config.paths.journalDir);
	if (config.config.workers.enabled) {
		const workerRecords = new WorkerStore(config.paths).list();
		const active = workerRecords.filter((record) => record.status === "running" || record.status === "starting").length;
		line("workers", `${active}/${config.config.workers.maxConcurrent} active, ${workerRecords.length} total`);
		line(
			"worktrees",
			workerWorktrees
				? `${workerWorktrees.count} dirs, ${workerWorktrees.bytes === null ? "size n/a (scan timed out)" : formatBytes(workerWorktrees.bytes)}`
				: "inside sandbox VM (not measured from host)",
		);
	}
	return 0;
}

/**
 * `alive heartbeat`: is the runtime alive, and which build is running?
 *
 * Contract for outside watchdogs: exit 0 while the heartbeat is fresh, 1 when it
 * is missing or older than `updates.heartbeatStaleMs` (300000 ms by default).
 * No flags prints the contents and age, `--status` prints one line, `--json`
 * prints machine-readable JSON.
 */
function heartbeatCommand(flags: Record<string, string | boolean>, positionals: string[] = []): number {
	const usage = "usage: alive heartbeat [--status] [--json] [--config CONFIG]";
	if (flagBool(flags, "help") || flagBool(flags, "h")) {
		process.stdout.write(
			`${usage}\n\n` +
				"  --status   one line: fresh|stale|missing, age, pid, version, build and the file path\n" +
				"  --json     machine-readable status and heartbeat contents\n\n" +
				"The heartbeat (<stateDir>/heartbeat.json) is written once when the runtime starts:\n" +
				'{ "pid", "startedAt" (ISO), "version", "buildId", "tag"?, "ref"? }.\n' +
				"version comes from package.json on disk, so an update can change it before the\n" +
				"running process restarts. buildId identifies the loaded code; compare it to know\n" +
				"which build is actually running.\n" +
				"Exit code: 0 while it is fresh, 1 when it is missing or older than\n" +
				"updates.heartbeatStaleMs (default 300000 = 5 minutes). This is the signal an\n" +
				"external watchdog uses to decide that the harness is down.\n",
		);
		return 0;
	}
	const known = new Set(["status", "json", "config", "help", "h"]);
	const unknown = Object.keys(flags).filter((key) => !known.has(key));
	if (unknown.length > 0) {
		throw new Error(`unknown flag${unknown.length === 1 ? "" : "s"}: --${unknown.join(", --")} (${usage})`);
	}
	if (positionals.length > 0) throw new Error(usage);

	const config = loadForCli(flags);
	const status = readHeartbeatStatus(config.paths.stateDir, config.config.updates.heartbeatStaleMs);
	const code = status.fresh ? 0 : 1;
	const limit = formatDuration(status.staleAfterMs);
	const age = status.ageMs === undefined ? "unknown" : formatDuration(status.ageMs);

	if (flagBool(flags, "json")) {
		process.stdout.write(
			`${JSON.stringify(
				{
					path: status.path,
					state: status.state,
					fresh: status.fresh,
					ageMs: status.ageMs ?? null,
					uptimeMs: status.uptimeMs ?? null,
					staleAfterMs: status.staleAfterMs,
					heartbeat: status.heartbeat ?? null,
				},
				null,
				2,
			)}\n`,
		);
		return code;
	}

	const heartbeat = status.heartbeat;
	if (flagBool(flags, "status")) {
		const agePart = status.state === "missing" ? "no readable heartbeat file" : `age ${age} (limit ${limit})`;
		const detail = heartbeat ? `  pid ${heartbeat.pid}  version ${heartbeat.version}  build ${heartbeat.buildId}` : "";
		process.stdout.write(`${status.state}  ${agePart}${detail}  ${status.path}\n`);
		return code;
	}

	const line = (label: string, value: string) => process.stdout.write(`${label.padEnd(12)} ${value}\n`);
	line("heartbeat", status.path);
	line(
		"status",
		status.state === "missing"
			? "missing — no readable heartbeat file (the runtime has not started, or it was removed or corrupt)"
			: `${status.state} — ${age} old, limit ${limit}`,
	);
	if (heartbeat) {
		line("pid", String(heartbeat.pid));
		line("startedAt", heartbeat.startedAt);
		if (status.uptimeMs !== undefined) line("running", formatDuration(status.uptimeMs));
		line("version", heartbeat.version);
		line("build", heartbeat.buildId);
		line("tag", heartbeat.tag ?? "(unknown)");
		line("ref", heartbeat.ref ?? "(unknown)");
	}
	return code;
}

function redactSecrets(config: AliveConfig): AliveConfig {
	return redactSecretFields(config);
}

async function workersCommand(cwd: string, flags: Record<string, string | boolean>, positionals: string[]): Promise<number> {
	const config = loadForCli(flags);
	const action = positionals[0] ?? "list";
	const store = new WorkerStore(config.paths);
	if (action === "prune") {
		if (positionals.length > 1) throw new Error("usage: alive workers prune [--dry-run] [--keep N] [--older-than-days M] [--json]");
		return await pruneWorktreesCommand(config, flags);
	}
	if (action === "list") {
		const records = store.list();
		if (records.length === 0) {
			process.stdout.write("no workers\n");
			return 0;
		}
		for (const record of records) {
			const changed = record.lastResult ? ` — ${oneLine(record.lastResult, 160)}` : record.lastError ? ` — error: ${oneLine(record.lastError, 160)}` : "";
			process.stdout.write(`${workerLabel(record)}${changed}\n`);
		}
		return 0;
	}
	if (action === "status") {
		const id = validateWorkerId(positionals[1] ?? "");
		const record = store.load(id);
		if (!record) throw new Error(`unknown worker: ${id}`);
		if (record.sandboxed) {
			process.stdout.write(`${renderWorkerRecord(record)}\n`);
			process.stdout.write("git state: inside the agent VM; use the agent's worker({action:\"status\"}) tool\n");
			return 0;
		}
		const env = createHostWorkerEnvironment(config.paths.rootDir);
		const git = (await env.exists(record.workspacePath)) ? await gitState(env, record.workspacePath).catch(() => undefined) : undefined;
		process.stdout.write(`${renderWorkerRecord(record, { git })}\n`);
		return 0;
	}
	if (action === "diff") {
		const id = validateWorkerId(positionals[1] ?? "");
		const record = store.load(id);
		if (!record) throw new Error(`unknown worker: ${id}`);
		if (record.sandboxed) {
			throw new Error("this worker runs inside the agent VM; use the agent's worker({action:\"diff\"}) tool (the VM cannot be shared with the CLI)");
		}
		const env = createHostWorkerEnvironment(config.paths.rootDir);
		if (!(await isGitRepository(env, record.workspacePath))) throw new Error(`worker workspace is not a git repository: ${record.workspacePath}`);
		const diff = await gitDiff(env, record.workspacePath, { baseCommit: record.baseCommit, full: flagBool(flags, "full") });
		process.stdout.write(`${diff.state.changed.length > 0 ? diff.state.changed.join("\n") : "(clean working tree)"}\n`);
		if (diff.stat) process.stdout.write(`\n${diff.stat}\n`);
		if (diff.patch) process.stdout.write(`\n${diff.patch}\n`);
		return 0;
	}
	if (action === "models") {
		const workers = config.config.workers;
		process.stdout.write(`enabled: ${workers.enabled}\n`);
		process.stdout.write(`environment: ${config.config.sandbox.enabled ? "sandbox VM (same VM as the agent)" : "host"}\n`);
		process.stdout.write(`models: ${workers.models.join(", ") || "(none)"}\n`);
		process.stdout.write(`default: ${workers.defaultModel || "(none)"}\n`);
		process.stdout.write(`permissions: ${Object.entries(workers.permissions).filter(([, value]) => value).map(([key]) => key).join(", ") || "(none)"}\n`);
		return 0;
	}
	throw new Error("usage: alive workers list | status <id> | diff <id> [--full] | models | prune [--dry-run] [--keep N] [--older-than-days M] [--json]");
}

const WORKTREES_PRUNE_USAGE =
	"usage: alive workers prune [--dry-run] [--keep N] [--older-than-days M] [--json] [--config CONFIG]\n" +
	"\n" +
	"  --dry-run            report what would be removed; delete nothing\n" +
	"  --keep N             keep the N newest clean worktrees (default 5)\n" +
	"  --older-than-days M  only remove worktrees at least M days old\n" +
	"  --json               machine-readable result (entries, counters, freed bytes)\n" +
	"\n" +
	"Active/interrupted workers and worktrees with uncommitted changes are never\n" +
	"touched. Branches are left in the repository. For sandboxed profiles the scan\n" +
	"and removal run inside the agent VM.\n";

function parseNonNegativeNumber(flags: Record<string, string | boolean>, key: string): number | undefined {
	if (flags[key] === undefined) return undefined;
	if (flags[key] === true) throw new Error(`--${key} requires a value`);
	const value = Number(flags[key]);
	if (!Number.isFinite(value) || value < 0) throw new Error(`--${key} must be a non-negative number`);
	return value;
}

function renderWorktreePrune(result: WorktreePruneResult): string {
	const lines: string[] = [`worktrees: ${result.root} (${result.scanned} dir(s))`];
	for (const entry of result.entries) {
		const age = `${entry.ageDays.toFixed(1)}d`;
		if (entry.action === "removed") {
			lines.push(`  removed  ${entry.name}  ${formatBytes(entry.bytes ?? 0)}  ${age}${result.dryRun ? "  (dry run)" : ""}`);
			continue;
		}
		const detail = entry.detail ? `: ${oneLine(entry.detail, 160)}` : "";
		lines.push(`  skipped: ${entry.reason}  ${entry.name}  ${age}${detail}`);
	}
	const reasons = Object.entries(result.skippedByReason)
		.filter(([, count]) => count > 0)
		.map(([reason, count]) => `${reason} ${count}`)
		.join(", ");
	lines.push(
		`${result.dryRun ? "would prune" : "pruned"}: ${result.removed} removed, ${result.skipped} skipped` +
			`${reasons ? ` (${reasons})` : ""}, ${formatBytes(result.freedBytes)} ${result.dryRun ? "would be freed" : "freed"}`,
	);
	return `${lines.join("\n")}\n`;
}

async function pruneWorktreesCommand(config: LoadedConfig, flags: Record<string, string | boolean>): Promise<number> {
	const known = new Set(["dry-run", "keep", "older-than-days", "json", "config", "help", "h"]);
	const unknown = Object.keys(flags).filter((key) => !known.has(key));
	if (unknown.length > 0) {
		throw new Error(`unknown flag${unknown.length === 1 ? "" : "s"}: --${unknown.join(", --")} (${WORKTREES_PRUNE_USAGE.split("\n")[0]})`);
	}
	if (flagBool(flags, "help") || flagBool(flags, "h")) {
		process.stdout.write(WORKTREES_PRUNE_USAGE);
		return 0;
	}
	const keepValue = parseNonNegativeNumber(flags, "keep");
	if (keepValue !== undefined && !Number.isInteger(keepValue)) throw new Error("--keep must be a non-negative integer");
	const olderThanDays = parseNonNegativeNumber(flags, "older-than-days");
	let sandbox: SandboxManager | undefined;
	let result: WorktreePruneResult;
	try {
		if (config.config.sandbox.enabled) {
			// Worker worktrees live inside the same VM as the agent. Booting the
			// manager here is the same trade-off as `alive sandbox status`.
			const { SandboxManager: SandboxManagerImpl } = await import("./sandbox/manager.js");
			sandbox = new SandboxManagerImpl(config, makeLogger(config));
		}
		const environment = createWorkerEnvironment(config, sandbox);
		result = await pruneWorkerWorktrees({
			root: workerWorktreesRoot(config, environment),
			environment,
			records: new WorkerStore(config.paths).list(),
			keep: keepValue ?? DEFAULT_WORKTREE_KEEP,
			olderThanDays,
			dryRun: flagBool(flags, "dry-run"),
		});
	} finally {
		await sandbox?.close();
	}
	if (flagBool(flags, "json")) {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
	} else {
		process.stdout.write(renderWorktreePrune(result));
	}
	return 0;
}

const SESSIONS_USAGE =
	"usage: alive sessions gc [--dry-run] [--older-than-days N] [--max-size-mb M] [--keep N] [--json] [--config CONFIG]\n" +
	"       alive sessions stats [--json] [--config CONFIG]\n" +
	"\n" +
	"  gc --dry-run            print the plan and the bytes that would be freed, including the\n" +
	"                          archive rotation preview; gzip, delete and move nothing\n" +
	"  gc --older-than-days N  archive transcripts older than N days (default 14)\n" +
	"  gc --max-size-mb M      when all transcripts exceed M MB, archive the oldest until they fit\n" +
	"                          (default 0 = no size limit, age alone decides)\n" +
	"  gc --keep N             always leave the N newest transcripts alone (default 3)\n" +
	"  gc --json               machine-readable plan/result (gc counters + rotation)\n" +
	"  stats                   read-only: size, age, messages, bytes by content kind,\n" +
	"                          inline base64 payloads and image attachments, archive dirs\n" +
	"                          (and how far they are over sessions.archiveRotate.maxBytes)\n" +
	"\n" +
	"gc never deletes a transcript: files are moved to <stateDir>/sessions-archive-YYYYMMDD-HHMM/.\n" +
	"The active transcript (runtime.json: sessionFile) and files modified in the last\n" +
	"10 minutes are never moved.\n" +
	"\n" +
	"Archive rotation (#228) is OFF by default (sessions.archiveRotate.enabled=false): gc only\n" +
	"moves transcripts. When enabled, files inside <stateDir>/sessions-archive-*/ are gzipped\n" +
	"after sessions.archiveRotate.gzipAfterDays (default 7) and deleted after\n" +
	"sessions.archiveRotate.deleteAfterDays (default 30); the .gz keeps the original mtime.\n" +
	"sessions.archiveRotate.maxBytes (default 0 = off) caps the total archive size: when it\n" +
	"is exceeded, the OLDEST files are deleted until the total fits, across all archive\n" +
	"directories; a file younger than 2 days is never deleted by the cap. Age deletion and\n" +
	"the cap share one oldest-first order, and a file deleted by the cap is never gzipped.\n" +
	"Rotation never touches the live <stateDir>/sessions/ directory, and a failed gzip/delete\n" +
	"only logs a warning. --dry-run previews rotation even while it is disabled.\n";

function renderSessionRotation(rotation: SessionRotateResult): string[] {
	const dry = rotation.dryRun;
	// Disabled and not previewing: one informational line, no scan, no change.
	if (!rotation.enabled && !dry) return ["archive rotation: disabled (sessions.archiveRotate.enabled)"];
	const lines: string[] = [];
	if (!rotation.enabled && dry) {
		lines.push("archive rotation: dry run preview only — sessions.archiveRotate.enabled is off, a real run rotates nothing");
	}
	lines.push(
		`archives: ${rotation.dirs} dir(s), ${rotation.files} file(s), ${formatBytes(rotation.bytesBefore)} in ${rotation.stateDir}`,
	);
	if (rotation.capBytes > 0 && rotation.overCapBefore > 0) {
		// Cap deletions are known exactly even in a dry run, so the line shows the
		// current and the projected volume (a gzip candidate's size is still unknown).
		const deletionFreed = rotation.entries
			.filter((entry) => entry.action === "deleted")
			.reduce((sum, entry) => sum + entry.bytesBefore, 0);
		const projected = rotation.bytesBefore - deletionFreed;
		const stillOver = rotation.overCapAfter > 0 ? `, still over cap by ${formatBytes(rotation.overCapAfter)}` : "";
		lines.push(
			`cap: max ${formatBytes(rotation.capBytes)}, archives ${formatBytes(rotation.bytesBefore)}, ` +
				`over cap by ${formatBytes(rotation.overCapBefore)}; ` +
				`${dry ? "would delete" : "deleted"} ${rotation.deletedByCap} file(s) oldest first, ` +
				`${formatBytes(rotation.bytesBefore)} -> ${formatBytes(projected)}${stillOver}`,
		);
	}
	for (const entry of rotation.entries) {
		const age = `${entry.ageDays.toFixed(1)}d`;
		const where = `${entry.dir}/${entry.name}`;
		if (entry.action === "gzipped") {
			const after = entry.bytesAfter === null ? "size unknown until compressed" : formatBytes(entry.bytesAfter);
			lines.push(`  ${dry ? "would gzip" : "gzipped"} ${where}  ${formatBytes(entry.bytesBefore)} -> ${after}  ${age}${dry ? "  (dry run)" : ""}`);
			continue;
		}
		if (entry.action === "deleted") {
			const overCap = entry.reason === "cap" ? " (over cap)" : "";
			lines.push(`  ${dry ? "would delete" : "deleted"}${overCap} ${where}  ${formatBytes(entry.bytesBefore)}  ${age}${dry ? "  (dry run)" : ""}`);
			continue;
		}
		const detail = entry.detail ? ` (${oneLine(entry.detail, 160)})` : "";
		lines.push(`  error: ${where}  ${formatBytes(entry.bytesBefore)}  ${age}${detail}`);
	}
	// In a dry run only deletions have a known saving: a gzip result is unknown
	// until the file is actually compressed.
	const freed = dry
		? `${formatBytes(rotation.freedBytes)} freed by deletions only (gzip savings unknown until compressed)`
		: `${formatBytes(rotation.freedBytes)} freed`;
	lines.push(
		`archive rotation: ${dry ? "would gzip" : "gzipped"} ${rotation.gzipped} file(s), ` +
			`${dry ? "would delete" : "deleted"} ${rotation.deleted} file(s), ` +
			`removed ${rotation.removedDirs.length} dir(s), ${freed}`,
	);
	return lines;
}

function renderSessionGc(result: SessionGcResult, rotation?: SessionRotateResult): string {
	const lines: string[] = [
		`sessions: ${result.sessionsDir} (${result.scanned} file(s), ${formatBytes(result.totalBytes)})`,
		`archive:  ${result.archiveDir}${result.dryRun ? "  (dry run, nothing moved)" : ""}`,
	];
	for (const entry of result.entries) {
		const age = `${entry.ageDays.toFixed(1)}d`;
		if (entry.action === "archived") {
			const why = entry.reason === "max-size" ? "size budget" : "older than the retention age";
			lines.push(`  archived ${entry.name}  ${formatBytes(entry.bytes)}  ${age}${result.dryRun ? "  (dry run)" : ""} — ${why}`);
			continue;
		}
		const detail = entry.detail ? ` (${oneLine(entry.detail, 160)})` : "";
		lines.push(`  skipped: ${entry.reason}  ${entry.name}  ${formatBytes(entry.bytes)}  ${age}${detail}`);
	}
	lines.push(
		`${result.dryRun ? "would archive" : "archived"}: ${result.archived} moved, ${result.skipped} skipped, ` +
			`${formatBytes(result.freedBytes)} ${result.dryRun ? "would be freed" : "freed"}`,
	);
	if (rotation) lines.push(...renderSessionRotation(rotation));
	return `${lines.join("\n")}\n`;
}

function renderSessionStats(
	result: SessionStatsResult,
	archives?: SessionArchiveUsage,
	active?: ActiveSessionStats,
): string {
	const bytes = (value: number): string => formatBytes(value);
	const lines: string[] = [
		`sessions: ${result.sessionsDir} (${result.files} file(s), ${bytes(result.bytes)})`,
	];
	lines.push(formatActiveSessionLine(active));
	if (archives) {
		if (archives.dirs === 0) {
			lines.push("archives: none");
		} else {
			const oldest = archives.oldestAgeDays === null ? "n/a" : `${archives.oldestAgeDays.toFixed(1)}d`;
			const cap = archives.capBytes > 0 ? `, cap ${bytes(archives.capBytes)}, over cap by ${bytes(archives.overCapBytes)}` : "";
			lines.push(`archives: ${archives.dirs} dir(s), ${archives.files} file(s), ${bytes(archives.bytes)}, oldest ${oldest}${cap}`);
		}
	}
	for (const entry of result.entries) {
		lines.push(
			`  ${entry.name}  ${bytes(entry.bytes)}  ${entry.ageDays.toFixed(1)}d  ${entry.messages} msg` +
				`  text ${bytes(entry.contentBytes.text)}  thinking ${bytes(entry.contentBytes.thinking)}` +
				`  tool ${bytes(entry.contentBytes.tool)}  image ${bytes(entry.contentBytes.image)}` +
				`  base64 ${entry.base64Blocks} block(s) ${bytes(entry.base64Bytes)}`,
		);
	}
	lines.push(
		`totals: text ${bytes(result.contentBytes.text)}, thinking ${bytes(result.contentBytes.thinking)}, ` +
			`tool ${bytes(result.contentBytes.tool)}, image ${bytes(result.contentBytes.image)}, ` +
			`base64 ${bytes(result.contentBytes.base64)} in ${result.base64Blocks} block(s), ` +
			`${result.imageBlocks} image attachment(s) ${bytes(result.imageBytes)}`,
	);
	return `${lines.join("\n")}\n`;
}

/**
 * `alive sessions`: transcript hygiene (#222) and archive rotation (#228).
 *
 * `gc` archives old transcripts by age and/or total size, then rotates the
 * archive directories if the operator enabled it; `stats` measures where the
 * bytes go (inline base64 frames) and how big the archives are, without
 * changing anything. Both read `paths.sessionsDir`, which is a host state
 * directory for every profile.
 */
async function sessionsCommand(flags: Record<string, string | boolean>, positionals: string[]): Promise<number> {
	const action = positionals[0];
	const known = new Set([
		"dry-run",
		"older-than-days",
		"max-size-mb",
		"keep",
		"json",
		"config",
		"verbose",
		"help",
		"h",
	]);
	const unknown = Object.keys(flags).filter((key) => !known.has(key));
	if (unknown.length > 0) {
		throw new Error(`unknown flag${unknown.length === 1 ? "" : "s"}: --${unknown.join(", --")} (alive sessions gc|stats)`);
	}
	if (flagBool(flags, "help") || flagBool(flags, "h") || !action) {
		process.stdout.write(SESSIONS_USAGE);
		return action ? 0 : 1;
	}
	if (positionals.length > 1) throw new Error("usage: alive sessions gc|stats [--json] [--config CONFIG]");
	const config = loadForCli(flags);

	if (action === "gc") {
		const keep = parseNonNegativeNumber(flags, "keep");
		if (keep !== undefined && !Number.isInteger(keep)) throw new Error("--keep must be a non-negative integer");
		const olderThanDays = parseNonNegativeNumber(flags, "older-than-days");
		const maxSizeMb = parseNonNegativeNumber(flags, "max-size-mb");
		// Whatever runtime.json names is never moved, running or not: it is the
		// transcript the next `continue` start resumes. The mtime guard inside gc
		// additionally covers a boot that has not published its file yet.
		const log = makeLogger(config, !flagBool(flags, "verbose"));
		const result = runSessionGc({
			sessionsDir: config.paths.sessionsDir,
			stateDir: config.paths.stateDir,
			log,
			keep: keep ?? DEFAULT_SESSION_KEEP,
			olderThanDays: olderThanDays ?? DEFAULT_SESSION_OLDER_THAN_DAYS,
			maxSizeMb: maxSizeMb ?? DEFAULT_SESSION_MAX_SIZE_MB,
			activeSessionFile: readRuntimeState(config.paths.stateDir)?.sessionFile,
			dryRun: flagBool(flags, "dry-run"),
		});
		// Archive rotation only reaches `sessions-archive-*` and is off by default;
		// `--dry-run` previews it even while it is disabled.
		const rotation = await rotateSessionArchives({
			stateDir: config.paths.stateDir,
			enabled: config.config.sessions.archiveRotate.enabled,
			gzipAfterDays: config.config.sessions.archiveRotate.gzipAfterDays,
			deleteAfterDays: config.config.sessions.archiveRotate.deleteAfterDays,
			maxBytes: config.config.sessions.archiveRotate.maxBytes,
			dryRun: flagBool(flags, "dry-run"),
			log,
		});
		process.stdout.write(
			flagBool(flags, "json") ? `${JSON.stringify({ ...result, rotation }, null, 2)}\n` : renderSessionGc(result, rotation),
		);
		return 0;
	}
	if (action === "stats") {
		const gcOnly = ["dry-run", "older-than-days", "max-size-mb", "keep"].filter((key) => flags[key] !== undefined);
		if (gcOnly.length > 0) throw new Error(`--${gcOnly.join(", --")} only applies to \`alive sessions gc\``);
		const result = measureSessionStats(config.paths.sessionsDir);
		// Best-effort and read-only: the archive directories next to sessions/ (#228),
		// including how far they are over the configured byte cap (0 = no cap part).
		const archives = measureSessionArchives(config.paths.stateDir, {
			maxBytes: config.config.sessions.archiveRotate.maxBytes,
		});
		// The transcript a `continue` start would resume, checked against the same
		// byte limit the runtime applies (#239). A separate line/field: existing
		// `stats` output stays parseable.
		const activeSession = measureActiveSession({
			sessionsDir: config.paths.sessionsDir,
			workspaceDir: config.paths.workspaceDir,
			limitBytes: config.config.sessions.maxActiveBytes,
		});
		process.stdout.write(
			flagBool(flags, "json")
				? `${JSON.stringify({ ...result, archives, activeSession: activeSession ?? null }, null, 2)}\n`
				: renderSessionStats(result, archives, activeSession),
		);
		return 0;
	}
	throw new Error(`unknown sessions action: ${action} (expected gc or stats)`);
}

function runsCommand(_cwd: string, flags: Record<string, string | boolean>): number {
	const config = loadForCli(flags);
	const runs = new RunLog(config.paths.stateDir);
	const limit = Number(flagString(flags, "n") ?? 10) || 10;
	for (const record of runs.list(limit)) {
		const out = record.outbound.length > 0 ? `→ ${record.outbound.map((m) => m.thread).join(",")}` : "—";
		process.stdout.write(
			`#${String(record.index).padStart(4)} ${iso(record.finishedAt)} ${formatDuration(record.durationMs).padStart(7)} ` +
				`${record.stopReason.padEnd(10)} events=${record.events.length} idle=${record.idleReturns} turns=${runTurnCount(record)} out=${out} $${record.usage.cost.toFixed(4)}\n`,
		);
		if (record.error) process.stdout.write(`      error: ${record.error}\n`);
	}
	return 0;
}

/**
 * `alive usage`: where tokens and money went, metadata only.
 *
 * Prints a plain table by default; `--json` prints the stable machine-readable
 * report (`src/usage/report.ts`, shape documented in the README).
 */
function usageCommand(cwd: string, flags: Record<string, string | boolean>): number {
	const rawDays = flags["days"];
	if (rawDays === true) throw new Error("--days requires a number (e.g. --days 14)");
	const days = rawDays === undefined ? DEFAULT_USAGE_DAYS : Number(rawDays);
	if (!Number.isSafeInteger(days) || days < 1 || days > 3650) {
		throw new Error("--days must be a whole number between 1 and 3650");
	}
	const profiles = loadDashboard(loadRootConfig({ rootDir: cwd, configPath: flagString(flags, "config") }));
	const agentId = flagString(flags, "agent");
	const profile = agentId === undefined ? profiles[0] : findProfile(profiles, agentId);
	if (!profile) {
		const known = profiles.map((entry) => entry.id).join(", ") || "(none)";
		throw new Error(
			agentId === undefined ? "no agent profile found here" : `unknown agent "${agentId}"; known agent ids: ${known}`,
		);
	}
	const report = buildUsageReport(profile, { days });
	if (flagBool(flags, "json")) {
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		return 0;
	}
	process.stdout.write(renderUsageReport(report));
	return 0;
}

function policyCommand(_cwd: string, positionals: string[]): number {
	const config = loadForCli({});
	const policy = new PolicyStore(config.paths.stateDir);
	const sub = positionals[0] ?? "list";
	if (sub === "list" || sub === "show") {
		const current = policy.load();
		process.stdout.write(`default: ${current.defaultMode}\n`);
		for (const rule of current.rules) {
			process.stdout.write(`  ${rule.id}  ${rule.mode}  ${JSON.stringify(rule)}\n`);
		}
		return 0;
	}
	if (sub === "default") {
		const mode = parseNotifyMode(positionals[1]);
		policy.setDefault(mode);
		process.stdout.write(`default notification mode: ${mode}\n`);
		return 0;
	}
	if (sub === "add") {
		const mode = parseNotifyMode(positionals[1]);
		const rule = policy.add({ mode, thread: positionals[2] });
		process.stdout.write(`added rule ${rule.id}: ${rule.mode}${rule.thread ? ` thread=${rule.thread}` : ""}\n`);
		return 0;
	}
	if (sub === "remove") {
		const id = positionals[1];
		if (!id) throw new Error("usage: alive policy remove <rule-id>");
		const removed = policy.remove(id);
		if (!removed) throw new Error(`no rule matches ${id}`);
		process.stdout.write(`removed rule ${removed.id}\n`);
		return 0;
	}
	if (sub === "reset") {
		policy.reset();
		process.stdout.write("notification policy reset\n");
		return 0;
	}
	throw new Error(`unknown policy subcommand: ${sub}`);
}

function parseNotifyMode(value: string | undefined): NotifyMode {
	if (value === "interrupt" || value === "queue" || value === "mute") return value;
	throw new Error("mode must be one of: interrupt, queue, mute");
}

function modulesCommand(_cwd: string, flags: Record<string, string | boolean>): number {
	const config = loadForCli(flags);
	const described = describeModules(config.config);
	if (flagBool(flags, "json")) {
		process.stdout.write(`${JSON.stringify({ modules: described }, null, 2)}\n`);
		return 0;
	}
	for (const module of described) {
		const state = module.enabled ? term.green("on ") : term.gray("off");
		process.stdout.write(`${state}  ${module.name.padEnd(12)} ${module.source.padEnd(8)} ${module.detail ?? ""}\n`);
	}
	process.stdout.write(
		`${term.dim("live module status: alive status --json (modules field) or GET /status")}\n`,
	);
	return 0;
}

function historyCommand(_cwd: string, flags: Record<string, string | boolean>, positionals: string[]): number {
	const config = loadForCli(flags);
	const history = HistoryStore.open(config.paths.stateDir);
	const limit = Number(flagString(flags, "n") ?? flagString(flags, "limit") ?? 30) || 30;
	const thread = flagString(flags, "thread") ?? positionals[0];
	const search = flagString(flags, "search") ?? flagString(flags, "query");
	const moduleName = flagString(flags, "module");
	const directionFlag = flagString(flags, "direction");
	const direction: HistoryDirection | undefined =
		directionFlag === "inbound" || directionFlag === "outbound" ? directionFlag : undefined;
	const since = flagString(flags, "since");
	const until = flagString(flags, "until");

	if (!thread && !search && !flagBool(flags, "all")) {
		const threads = history.threads({ module: moduleName }).slice(0, Math.max(1, limit));
		if (flagBool(flags, "json")) {
			process.stdout.write(`${JSON.stringify({ threads }, null, 2)}\n`);
			return 0;
		}
		if (threads.length === 0) {
			process.stdout.write("no conversation history yet\n");
			return 0;
		}
		for (const entry of threads) {
			process.stdout.write(
				`${entry.thread.padEnd(28)} ${String(entry.module).padEnd(10)} ${String(entry.messageCount).padStart(5)} msgs  ` +
					`last ${iso(entry.lastMessageAt)}  ${oneLine(String(entry.title ?? ""), 60)}\n`,
			);
		}
		return 0;
	}

	const query: HistoryQuery = {
		thread,
		module: moduleName,
		direction,
		search,
		since: since ? parseTimeSpec(since) : undefined,
		until: until ? parseTimeSpec(until) : undefined,
		limit: Math.min(Math.max(1, limit), 500),
		order: flagString(flags, "order") === "asc" ? "asc" : "desc",
	};
	const records = history.query(query);
	if (flagBool(flags, "json")) {
		process.stdout.write(`${JSON.stringify({ query, messages: records }, null, 2)}\n`);
		return 0;
	}
	if (records.length === 0) {
		process.stdout.write("no messages matched\n");
		return 0;
	}
	for (const record of [...records].reverse()) {
		const arrow = record.direction === "outbound" ? "→" : "←";
		const who = record.direction === "outbound" ? "agent" : record.author ?? "unknown";
		const media = record.attachments && record.attachments.length > 0 ? ` [${record.attachments.map((a) => a.kind).join(", ")}]` : "";
		process.stdout.write(`${iso(record.ts)} ${arrow} ${record.thread} ${who}: ${truncate(record.text, 4000)}${media}\n`);
	}
	return 0;
}

async function telegramCommand(
	_cwd: string,
	flags: Record<string, string | boolean>,
	positionals: string[],
): Promise<number> {
	const sub = positionals[0] ?? "me";
	const personal = ["login", "logout", "user-status", "user-key", "user-dialogs"].includes(sub);
	const config = loadForCli(flags, { migrateSecrets: !personal });
	const moduleConfig = config.config.modules.telegram;

	// Personal MTProto account (#248): local state only, no bot token involved.
	// Imported on demand so every other command stays independent of (and does
	// not pay the startup cost of) the MTProto library.
	if (personal) {
		const { telegramUserLogin, telegramUserLogout, telegramUserStatus, telegramUserKey, telegramUserDialogs } = await import(
			"./modules/telegram/user/cli.js"
		);
		if (sub === "user-key") return await telegramUserKey(config);
		if (sub === "user-dialogs") return await telegramUserDialogs(config);
		if (sub === "login") return await telegramUserLogin({ config });
		if (sub === "logout") return await telegramUserLogout({ config });
		return await telegramUserStatus({ config, json: flagBool(flags, "json") });
	}

	if (sub === "managed") {
		const action = positionals[1] ?? "status";
		const scope = managedBotScope(config);
		const agentInput = positionals[2];
		if (action === "status") {
			const views = managedBotStatus(scope, agentInput);
			if (flagBool(flags, "json")) process.stdout.write(`${JSON.stringify(views, null, 2)}\n`);
			else process.stdout.write(`${formatManagedBotStatus(views)}\n`);
			return 0;
		}
		if (action === "cancel") {
			if (!agentInput) throw new Error("usage: alive telegram managed cancel <agent>");
			const token = resolveToken(moduleConfig);
			const api = token ? new TelegramApi({ token, apiBase: moduleConfig.apiBase }) : undefined;
			const cancelled = await cancelAgentTelegram(scope, api, agentInput);
			process.stdout.write(
				cancelled
					? `cancelled pending managed-bot request for ${cancelled.agentId} (chat ${cancelled.chatId})\n`
					: `no pending managed-bot request for ${agentInput}\n`,
			);
			return 0;
		}
		throw new Error("unknown managed action: " + action + " (use status [agent], cancel <agent>)");
	}

	if (sub === "whitelist") {
		const allowlist = new TelegramAllowlistStore(path.join(config.paths.modulesDir, "telegram"));
		const action = positionals[1] ?? "list";
		const userId = positionals[2];
		if (action === "list") {
			const ids = [...new Set([...moduleConfig.allowedUserIds.map(String), ...allowlist.list()])];
			process.stdout.write(ids.length ? `${ids.join("\n")}\n` : "Вайтлист пуст: сообщения обрабатываться не будут.\n");
			return 0;
		}
		if ((action === "add" || action === "remove") && !userId) {
			throw new Error(`usage: alive telegram whitelist ${action} <user-id>`);
		}
		if (action === "add") {
			const added = allowlist.add(userId!);
			process.stdout.write(added ? `Добавлен Telegram ID ${userId} в вайтлист\n` : `Telegram ID ${userId} уже в вайтлисте\n`);
			return 0;
		}
		if (action === "remove") {
			const removed = allowlist.remove(userId!);
			process.stdout.write(removed ? `Удалён Telegram ID ${userId} из динамического вайтлиста\n` : `Telegram ID ${userId} не найден в динамическом вайтлисте\n`);
			return 0;
		}
		throw new Error(`unknown whitelist action: ${action} (use list, add, remove)`);
	}

	if (sub === "chats") {
		const history = HistoryStore.open(config.paths.stateDir);
		const threads = history.threads({ module: "telegram" });
		if (threads.length === 0) {
			process.stdout.write("no telegram chats recorded yet\n");
			return 0;
		}
		for (const entry of threads) {
			process.stdout.write(
				`${entry.thread.padEnd(24)} ${String(entry.messageCount).padStart(5)} msgs  last ${iso(entry.lastMessageAt)}  ${oneLine(String(entry.title ?? ""), 50)}\n`,
			);
		}
		return 0;
	}

	const token = resolveToken(moduleConfig);
	if (!token) {
		throw new Error(
			`no telegram token: set modules.telegram.token or $${moduleConfig.tokenEnv || "ALIVE_TELEGRAM_TOKEN"}`,
		);
	}
	const api = new TelegramApi({ token, apiBase: moduleConfig.apiBase });

	if (sub === "ping") {
		try {
			const me = await api.getMe();
			process.stdout.write(`ok: @${me.username ?? "?"} (id ${me.id})\n`);
			return 0;
		} catch (err) {
			const network = err instanceof TelegramApiError && err.network;
			process.stderr.write(
				`${term.red(network ? "telegram unreachable:" : "telegram request failed:")} ${err instanceof Error ? err.message : String(err)}\n`,
			);
			if (network) {
				process.stderr.write(
					"hint: запрос не дошёл до Telegram (ECONNRESET/ETIMEDOUT — обычно VPN/прокси-маршрут). " +
						"Проверь сеть или задай modules.telegram.apiBase на локальный прокси.\n",
				);
			}
			return 2;
		}
	}

	if (sub === "me") {
		const me = await api.getMe();
		process.stdout.write(
			`${[me.first_name, me.last_name].filter(Boolean).join(" ")} — @${me.username ?? "?"} (id ${me.id})\n`,
		);
		return 0;
	}
	if (sub === "chat") {
		const target = positionals[1];
		if (!target) throw new Error("usage: alive telegram chat <chat-id|@username>");
		const chat = await api.getChat({ chat_id: target });
		process.stdout.write(`${JSON.stringify(chat, null, 2)}\n`);
		return 0;
	}
	if (sub === "send") {
		const target = positionals[1];
		const text = positionals.slice(2).join(" ");
		if (!target || !text.trim()) throw new Error("usage: alive telegram send <chat-id|@username> <text>");
		const sent = await api.sendLongMessage({
			chat_id: target,
			text,
			parse_mode: moduleConfig.parseMode || undefined,
			disable_web_page_preview: !moduleConfig.linkPreview,
		});
		process.stdout.write(`sent ${sent.length} message(s): ${sent.map((m) => m.message_id).join(", ")}\n`);
		return 0;
	}
	throw new Error(`unknown telegram subcommand: ${sub} (use me, chats, chat, send, managed, login, logout, user-status)`);
}

/**
 * `alive telegram-mcp serve|token|revoke` (#264, step B).
 *
 * `serve` is the host-side proxy. Tokens are printed exactly once and stored
 * only as hashes under the state directory, so they never belong in logs,
 * config files, or a diff.
 */
async function telegramMcpCommand(
	flags: Record<string, string | boolean>,
	positionals: string[],
): Promise<number> {
	const config = loadForCli(flags);
	const mcp = config.config.modules.telegram.mcp ?? DEFAULT_TELEGRAM_MCP_CONFIG;
	const sub = positionals[0];
	const stateDir = config.paths.stateDir;
	if (sub === "serve") {
		if (!mcp.enabled) {
			throw new Error("modules.telegram.mcp.enabled is false: refusing to listen (set it to true to run the proxy)");
		}
		const server = new TelegramMcpServer({ config: mcp, stateDir });
		const port = await server.start();
		process.stdout.write(
			`telegram-mcp listening on http://${mcp.host}:${port}/mcp (${mcp.profiles.length} profile(s))\n`,
		);
		await new Promise<void>((resolve) => {
			const stop = () => {
				process.off("SIGINT", stop);
				process.off("SIGTERM", stop);
				resolve();
			};
			process.once("SIGINT", stop);
			process.once("SIGTERM", stop);
		});
		await server.stop();
		return 0;
	}
	if (sub === "token" || sub === "revoke") {
		const profile = positionals[1];
		if (!profile) throw new Error(`usage: alive telegram-mcp ${sub} <profile> [--config CONFIG]`);
		if (!mcp.profiles.some((entry) => entry.name === profile)) {
			const names = mcp.profiles.map((entry) => entry.name);
			throw new Error(
				`unknown Telegram MCP profile "${profile}" (configured: ${names.length > 0 ? names.join(", ") : "none"})`,
			);
		}
		const store = new TelegramMcpTokenStore(stateDir);
		if (sub === "token") {
			const token = store.issue(profile);
			process.stdout.write(`${token}\n`);
			return 0;
		}
		const removed = store.revoke(profile);
		process.stdout.write(removed ? `revoked token for profile ${profile}\n` : `no token for profile ${profile}\n`);
		return removed ? 0 : 1;
	}
	throw new Error("usage: alive telegram-mcp serve [--config CONFIG] | token <profile> | revoke <profile>");
}

function thoughtsCommand(_cwd: string, flags: Record<string, string | boolean>): number {
	const config = loadForCli(flags);
	const limit = Number(flagString(flags, "n") ?? 20) || 20;
	const lines = tailLines(config.paths.thoughtsFile, limit);
	if (lines.length === 0) {
		process.stdout.write("no private thoughts recorded yet\n");
		return 0;
	}
	for (const raw of lines) {
		try {
			const record = JSON.parse(raw) as { ts: number; runIndex?: number; wakeIndex?: number; text?: string; thinking?: string };
			const body = record.text?.trim() ? record.text : record.thinking ? term.dim(`(thinking) ${record.thinking}`) : "";
			const index = record.runIndex ?? record.wakeIndex ?? 0;
			process.stdout.write(`${term.gray(`[run #${index} ${iso(record.ts)}]`)} ${body}\n\n`);
		} catch {
			process.stdout.write(`${raw}\n`);
		}
	}
	return 0;
}

function runningHint(config: LoadedConfig): string {
	// Same identity check as the runtime's own single-instance guard (#207): a
	// recycled pid is not a runtime, and the hint must not promise a pickup.
	const snapshot = snapshotRuntime(config.paths.stateDir, { configPath: config.paths.configPath });
	if (snapshot?.alive) {
		return ` — runtime running (pid ${snapshot.pid}), will pick it up within ~${config.config.loop.pollIntervalMs}ms`;
	}
	return " — no runtime running; it will be processed on next start";
}

const DASHBOARD_USAGE =
	"usage: alive dashboard [--serve] [--tunnel] [--port 7777] [--host 127.0.0.1] [--config CONFIG]\n" +
	"                       [--ttl-hours 12] [--set-password [PASSWORD]] [--revoke-sessions]\n" +
	"\n" +
	"  --serve             serve the dashboard (also the default with no action flag)\n" +
	"  --tunnel            serve and expose the loopback dashboard through a temporary\n" +
	"                      HTTPS quick tunnel (implies --serve; requires a password)\n" +
	"  --public-url URL    serve and attach a permanent HTTPS origin terminated elsewhere\n" +
	"                      (reverse proxy / rathole; no cloudflared is started)\n" +
	"  --port PORT         TCP port (default 7777)\n" +
	"  --host HOST         127.0.0.1 or localhost; any other host is refused\n" +
	"  --config FILE       profile config (default ./alive.config.json)\n" +
	"  --ttl-hours HOURS   dashboard session lifetime (default 12)\n" +
	"  --set-password [P]  set the dashboard password; without P a strong one is\n" +
	"                      generated and printed exactly once\n" +
	"  --revoke-sessions   invalidate every dashboard session\n" +
	"\n" +
	"Serves an HTML view of the agents' on-disk state: agents list, timeline,\n" +
	"run details, prompts and memory. /agent/<id>/settings is the single write\n" +
	"path (CSRF-protected form for config and prompt files, with backups).\n" +
	"It binds to loopback only and never runs commands. Stop with Ctrl+C.\n" +
	"The password verifier and hashed sessions live in <stateDir>/dashboard/auth.json.\n";

async function dashboardCommand(cwd: string, flags: Record<string, string | boolean>): Promise<number> {
	if (flagBool(flags, "help") || flagBool(flags, "h")) {
		process.stdout.write(DASHBOARD_USAGE);
		return 0;
	}
	const known = new Set([
		"port",
		"host",
		"config",
		"serve",
		"tunnel",
		"public-url",
		"ttl-hours",
		"set-password",
		"revoke-sessions",
		"cloudflared",
		"help",
		"h",
	]);
	const unknown = Object.keys(flags).filter((key) => !known.has(key));
	if (unknown.length > 0) {
		throw new Error(`unknown flag${unknown.length === 1 ? "" : "s"}: --${unknown.join(", --")} (${DASHBOARD_USAGE.split("\n")[0]})`);
	}
	if (flags.port === true) throw new Error("--port requires a value (e.g. --port 7777)");
	if (flags.host === true) throw new Error("--host requires a value (127.0.0.1 or localhost)");
	if (flags["ttl-hours"] === true) throw new Error("--ttl-hours requires a value (e.g. --ttl-hours 12)");
	if (flags.cloudflared === true) throw new Error("--cloudflared requires a path to the cloudflared executable");
	const ttlHoursText = flagString(flags, "ttl-hours");
	let ttlMs: number | undefined;
	if (ttlHoursText !== undefined) {
		const hours = Number(ttlHoursText);
		if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) {
			throw new Error(`--ttl-hours must be a positive number of hours (got "${ttlHoursText}")`);
		}
		ttlMs = Math.round(hours * 60 * 60 * 1000);
	}

	const setPasswordFlag = flags["set-password"];
	const revokeSessions = flagBool(flags, "revoke-sessions");
	const publicUrlFlag = flagString(flags, "public-url");
	if (flags["public-url"] === true) throw new Error("--public-url requires a value (an https origin)");
	if (publicUrlFlag !== undefined && flagBool(flags, "tunnel")) {
		throw new Error("--public-url and --tunnel are mutually exclusive: pick a permanent origin or a quick tunnel");
	}
	if (publicUrlFlag !== undefined && flagString(flags, "cloudflared")) {
		throw new Error("--cloudflared does not apply to --public-url (no tunnel is started)");
	}
	const tunnelRequested = flagBool(flags, "tunnel") || publicUrlFlag !== undefined;
	const explicitServe = flagBool(flags, "serve") || tunnelRequested;
	const actionOnly = setPasswordFlag !== undefined || revokeSessions;
	const serveRequested = explicitServe || !actionOnly;
	if (ttlMs !== undefined && !serveRequested) {
		throw new Error("--ttl-hours only applies while serving (--serve or --tunnel)");
	}

	const { DEFAULT_DASHBOARD_HOST, DEFAULT_DASHBOARD_PORT, runDashboard, validateDashboardBind } =
		await import("./dashboard/server.js");
	const { hasDashboardPassword, revokeAllDashboardSessions, setDashboardPassword } =
		await import("./dashboard/auth.js");
	const host = flagString(flags, "host") ?? DEFAULT_DASHBOARD_HOST;
	const portText = flagString(flags, "port");
	const port = portText === undefined ? DEFAULT_DASHBOARD_PORT : Number(portText);
	const bind = validateDashboardBind(host, port);
	// Never migrate config secrets here, that path writes .env: the dashboard's
	// only write path is the explicit settings form.
	const config = loadForCli(flags, { migrateSecrets: false });

	const maskedWrite = (line: string): void => {
		process.stdout.write(`${maskSecrets(line, config.config.secrets, process.env, createMaskContext())}\n`);
	};

	if (setPasswordFlag !== undefined) {
		const supplied = typeof setPasswordFlag === "string" ? setPasswordFlag : undefined;
		const result = await setDashboardPassword(config.paths.stateDir, supplied);
		if (result.generated) {
			// The one and only time the plaintext password is printed. It is not
			// written to auth.json, the config, an HTML page or a log line.
			process.stdout.write(`dashboard password (shown once): ${result.password}\n`);
		} else {
			maskedWrite("dashboard password updated");
		}
	}
	if (revokeSessions) {
		const removed = revokeAllDashboardSessions(config.paths.stateDir);
		maskedWrite(`dashboard sessions revoked: ${removed}`);
	}
	if (!serveRequested) return 0;

	const passwordProtected = tunnelRequested || hasDashboardPassword(config.paths.stateDir);
	if (tunnelRequested && !hasDashboardPassword(config.paths.stateDir)) {
		throw new Error("dashboard tunnel refused: no dashboard password is set; run `alive dashboard --set-password` first");
	}

	await runDashboard({
		rootDir: config.paths.rootDir,
		configPath: config.paths.configPath,
		host: bind.host,
		port: bind.port,
		...(passwordProtected
			? {
				auth: { stateDir: config.paths.stateDir, ...(ttlMs === undefined ? {} : { ttlMs }) },
				// One-time ticket links issued by the runtime `dashboard` tool. The
				// server only consumes them; issuance happens in the runtime process.
				tickets: { stateDir: config.paths.stateDir },
			}
			: {}),
		...(tunnelRequested
			? {
				tunnel: {
					enabled: true,
					...(flagString(flags, "cloudflared") ? { cloudflared: flagString(flags, "cloudflared") } : {}),
					...(publicUrlFlag === undefined ? {} : { publicUrl: publicUrlFlag }),
				},
			}
			: {}),
	});
	return 0;
}

/**
 * Pre-merge gate for the manual step in a main checkout: cheap fsck plus the
 * zero-byte loose-object scan that plain connectivity-only fsck misses.
 */
async function gitCheckCommand(cwd: string, flags: Record<string, string | boolean>): Promise<number> {
	if (flags.repo === true) throw new Error("--repo requires a path");
	if (flags.range === true) throw new Error("--range requires a value (A..B)");
	const repositoryPath = path.resolve(cwd, flagString(flags, "repo") ?? ".");
	const runner = createHostWorkerEnvironment(repositoryPath);
	const report = await checkRepositoryIntegrity(runner, repositoryPath, { range: flagString(flags, "range") });
	if (flagBool(flags, "json")) {
		process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
	} else {
		for (const problem of report.problems) {
			process.stdout.write(`${problem.kind}: ${oneLine(problem.detail)}\n`);
		}
		process.stdout.write(
			`git-check: ${report.emptyObjects.length} empty object(s), fsck ${report.fsckOk ? "ok" : "failed"}\n`,
		);
	}
	return report.blocking.length > 0 ? 1 : 0;
}

function printHelp(): void {
	process.stdout.write(`alive — a long-lived agent runtime on top of pi

usage:
  alive config [show] [--json]                 effective config with secrets redacted
  alive config migrate-secrets [--dry-run] [--json]
                                              move plaintext config secrets into .env
  alive secrets list                         list encrypted profile secret names
  alive secrets remove NAME                  delete an encrypted profile secret
  alive init                                  create alive.config.json + SOUL.md
  alive run [--foreground|--once] [--force] [--verbose]
                                              start the default agent in the background
  alive agents list | create <id> [--name name]
  alive agents tui                            interactive local agent messenger
                                              (↑/↓ select, Alt+S start, Alt+X stop, Esc quit)
  alive agents start|stop|restart|enable|disable|status <id>
  alive agents edit <id> [--name NAME] [--role ROLE] [--contract TEXT] [--tools read,write,...]
  alive agents edit <id> --sandbox-file JSON    per-agent sandbox overrides (operator only)
  alive agents permissions <id> --permissions-file JSON
  alive agents send <id> <message>          send a durable local message to an agent
  alive agents inbox <id> [--thread ID]     list/read local messages for an agent
  alive agents telegram <id> [--token-env ENV]   (default: <AGENT>_TELEGRAM_TOKEN)
  alive agents request-telegram <id> --chat ID
                                              request a Managed Bot for an agent via Telegram 9.6
                                              (--foreground: stay attached, --once: one run)
  alive workers list                          ephemeral coding workers (not agents)
  alive workers status <id>                   inspect a worker and its git state
  alive workers diff <id> [--full]            review worker changes
  alive workers models                        show the worker model/permission allowlist
  alive workers prune [--dry-run] [--keep 5] [--older-than-days M] [--json]
                                              remove stale worktrees; keep active/dirty ones
  alive sessions gc [--dry-run] [--older-than-days N] [--max-size-mb M] [--keep N] [--json]
                                              archive old pi transcripts; nothing is deleted
  alive sessions stats [--json]               read-only transcript sizes, messages, base64/images
  alive git-check [--repo PATH] [--range A..B] [--json]
                                              detect empty/corrupt git objects before merge or push
  alive stop [--force] [--timeout 30s]        stop the running instance
                                              (--force: do not wait for the drain, close the run now)
  alive abort-tool <agent>                    abort only the tool running right now
                                              (run/context/stoppedBy are untouched)
  alive restart [--yes] [--deferred [SECONDS]] [--user] [--verbose]
                                              stop, then start in the background again
                                              (refused when run inside the harness unless --yes;
                                               --deferred schedules it with systemd-run instead)
  alive update [--check] [--tag vX.Y.Z] [--force]
                                              update the harness to the newest stable vX.Y.Z tag
                                              (--check: report only; --force: allow a dirty tree)
  alive update --auto                         unattended: apply only if updates.auto, updates.window,
                                              an idle runtime and a newer tag allow it; exit 10 = restart me
  alive update --rollback [--force]           restore previousRef and dist.prev/ from .alive-update.json
  alive update --status                       current ref, update marker, dist/ and dist.prev/
                                              (update never restarts the harness — restart it yourself)
  alive logs [-n 50] [-f] [--file|--source <source>] [<source>] [--json]
                                              tail logs; sources: alive (default), stdout, thoughts
  alive say <text> [--thread t] [--no-reply]  send a message into the agent's inbox
  alive emit <text> [--kind k] [--priority p] [--json '<obj>'] [--dedupe key]
                                              inject an observability event
  alive remind <text> --in 5m | --at <ISO>    schedule a reminder for the agent
  alive reminders [--all]                     list reminders
  alive status [--json]                       show runtime + inbox state
  alive heartbeat [--status] [--json]         process heartbeat: exit 0 fresh, 1 missing/stale
  alive runs [-n 10]                          run history (alias: wakes)
  alive usage [--days 14] [--agent <id>] [--json]
                                              where tokens and money went: daily totals,
                                              chat vs workers, top runs, failed-run spend
                                              (metadata only, no prompt or message text)
  alive policy [list]                         show the notification policy
  alive policy add <interrupt|queue|mute> [thread]
  alive policy default <interrupt|queue|mute> set the fallback mode
  alive policy remove <rule-id> | reset
  alive sandbox status [--config CONFIG]       inspect VM/volumes without booting
  alive modules [--json]                      configured event modules
  alive history [--thread t] [--search s] [--all] [-n 30] [--json]
                                              conversation history (no args = list threads)
  alive telegram me | chats | chat <id|@name> | send <id|@name> <text> | ping
  alive telegram whitelist [list | add <user-id> | remove <user-id>]
                                              manage Telegram user access without restart
  alive telegram managed status [agent] [--json] | cancel <agent>
                                              inspect or cancel a pending Managed Bot request
  alive telegram-mcp serve | token <profile> | revoke <profile>
                                              host-side MCP proxy for sandboxed agents (#264)
  alive telegram login                        log in as your personal account (MTProto, TTY only;
                                              reads the code and 2FA password without echo)
  alive telegram logout                       revoke the session locally (and on the server when possible)
  alive telegram user-key                     store api_hash via hidden terminal input in profile .env
  alive telegram user-dialogs                 list dialog IDs in the operator terminal
  alive telegram user-status [--json]         offline state of modules.telegram.user: readiness,
                                              session presence and the logged-in identity
  alive browser setup [--engine chrome|fortress] [--shared-url PRIVATE_ORIGIN | --cdp-env ENV_NAME | --executable-env ENV_NAME] [--launch-mode auto|driver|native] [--public-url HTTPS_ORIGIN] [--headless true|false] [--sign-origins ORIGIN,...]
  alive browser activate | doctor [--online] | diagnose | pair | serve [--local] [--url URL]
                                              configure, diagnose and test phone handoff without an LLM
  alive browser host [--background|--foreground] [--bind ADDRESS] [--port 4330] [--max-clients 8]
  alive browser host-status | host-stop | migrate-shared
                                              one private browser host for isolated agent connections
  alive thoughts [-n 20]                      the agent's private monologue
  alive dashboard [--serve] [--tunnel] [--port 7777] [--host 127.0.0.1]
                  [--ttl-hours 12] [--set-password] [--revoke-sessions]
                                              local dashboard: agents, timeline, run details,
                                              prompts; --tunnel exposes it over temporary
                                              password-protected HTTPS (--tunnel implies serve)
`);
}
