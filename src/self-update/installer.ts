import type { SpawnOptions } from "node:child_process";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { InstallLocation } from "./install-location.js";
import { type InstallKind, REEXEC_MARKER_ENV } from "./policy.js";
import { normalizeRegistryUrl } from "./registry.js";
import { sanitizeSingleLine } from "./sanitize.js";
import { parseStrictStableVersion } from "./semver.js";

/** Default hard timeout (in milliseconds) for package manager install subprocesses. */
export const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;

/** Resolved executable, arguments, and environment adjustments for an upgrade command. */
export interface InstallCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly envOverrides?: Readonly<Record<string, string>>;
  readonly stripEnvKeys?: readonly string[];
}

/** Structured result from executing an upgrade command via `runInstall`. */
export interface InstallOutcome {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly reason?: string;
}

/** Injectable `child_process.spawn`-compatible function type. */
export type SpawnLike = typeof import("node:child_process").spawn;

const MAX_STDERR_CHARS = 4_000;
const STDERR_DRAIN_MS = 200;
const STRIPPED_SENSITIVE_ENV_KEYS = [
  "PHOENIX_API_KEY",
  "PHOENIX_PASSWORD",
  "PHOENIX_EMAIL",
] as const;

interface NpmInvocation {
  readonly file: string;
  readonly leadingArgs: readonly string[];
}

function resolveNpmInvocation(
  execPath: string,
  platform: NodeJS.Platform,
  exists: (p: string) => boolean,
  realpath: (p: string) => string,
): NpmInvocation | undefined {
  const isWin = platform === "win32";
  const pathMod = isWin ? path.win32 : path.posix;
  const binDir = pathMod.dirname(execPath);

  if (isWin) {
    const npmCliJs = pathMod.join(binDir, "node_modules", "npm", "bin", "npm-cli.js");
    return exists(npmCliJs) ? { file: execPath, leadingArgs: [npmCliJs] } : undefined;
  }

  const siblingNpm = pathMod.join(binDir, "npm");
  if (exists(siblingNpm)) {
    try {
      const target = realpath(siblingNpm);
      return target.endsWith(".js")
        ? { file: execPath, leadingArgs: [target] }
        : { file: target, leadingArgs: [] };
    } catch {
      // Dangling symlink: fall back to PATH lookup.
    }
  }

  return { file: "npm", leadingArgs: [] };
}

function deleteEnvKey(env: NodeJS.ProcessEnv, key: string, isWin: boolean): void {
  if (!isWin) {
    delete env[key];
    return;
  }
  const lower = key.toLowerCase();
  for (const existing of Object.keys(env)) {
    if (existing.toLowerCase() === lower) {
      delete env[existing];
    }
  }
}

function buildInstallEnv(
  baseEnv: NodeJS.ProcessEnv,
  command: InstallCommand,
  isWin: boolean,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };

  for (const key of STRIPPED_SENSITIVE_ENV_KEYS) {
    deleteEnvKey(env, key, isWin);
  }
  if (command.stripEnvKeys !== undefined) {
    for (const key of command.stripEnvKeys) {
      deleteEnvKey(env, key, isWin);
    }
  }
  if (command.envOverrides !== undefined) {
    for (const [key, value] of Object.entries(command.envOverrides)) {
      if (isWin) {
        deleteEnvKey(env, key, true);
      }
      env[key] = value;
    }
  }

  if (isWin) {
    deleteEnvKey(env, "BUZZ_TRACE_AUTO_UPDATE", true);
    deleteEnvKey(env, REEXEC_MARKER_ENV, true);
  }
  env.BUZZ_TRACE_AUTO_UPDATE = "off";
  env[REEXEC_MARKER_ENV] = "1";

  return env;
}

function lastNonEmptyLine(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const sanitized = sanitizeSingleLine(lines[i] ?? "");
    if (sanitized.length > 0) {
      return sanitized;
    }
  }
  return "";
}

function commandLabel(command: InstallCommand, isWin: boolean): string {
  const firstArg = command.args[0];
  if (firstArg !== undefined && firstArg.endsWith("npm-cli.js")) {
    return "npm";
  }
  const pathMod = isWin ? path.win32 : path.posix;
  return pathMod.basename(command.file);
}

/**
 * Formats the human-facing shell command to manually install `packageName@version` for `kind`.
 */
