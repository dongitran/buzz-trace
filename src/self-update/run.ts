import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  evaluateRuntimeSkillSyncPolicy,
  isSkillSyncDebugEnabled,
  syncInstalledGlobalSkills,
  tryResolveUserHomeDir,
  type SkillSyncReport,
  type SyncInstalledSkillsOptions,
} from "../skill-sync/index.js";
import {
  detectInstallLocation,
  isUpgradableKind,
  type DetectInstallLocationOptions,
  type InstallLocation,
} from "./install-location.js";
import {
  buildInstallCommand,
  manualInstallCommand,
  runInstall,
  type SpawnLike,
} from "./installer.js";
import { readPackageVersion } from "./package-metadata.js";
import {
  checkEarlySkip,
  isTruthyFlag,
  resolveCheckIntervalMs,
  resolveInstallPolicy,
  type InstallKind,
  type UpdatePolicyMode,
} from "./policy.js";
import {
  reexecProcess,
  type ReexecOutcome,
  type ReexecProcessOptions,
} from "./reexec.js";
import {
  fetchLatestVersion,
  resolveRegistryUrl,
  type RegistryCheckResult,
} from "./registry.js";
import { sanitizeSingleLine } from "./sanitize.js";
import {
  isNewerStableRelease,
  parseSemver,
  parseStrictStableVersion,
} from "./semver.js";
import {
  acquireUpdateLock,
  clearFailure,
  readUpdateState,
  resolveStatePaths,
  writeUpdateState,
  type InstallAttempt,
  type UpdateState,
} from "./state.js";

/** Minimum wait before retrying a failed registry check automatically (15 minutes). */
export const FAILURE_BACKOFF_MS = 15 * 60_000;

/** Minimum wait before retrying an automatic install for the same failed version (24 hours). */
export const INSTALL_RETRY_BACKOFF_MS = 24 * 60 * 60_000;

/** Minimum wait between repeated terminal notifications for the same version (24 hours). */
export const NOTIFY_INTERVAL_MS = 24 * 60 * 60_000;

/** Discriminated outcome returned by `runSelfUpdate`. */
export type SelfUpdateOutcome =
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "current"; readonly latest: string }
  | { readonly kind: "notified"; readonly latest: string; readonly reason: string }
  | {
      readonly kind: "updated";
      readonly from: string;
      readonly to: string;
      readonly reexeced: boolean;
      readonly exitCode?: number;
    }
  | { readonly kind: "failed"; readonly latest: string; readonly reason: string };

/** Dependency-injected options for `runSelfUpdate`. */
export interface RunSelfUpdateOptions {
  readonly packageName: string;
  readonly currentVersion: string;
  readonly binName: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly now?: Date | (() => Date);
  readonly homeDir?: string;
  readonly argv?: readonly string[];
  readonly binPath?: string;
  readonly execPath?: string;
  readonly execArgv?: readonly string[];
  readonly platform?: NodeJS.Platform;
  readonly noUpdateFlag?: boolean;
  readonly command?: string;
  readonly skipCommands?: readonly string[];
  readonly manual?: boolean;
  readonly reexec?: boolean;
  readonly quiet?: boolean;
  readonly stderr?: (line: string) => void;
  readonly checkTimeoutMs?: number;
  readonly installTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly spawnImpl?: SpawnLike;
  readonly reexecImpl?: (options: ReexecProcessOptions) => Promise<ReexecOutcome>;
  readonly detectLocationImpl?: (options: DetectInstallLocationOptions) => InstallLocation;
  readonly readVersionImpl?: (packageDir: string, expectedName: string) => string | undefined;
  readonly syncSkillsImpl?: (options: SyncInstalledSkillsOptions) => SkillSyncReport;
  readonly prefetchedRegistryResult?: RegistryCheckResult;
}

