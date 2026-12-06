import * as fs from "node:fs";
import * as path from "node:path";
import { sanitizeSingleLine } from "../self-update/sanitize.js";
import {
  isAbsolutePathForPlatform,
  stripWindowsExtendedPrefix,
  tryResolveUserHomeDir,
} from "./platform.js";

/** Environment variable controlling automatic global AI skill synchronization. */
export const AUTO_SKILL_SYNC_ENV = "BUZZ_TRACE_AUTO_SKILL_SYNC";

/** Explicit user-configured automatic skill sync mode. */
export type AutoSkillSyncSetting = "on" | "off";

/** Policy evaluation outcome indicating whether skill sync may run and why. */
export interface SkillSyncPolicyDecision {
  readonly allow: boolean;
  readonly reason: string;
}

/** Dependency-injected options for `evaluatePostinstallPolicy`. */
export interface PostinstallPolicyOptions {
  readonly packageDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly getuid?: () => number;
  readonly statSync?: (targetPath: string) => { readonly uid: number };
  readonly exists?: (targetPath: string) => boolean;
}

/** Dependency-injected options for `evaluateRuntimeSkillSyncPolicy`. */
export interface RuntimeSkillSyncPolicyOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly getuid?: () => number;
  readonly statSync?: (targetPath: string) => { readonly uid: number };
  readonly manual?: boolean;
}

const SETTING_VALUES: ReadonlyMap<string, AutoSkillSyncSetting> = new Map([
  ["on", "on"],
  ["1", "on"],
  ["true", "on"],
  ["yes", "on"],
  ["always", "on"],
  ["off", "off"],
  ["0", "off"],
  ["false", "off"],
  ["no", "off"],
  ["never", "off"],
  ["disabled", "off"],
]);

const FALSY_FLAGS: ReadonlySet<string> = new Set(["", "0", "false", "no", "off"]);
const DEBUG_TRUTHY_FLAGS: ReadonlySet<string> = new Set(["1", "true", "yes", "on"]);

const EPHEMERAL_RUNNER_RE =
  /(?:^|\/)(?:_npx|dlx-[^/]+|pnpm\/dlx|pnpm-cache\/dlx|bunx-[^/]+)(?:\/|$)/i;
const POSIX_NPM_GLOBAL_RE = /\/lib\/node_modules\/(?:@[^/]+\/)?[^/]+$/;
const WIN_NPM_GLOBAL_RE = /\/npm\/node_modules\/(?:@[^/]+\/)?[^/]+$/i;
const PNPM_GLOBAL_RE = /\/pnpm\/global\//i;
const YARN_GLOBAL_RE =
  /\/(?:\.yarn|yarn|\.config\/yarn|yarn\/data|yarn\/config)\/global\//i;
const BUN_GLOBAL_RE = /\/\.bun\/install\/global\//i;
const VOLTA_GLOBAL_RE = /\/\.?volta\/tools\//i;

function isTruthyFlag(raw: string | undefined): boolean {
  if (raw === undefined) {
    return false;
  }
  return !FALSY_FLAGS.has(raw.trim().toLowerCase());
}