export function manualInstallCommand(
  kind: InstallKind,
  packageName: string,
  version: string,
): string {
  const spec = `${packageName}@${version}`;
  let command: string;
  switch (kind) {
    case "pnpm-global":
      command = `pnpm add -g ${spec}`;
      break;
    case "yarn-global":
      command = `yarn global add ${spec}`;
      break;
    case "bun-global":
      command = `bun add -g ${spec}`;
      break;
    case "volta":
      command = `volta install ${spec}`;
      break;
    case "npm-global":
    case "npx":
    case "local":
    case "unknown":
      command = `npm install -g ${spec}`;
      break;
  }
  return sanitizeSingleLine(command);
}

/**
 * Constructs a shell-free, pinned package-manager install command for upgradable install kinds,
 * returning `undefined` when the version, package name, registry URL, or install kind is unsafe
 * or non-upgradable.
 */
export function buildInstallCommand(options: {
  readonly location: InstallLocation;
  readonly packageName: string;
  readonly version: string;
  readonly registryUrl: string;
  readonly execPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (p: string) => boolean;
  readonly realpath?: (p: string) => string;
}): InstallCommand | undefined {
  if (parseStrictStableVersion(options.version) === undefined) {
    return undefined;
  }
  if (
    typeof options.packageName !== "string" ||
    options.packageName.length === 0 ||
    /\s/.test(options.packageName) ||
    options.packageName.startsWith("-")
  ) {
    return undefined;
  }

  const registryUrl = normalizeRegistryUrl(options.registryUrl);
  if (registryUrl === undefined) {
    return undefined;
  }

  const spec = `${options.packageName}@${options.version}`;

  switch (options.location.kind) {
    case "npm-global": {
      const prefix = options.location.prefix;
      if (!prefix) {
        return undefined;
      }
      const npm = resolveNpmInvocation(
        options.execPath ?? process.execPath,
        options.platform ?? process.platform,
        options.exists ?? fs.existsSync,
        options.realpath ?? ((p: string) => fs.realpathSync(p)),
      );
      if (npm === undefined) {
        return undefined;
      }
      return {
        file: npm.file,
        args: [
          ...npm.leadingArgs,
          "install",
          "--global",
          "--prefix",
          prefix,
          spec,
          "--registry",
          registryUrl,
          "--ignore-scripts",
          "--no-fund",
          "--no-audit",
          "--no-update-notifier",
          "--loglevel=error",
        ],
        stripEnvKeys: ["npm_config_prefix", "NPM_CONFIG_PREFIX"],
      };
    }
    case "pnpm-global":
      return {
        file: "pnpm",
        args: ["add", "--global", spec, "--registry", registryUrl],
      };
    case "yarn-global":
      return {
        file: "yarn",
        args: ["global", "add", spec, "--registry", registryUrl],
      };
    case "bun-global":
      return {
        file: "bun",
        args: ["add", "--global", spec, "--registry", registryUrl],
      };
    case "volta":
      return {
        file: "volta",
        args: ["install", spec],
        envOverrides: { npm_config_registry: registryUrl },
        stripEnvKeys: ["NPM_CONFIG_REGISTRY"],
      };
    case "npx":
    case "local":
    case "unknown":
      return undefined;
  }
}

/**
 * Executes an `InstallCommand` without a shell, ignoring stdin/stdout to prevent pipe deadlocks,
 * capturing a bounded tail of stderr, killing the process group on timeout, and settling on
 * process `"exit"` with a brief stderr drain so grandchildren cannot hang the CLI.
 */