/** Terminal result tag reported by `runSelfUpdateCommand`. */
export type SelfUpdateReportResult =
  | "current"
  | "update-available"
  | "updated"
  | "notified"
  | "skipped"
  | "failed"
  | "unknown";

/** Structured diagnostic report produced by `runSelfUpdateCommand`. */
export interface SelfUpdateReport {
  readonly package: string;
  readonly installed: string;
  readonly latest: string | null;
  readonly update_available: boolean;
  readonly install_kind: InstallKind;
  readonly writable: boolean;
  readonly policy: UpdatePolicyMode;
  readonly policy_reason: string;
  readonly registry: string;
  readonly state_dir: string;
  readonly check_only: boolean;
  readonly result: SelfUpdateReportResult;
  readonly reason?: string;
  readonly updated_to?: string;
  readonly manual_command?: string;
}

/** Options accepted by `runSelfUpdateCommand`. */
export interface SelfUpdateCommandOptions extends RunSelfUpdateOptions {
  readonly checkOnly?: boolean;
  readonly json?: boolean;
  readonly flat?: boolean;
}

/** Exit code, rendered output string, and structured report from `runSelfUpdateCommand`. */
export interface SelfUpdateCommandResult {
  readonly exitCode: number;
  readonly output: string;
  readonly report: SelfUpdateReport;
}

function getCurrentTime(nowOption: Date | (() => Date) | undefined): Date {
  const date = typeof nowOption === "function" ? nowOption() : (nowOption ?? new Date());
  return Number.isFinite(date.getTime()) ? date : new Date();
}

