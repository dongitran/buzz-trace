import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Recorded outcome of the most recent automatic or manual install attempt. */
export interface InstallAttempt {
  readonly version: string;
  readonly at: string;
  readonly ok: boolean;
  readonly reason?: string;
}

/** Persistent self-update cache and backoff state (schema v1). */
export interface UpdateState {
  readonly version: 1;
  readonly checkedAt?: string;
  readonly latest?: string;
  readonly lastFailureAt?: string;
  readonly lastFailureReason?: string;
  readonly notifiedVersion?: string;
  readonly notifiedAt?: string;
  readonly skillSyncedVersion?: string;
  readonly lastInstall?: InstallAttempt;
}

/** Empty v1 update state returned when no valid state file is readable. */
export const EMPTY_UPDATE_STATE: UpdateState = Object.freeze({ version: 1 });

/** Maximum age before an update lock is treated as stale regardless of PID liveness. */
export const DEFAULT_LOCK_STALE_MS = 10 * 60_000;

/** Grace period before a lock owned by a dead PID is reclaimed. */
export const DEAD_PID_GRACE_MS = 5_000;

/** Resolved XDG state directory, state JSON path, and lockfile path. */
export interface StatePaths {
  readonly dir: string;
  readonly statePath: string;
  readonly lockPath: string;
}

/** Discriminated result of attempting to acquire the update concurrency lock. */
export type LockAcquireResult =
  | { readonly status: "acquired"; readonly release: () => void }
  | { readonly status: "busy"; readonly reason: string }
  | { readonly status: "error"; readonly reason: string };

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type StateStringField =
  | "checkedAt"
  | "latest"
  | "lastFailureAt"
  | "lastFailureReason"
  | "notifiedVersion"
  | "notifiedAt"
  | "skillSyncedVersion";

const STATE_STRING_FIELDS: readonly StateStringField[] = [
  "checkedAt",
  "latest",
  "lastFailureAt",
  "lastFailureReason",
  "notifiedVersion",
  "notifiedAt",
  "skillSyncedVersion",
];

const MAX_LOCK_ATTEMPTS = 3;

interface LockRecord {
  readonly pid?: number;
  readonly token?: string;
  readonly atMs?: number;
}

type ExistingLockDecision =
  | { readonly action: "retry" }
  | { readonly action: "busy"; readonly reason: string }
  | { readonly action: "error"; readonly reason: string }
  | { readonly action: "reclaim"; readonly origToken: string | undefined; readonly origIno: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { readonly code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function formatErrorReason(prefix: string, err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return `${prefix}: ${message}`;
}

function safeClose(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // Ignore close errors during cleanup
  }
}

function safeUnlink(targetPath: string): void {
  try {
    fs.unlinkSync(targetPath);
  } catch {
    // Ignore unlink errors (e.g. ENOENT) during cleanup
  }
}

/**
 * Opens `targetPath` exclusively (`O_CREAT | O_EXCL`, mode `0o600`), writes all UTF-8 bytes,
 * and closes the descriptor. If writing or closing fails after creation, unlinks `targetPath`.
 */
function writeExclusiveFileSync(targetPath: string, content: string): void {
  let fd: number | undefined;
  let created = false;
  try {
    fd = fs.openSync(targetPath, "wx", 0o600);
    created = true;
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    const toClose = fd;
    fd = undefined;
    fs.closeSync(toClose);
  } catch (err) {
    if (fd !== undefined) {
      safeClose(fd);
    }
    if (created) {
      safeUnlink(targetPath);
    }
    throw err;
  }
}

function parseInstallAttempt(raw: unknown): InstallAttempt | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const version = readNonEmptyString(raw.version);
  const at = readNonEmptyString(raw.at);
  if (version === undefined || at === undefined || typeof raw.ok !== "boolean") {
    return undefined;
  }
  const reason = readNonEmptyString(raw.reason);
  if (reason !== undefined) {
    return { version, at, ok: raw.ok, reason };
  }
  return { version, at, ok: raw.ok };
}

function parseLockRecord(raw: string): LockRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }

  const pid =
    typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0
      ? parsed.pid
      : undefined;
  const token = readNonEmptyString(parsed.token);
  const parsedAt = typeof parsed.at === "string" ? Date.parse(parsed.at) : Number.NaN;
  const atMs = Number.isFinite(parsedAt) ? parsedAt : undefined;

  return { pid, token, atMs };
}

/**
 * Resolves the state/cache directory using `BUZZ_TRACE_STATE_DIR` -> `XDG_CACHE_HOME/buzz-trace`
 * -> `<homeDir>/.cache/buzz-trace`, ignoring blank/whitespace-only environment overrides.
 */
