/** Policy resolution mode for self-update checks and installs. */
export type UpdatePolicyMode = "on" | "notify" | "off";

/** Detected package manager or execution context for the current CLI installation. */
export type InstallKind =
  | "npm-global"
  | "pnpm-global"
  | "yarn-global"
  | "bun-global"
  | "volta"
  | "npx"
  | "local"
  | "unknown";

/** Resolved update policy along with a human-readable diagnostic reason. */
export interface ResolvedPolicy {
  readonly mode: UpdatePolicyMode;
  readonly reason: string;
}

/** Zero-I/O early fast-path skip evaluation result. */
export type FastSkipResult =
  | { readonly skip: true; readonly reason: string }
  | { readonly skip: false };

/** Default interval (in minutes) between registry version checks. */
export const DEFAULT_CHECK_INTERVAL_MINUTES = 60;

/** Environment variable set on re-execed child processes to prevent update loops. */
export const REEXEC_MARKER_ENV = "BUZZ_TRACE_SELF_UPDATE_REEXEC";

const MS_PER_MINUTE = 60_000;
const DEFAULT_CHECK_INTERVAL_MS = DEFAULT_CHECK_INTERVAL_MINUTES * MS_PER_MINUTE;

const FALSY_FLAGS: ReadonlySet<string> = new Set(["", "0", "false", "no", "off"]);

const POLICY_VALUES: ReadonlyMap<string, UpdatePolicyMode> = new Map([
  ["on", "on"],
  ["1", "on"],
  ["true", "on"],
  ["yes", "on"],
  ["auto", "on"],
  ["always", "on"],
  ["notify", "notify"],
  ["check", "notify"],
  ["off", "off"],
  ["0", "off"],
  ["false", "off"],
  ["no", "off"],
  ["never", "off"],
  ["disabled", "off"],
]);

/**
 * Parses a boolean-like environment flag where `undefined`, blank strings, `"0"`,
 * `"false"`, `"no"`, and `"off"` (case-insensitive) evaluate to `false`.
 */
export function isTruthyFlag(raw: string | undefined): boolean {
  if (raw === undefined) {
    return false;
  }
  return !FALSY_FLAGS.has(raw.trim().toLowerCase());
}

/**
 * Parses `BUZZ_TRACE_AUTO_UPDATE` policy tokens into `"on"`, `"notify"`, or `"off"`.
 */
export function parsePolicy(raw: string | undefined): UpdatePolicyMode | undefined {
  if (raw === undefined) {
    return undefined;
  }
  return POLICY_VALUES.get(raw.trim().toLowerCase());
}

/**
 * Resolves the registry check TTL in milliseconds from `BUZZ_TRACE_UPDATE_INTERVAL_MINUTES`.
 */
export function resolveCheckIntervalMs(env: NodeJS.ProcessEnv): number {
  const raw = env.BUZZ_TRACE_UPDATE_INTERVAL_MINUTES;
  if (raw === undefined) {
    return DEFAULT_CHECK_INTERVAL_MS;
  }

  const trimmed = raw.trim();
  if (trimmed === "") {
    return DEFAULT_CHECK_INTERVAL_MS;
  }

  const minutes = Number(trimmed);
  if (!Number.isFinite(minutes) || minutes < 0) {
    return DEFAULT_CHECK_INTERVAL_MS;
  }

  const ms = Math.round(minutes * MS_PER_MINUTE);
  if (!Number.isFinite(ms) || ms < 0) {
    return DEFAULT_CHECK_INTERVAL_MS;
  }
  return ms === 0 ? 0 : ms;
}

/**
 * Evaluates fast-path skip rules using only in-memory arguments and environment variables
 * (zero filesystem syscalls and zero network calls).
 */
export function checkEarlySkip(input: {
  readonly manual?: boolean;
  readonly noUpdateFlag?: boolean;
  readonly command?: string;
  readonly skipCommands?: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}): FastSkipResult {
  if (input.manual) {
    return { skip: false };
  }

  if (isTruthyFlag(input.env[REEXEC_MARKER_ENV])) {
    return { skip: true, reason: `${REEXEC_MARKER_ENV} is set` };
  }

  if (input.noUpdateFlag) {
    return { skip: true, reason: "--no-update flag is set" };
  }

  if (
    input.command !== undefined &&
    (input.command === "self-update" || (input.skipCommands?.includes(input.command) ?? false))
  ) {
    return { skip: true, reason: `command "${input.command}" skips automatic updates` };
  }

  const explicit = parsePolicy(input.env.BUZZ_TRACE_AUTO_UPDATE);
  if (explicit === "off") {
    return { skip: true, reason: "BUZZ_TRACE_AUTO_UPDATE is off" };
  }

  if (explicit === undefined) {
    if (isTruthyFlag(input.env.NO_UPDATE_NOTIFIER)) {
      return { skip: true, reason: "NO_UPDATE_NOTIFIER is set" };
    }
    if (isTruthyFlag(input.env.CI)) {
      return { skip: true, reason: "CI environment detected" };
    }
    if (input.env.NODE_ENV?.trim().toLowerCase() === "test") {
      return { skip: true, reason: "NODE_ENV=test detected" };
    }
    if (isTruthyFlag(input.env.VITEST)) {
      return { skip: true, reason: "VITEST environment detected" };
    }
  }

  return { skip: false };
}

/**
 * Resolves the effective update policy mode after install location and writability are known.
 */
export function resolveInstallPolicy(input: {
  readonly manual?: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly location: { readonly kind: InstallKind; readonly writable: boolean };
}): ResolvedPolicy {
  const { kind, writable } = input.location;

  if (kind === "local" || kind === "npx") {
    return { mode: "off", reason: `install kind "${kind}" is not self-updated` };
  }

  const explicit = parsePolicy(input.env.BUZZ_TRACE_AUTO_UPDATE);
  if (!input.manual && explicit === "off") {
    return { mode: "off", reason: "BUZZ_TRACE_AUTO_UPDATE is off" };
  }

  if (kind === "unknown") {
    return { mode: "notify", reason: "install location could not be identified" };
  }

  if (!input.manual && explicit === "notify") {
    return { mode: "notify", reason: "BUZZ_TRACE_AUTO_UPDATE is notify" };
  }

  if (!writable) {
    return { mode: "notify", reason: `install location (${kind}) is not writable` };
  }

  return {
    mode: "on",
    reason: input.manual
      ? `manual update enabled for ${kind}`
      : `auto-update enabled for ${kind}`,
  };
}