function isEnvTrue(raw: string | undefined): boolean {
  if (raw === undefined) {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

function normalizePathForPattern(targetPath: string): string {
  return targetPath.replace(/\\/g, "/").replace(/\/+$/, "");
}

function isPathInsideDir(
  childPath: string,
  parentDir: string,
  platform: NodeJS.Platform,
): boolean {
  const isWin = platform === "win32";
  const caseInsensitive = isWin || platform === "darwin";
  const pathMod = isWin ? path.win32 : path.posix;
  const cleanParent = isWin ? stripWindowsExtendedPrefix(parentDir) : parentDir;
  const cleanChild = isWin ? stripWindowsExtendedPrefix(childPath) : childPath;
  const normParent = pathMod.normalize(pathMod.resolve(cleanParent));
  const normChild = pathMod.normalize(pathMod.resolve(cleanChild));
  const rel = pathMod.relative(
    caseInsensitive ? normParent.toLowerCase() : normParent,
    caseInsensitive ? normChild.toLowerCase() : normChild,
  );
  return rel !== "" && !rel.startsWith("..") && !pathMod.isAbsolute(rel);
}

function cleanAbsoluteEnvPrefix(
  raw: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  const cleaned = platform === "win32" ? stripWindowsExtendedPrefix(trimmed) : trimmed;
  if (cleaned === "" || !isAbsolutePathForPlatform(cleaned, platform)) {
    return undefined;
  }
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  return pathMod.resolve(cleaned);
}

function resolvePolicyHomeDir(
  explicitHomeDir: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  try {
    return tryResolveUserHomeDir({ homeDir: explicitHomeDir, env, platform });
  } catch {
    return undefined;
  }
}

function isPosixSudo(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  getuid?: () => number,
  homeDir?: string,
  statSync?: (targetPath: string) => { readonly uid: number },
): boolean {
  if (platform === "win32") {
    return false;
  }
  const uid =
    getuid !== undefined
      ? getuid()
      : typeof process.getuid === "function"
        ? process.getuid()
        : undefined;
  if (uid !== 0) {
    return false;
  }
  const sudoUser = env.SUDO_USER?.trim();
  if (sudoUser !== undefined && sudoUser !== "" && sudoUser !== "root") {
    return true;
  }
  const effectiveHome = resolvePolicyHomeDir(homeDir, env, platform);
  if (effectiveHome !== undefined) {
    const statFn = statSync ?? fs.statSync;
    try {
      const homeUid = statFn(effectiveHome).uid;
      if (typeof homeUid === "number" && homeUid !== 0) {
        return true;
      }
    } catch {
      // Home directory does not exist or cannot be stat'd; do not assume sudo.
    }
  }
  return false;
}

/**
 * Returns `true` when `BUZZ_TRACE_SKILL_SYNC_DEBUG` or `BUZZ_TRACE_UPDATE_DEBUG`
 * is explicitly set to a truthy diagnostic value (`1`, `true`, `yes`, or `on`).
 */
export function isSkillSyncDebugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const key of ["BUZZ_TRACE_SKILL_SYNC_DEBUG", "BUZZ_TRACE_UPDATE_DEBUG"] as const) {
    const raw = env[key];
    if (raw !== undefined && DEBUG_TRUTHY_FLAGS.has(raw.trim().toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Creates a fail-open diagnostic logger that writes to `stderr` only when debug mode
 * is enabled (and never writes to `stdout`).
 */
export function createSkillSyncDebugLogger(
  env: NodeJS.ProcessEnv = process.env,
  customLog?: (message: string) => void,
): ((message: string) => void) | undefined {
  if (customLog !== undefined) {
    return customLog;
  }
  if (!isSkillSyncDebugEnabled(env)) {
    return undefined;
  }
  return (message: string): void => {
    try {
      process.stderr.write(`${sanitizeSingleLine(`[buzz-trace:skill-sync] ${message}`)}\n`);
    } catch {
      // Never fail skill sync on stderr write errors.
    }
  };
}

/**
 * Parses `BUZZ_TRACE_AUTO_SKILL_SYNC` into `"on"`, `"off"`, or `undefined` when unset/unrecognized.
 */
export function parseAutoSkillSyncSetting(
  raw: string | undefined,
): AutoSkillSyncSetting | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return SETTING_VALUES.get(raw.trim().toLowerCase());
}

/**
 * Returns `true` when `packageDir` resides inside an ephemeral package runner cache
 * (`npx`, `pnpm dlx`, `yarn dlx`, or `bunx`).
 */
export function isEphemeralRunnerPath(packageDir: string): boolean {
  return EPHEMERAL_RUNNER_RE.test(normalizePathForPattern(packageDir));
}

/**
 * Returns `true` when `packageDir` matches a recognized global package-manager install layout
 * (npm, pnpm, yarn, bun, or volta).
 */
export function isGlobalInstallLayoutPath(
  packageDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalized = normalizePathForPattern(packageDir);

  if (platform === "win32") {
    if (WIN_NPM_GLOBAL_RE.test(normalized)) {
      return true;
    }
    const appData = cleanAbsoluteEnvPrefix(env.APPDATA, platform);
    if (appData !== undefined) {
      const npmGlobalNodeModules = path.win32.join(appData, "npm", "node_modules");
      if (isPathInsideDir(packageDir, npmGlobalNodeModules, platform)) {
        return true;
      }
    }
  } else if (POSIX_NPM_GLOBAL_RE.test(normalized)) {
    return true;
  }

  if (PNPM_GLOBAL_RE.test(normalized)) {
    return true;
  }
  const pnpmHome = cleanAbsoluteEnvPrefix(env.PNPM_HOME, platform);
  if (pnpmHome !== undefined && isPathInsideDir(packageDir, pnpmHome, platform)) {
    return true;
  }

  if (YARN_GLOBAL_RE.test(normalized)) {
    return true;
  }

  if (BUN_GLOBAL_RE.test(normalized)) {
    return true;
  }
  const bunInstall = cleanAbsoluteEnvPrefix(env.BUN_INSTALL, platform);
  if (bunInstall !== undefined && isPathInsideDir(packageDir, bunInstall, platform)) {
    return true;
  }

  if (VOLTA_GLOBAL_RE.test(normalized)) {
    return true;
  }
  const voltaHome = cleanAbsoluteEnvPrefix(env.VOLTA_HOME, platform);
  if (voltaHome !== undefined && isPathInsideDir(packageDir, voltaHome, platform)) {
    return true;
  }

  return false;
}

/**
 * Evaluates whether automatic skill sync is permitted during package `postinstall`.
 * Explicit `off`, self-update re-exec, dry-run, and POSIX `sudo` are always denied; explicit `on`
 * overrides CI/test/local/git checks; otherwise allows only genuine global package installs
 * outside CI, tests, git checkouts, and ephemeral runners.
 */
export function evaluatePostinstallPolicy(
  options: PostinstallPolicyOptions,
): SkillSyncPolicyDecision {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const exists = options.exists ?? ((p: string) => fs.existsSync(p));

  const explicit = parseAutoSkillSyncSetting(env[AUTO_SKILL_SYNC_ENV]);
  if (explicit === "off") {
    return { allow: false, reason: `${AUTO_SKILL_SYNC_ENV} is disabled` };
  }
  if (isTruthyFlag(env.BUZZ_TRACE_SELF_UPDATE_REEXEC)) {
    return { allow: false, reason: "BUZZ_TRACE_SELF_UPDATE_REEXEC is set" };
  }
  if (isEnvTrue(env.npm_config_dry_run) || isEnvTrue(env.NPM_CONFIG_DRY_RUN)) {
    return { allow: false, reason: "npm_config_dry_run is enabled" };
  }
  if (isPosixSudo(env, platform, options.getuid, options.homeDir, options.statSync)) {
    return { allow: false, reason: "running under POSIX sudo" };
  }
  if (explicit === "on") {
    return { allow: true, reason: `${AUTO_SKILL_SYNC_ENV} is explicitly enabled` };
  }

  if (isTruthyFlag(env.CI)) {
    return { allow: false, reason: "CI environment detected" };
  }
  if (env.NODE_ENV?.trim().toLowerCase() === "test") {
    return { allow: false, reason: "NODE_ENV=test detected" };
  }
  if (isTruthyFlag(env.VITEST)) {
    return { allow: false, reason: "VITEST environment detected" };
  }
  if (exists(pathMod.join(options.packageDir, ".git"))) {
    return { allow: false, reason: "package directory is a git checkout" };
  }
  if (isEphemeralRunnerPath(options.packageDir)) {
    return { allow: false, reason: "ephemeral package runner detected" };
  }

  if (isEnvTrue(env.npm_config_global) || isEnvTrue(env.NPM_CONFIG_GLOBAL)) {
    return { allow: true, reason: "npm_config_global is true" };
  }
  if (isEnvTrue(env.YARN_GLOBAL)) {
    return { allow: true, reason: "YARN_GLOBAL is true" };
  }
  if (isGlobalInstallLayoutPath(options.packageDir, env, platform)) {
    return { allow: true, reason: "global package layout detected" };
  }

  return { allow: false, reason: "not a global package install" };
}

/**
 * Evaluates whether runtime skill sync (e.g., after self-update or CLI startup) is permitted.
 * Always denies explicit `off` and POSIX `sudo` with a non-root `SUDO_USER`, and denies
 * non-manual automatic runs in CI or test environments when the setting is unset.
 */
export function evaluateRuntimeSkillSyncPolicy(
  options?: RuntimeSkillSyncPolicyOptions,
): SkillSyncPolicyDecision {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const manual = options?.manual ?? false;

  const explicit = parseAutoSkillSyncSetting(env[AUTO_SKILL_SYNC_ENV]);
  if (explicit === "off") {
    return { allow: false, reason: `${AUTO_SKILL_SYNC_ENV} is disabled` };
  }
  if (isPosixSudo(env, platform, options?.getuid, options?.homeDir, options?.statSync)) {
    return { allow: false, reason: "running under POSIX sudo" };
  }

  if (!manual && explicit === undefined) {
    if (isTruthyFlag(env.CI)) {
      return { allow: false, reason: "CI environment detected" };
    }
    if (env.NODE_ENV?.trim().toLowerCase() === "test") {
      return { allow: false, reason: "NODE_ENV=test detected" };
    }
    if (isTruthyFlag(env.VITEST)) {
      return { allow: false, reason: "VITEST environment detected" };
    }
  }

  return {
    allow: true,
    reason: manual
      ? "manual runtime skill sync enabled"
      : explicit === "on"
        ? `${AUTO_SKILL_SYNC_ENV} is explicitly enabled`
        : "runtime skill sync enabled",
  };
}
