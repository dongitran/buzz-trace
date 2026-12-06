import { spawn } from "node:child_process";
import * as os from "node:os";
import type { SpawnLike } from "./installer.js";
import { REEXEC_MARKER_ENV } from "./policy.js";
import { sanitizeSingleLine } from "./sanitize.js";

/** Result of re-executing the updated CLI binary in a child process. */
export type ReexecOutcome =
  | { readonly ok: true; readonly exitCode: number }
  | { readonly ok: false; readonly reason: string };

/** Options for `reexecProcess`, including dependency-injection hooks for tests. */
export interface ReexecProcessOptions {
  readonly execPath: string;
  readonly execArgv: readonly string[];
  readonly binPath: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly isTTY?: boolean;
  readonly spawnImpl?: SpawnLike;
  readonly onSignal?: (sig: NodeJS.Signals, fn: () => void) => void;
  readonly offSignal?: (sig: NodeJS.Signals, fn: () => void) => void;
}

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

function signalExitCode(signal: NodeJS.Signals): number {
  const num = os.constants.signals[signal];
  return typeof num === "number" ? 128 + num : 1;
}

/**
 * Builds a clean environment object for the re-exec'd child process by stripping `undefined`
 * entries and setting `BUZZ_TRACE_SELF_UPDATE_REEXEC=1` without mutating `env`.
 */
export function buildReexecEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  result[REEXEC_MARKER_ENV] = "1";
  return result;
}

/**
 * Re-executes the updated CLI via `child_process.spawn(..., { stdio: "inherit" })`, avoiding
 * experimental `process.execve`, TTY double-`SIGINT`, and `process.kill` + `process.exit` races.
 */
export function reexecProcess(options: ReexecProcessOptions): Promise<ReexecOutcome> {
  const spawnImpl = options.spawnImpl ?? spawn;
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY || process.stdout.isTTY);
  const onSignal =
    options.onSignal ??
    ((sig: NodeJS.Signals, fn: () => void) => {
      process.on(sig, fn);
    });
  const offSignal =
    options.offSignal ??
    ((sig: NodeJS.Signals, fn: () => void) => {
      process.off(sig, fn);
    });

  const childArgs = [...options.execArgv, options.binPath, ...options.args];
  const childEnv = buildReexecEnv(options.env);

  return new Promise<ReexecOutcome>((resolve) => {
    let child: ReturnType<SpawnLike>;
    try {
      child = spawnImpl(options.execPath, childArgs, {
        stdio: "inherit",
        env: childEnv,
        shell: false,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      resolve({ ok: false, reason: sanitizeSingleLine(message) });
      return;
    }

    let settled = false;
    const registeredSignals: Array<readonly [NodeJS.Signals, () => void]> = [];

    const cleanup = (): void => {
      child.off("error", onError);
      child.off("exit", onExit);
      for (const [sig, fn] of registeredSignals) {
        try {
          offSignal(sig, fn);
        } catch {
          // Best-effort listener cleanup
        }
      }
      registeredSignals.length = 0;
    };

    const onError = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({ ok: false, reason: sanitizeSingleLine(err.message || String(err)) });
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      const exitCode = code !== null ? code : signal !== null ? signalExitCode(signal) : 1;
      resolve({ ok: true, exitCode });
    };

    for (const sig of FORWARDED_SIGNALS) {
      const handler: () => void =
        sig === "SIGINT" && isTTY
          ? () => {
              // Controlling terminal already delivered SIGINT to the foreground process group.
            }
          : () => {
              try {
                child.kill(sig);
              } catch {
                // Child may have already exited.
              }
            };
      try {
        onSignal(sig, handler);
        registeredSignals.push([sig, handler]);
      } catch {
        // Ignore unsupported signals on non-POSIX environments
      }
    }

    child.once("error", onError);
    child.once("exit", onExit);
  });
}