export function resolveStateDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const override = readNonEmptyString(env.BUZZ_TRACE_STATE_DIR);
  if (override !== undefined) {
    return path.resolve(override.trim());
  }

  const xdgCache = readNonEmptyString(env.XDG_CACHE_HOME);
  if (xdgCache !== undefined) {
    return path.join(path.resolve(xdgCache.trim()), "buzz-trace");
  }

  return path.join(homeDir, ".cache", "buzz-trace");
}

/**
 * Resolves the directory, state file path, and lockfile path for self-update persistence.
 */
export function resolveStatePaths(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): StatePaths {
  const dir = resolveStateDir(env, homeDir);
  return {
    dir,
    statePath: path.join(dir, "update-state.json"),
    lockPath: path.join(dir, "update.lock"),
  };
}

/**
 * Ensures `dir` exists as a directory and enforces `0o700` permissions on POSIX platforms.
 */
export function ensurePrivateDirSync(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isDirectory() && (stat.mode & 0o077) !== 0) {
        fs.chmodSync(dir, stat.mode & 0o700);
      }
    } catch {
      // Best-effort permission tightening on non-POSIX or restricted filesystems
    }
  }
}

/**
 * Atomically writes `content` to `targetPath` via an exclusive `0o600` temp file and `renameSync`.
 */
export function writeFileAtomicSync(targetPath: string, content: string): void {
  const parentDir = path.dirname(targetPath);
  ensurePrivateDirSync(parentDir);

  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(8).toString("hex")}.tmp`;
  writeExclusiveFileSync(tmpPath, content);
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    safeUnlink(tmpPath);
    throw err;
  }
}

/**
 * Tolerantly reads and validates `UpdateState` v1 JSON, dropping malformed fields while
 * preserving valid sibling fields, and falling back to `EMPTY_UPDATE_STATE` on error.
 */
export function readUpdateState(statePath: string): UpdateState {
  let raw: string;
  try {
    raw = fs.readFileSync(statePath, "utf8");
  } catch {
    return EMPTY_UPDATE_STATE;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_UPDATE_STATE;
  }

  if (!isRecord(parsed) || parsed.version !== 1) {
    return EMPTY_UPDATE_STATE;
  }

  const state: Mutable<UpdateState> = { version: 1 };
  for (const field of STATE_STRING_FIELDS) {
    const value = readNonEmptyString(parsed[field]);
    if (value !== undefined) {
      state[field] = value;
    }
  }

  const lastInstall = parseInstallAttempt(parsed.lastInstall);
  if (lastInstall !== undefined) {
    state.lastInstall = lastInstall;
  }

  return state;
}

/**
 * Persists `state` atomically to `statePath` with `0o600` file permissions.
 */
export function writeUpdateState(statePath: string, state: UpdateState): void {
  writeFileAtomicSync(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

/**
 * Returns a copy of `state` without `lastFailureAt` or `lastFailureReason` without mutating `state`.
 */
export function clearFailure(state: UpdateState): UpdateState {
  const {
    lastFailureAt: _lastFailureAt,
    lastFailureReason: _lastFailureReason,
    ...rest
  } = state;
  return rest;
}

/**
 * Checks whether a positive integer OS process ID is alive (`false` on `ESRCH`, `true` on `EPERM` or success).
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = getErrorCode(err);
    if (code === "EPERM") {
      return true;
    }
    return false;
  }
}

function inspectExistingLock(
  lockPath: string,
  nowMs: number,
  hasExplicitNow: boolean,
  staleMs: number,
  deadPidGraceMs: number,
  isPidAliveImpl: (pid: number) => boolean,
): ExistingLockDecision {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return { action: "retry" };
    }
    return { action: "error", reason: formatErrorReason("Failed to stat lockfile", err) };
  }

  if (stat.isDirectory()) {
    return { action: "error", reason: "Lock path exists and is a directory" };
  }
  if (stat.isSymbolicLink()) {
    return { action: "error", reason: "Lock path exists and is a symbolic link" };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return { action: "retry" };
    }
    return { action: "error", reason: formatErrorReason("Failed to read lockfile", err) };
  }

  const parsed = parseLockRecord(raw);
  const ageMs =
    parsed?.atMs !== undefined
      ? hasExplicitNow
        ? nowMs - parsed.atMs
        : Math.max(nowMs - parsed.atMs, nowMs - stat.mtimeMs)
      : nowMs - stat.mtimeMs;

  if (ageMs >= staleMs) {
    return { action: "reclaim", origToken: parsed?.token, origIno: stat.ino };
  }

  if (parsed?.pid !== undefined) {
    if (isPidAliveImpl(parsed.pid)) {
      return { action: "busy", reason: `Update lock held by live PID ${parsed.pid}` };
    }
    if (ageMs >= deadPidGraceMs) {
      return { action: "reclaim", origToken: parsed.token, origIno: stat.ino };
    }
    return {
      action: "busy",
      reason: `Update lock held by exited PID ${parsed.pid} within grace period`,
    };
  }

  if (ageMs >= Math.min(deadPidGraceMs, staleMs)) {
    return { action: "reclaim", origToken: parsed?.token, origIno: stat.ino };
  }

  return {
    action: "busy",
    reason: "Update lock is unreadable within initialization grace period",
  };
}

function isSameRenamedLock(
  stalePath: string,
  origToken: string | undefined,
  origIno: number,
): boolean {
  if (origToken !== undefined) {
    try {
      const parsed = parseLockRecord(fs.readFileSync(stalePath, "utf8"));
      return parsed?.token === origToken;
    } catch {
      return false;
    }
  }
  try {
    if (parseLockRecord(fs.readFileSync(stalePath, "utf8"))?.token !== undefined) {
      return false;
    }
  } catch {
    return false;
  }
  if (origIno !== 0) {
    try {
      return fs.lstatSync(stalePath).ino === origIno;
    } catch {
      return false;
    }
  }
  return true;
}

function reclaimStaleLock(
  lockPath: string,
  origToken: string | undefined,
  origIno: number,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(8).toString("hex")}`;
  try {
    fs.renameSync(lockPath, stalePath);
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return { ok: true };
    }
    return { ok: false, reason: formatErrorReason("Failed to rename stale lockfile", err) };
  }

  try {
    if (!isSameRenamedLock(stalePath, origToken, origIno)) {
      // Another contender replaced the stale lock with a newer lock right before renameSync;
      // restore it non-destructively via hard link if the lock path is still empty.
      try {
        fs.linkSync(stalePath, lockPath);
      } catch {
        // Ignore EEXIST/EPERM if another contender already created a new lock
      }
    }
  } finally {
    safeUnlink(stalePath);
  }

  return { ok: true };
}

