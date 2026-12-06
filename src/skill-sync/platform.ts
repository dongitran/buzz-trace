import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Normalized operating environment classification for cross-platform skill syncing. */
export type RuntimeEnvironment = "windows" | "wsl" | "linux" | "macos" | "other";

/** Dependency-injected options for `detectRuntimeEnvironment`. */
export interface DetectRuntimeEnvironmentOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly readProcVersion?: () => string | undefined;
}

/** Dependency-injected options for `resolveUserHomeDir`. */
export interface ResolveUserHomeDirOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly osHomedir?: () => string;
}

const DRVFS_PATH_RE = /^\/mnt\/[a-z](?:\/|$)/i;
// Drive-rooted (C:\ or C:/) or UNC (\\host\share or //host/share) Windows absolute path.
// Intentionally excludes drive-relative POSIX-style paths such as Git Bash's /c/Users/...
const WIN32_QUALIFIED_ABS_RE = /^(?:[a-zA-Z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/;
const WIN32_EXTENDED_UNC_RE = /^\\\\\?\\unc\\/i;
const WIN32_EXTENDED_PREFIX_RE = /^\\\\\?\\/i;
const WSL_PROC_RE = /microsoft/i;

/**
 * Strips Windows extended-length path prefixes (`\\?\` and `\\?\UNC\`, matched case-insensitively)
 * so standard Win32 path operations (`relative`, `resolve`, comparisons) work consistently.
 */
export function stripWindowsExtendedPrefix(targetPath: string): string {
  if (WIN32_EXTENDED_UNC_RE.test(targetPath)) {
    return `\\\\${targetPath.slice(8)}`;
  }
  if (WIN32_EXTENDED_PREFIX_RE.test(targetPath)) {
    return targetPath.slice(4);
  }
  return targetPath;
}

function getPathModule(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function defaultReadProcVersion(): string | undefined {
  try {
    return fs.readFileSync("/proc/version", "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Returns `true` if `targetPath` is a genuine absolute path for `platform`.
 * On `win32`, requires a drive letter (`C:\...`) or UNC share (`\\host\share...`) so
 * POSIX-style Git Bash paths like `/c/Users/alice` are rejected.
 */
export function isAbsolutePathForPlatform(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") {
    const cleaned = stripWindowsExtendedPrefix(targetPath);
    return WIN32_QUALIFIED_ABS_RE.test(cleaned) && path.win32.isAbsolute(cleaned);
  }
  return path.posix.isAbsolute(targetPath);
}

/**
 * Classifies the active runtime environment into `"windows"`, `"wsl"`, `"linux"`,
 * `"macos"`, or `"other"`.
 */
export function detectRuntimeEnvironment(
  options?: DetectRuntimeEnvironmentOptions,
): RuntimeEnvironment {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;

  if (platform === "win32") {
    return "windows";
  }
  if (platform === "darwin") {
    return "macos";
  }
  if (platform === "linux") {
    if (
      (env.WSL_DISTRO_NAME !== undefined && env.WSL_DISTRO_NAME.trim() !== "") ||
      (env.WSL_INTEROP !== undefined && env.WSL_INTEROP.trim() !== "")
    ) {
      return "wsl";
    }

    const readProcVersion = options?.readProcVersion ?? defaultReadProcVersion;
    let procVersion: string | undefined;
    try {
      procVersion = readProcVersion();
    } catch {
      procVersion = undefined;
    }

    if (procVersion !== undefined && WSL_PROC_RE.test(procVersion)) {
      return "wsl";
    }
    return "linux";
  }

  return "other";
}

/**
 * Returns `true` when `targetPath` points into a WSL Windows DrvFs mount (`/mnt/<drive>`).
 */
export function isWindowsDrvFsPath(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, "/");
  return DRVFS_PATH_RE.test(normalized);
}

/**
 * Returns `true` when `targetPath` resolves to a filesystem root (`/`, `C:\`, `\\server\share\`, etc.).
 */
export function isRootPath(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = targetPath.trim();
  if (trimmed === "") {
    return false;
  }
  const cleaned = platform === "win32" ? stripWindowsExtendedPrefix(trimmed) : trimmed;
  const pathMod = getPathModule(platform);
  const resolved = pathMod.resolve(cleaned);
  return pathMod.dirname(resolved) === resolved;
}

/**
 * Expands a leading `~` or `~/` (and `~\` on `win32`) against `homeDir`.
 * Leaves `~user/...` and other paths untouched.
 */
export function expandLeadingTilde(
  rawPath: string,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathMod = getPathModule(platform);
  if (rawPath === "~") {
    return homeDir;
  }
  if (rawPath.startsWith("~/")) {
    return pathMod.join(homeDir, rawPath.slice(2));
  }
  if (platform === "win32" && rawPath.startsWith("~\\")) {
    return pathMod.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Trims, tilde-expands, and resolves an environment-provided directory path.
 * Returns `undefined` when empty or not a valid absolute path for `platform`.
 */
export function resolveEnvDir(
  raw: string | undefined,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return undefined;
  }

  const expanded = expandLeadingTilde(trimmed, homeDir, platform);
  const cleaned = platform === "win32" ? stripWindowsExtendedPrefix(expanded) : expanded;
  if (!isAbsolutePathForPlatform(cleaned, platform)) {
    return undefined;
  }

  const pathMod = getPathModule(platform);
  return pathMod.resolve(cleaned);
}

function acceptHomeCandidate(
  candidate: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  if (candidate === undefined) {
    return undefined;
  }
  const trimmed = candidate.trim();
  const cleaned = platform === "win32" ? stripWindowsExtendedPrefix(trimmed) : trimmed;
  if (cleaned === "" || !isAbsolutePathForPlatform(cleaned, platform)) {
    return undefined;
  }
  const pathMod = getPathModule(platform);
  const resolved = pathMod.resolve(cleaned);
  if (isRootPath(resolved, platform)) {
    return undefined;
  }
  return resolved;
}

/**
 * Resolves the user's home directory safely across Windows, macOS, Linux, and WSL.
 * Validates every candidate (including `os.homedir()`) for platform absoluteness and rejects
 * root paths and POSIX-style Git Bash `HOME` values on `win32`. Returns `undefined` when no
 * valid non-root home directory exists — never falls back to world-writable `os.tmpdir()`.
 */
export function tryResolveUserHomeDir(options?: ResolveUserHomeDirOptions): string | undefined {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const osHomedir = options?.osHomedir ?? os.homedir;

  const candidates: Array<string | undefined> = [];
  if (platform === "win32") {
    candidates.push(options?.homeDir);
    candidates.push(env.USERPROFILE);
    const homeDrive = env.HOMEDRIVE?.trim();
    const homePath = env.HOMEPATH?.trim();
    if (homeDrive && homePath) {
      candidates.push(`${homeDrive}${homePath}`);
    }
    candidates.push(env.HOME);
  } else {
    candidates.push(options?.homeDir);
    candidates.push(env.HOME);
  }

  for (const candidate of candidates) {
    const accepted = acceptHomeCandidate(candidate, platform);
    if (accepted !== undefined) {
      return accepted;
    }
  }

  try {
    const fallback = osHomedir();
    return acceptHomeCandidate(fallback, platform);
  } catch {
    return undefined;
  }
}

/**
 * Alias for `tryResolveUserHomeDir` that never falls back to world-writable `os.tmpdir()`.
 */
export function resolveUserHomeDir(options?: ResolveUserHomeDirOptions): string | undefined {
  return tryResolveUserHomeDir(options);
}

/**
 * Resolves the XDG configuration home directory (`XDG_CONFIG_HOME` if valid absolute,
 * otherwise `<homeDir>/.config`).
 */
export function resolveXdgConfigHome(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathMod = getPathModule(platform);
  return resolveEnvDir(env.XDG_CONFIG_HOME, homeDir, platform) ?? pathMod.join(homeDir, ".config");
}