function parseIsoTimestamp(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Returns `true` only when `isoTimestamp` is a valid timestamp in `[nowMs - windowMs + 1, nowMs]`.
 * Future timestamps (system clock moved backwards) return `false` so caches and backoffs self-heal.
 */
function isWithinWindow(isoTimestamp: string | undefined, nowMs: number, windowMs: number): boolean {
  if (windowMs <= 0) {
    return false;
  }
  const tsMs = parseIsoTimestamp(isoTimestamp);
  if (tsMs === undefined) {
    return false;
  }
  const ageMs = nowMs - tsMs;
  return ageMs >= 0 && ageMs < windowMs;
}

function safeWriteUpdateState(
  statePath: string,
  state: UpdateState,
  logDebug: (message: string) => void,
): void {
  try {
    writeUpdateState(statePath, state);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logDebug(`failed to persist state: ${msg}`);
  }
}

function validateRegistryResult(result: RegistryCheckResult): RegistryCheckResult {
  if (!result.ok) {
    return {
      ok: false,
      reason: sanitizeSingleLine(result.reason),
      ...(result.status !== undefined ? { status: result.status } : {}),
    };
  }
  if (parseStrictStableVersion(result.latest) === undefined) {
    return {
      ok: false,
      reason: sanitizeSingleLine(`registry returned invalid latest version: ${result.latest}`),
    };
  }
  return result;
}

function formatReportKeyValue(report: SelfUpdateReport): string {
  const lines: string[] = [
    `package=${sanitizeSingleLine(report.package)}`,
    `installed=${sanitizeSingleLine(report.installed)}`,
    `latest=${report.latest !== null ? sanitizeSingleLine(report.latest) : "unknown"}`,
    `update_available=${String(report.update_available)}`,
    `install_kind=${sanitizeSingleLine(report.install_kind)}`,
    `writable=${String(report.writable)}`,
    `policy=${sanitizeSingleLine(report.policy)}`,
    `policy_reason=${sanitizeSingleLine(report.policy_reason)}`,
    `registry=${sanitizeSingleLine(report.registry)}`,
    `state_dir=${sanitizeSingleLine(report.state_dir)}`,
    `result=${sanitizeSingleLine(report.result)}`,
  ];
  if (report.updated_to !== undefined) {
    lines.push(`updated_to=${sanitizeSingleLine(report.updated_to)}`);
  }
  if (report.reason !== undefined) {
    lines.push(`reason=${sanitizeSingleLine(report.reason)}`);
  }
  if (report.manual_command !== undefined) {
    lines.push(`manual_command=${sanitizeSingleLine(report.manual_command)}`);
  }
  return lines.join("\n");
}

function renderReportOutput(
  report: SelfUpdateReport,
  options: { readonly json?: boolean; readonly flat?: boolean },
): string {
  if (options.flat) {
    return JSON.stringify(report);
  }
  if (options.json) {
    return JSON.stringify(report, null, 2);
  }
  return formatReportKeyValue(report);
}

/**
 * Orchestrates automatic or manual self-update checks, locking, installation, post-install
 * verification, state persistence, and optional process re-exec. Never writes to `stdout`
 * and fails open on any unexpected error.
 */
export async function runSelfUpdate(options: RunSelfUpdateOptions): Promise<SelfUpdateOutcome> {
  const env = options.env ?? process.env;
  const manual = options.manual ?? false;
  const debug = isTruthyFlag(env.BUZZ_TRACE_UPDATE_DEBUG);
  const skillSyncDebug = debug || isSkillSyncDebugEnabled(env);
  const quiet = options.quiet ?? false;
  const writeStderr =
    options.stderr ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });

  const logDebug = (message: string): void => {
    if (debug) {
      writeStderr(sanitizeSingleLine(`[self-update] ${message}`));
    }
  };

  const logSkillSyncDebug = (message: string): void => {
    if (skillSyncDebug) {
      writeStderr(sanitizeSingleLine(`[self-update] skill-sync: ${message}`));
    }
  };

  const emitNotice = (message: string): void => {
    if (!quiet || debug) {
      writeStderr(sanitizeSingleLine(message));
    }
  };

  // Step 0: Zero-I/O early fast-path skip (before any FS syscalls or network requests).
  const earlySkip = checkEarlySkip({
    manual,
    noUpdateFlag: options.noUpdateFlag,
    command: options.command,
    skipCommands: options.skipCommands,
    env,
  });
  if (earlySkip.skip) {
    logDebug(`skipped (early): ${earlySkip.reason}`);
    return { kind: "skipped", reason: earlySkip.reason };
  }

  let resolvedLatest = "";
  try {
    if (parseSemver(options.currentVersion) === undefined) {
      const reason = sanitizeSingleLine(`invalid current version: ${options.currentVersion}`);
      logDebug(`skipped: ${reason}`);
      return { kind: "skipped", reason };
    }

    // Step 1: Detect install location and resolve effective policy (still before state dir creation).
    const platform = options.platform ?? process.platform;
    const binPath = options.binPath ?? process.argv[1] ?? "";
    const detectLocation = options.detectLocationImpl ?? detectInstallLocation;
    const location = detectLocation({
      binPath,
      packageName: options.packageName,
      binName: options.binName,
      platform,
      env,
    });

    const policy = resolveInstallPolicy({
      manual,
      env,
      location,
    });
    logDebug(
      `location=${location.kind} writable=${String(location.writable)} policy=${policy.mode} (${policy.reason})`,
    );

    if (policy.mode === "off") {
      return { kind: "skipped", reason: policy.reason };
    }

    // Step 2: Load state, check failure backoff & TTL cache, or query registry.
    const resolvedUserHome = tryResolveUserHomeDir({
      homeDir: options.homeDir,
      env,
      platform,
    });
    const homeDir = resolvedUserHome ?? os.tmpdir();
    const statePaths = resolveStatePaths(env, homeDir);
    const nowDate = getCurrentTime(options.now);
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();

    let state = readUpdateState(statePaths.statePath);

    const trySyncGlobalSkills = (
      packageDir: string | undefined,
      targetVersion: string,
    ): boolean => {
      if (packageDir === undefined || packageDir.trim() === "") {
        return false;
      }
      if (resolvedUserHome === undefined) {
        logSkillSyncDebug(`skipped for ${targetVersion}: could not resolve user home directory`);
        return false;
      }

      const policyDecision = evaluateRuntimeSkillSyncPolicy({
        env,
        platform,
        homeDir: resolvedUserHome,
        manual,
      });
      if (!policyDecision.allow) {
        logSkillSyncDebug(`skipped for ${targetVersion}: ${policyDecision.reason}`);
        return false;
      }

      const customSyncImpl = options.syncSkillsImpl;
      if (customSyncImpl === undefined) {
        const pathMod = platform === "win32" ? path.win32 : path.posix;
        const skillFile = pathMod.join(packageDir, "skills", "buzz-trace", "SKILL.md");
        try {
          if (!fs.existsSync(skillFile)) {
            logSkillSyncDebug(
              `skipped for ${targetVersion}: bundled skill not found at ${skillFile}`,
            );
            return false;
          }
        } catch {
          return false;
        }
      }

      const syncImpl = customSyncImpl ?? syncInstalledGlobalSkills;
      try {
        const report = syncImpl({
          packageDir,
          homeDir: resolvedUserHome,
          env,
          platform,
          debugLog: logSkillSyncDebug,
        });
        logSkillSyncDebug(
          `synced for ${targetVersion}: ok=${String(report.ok)} detected=${String(report.detectedCount)} ` +
            `installed=${String(report.summary.installed)} updated=${String(report.summary.updated)} ` +
            `failed=${String(report.summary.failed)}`,
        );
        return report.ok === true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logSkillSyncDebug(`failed safely for ${targetVersion}: ${msg}`);
        return false;
      }
    };

    // Opportunistic first-run skill sync for package managers or environments that
    // skipped postinstall (e.g., bun, pnpm v10+, --ignore-scripts, or sudo installs).
    if (
      !manual &&
      options.command !== "install-skill" &&
      isUpgradableKind(location.kind) &&
      location.packageDir !== undefined &&
      state.skillSyncedVersion !== options.currentVersion
    ) {
      const syncedCurrent = trySyncGlobalSkills(location.packageDir, options.currentVersion);
      if (syncedCurrent) {
        state = {
          ...state,
          skillSyncedVersion: options.currentVersion,
        };
        safeWriteUpdateState(statePaths.statePath, state, logDebug);
      }
    }
    let resolvedRegistryUrl: string | undefined;
    const getRegistryUrl = (): string => {
      if (resolvedRegistryUrl === undefined) {
        resolvedRegistryUrl = resolveRegistryUrl({
          packageName: options.packageName,
          env,
          homeDir,
          platform,
        });
      }
      return resolvedRegistryUrl;
    };

    let latest: string;
    const applyRegistryResult = (rawResult: RegistryCheckResult): string | SelfUpdateOutcome => {
      const result = validateRegistryResult(rawResult);
      if (!result.ok) {
        const failedState: UpdateState = {
          ...state,
          lastFailureAt: nowIso,
          lastFailureReason: result.reason,
        };
        safeWriteUpdateState(statePaths.statePath, failedState, logDebug);
        const reason = sanitizeSingleLine(`registry check failed: ${result.reason}`);
        logDebug(`skipped: ${reason}`);
        return { kind: "skipped", reason };
      }

      state = {
        ...clearFailure(state),
        checkedAt: nowIso,
        latest: result.latest,
      };
      safeWriteUpdateState(statePaths.statePath, state, logDebug);
      return result.latest;
    };

    if (options.prefetchedRegistryResult !== undefined) {
      const applied = applyRegistryResult(options.prefetchedRegistryResult);
      if (typeof applied !== "string") {
        return applied;
      }
      latest = applied;
    } else if (manual) {
      const registryResult = await fetchLatestVersion({
        packageName: options.packageName,
        registryUrl: getRegistryUrl(),
        userAgent: `${options.packageName}/${options.currentVersion}`,
        timeoutMs: options.checkTimeoutMs,
        fetchImpl: options.fetchImpl,
      });
      const applied = applyRegistryResult(registryResult);
      if (typeof applied !== "string") {
        return applied;
      }
      latest = applied;
    } else {
      // Offline futile-install guard: during failure backoff, skip immediately without
      // hitting the network OR falling back to a stale cached `latest`.
      if (isWithinWindow(state.lastFailureAt, nowMs, FAILURE_BACKOFF_MS)) {
        const reason = "recent registry check failed (in failure backoff)";
        logDebug(`skipped: ${reason}`);
        return { kind: "skipped", reason };
      }

      const checkIntervalMs = resolveCheckIntervalMs(env);
      const cachedLatest =
        state.latest !== undefined && parseStrictStableVersion(state.latest) !== undefined
          ? state.latest
          : undefined;
      const lastFailureMs = parseIsoTimestamp(state.lastFailureAt);
      const checkedAtMs = parseIsoTimestamp(state.checkedAt);
      const hasUnresolvedFailure =
        lastFailureMs !== undefined && (checkedAtMs === undefined || lastFailureMs >= checkedAtMs);
      const cacheFresh =
        !hasUnresolvedFailure &&
        cachedLatest !== undefined &&
        isWithinWindow(state.checkedAt, nowMs, checkIntervalMs);

      if (cacheFresh) {
        latest = cachedLatest;
        logDebug(`cache hit: latest=${latest}`);
      } else {
        const registryResult = await fetchLatestVersion({
          packageName: options.packageName,
          registryUrl: getRegistryUrl(),
          userAgent: `${options.packageName}/${options.currentVersion}`,
          timeoutMs: options.checkTimeoutMs,
          fetchImpl: options.fetchImpl,
        });
        const applied = applyRegistryResult(registryResult);
        if (typeof applied !== "string") {
          return applied;
        }
        latest = applied;
      }
    }

    resolvedLatest = latest;

    // Step 3: Compare candidate release with currently running version.
    if (!isNewerStableRelease(latest, options.currentVersion)) {
      logDebug(`up to date (installed=${options.currentVersion}, latest=${latest})`);
      return { kind: "current", latest };
    }

    const manualCmd = manualInstallCommand(location.kind, options.packageName, latest);
    const notifyAndReturn = (reason: string, noticeMessage: string): SelfUpdateOutcome => {
      const cleanReason = sanitizeSingleLine(reason);
      const shouldEmit = !quiet || debug;
      if (manual) {
        if (shouldEmit) {
          emitNotice(noticeMessage);
        }
        return { kind: "notified", latest, reason: cleanReason };
      }

      const alreadyNotified =
        state.notifiedVersion === latest &&
        isWithinWindow(state.notifiedAt, nowMs, NOTIFY_INTERVAL_MS);
      if (!alreadyNotified) {
        if (shouldEmit) {
          emitNotice(noticeMessage);
          safeWriteUpdateState(
            statePaths.statePath,
            {
              ...state,
              notifiedVersion: latest,
              notifiedAt: nowIso,
            },
            logDebug,
          );
        } else {
          logDebug(`suppressed update notice in quiet mode for ${latest}`);
        }
      } else {
        logDebug(`suppressed duplicate update notice for ${latest}`);
      }

      return { kind: "notified", latest, reason: cleanReason };
    };

    // Step 4: Policy notify-only and 24h install retry backoff.
    if (policy.mode === "notify") {
      const hint = location.writable
        ? `Run "${options.binName} self-update" or "${manualCmd}".`
        : `Run "${manualCmd}".`;
      return notifyAndReturn(
        policy.reason,
        `Update available for ${options.packageName}: ${options.currentVersion} -> ${latest}. ${hint}`,
      );
    }

    if (
      !manual &&
      state.lastInstall !== undefined &&
      !state.lastInstall.ok &&
      state.lastInstall.version === latest &&
      isWithinWindow(state.lastInstall.at, nowMs, INSTALL_RETRY_BACKOFF_MS)
    ) {
      const detail =
        state.lastInstall.reason !== undefined ? ` (${state.lastInstall.reason})` : "";
      const reason = `previous install of ${latest} failed within retry backoff${detail}`;
      return notifyAndReturn(
        reason,
        `Update available for ${options.packageName}: ${options.currentVersion} -> ${latest} (previous automatic install failed). Run "${options.binName} self-update" or "${manualCmd}".`,
      );
    }

    // Step 5: Construct package-manager install command.
    const installCmd = buildInstallCommand({
      location,
      packageName: options.packageName,
      version: latest,
      registryUrl: getRegistryUrl(),
      execPath: options.execPath,
      platform,
    });
    if (installCmd === undefined) {
      const reason = `cannot construct install command for ${location.kind}`;
      if (manual) {
        return { kind: "failed", latest, reason };
      }
      return notifyAndReturn(
        reason,
        `Update available for ${options.packageName}: ${options.currentVersion} -> ${latest}. Run "${manualCmd}".`,
      );
    }

    // Step 6: Acquire exclusive lockfile.
    const lockResult = acquireUpdateLock(statePaths.lockPath, { now: getCurrentTime(options.now) });
    if (lockResult.status === "busy") {
      logDebug(`lock busy: ${lockResult.reason}`);
      return { kind: "skipped", reason: "another process is installing the update" };
    }
    if (lockResult.status === "error") {
      const reason = sanitizeSingleLine(`could not acquire update lock: ${lockResult.reason}`);
      logDebug(reason);
      if (manual) {
        return { kind: "failed", latest, reason };
      }
      return { kind: "skipped", reason };
    }

    // Step 7: Install, re-resolve install location, verify version, and persist state inside lock.
    let updatedTo: string;
    try {
      const persistInstallAttempt = (
        version: string,
        ok: boolean,
        reason?: string,
        skillSyncedVersion?: string,
      ): void => {
        const finishedAtIso = getCurrentTime(options.now).toISOString();
        // Re-read state inside the lock so concurrent external mutations are never lost.
        const latestState = readUpdateState(statePaths.statePath);
        const lastInstall: InstallAttempt =
          reason !== undefined
            ? { version, at: finishedAtIso, ok, reason: sanitizeSingleLine(reason) }
            : { version, at: finishedAtIso, ok };
        const nextState: UpdateState = {
          ...latestState,
          checkedAt: latestState.checkedAt ?? state.checkedAt ?? nowIso,
          latest: latestState.latest ?? latest,
          lastInstall,
          ...(skillSyncedVersion !== undefined ? { skillSyncedVersion } : {}),
        };
        safeWriteUpdateState(statePaths.statePath, nextState, logDebug);
      };

      emitNotice(`Updating ${options.packageName} ${options.currentVersion} -> ${latest}...`);

      const installOutcome = await runInstall(installCmd, {
        env,
        timeoutMs: options.installTimeoutMs,
        spawnImpl: options.spawnImpl,
        platform,
      });

      if (!installOutcome.ok) {
        const reason = sanitizeSingleLine(
          installOutcome.reason ?? "package manager install failed",
        );
        persistInstallAttempt(latest, false, reason);
        emitNotice(`Failed to update ${options.packageName} to ${latest}: ${reason}`);
        return { kind: "failed", latest, reason };
      }

      // Re-resolve install location after install (e.g., pnpm-global switches versioned .pnpm dir).
      const postLocation = detectLocation({
        binPath,
        packageName: options.packageName,
        binName: options.binName,
        platform,
        env,
      });
      const verifyDir = postLocation.packageDir ?? location.packageDir;
      const readVersion = options.readVersionImpl ?? readPackageVersion;
      const installedVersion =
        verifyDir !== undefined ? readVersion(verifyDir, options.packageName) : undefined;

      const verified =
        installedVersion !== undefined &&
        parseStrictStableVersion(installedVersion) !== undefined &&
        !isNewerStableRelease(latest, installedVersion) &&
        isNewerStableRelease(installedVersion, options.currentVersion);

      if (!verified) {
        const foundDesc =
          installedVersion !== undefined ? sanitizeSingleLine(installedVersion) : "unknown";
        const reason = `post-install version verification failed (expected ${latest}, found ${foundDesc})`;
        persistInstallAttempt(latest, false, reason);
        emitNotice(`Failed to verify ${options.packageName} update to ${latest}: ${reason}`);
        return { kind: "failed", latest, reason };
      }

      const skillsSynced = trySyncGlobalSkills(verifyDir, installedVersion);
      persistInstallAttempt(
        installedVersion,
        true,
        undefined,
        skillsSynced ? installedVersion : undefined,
      );
      emitNotice(`Updated ${options.packageName} to ${installedVersion}.`);
      updatedTo = installedVersion;
    } finally {
      lockResult.release();
    }

    // Step 8: Optional re-exec AFTER lock release.
    const shouldReexec = options.reexec ?? !manual;
    if (!shouldReexec || !binPath) {
      return {
        kind: "updated",
        from: options.currentVersion,
        to: updatedTo,
        reexeced: false,
      };
    }

    const reexec = options.reexecImpl ?? reexecProcess;
    let reexecOutcome: ReexecOutcome;
    try {
      reexecOutcome = await reexec({
        execPath: options.execPath ?? process.execPath,
        execArgv: options.execArgv ?? process.execArgv,
        binPath,
        args: options.argv ?? process.argv.slice(2),
        env,
        ...(options.spawnImpl !== undefined ? { spawnImpl: options.spawnImpl } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      reexecOutcome = { ok: false, reason: sanitizeSingleLine(msg) };
    }

    if (!reexecOutcome.ok) {
      logDebug(`re-exec failed: ${reexecOutcome.reason}`);
      return {
        kind: "updated",
        from: options.currentVersion,
        to: updatedTo,
        reexeced: false,
      };
    }

    return {
      kind: "updated",
      from: options.currentVersion,
      to: updatedTo,
      reexeced: true,
      exitCode: reexecOutcome.exitCode,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const reason = sanitizeSingleLine(`unexpected self-update error: ${msg}`);
    logDebug(reason);
    return manual
      ? { kind: "failed", latest: resolvedLatest, reason }
      : { kind: "skipped", reason };
  }
}

/**
 * Executes the explicit `buzz-trace self-update [--check] [--json] [--flat]` command using at
 * most one npm registry HTTP request (reusing the prefetched result inside `runSelfUpdate`).
 */
export async function runSelfUpdateCommand(
  options: SelfUpdateCommandOptions,
): Promise<SelfUpdateCommandResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const resolvedUserHome = tryResolveUserHomeDir({
    homeDir: options.homeDir,
    env,
    platform,
  });
  const stateHomeDir = resolvedUserHome ?? os.tmpdir();
  const binPath = options.binPath ?? process.argv[1] ?? "";
  const checkOnly = options.checkOnly ?? false;
  const detectLocation = options.detectLocationImpl ?? detectInstallLocation;

  const location = detectLocation({
    binPath,
    packageName: options.packageName,
    binName: options.binName,
    platform,
    env,
  });
  const policy = resolveInstallPolicy({
    manual: true,
    env,
    location,
  });
  const statePaths = resolveStatePaths(env, stateHomeDir);
  const registryUrl = resolveRegistryUrl({
    packageName: options.packageName,
    env,
    homeDir: stateHomeDir,
    platform,
  });

  const rawRegistryResult: RegistryCheckResult =
    options.prefetchedRegistryResult ??
    (await fetchLatestVersion({
      packageName: options.packageName,
      registryUrl,
      userAgent: `${options.packageName}/${options.currentVersion}`,
      timeoutMs: options.checkTimeoutMs,
      fetchImpl: options.fetchImpl,
    }));
  const registryResult = validateRegistryResult(rawRegistryResult);

  const latest = registryResult.ok ? registryResult.latest : null;
  const updateAvailable =
    latest !== null && isNewerStableRelease(latest, options.currentVersion);

  const baseReport = {
    package: sanitizeSingleLine(options.packageName),
    installed: sanitizeSingleLine(options.currentVersion),
    latest,
    update_available: updateAvailable,
    install_kind: location.kind,
    writable: location.writable,
    policy: policy.mode,
    policy_reason: sanitizeSingleLine(policy.reason),
    registry: sanitizeSingleLine(registryUrl),
    state_dir: sanitizeSingleLine(statePaths.dir),
    check_only: checkOnly,
  };

  if (checkOnly) {
    let report: SelfUpdateReport;
    let exitCode: number;
    if (!registryResult.ok) {
      report = {
        ...baseReport,
        result: "unknown",
        reason: registryResult.reason,
      };
      exitCode = 1;
    } else if (updateAvailable && latest !== null) {
      report = {
        ...baseReport,
        result: "update-available",
        manual_command: manualInstallCommand(location.kind, options.packageName, latest),
      };
      exitCode = 0;
    } else {
      report = {
        ...baseReport,
        result: "current",
      };
      exitCode = 0;
    }

    return {
      exitCode,
      output: renderReportOutput(report, options),
      report,
    };
  }

  // Reuse initial location on runSelfUpdate's first detect call while still allowing
  // post-install re-detection to call detectLocation fresh.
  let usedInitialLocation = false;
  const wrappedDetectLocation = (opts: DetectInstallLocationOptions): InstallLocation => {
    if (!usedInitialLocation) {
      usedInitialLocation = true;
      return location;
    }
    return detectLocation(opts);
  };

  const outcome = await runSelfUpdate({
    ...options,
    env,
    platform,
    homeDir: resolvedUserHome,
    binPath,
    manual: true,
    reexec: false,
    quiet: options.quiet ?? Boolean(options.json || options.flat),
    detectLocationImpl: wrappedDetectLocation,
    prefetchedRegistryResult: registryResult,
  });

  const manualCmd =
    latest !== null ? manualInstallCommand(location.kind, options.packageName, latest) : undefined;

  let report: SelfUpdateReport;
  let exitCode: number;

  if (!registryResult.ok) {
    report = {
      ...baseReport,
      result: "failed",
      reason: registryResult.reason,
    };
    exitCode = 1;
  } else {
    switch (outcome.kind) {
      case "current":
        report = {
          ...baseReport,
          result: "current",
        };
        exitCode = 0;
        break;
      case "updated":
        report = {
          ...baseReport,
          result: "updated",
          updated_to: outcome.to,
        };
        exitCode = 0;
        break;
      case "notified":
        report = {
          ...baseReport,
          result: "notified",
          reason: sanitizeSingleLine(outcome.reason),
          ...(manualCmd !== undefined ? { manual_command: manualCmd } : {}),
        };
        exitCode = 0;
        break;
      case "skipped":
        report = {
          ...baseReport,
          result: "skipped",
          reason: sanitizeSingleLine(outcome.reason),
          ...(updateAvailable && manualCmd !== undefined ? { manual_command: manualCmd } : {}),
        };
        exitCode = 0;
        break;
      case "failed":
        report = {
          ...baseReport,
          result: "failed",
          reason: sanitizeSingleLine(outcome.reason),
          ...(manualCmd !== undefined ? { manual_command: manualCmd } : {}),
        };
        exitCode = 1;
        break;
    }
  }

  return {
    exitCode,
    output: renderReportOutput(report, options),
    report,
  };
}