function createLockReleaser(lockPath: string, token: string): () => void {
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    try {
      const stat = fs.lstatSync(lockPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return;
      }
      const parsed = parseLockRecord(fs.readFileSync(lockPath, "utf8"));
      if (parsed?.token !== token) {
        return;
      }
      fs.unlinkSync(lockPath);
    } catch {
      // Best-effort release: ignore ENOENT or external lock replacement
    }
  };
}

/**
 * Acquires an exclusive, ownership-verified update lockfile with TOCTOU-safe atomic stale
 * recovery and dead-PID grace recovery. Never throws; classifies errors cleanly vs `"busy"`.
 */
export function acquireUpdateLock(
  lockPath: string,
  options?: {
    readonly now?: Date;
    readonly staleMs?: number;
    readonly deadPidGraceMs?: number;
    readonly isPidAliveImpl?: (pid: number) => boolean;
  },
): LockAcquireResult {
  const hasExplicitNow = options?.now !== undefined && Number.isFinite(options.now.getTime());
  const now = hasExplicitNow ? options.now : new Date();
  const nowMs = now.getTime();
  const staleMs =
    options?.staleMs !== undefined && Number.isFinite(options.staleMs) && options.staleMs >= 0
      ? options.staleMs
      : DEFAULT_LOCK_STALE_MS;
  const deadPidGraceMs =
    options?.deadPidGraceMs !== undefined &&
    Number.isFinite(options.deadPidGraceMs) &&
    options.deadPidGraceMs >= 0
      ? options.deadPidGraceMs
      : DEAD_PID_GRACE_MS;
  const isPidAliveImpl = options?.isPidAliveImpl ?? isPidAlive;

  try {
    ensurePrivateDirSync(path.dirname(lockPath));
  } catch (err) {
    return { status: "error", reason: formatErrorReason("Failed to prepare lock directory", err) };
  }

  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt += 1) {
    const token = crypto.randomBytes(16).toString("hex");
    const content = `${JSON.stringify({ pid: process.pid, token, at: now.toISOString() })}\n`;

    try {
      writeExclusiveFileSync(lockPath, content);
      return {
        status: "acquired",
        release: createLockReleaser(lockPath, token),
      };
    } catch (err) {
      if (getErrorCode(err) !== "EEXIST") {
        return { status: "error", reason: formatErrorReason("Failed to create lockfile", err) };
      }
    }

    const decision = inspectExistingLock(
      lockPath,
      nowMs,
      hasExplicitNow,
      staleMs,
      deadPidGraceMs,
      isPidAliveImpl,
    );
    if (decision.action === "retry") {
      continue;
    }
    if (decision.action === "busy") {
      return { status: "busy", reason: decision.reason };
    }
    if (decision.action === "error") {
      return { status: "error", reason: decision.reason };
    }

    const reclaimed = reclaimStaleLock(lockPath, decision.origToken, decision.origIno);
    if (!reclaimed.ok) {
      return { status: "error", reason: reclaimed.reason };
    }
  }

  return { status: "busy", reason: "Update lock contended by concurrent process" };
}