export function runInstall(
  command: InstallCommand,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs?: number;
    readonly spawnImpl?: SpawnLike;
    readonly killGroupImpl?: (pid: number, signal: NodeJS.Signals) => void;
    readonly platform?: NodeJS.Platform;
  },
): Promise<InstallOutcome> {
  const platform = options?.platform ?? process.platform;
  const isWin = platform === "win32";
  const timeoutMs =
    options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_INSTALL_TIMEOUT_MS;
  const spawnImpl = options?.spawnImpl ?? spawn;
  const killGroup =
    options?.killGroupImpl ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  const env = buildInstallEnv(options?.env ?? process.env, command, isWin);
  const label = commandLabel(command, isWin);

  const spawnOptions: SpawnOptions = {
    cwd: os.tmpdir(),
    env,
    stdio: ["ignore", "ignore", "pipe"],
    shell: false,
    detached: !isWin,
    windowsHide: true,
  };

  return new Promise<InstallOutcome>((resolve) => {
    let child: ReturnType<SpawnLike>;
    try {
      child = spawnImpl(command.file, command.args, spawnOptions);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      resolve({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        reason: sanitizeSingleLine(`${label}: ${msg}`),
      });
      return;
    }

    let settled = false;
    let timedOut = false;
    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let stderrTail = "";
    let stderrEnded = child.stderr === null || child.stderr === undefined;
    let decoderEnded = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const decoder = new StringDecoder("utf8");

    const appendStderr = (chunkText: string): void => {
      if (chunkText.length === 0) {
        return;
      }
      const combined =
        chunkText.length >= MAX_STDERR_CHARS
          ? chunkText.slice(-MAX_STDERR_CHARS)
          : `${stderrTail}${chunkText}`;
      stderrTail =
        combined.length > MAX_STDERR_CHARS ? combined.slice(-MAX_STDERR_CHARS) : combined;
    };

    const clearTimers = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (drainTimer !== undefined) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
    };

    const onStderrData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      appendStderr(text);
    };

    const onStderrError = (): void => {
      // Ignore pipe errors during teardown or grandchild exit
    };

    const flushDecoder = (): void => {
      if (!decoderEnded) {
        decoderEnded = true;
        const rest = decoder.end();
        if (rest.length > 0) {
          appendStderr(rest);
        }
      }
    };

    const cleanup = (): void => {
      clearTimers();
      child.off("error", onChildError);
      child.off("exit", onChildExit);

      const stderrStream = child.stderr;
      if (stderrStream !== null && stderrStream !== undefined) {
        stderrStream.off("data", onStderrData);
        stderrStream.off("end", onStderrEnd);
        stderrStream.off("close", onStderrEnd);
        if (!stderrEnded) {
          if (typeof stderrStream.destroy === "function") {
            stderrStream.destroy();
          } else {
            const maybeUnref = (stderrStream as { readonly unref?: () => void }).unref;
            if (typeof maybeUnref === "function") {
              maybeUnref.call(stderrStream);
            }
          }
        } else {
          stderrStream.off("error", onStderrError);
        }
      }
    };

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      flushDecoder();

      if (!timedOut && exitCode === 0 && exitSignal === null) {
        resolve({
          ok: true,
          exitCode: 0,
          signal: null,
          timedOut: false,
        });
        return;
      }

      const detail = lastNonEmptyLine(stderrTail);
      const suffix = detail.length > 0 ? `: ${detail}` : "";

      if (timedOut) {
        const secs = Math.ceil(timeoutMs / 1000);
        const sigPart = exitSignal !== null ? ` (${exitSignal})` : "";
        resolve({
          ok: false,
          exitCode,
          signal: exitSignal,
          timedOut: true,
          reason: sanitizeSingleLine(`${label} timed out after ${String(secs)}s${sigPart}${suffix}`),
        });
        return;
      }

      if (exitSignal !== null) {
        resolve({
          ok: false,
          exitCode,
          signal: exitSignal,
          timedOut: false,
          reason: sanitizeSingleLine(`${label} was killed by ${exitSignal}${suffix}`),
        });
        return;
      }

      resolve({
        ok: false,
        exitCode,
        signal: null,
        timedOut: false,
        reason: sanitizeSingleLine(
          `${label} exited with code ${String(exitCode ?? -1)}${suffix}`,
        ),
      });
    };

    const onStderrEnd = (): void => {
      if (stderrEnded) {
        return;
      }
      stderrEnded = true;
      flushDecoder();
      if (exited) {
        finish();
      }
    };

    const onChildError = (err: Error): void => {
      if (settled || exited) {
        return;
      }
      settled = true;
      cleanup();
      resolve({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut,
        reason: sanitizeSingleLine(`${label}: ${err.message}`),
      });
    };

    const onChildExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      exited = true;
      exitCode = code;
      exitSignal = signal;

      if (timedOut || stderrEnded) {
        finish();
        return;
      }

      drainTimer = setTimeout(() => {
        drainTimer = undefined;
        finish();
      }, STDERR_DRAIN_MS);
    };

    if (child.stderr !== null && child.stderr !== undefined) {
      child.stderr.on("error", onStderrError);
      child.stderr.on("data", onStderrData);
      child.stderr.once("end", onStderrEnd);
      child.stderr.once("close", onStderrEnd);
    }

    child.once("error", onChildError);
    child.once("exit", onChildExit);

    timeoutTimer = setTimeout(() => {
      timeoutTimer = undefined;
      if (settled || exited) {
        return;
      }
      timedOut = true;
      const pid = child.pid;
      if (!isWin && typeof pid === "number" && pid > 0) {
        try {
          killGroup(-pid, "SIGKILL");
          return;
        } catch {
          // Process group kill failed; fall back to direct child kill.
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Child may have already exited.
      }
    }, timeoutMs);
    timeoutTimer.unref?.();
  });
}
