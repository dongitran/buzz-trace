import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DetectInstallLocationOptions,
  InstallLocation,
} from "../src/self-update/install-location.js";
import type { SpawnLike } from "../src/self-update/installer.js";
import { REEXEC_MARKER_ENV } from "../src/self-update/policy.js";
import {
  buildReexecEnv,
  reexecProcess,
  type ReexecOutcome,
  type ReexecProcessOptions,
} from "../src/self-update/reexec.js";
import {
  FAILURE_BACKOFF_MS,
  INSTALL_RETRY_BACKOFF_MS,
  NOTIFY_INTERVAL_MS,
  runSelfUpdate,
  runSelfUpdateCommand,
  type RunSelfUpdateOptions,
} from "../src/self-update/run.js";
import {
  acquireUpdateLock,
  readUpdateState,
  resolveStatePaths,
  writeUpdateState,
  type UpdateState,
} from "../src/self-update/state.js";
import * as selfUpdateBarrel from "../src/self-update/index.js";
import type { SkillSyncReport } from "../src/skill-sync/index.js";

interface FakeChild extends EventEmitter {
  pid: number;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
}

function createFakeChild(pid = 4242): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createFetchMock(latestOrError: string | Error | { status: number }): ReturnType<typeof vi.fn> {
  return vi.fn(async () => {
    if (latestOrError instanceof Error) {
      throw latestOrError;
    }
    if (typeof latestOrError === "object") {
      return new Response("error", { status: latestOrError.status });
    }
    return jsonResponse({ latest: latestOrError }, 200);
  });
}

function createSpawnSuccess(options?: {
  readonly exitCode?: number;
  readonly stderrText?: string;
  readonly onSpawn?: (file: string, args: readonly string[]) => void;
}): ReturnType<typeof vi.fn> {
  return vi.fn((file: string, args: readonly string[]) => {
    options?.onSpawn?.(file, args);
    const child = createFakeChild(5151);
    queueMicrotask(() => {
      if (options?.stderrText) {
        child.stderr.write(options.stderrText);
      }
      child.stderr.end();
      child.emit("exit", options?.exitCode ?? 0, null);
    });
    return child;
  });
}

function pnpmLocation(version: string, writable = true): InstallLocation {
  return {
    kind: "pnpm-global",
    binPath: "/home/tester/.local/share/pnpm/buzz-trace",
    resolvedBinPath: `/home/tester/.local/share/pnpm/global/5/.pnpm/buzz-trace@${version}/node_modules/buzz-trace/bin/buzz-trace.js`,
    packageDir: `/home/tester/.local/share/pnpm/global/5/.pnpm/buzz-trace@${version}/node_modules/buzz-trace`,
    prefix: "/home/tester/.local/share/pnpm/global/5",
    writable,
  };
}

function npmLocation(writable = true): InstallLocation {
  return {
    kind: "npm-global",
    binPath: "/home/tester/.nvm/versions/node/v22/bin/buzz-trace",
    resolvedBinPath:
      "/home/tester/.nvm/versions/node/v22/lib/node_modules/buzz-trace/bin/buzz-trace.js",
    packageDir: "/home/tester/.nvm/versions/node/v22/lib/node_modules/buzz-trace",
    prefix: "/home/tester/.nvm/versions/node/v22",
    writable,
  };
}

describe("self-update reexec & orchestrator", () => {
  let tmpDir: string;
  let stateDir: string;
  let homeDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-run-"));
    stateDir = path.join(tmpDir, "state");
    homeDir = path.join(tmpDir, "home");
    fs.mkdirSync(homeDir, { recursive: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function baseEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    return {
      HOME: homeDir,
      BUZZ_TRACE_STATE_DIR: stateDir,
      BUZZ_TRACE_NPM_REGISTRY: "https://registry.npmjs.org",
      ...extra,
    };
  }

  function writeState(state: UpdateState): string {
    const paths = resolveStatePaths(baseEnv(), homeDir);
    writeUpdateState(paths.statePath, state);
    return paths.statePath;
  }

  describe("barrel exports", () => {
    it("re-exports key public functions from src/self-update/index.ts", () => {
      expect(typeof selfUpdateBarrel.runSelfUpdate).toBe("function");
      expect(typeof selfUpdateBarrel.runSelfUpdateCommand).toBe("function");
      expect(typeof selfUpdateBarrel.reexecProcess).toBe("function");
      expect(typeof selfUpdateBarrel.buildReexecEnv).toBe("function");
      expect(typeof selfUpdateBarrel.readPackageMetadata).toBe("function");
      expect(typeof selfUpdateBarrel.detectInstallLocation).toBe("function");
      expect(typeof selfUpdateBarrel.acquireUpdateLock).toBe("function");
      expect(typeof selfUpdateBarrel.fetchLatestVersion).toBe("function");
      expect(typeof selfUpdateBarrel.runInstall).toBe("function");
    });
  });

  describe("buildReexecEnv & reexecProcess", () => {
    it("strips undefined env values, sets BUZZ_TRACE_SELF_UPDATE_REEXEC=1, and never mutates input", () => {
      const input: NodeJS.ProcessEnv = {
        PATH: "/usr/bin",
        PHOENIX_API_KEY: "secret-key",
        EMPTY_VAL: "",
        REMOVED: undefined,
        [REEXEC_MARKER_ENV]: "0",
      };
      const snapshot = { ...input };

      const env = buildReexecEnv(input);

      expect(env).toEqual({
        PATH: "/usr/bin",
        PHOENIX_API_KEY: "secret-key",
        EMPTY_VAL: "",
        [REEXEC_MARKER_ENV]: "1",
      });
      expect("REMOVED" in env).toBe(false);
      expect(input).toEqual(snapshot);
    });

    it("spawns [execPath, ...execArgv, binPath, ...args] with stdio inherit, never calls process.execve, and returns numeric exitCode", async () => {
      const execveSpy = vi.fn();
      const procWithExecve = process as unknown as { execve?: unknown };
      const origExecve = procWithExecve.execve;
      procWithExecve.execve = execveSpy;

      try {
        const child = createFakeChild(9001);
        const spawnImpl = vi.fn(() => {
          queueMicrotask(() => {
            child.emit("exit", 7, null);
          });
          return child;
        });

        const registered = new Map<NodeJS.Signals, Set<() => void>>();
        const onSignal = vi.fn((sig: NodeJS.Signals, fn: () => void) => {
          const set = registered.get(sig) ?? new Set();
          set.add(fn);
          registered.set(sig, set);
        });
        const offSignal = vi.fn((sig: NodeJS.Signals, fn: () => void) => {
          registered.get(sig)?.delete(fn);
        });

        const outcome = await reexecProcess({
          execPath: "/usr/bin/node",
          execArgv: ["--no-warnings"],
          binPath: "/usr/local/bin/buzz-trace",
          args: ["inspect", "thread-1", "--json"],
          env: { PATH: "/usr/bin", UNSET: undefined },
          isTTY: false,
          spawnImpl: spawnImpl as unknown as SpawnLike,
          onSignal,
          offSignal,
        });

        expect(outcome).toEqual({ ok: true, exitCode: 7 });
        expect(execveSpy).not.toHaveBeenCalled();
        expect(spawnImpl).toHaveBeenCalledTimes(1);
        const [file, args, opts] = spawnImpl.mock.calls[0] as unknown as [
          string,
          string[],
          { stdio: string; shell?: boolean; env: Record<string, string> },
        ];
        expect(file).toBe("/usr/bin/node");
        expect(args).toEqual([
          "--no-warnings",
          "/usr/local/bin/buzz-trace",
          "inspect",
          "thread-1",
          "--json",
        ]);
        expect(opts.stdio).toBe("inherit");
        expect(opts.shell).toBe(false);
        expect(opts.env[REEXEC_MARKER_ENV]).toBe("1");
        expect("UNSET" in opts.env).toBe(false);

        for (const set of registered.values()) {
          expect(set.size).toBe(0);
        }
        expect(offSignal.mock.calls.length).toBe(onSignal.mock.calls.length);
      } finally {
        procWithExecve.execve = origExecve;
      }
    });

    it("returns 128 + signalNumber when child terminates by signal and detaches all signal listeners", async () => {
      const child = createFakeChild(9002);
      const spawnImpl = vi.fn(() => {
        queueMicrotask(() => {
          child.emit("exit", null, "SIGTERM");
        });
        return child;
      });

      const registered = new Map<NodeJS.Signals, Set<() => void>>();
      const onSignal = vi.fn((sig: NodeJS.Signals, fn: () => void) => {
        const set = registered.get(sig) ?? new Set();
        set.add(fn);
        registered.set(sig, set);
      });
      const offSignal = vi.fn((sig: NodeJS.Signals, fn: () => void) => {
        registered.get(sig)?.delete(fn);
      });

      const outcome = await reexecProcess({
        execPath: "/usr/bin/node",
        execArgv: [],
        binPath: "/usr/local/bin/buzz-trace",
        args: ["sessions"],
        env: { PATH: "/usr/bin" },
        isTTY: false,
        spawnImpl: spawnImpl as unknown as SpawnLike,
        onSignal,
        offSignal,
      });

      expect(outcome).toEqual({
        ok: true,
        exitCode: 128 + os.constants.signals.SIGTERM,
      });
      for (const set of registered.values()) {
        expect(set.size).toBe(0);
      }
    });

    it("in TTY mode absorbs SIGINT without double-sending to child while forwarding SIGTERM and SIGHUP", async () => {
      const child = createFakeChild(9003);
      const spawnImpl = vi.fn(() => child);
      const handlers = new Map<NodeJS.Signals, () => void>();

      const promise = reexecProcess({
        execPath: "/usr/bin/node",
        execArgv: [],
        binPath: "/usr/local/bin/buzz-trace",
        args: ["watch", "t1"],
        env: { PATH: "/usr/bin" },
        isTTY: true,
        spawnImpl: spawnImpl as unknown as SpawnLike,
        onSignal: (sig, fn) => {
          handlers.set(sig, fn);
        },
        offSignal: (sig, fn) => {
          if (handlers.get(sig) === fn) {
            handlers.delete(sig);
          }
        },
      });

      expect(handlers.has("SIGINT")).toBe(true);
      expect(handlers.has("SIGTERM")).toBe(true);
      expect(handlers.has("SIGHUP")).toBe(true);

      handlers.get("SIGINT")!();
      expect(child.kill).not.toHaveBeenCalled();

      handlers.get("SIGTERM")!();
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");

      handlers.get("SIGHUP")!();
      expect(child.kill).toHaveBeenCalledWith("SIGHUP");

      child.emit("exit", 0, null);
      expect(await promise).toEqual({ ok: true, exitCode: 0 });
      expect(handlers.size).toBe(0);
    });

    it("in non-TTY mode forwards SIGINT, SIGTERM, and SIGHUP to child", async () => {
      const child = createFakeChild(9004);
      const spawnImpl = vi.fn(() => child);
      const handlers = new Map<NodeJS.Signals, () => void>();

      const promise = reexecProcess({
        execPath: "/usr/bin/node",
        execArgv: [],
        binPath: "/usr/local/bin/buzz-trace",
        args: ["sessions"],
        env: { PATH: "/usr/bin" },
        isTTY: false,
        spawnImpl: spawnImpl as unknown as SpawnLike,
        onSignal: (sig, fn) => {
          handlers.set(sig, fn);
        },
        offSignal: (sig, fn) => {
          if (handlers.get(sig) === fn) {
            handlers.delete(sig);
          }
        },
      });

      handlers.get("SIGINT")!();
      handlers.get("SIGTERM")!();
      handlers.get("SIGHUP")!();

      expect(child.kill).toHaveBeenNthCalledWith(1, "SIGINT");
      expect(child.kill).toHaveBeenNthCalledWith(2, "SIGTERM");
      expect(child.kill).toHaveBeenNthCalledWith(3, "SIGHUP");

      child.emit("exit", 0, null);
      expect(await promise).toEqual({ ok: true, exitCode: 0 });
      expect(handlers.size).toBe(0);
    });

    it("on spawn error detaches signal listeners and returns { ok: false, reason }", async () => {
      const child = createFakeChild(9005);
      const spawnImpl = vi.fn(() => {
        queueMicrotask(() => {
          child.emit("error", new Error("spawn /missing/node ENOENT\n\x1b[31mdetail\x1b[0m"));
        });
        return child;
      });
      const handlers = new Map<NodeJS.Signals, () => void>();

      const outcome = await reexecProcess({
        execPath: "/missing/node",
        execArgv: [],
        binPath: "/usr/local/bin/buzz-trace",
        args: [],
        env: { PATH: "/usr/bin" },
        isTTY: false,
        spawnImpl: spawnImpl as unknown as SpawnLike,
        onSignal: (sig, fn) => {
          handlers.set(sig, fn);
        },
        offSignal: (sig, fn) => {
          if (handlers.get(sig) === fn) {
            handlers.delete(sig);
          }
        },
      });

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.reason).toContain("ENOENT");
        expect(outcome.reason).not.toContain("\n");
        expect(outcome.reason).not.toContain("\x1b");
      }
      expect(handlers.size).toBe(0);
    });

    it("handles synchronous throw from spawnImpl without leaking signal listeners", async () => {
      const spawnImpl = vi.fn(() => {
        throw new Error("sync EACCES");
      });
      const onSignal = vi.fn();
      const offSignal = vi.fn();

      const outcome = await reexecProcess({
        execPath: "/usr/bin/node",
        execArgv: [],
        binPath: "/usr/local/bin/buzz-trace",
        args: [],
        env: {},
        isTTY: false,
        spawnImpl: spawnImpl as unknown as SpawnLike,
        onSignal,
        offSignal,
      });

      expect(outcome).toEqual({ ok: false, reason: "sync EACCES" });
      expect(onSignal).not.toHaveBeenCalled();
      expect(offSignal).not.toHaveBeenCalled();
    });

    it("spawns a real Node child process forwarding args and BUZZ_TRACE_SELF_UPDATE_REEXEC=1 and returning its exit code", async () => {
      const scriptPath = path.join(tmpDir, "reexec-probe.mjs");
      fs.writeFileSync(
        scriptPath,
        [
          "const ok =",
          `  process.env.${REEXEC_MARKER_ENV} === "1" &&`,
          '  process.argv[2] === "inspect" &&',
          '  process.argv[3] === "thread-9";',
          "process.exit(ok ? 11 : 2);",
        ].join("\n"),
        "utf8",
      );

      const outcome = await reexecProcess({
        execPath: process.execPath,
        execArgv: [],
        binPath: scriptPath,
        args: ["inspect", "thread-9"],
        env: { ...process.env, UNDEFINED_KEY: undefined },
        isTTY: false,
      });

      expect(outcome).toEqual({ ok: true, exitCode: 11 });
    });
  });

  describe("runSelfUpdate", () => {
    it.each([
      ["CI=1", { env: { CI: "1" } }],
      ["VITEST=1", { env: { VITEST: "1" } }],
      ["NODE_ENV=test", { env: { NODE_ENV: "test" } }],
      ["NO_UPDATE_NOTIFIER=1", { env: { NO_UPDATE_NOTIFIER: "1" } }],
      ["BUZZ_TRACE_AUTO_UPDATE=off", { env: { BUZZ_TRACE_AUTO_UPDATE: "off" } }],
      ["--no-update flag", { noUpdateFlag: true }],
      ["command=self-update", { command: "self-update" }],
      ["command in skipCommands", { command: "watch", skipCommands: ["watch"] }],
      ["BUZZ_TRACE_SELF_UPDATE_REEXEC=1", { env: { [REEXEC_MARKER_ENV]: "1" } }],
    ])(
      "zero-I/O fast path when %s: never calls detectLocation, fetch, spawn, or creates state dir",
      async (_label, overrides) => {
        const detectLocationImpl = vi.fn(() => npmLocation());
        const fetchImpl = createFetchMock("0.7.1");
        const spawnImpl = createSpawnSuccess();
        const reexecImpl = vi.fn(async (): Promise<ReexecOutcome> => ({ ok: true, exitCode: 0 }));
        const readVersionImpl = vi.fn(() => "0.7.1");
        const stderrLines: string[] = [];

        const outcome = await runSelfUpdate({
          packageName: "buzz-trace",
          currentVersion: "0.7.0",
          binName: "buzz-trace",
          homeDir,
          env: baseEnv(overrides.env),
          noUpdateFlag: overrides.noUpdateFlag,
          command: overrides.command,
          skipCommands: overrides.skipCommands,
          stderr: (line) => stderrLines.push(line),
          detectLocationImpl,
          fetchImpl: fetchImpl as unknown as typeof fetch,
          spawnImpl: spawnImpl as unknown as SpawnLike,
          reexecImpl,
          readVersionImpl,
        });

        expect(outcome.kind).toBe("skipped");
        expect(detectLocationImpl).not.toHaveBeenCalled();
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(spawnImpl).not.toHaveBeenCalled();
        expect(reexecImpl).not.toHaveBeenCalled();
        expect(readVersionImpl).not.toHaveBeenCalled();
        expect(fs.existsSync(stateDir)).toBe(false);
        expect(stderrLines).toEqual([]);
      },
    );

    it("skips local and npx installs without creating state dir or hitting network", async () => {
      for (const kind of ["local", "npx"] as const) {
        const localStateDir = path.join(tmpDir, `state-${kind}`);
        const fetchImpl = createFetchMock("0.7.1");
        const outcome = await runSelfUpdate({
          packageName: "buzz-trace",
          currentVersion: "0.7.0",
          binName: "buzz-trace",
          homeDir,
          env: baseEnv({ BUZZ_TRACE_STATE_DIR: localStateDir }),
          detectLocationImpl: () => ({
            kind,
            binPath: "/repo/bin/buzz-trace.js",
            packageDir: "/repo",
            writable: true,
          }),
          fetchImpl: fetchImpl as unknown as typeof fetch,
          stderr: () => {},
        });

        expect(outcome.kind).toBe("skipped");
        expect(fetchImpl).not.toHaveBeenCalled();
        expect(fs.existsSync(localStateDir)).toBe(false);
      }
    });

    it("fresh cache hit within TTL with latest === current makes 0 fetch calls and emits zero stderr", async () => {
      const now = new Date("2026-06-01T12:00:00.000Z");
      writeState({
        version: 1,
        checkedAt: "2026-06-01T11:30:00.000Z",
        latest: "0.7.0",
      });

      const fetchImpl = createFetchMock("0.7.1");
      const stderrLines: string[] = [];

      const outcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: baseEnv(),
        now: () => now,
        stderr: (line) => stderrLines.push(line),
        detectLocationImpl: () => npmLocation(),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });

      expect(outcome).toEqual({ kind: "current", latest: "0.7.0" });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(stderrLines).toEqual([]);
    });

    it("happy path update + re-exec: re-detects pnpm-global location, reads new packageDir, releases lock before re-exec, returns child exitCode", async () => {
      const now = new Date("2026-06-01T12:00:00.000Z");
      const statePath = writeState({
        version: 1,
        checkedAt: "2026-06-01T09:00:00.000Z",
        latest: "0.7.0",
      });
      const lockPath = resolveStatePaths(baseEnv(), homeDir).lockPath;

      const oldLoc = pnpmLocation("0.7.0");
      const newLoc = pnpmLocation("0.7.1");
      const detectLocationImpl = vi
        .fn<(opts: DetectInstallLocationOptions) => InstallLocation>()
        .mockReturnValueOnce(oldLoc)
        .mockReturnValueOnce(newLoc);

      let lockExistedDuringInstall = false;
      const spawnImpl = createSpawnSuccess({
        onSpawn: () => {
          lockExistedDuringInstall = fs.existsSync(lockPath);
        },
      });

      const readVersionImpl = vi.fn((pkgDir: string) => {
        return pkgDir === newLoc.packageDir ? "0.7.1" : undefined;
      });

      let lockExistedDuringReexec = true;
      const reexecImpl = vi.fn(async (opts: ReexecProcessOptions): Promise<ReexecOutcome> => {
        lockExistedDuringReexec = fs.existsSync(lockPath);
        expect(opts.binPath).toBe(oldLoc.binPath);
        expect(opts.args).toEqual(["sessions", "--limit", "5"]);
        return { ok: true, exitCode: 7 };
      });

      const fetchImpl = createFetchMock("0.7.1");
      const stderrLines: string[] = [];

      const outcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        binPath: oldLoc.binPath,
        argv: ["sessions", "--limit", "5"],
        env: baseEnv(),
        now: () => now,
        stderr: (line) => stderrLines.push(line),
        detectLocationImpl,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        spawnImpl: spawnImpl as unknown as SpawnLike,
        readVersionImpl,
        reexecImpl,
      });

      expect(outcome).toEqual({
        kind: "updated",
        from: "0.7.0",
        to: "0.7.1",
        reexeced: true,
        exitCode: 7,
      });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(spawnImpl).toHaveBeenCalledTimes(1);
      expect(lockExistedDuringInstall).toBe(true);
      expect(detectLocationImpl).toHaveBeenCalledTimes(2);
      expect(readVersionImpl).toHaveBeenCalledWith(newLoc.packageDir, "buzz-trace");
      expect(lockExistedDuringReexec).toBe(false);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(reexecImpl).toHaveBeenCalledTimes(1);
      expect(stderrLines.length).toBeGreaterThanOrEqual(2);
      expect(stderrLines.some((l) => l.includes("Updating buzz-trace"))).toBe(true);
      expect(stderrLines.some((l) => l.includes("Updated buzz-trace to 0.7.1"))).toBe(true);

      const saved = readUpdateState(statePath);
      expect(saved.latest).toBe("0.7.1");
      expect(saved.checkedAt).toBe(now.toISOString());
      expect(saved.lastInstall).toEqual({
        version: "0.7.1",
        at: now.toISOString(),
        ok: true,
      });
    });

    it("quiet mode performs update and re-exec with ZERO stderr unless BUZZ_TRACE_UPDATE_DEBUG=1", async () => {
      const stderrQuiet: string[] = [];
      const quietOutcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        binPath: pnpmLocation("0.7.0").binPath,
        argv: ["sessions", "--json"],
        quiet: true,
        env: baseEnv(),
        stderr: (line) => stderrQuiet.push(line),
        detectLocationImpl: vi
          .fn()
          .mockReturnValueOnce(pnpmLocation("0.7.0"))
          .mockReturnValueOnce(pnpmLocation("0.7.1")),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
        spawnImpl: createSpawnSuccess() as unknown as SpawnLike,
        readVersionImpl: () => "0.7.1",
        reexecImpl: async () => ({ ok: true, exitCode: 0 }),
      });

      expect(quietOutcome).toEqual({
        kind: "updated",
        from: "0.7.0",
        to: "0.7.1",
        reexeced: true,
        exitCode: 0,
      });
      expect(stderrQuiet).toEqual([]);

      const debugStateDir = path.join(tmpDir, "state-debug");
      const stderrDebug: string[] = [];
      const debugOutcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        binPath: pnpmLocation("0.7.0").binPath,
        argv: ["sessions", "--json"],
        quiet: true,
        env: baseEnv({
          BUZZ_TRACE_STATE_DIR: debugStateDir,
          BUZZ_TRACE_UPDATE_DEBUG: "1",
        }),
        stderr: (line) => stderrDebug.push(line),
        detectLocationImpl: vi
          .fn()
          .mockReturnValueOnce(pnpmLocation("0.7.0"))
          .mockReturnValueOnce(pnpmLocation("0.7.1")),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
        spawnImpl: createSpawnSuccess() as unknown as SpawnLike,
        readVersionImpl: () => "0.7.1",
        reexecImpl: async () => ({ ok: true, exitCode: 0 }),
      });

      expect(debugOutcome.kind).toBe("updated");
      expect(stderrDebug.length).toBeGreaterThan(0);
      expect(stderrDebug.some((line) => line.startsWith("[self-update]"))).toBe(true);
    });

    it("fails open when re-exec fails after successful install (returns reexeced: false)", async () => {
      const outcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        binPath: pnpmLocation("0.7.0").binPath,
        env: baseEnv(),
        stderr: () => {},
        detectLocationImpl: vi
          .fn()
          .mockReturnValueOnce(pnpmLocation("0.7.0"))
          .mockReturnValueOnce(pnpmLocation("0.7.1")),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
        spawnImpl: createSpawnSuccess() as unknown as SpawnLike,
        readVersionImpl: () => "0.7.1",
        reexecImpl: async () => ({ ok: false, reason: "spawn ENOENT" }),
      });

      expect(outcome).toEqual({
        kind: "updated",
        from: "0.7.0",
        to: "0.7.1",
        reexeced: false,
      });
    });

    it("offline futile-install guard: never invokes installer on failed registry check or during 15m failure backoff", async () => {
      const t0 = new Date("2026-06-01T12:00:00.000Z");
      const statePath = writeState({
        version: 1,
        checkedAt: "2026-06-01T08:00:00.000Z", // expired (> 60m)
        latest: "0.7.1", // stale cached newer version!
      });

      const failingFetch = createFetchMock(new Error("ENETUNREACH"));
      const spawnImpl = createSpawnSuccess();

      const first = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: baseEnv(),
        now: () => t0,
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: failingFetch as unknown as typeof fetch,
        spawnImpl: spawnImpl as unknown as SpawnLike,
      });

      expect(first.kind).toBe("skipped");
      expect(failingFetch).toHaveBeenCalledTimes(1);
      expect(spawnImpl).not.toHaveBeenCalled();

      const afterFirst = readUpdateState(statePath);
      expect(afterFirst.lastFailureAt).toBe(t0.toISOString());
      expect(afterFirst.lastFailureReason).toContain("ENETUNREACH");

      // Subsequent run within 15m failure backoff: 0 fetch calls AND 0 spawn calls
      const tWithinBackoff = new Date(t0.getTime() + FAILURE_BACKOFF_MS - 60_000);
      const secondFetch = createFetchMock("0.7.1");
      const second = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: baseEnv(),
        now: () => tWithinBackoff,
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: secondFetch as unknown as typeof fetch,
        spawnImpl: spawnImpl as unknown as SpawnLike,
      });

      expect(second.kind).toBe("skipped");
      expect(secondFetch).not.toHaveBeenCalled();
      expect(spawnImpl).not.toHaveBeenCalled();

      // Run after 15m failure backoff expires: retries fetch
      const tAfterBackoff = new Date(t0.getTime() + FAILURE_BACKOFF_MS + 1_000);
      const thirdFetch = createFetchMock("0.7.0");
      const third = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: baseEnv(),
        now: () => tAfterBackoff,
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: thirdFetch as unknown as typeof fetch,
        spawnImpl: spawnImpl as unknown as SpawnLike,
      });

      expect(third).toEqual({ kind: "current", latest: "0.7.0" });
      expect(thirdFetch).toHaveBeenCalledTimes(1);
      expect(readUpdateState(statePath).lastFailureAt).toBeUndefined();
    });

    it("offline guard also re-checks registry when lastFailureAt is newer than an otherwise-fresh checkedAt", async () => {
      const tCheck = new Date("2026-06-01T11:15:00.000Z");
      const tFail = new Date("2026-06-01T11:30:00.000Z");
      const tNow = new Date("2026-06-01T11:50:00.000Z"); // >15m after tFail, <60m after tCheck
      writeState({
        version: 1,
        checkedAt: tCheck.toISOString(),
        latest: "0.7.1",
        lastFailureAt: tFail.toISOString(),
        lastFailureReason: "offline",
      });

      const failingFetch = createFetchMock(new Error("still offline"));
      const spawnImpl = createSpawnSuccess();

      const outcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: baseEnv(),
        now: () => tNow,
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: failingFetch as unknown as typeof fetch,
        spawnImpl: spawnImpl as unknown as SpawnLike,
      });

      expect(outcome.kind).toBe("skipped");
      expect(failingFetch).toHaveBeenCalledTimes(1);
      expect(spawnImpl).not.toHaveBeenCalled();
    });

    it("automatically installs and re-execs cross-major upgrades (0.7.0->1.0.0, 1.2.0->2.0.0, 0.7.1->10.2.3)", async () => {
      for (const [currentVersion, latestVersion] of [
        ["0.7.0", "1.0.0"],
        ["1.2.0", "2.0.0"],
        ["0.7.1", "10.2.3"],
      ] as const) {
        const subStateDir = path.join(tmpDir, `major-${currentVersion}`);
        const spawnImpl = createSpawnSuccess();
        const reexecImpl = vi.fn().mockResolvedValue({ ok: true, exitCode: 0 });
        const stderrLines: string[] = [];

        const autoOutcome = await runSelfUpdate({
          packageName: "buzz-trace",
          currentVersion,
          binName: "buzz-trace",
          homeDir,
          env: baseEnv({ BUZZ_TRACE_STATE_DIR: subStateDir }),
          stderr: (line) => stderrLines.push(line),
          detectLocationImpl: vi
            .fn()
            .mockReturnValueOnce(pnpmLocation(currentVersion))
            .mockReturnValueOnce(pnpmLocation(latestVersion)),
          fetchImpl: createFetchMock(latestVersion) as unknown as typeof fetch,
          spawnImpl: spawnImpl as unknown as SpawnLike,
          readVersionImpl: () => latestVersion,
          reexecImpl,
        });

        expect(autoOutcome).toEqual({
          kind: "updated",
          from: currentVersion,
          to: latestVersion,
          reexeced: true,
          exitCode: 0,
        });
        expect(spawnImpl).toHaveBeenCalledTimes(1);
        expect(reexecImpl).toHaveBeenCalledTimes(1);
        expect(stderrLines).toEqual([
          `Updating buzz-trace ${currentVersion} -> ${latestVersion}...`,
          `Updated buzz-trace to ${latestVersion}.`,
        ]);
      }
    });

    it("24h install retry backoff: skips retrying same failed version within 24h, retries immediately when newer version is published", async () => {
      const t0 = new Date("2026-06-01T12:00:00.000Z");
      const failingSpawn = createSpawnSuccess({
        exitCode: 1,
        stderrText: "EACCES permission denied\n",
      });

      const first = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: baseEnv(),
        now: () => t0,
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
        spawnImpl: failingSpawn as unknown as SpawnLike,
      });

      expect(first.kind).toBe("failed");
      expect(failingSpawn).toHaveBeenCalledTimes(1);

      const savedAfterFail = readUpdateState(resolveStatePaths(baseEnv(), homeDir).statePath);
      expect(savedAfterFail.lastInstall?.ok).toBe(false);
      expect(savedAfterFail.lastInstall?.version).toBe("0.7.1");

      // 2 hours later (cache expired, still within 24h retry backoff), registry still returns 0.7.1
      const t2h = new Date(t0.getTime() + 2 * 60 * 60_000);
      const secondSpawn = createSpawnSuccess();
      const second = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: baseEnv(),
        now: () => t2h,
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
        spawnImpl: secondSpawn as unknown as SpawnLike,
      });

      expect(second.kind).toBe("notified");
      if (second.kind === "notified") {
        expect(second.latest).toBe("0.7.1");
      }
      expect(secondSpawn).not.toHaveBeenCalled();

      // 4 hours later, 0.7.2 is published -> immediately retries install!
      const t4h = new Date(t0.getTime() + 4 * 60 * 60_000);
      const thirdSpawn = createSpawnSuccess();
      const third = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        reexec: false,
        env: baseEnv(),
        now: () => t4h,
        stderr: () => {},
        detectLocationImpl: vi
          .fn()
          .mockReturnValueOnce(pnpmLocation("0.7.0"))
          .mockReturnValueOnce(pnpmLocation("0.7.2")),
        fetchImpl: createFetchMock("0.7.2") as unknown as typeof fetch,
        spawnImpl: thirdSpawn as unknown as SpawnLike,
        readVersionImpl: () => "0.7.2",
      });

      expect(third).toEqual({
        kind: "updated",
        from: "0.7.0",
        to: "0.7.2",
        reexeced: false,
      });
      expect(thirdSpawn).toHaveBeenCalledTimes(1);

      // Verify backoff expiry after 24h also retries same version
      const stateDir24h = path.join(tmpDir, "state-24h");
      const env24h = baseEnv({ BUZZ_TRACE_STATE_DIR: stateDir24h });
      writeUpdateState(resolveStatePaths(env24h, homeDir).statePath, {
        version: 1,
        checkedAt: t0.toISOString(),
        latest: "0.7.1",
        lastInstall: {
          version: "0.7.1",
          at: t0.toISOString(),
          ok: false,
          reason: "transient error",
        },
      });
      const retrySpawn = createSpawnSuccess();
      const after24h = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        reexec: false,
        env: env24h,
        now: () => new Date(t0.getTime() + INSTALL_RETRY_BACKOFF_MS + 1_000),
        stderr: () => {},
        detectLocationImpl: vi
          .fn()
          .mockReturnValueOnce(pnpmLocation("0.7.0"))
          .mockReturnValueOnce(pnpmLocation("0.7.1")),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
        spawnImpl: retrySpawn as unknown as SpawnLike,
        readVersionImpl: () => "0.7.1",
      });
      expect(after24h.kind).toBe("updated");
      expect(retrySpawn).toHaveBeenCalledTimes(1);
    });

    it("24h notify dedup prints once per 24h for 0.7.1 and immediately re-notifies for 0.7.2", async () => {
      const t0 = new Date("2026-06-01T12:00:00.000Z");
      const notifyEnv = baseEnv({
        BUZZ_TRACE_AUTO_UPDATE: "notify",
        BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "0",
      });

      const run1Stderr: string[] = [];
      const r1 = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: notifyEnv,
        now: () => t0,
        stderr: (line) => run1Stderr.push(line),
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
      });
      expect(r1.kind).toBe("notified");
      expect(run1Stderr).toHaveLength(1);
      expect(run1Stderr[0]).toContain("0.7.1");

      // Within 24h for same 0.7.1 -> suppressed
      const run2Stderr: string[] = [];
      const r2 = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: notifyEnv,
        now: () => new Date(t0.getTime() + 60 * 60_000),
        stderr: (line) => run2Stderr.push(line),
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
      });
      expect(r2.kind).toBe("notified");
      expect(run2Stderr).toEqual([]);

      // New version 0.7.2 -> immediately re-notifies
      const run3Stderr: string[] = [];
      const t3 = new Date(t0.getTime() + 2 * 60 * 60_000);
      const r3 = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: notifyEnv,
        now: () => t3,
        stderr: (line) => run3Stderr.push(line),
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: createFetchMock("0.7.2") as unknown as typeof fetch,
      });
      expect(r3.kind).toBe("notified");
      expect(run3Stderr).toHaveLength(1);
      expect(run3Stderr[0]).toContain("0.7.2");

      // After 24h for 0.7.2 -> notifies again
      const run4Stderr: string[] = [];
      const r4 = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: notifyEnv,
        now: () => new Date(t3.getTime() + NOTIFY_INTERVAL_MS + 1_000),
        stderr: (line) => run4Stderr.push(line),
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: createFetchMock("0.7.2") as unknown as typeof fetch,
      });
      expect(r4.kind).toBe("notified");
      expect(run4Stderr).toHaveLength(1);
    });

    it("lock contention returns skipped with exact reason without invoking installer", async () => {
      const now = new Date("2026-06-01T12:00:00.000Z");
      const { lockPath } = resolveStatePaths(baseEnv(), homeDir);
      const held = acquireUpdateLock(lockPath, { now });
      expect(held.status).toBe("acquired");

      try {
        const spawnImpl = createSpawnSuccess();
        const outcome = await runSelfUpdate({
          packageName: "buzz-trace",
          currentVersion: "0.7.0",
          binName: "buzz-trace",
          homeDir,
          env: baseEnv(),
          now: () => now,
          stderr: () => {},
          detectLocationImpl: () => pnpmLocation("0.7.0"),
          fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
          spawnImpl: spawnImpl as unknown as SpawnLike,
        });

        expect(outcome).toEqual({
          kind: "skipped",
          reason: "another process is installing the update",
        });
        expect(spawnImpl).not.toHaveBeenCalled();
        expect(fs.existsSync(lockPath)).toBe(true);
      } finally {
        if (held.status === "acquired") {
          held.release();
        }
      }
    });

    it("post-install version mismatch records lastInstall.ok = false, does not re-exec, and returns failed", async () => {
      const now = new Date("2026-06-01T12:00:00.000Z");
      const reexecImpl = vi.fn(async (): Promise<ReexecOutcome> => ({ ok: true, exitCode: 0 }));

      const outcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        binPath: pnpmLocation("0.7.0").binPath,
        env: baseEnv(),
        now: () => now,
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
        spawnImpl: createSpawnSuccess() as unknown as SpawnLike,
        readVersionImpl: () => "0.7.0", // disk still shows 0.7.0!
        reexecImpl,
      });

      expect(outcome.kind).toBe("failed");
      if (outcome.kind === "failed") {
        expect(outcome.latest).toBe("0.7.1");
        expect(outcome.reason).toContain("0.7.1");
        expect(outcome.reason).toContain("0.7.0");
      }
      expect(reexecImpl).not.toHaveBeenCalled();

      const saved = readUpdateState(resolveStatePaths(baseEnv(), homeDir).statePath);
      expect(saved.lastInstall).toMatchObject({
        version: "0.7.1",
        ok: false,
      });
    });

    it("clock backwards self-healing treats future checkedAt and lastFailureAt timestamps as expired", async () => {
      const now = new Date("2026-06-01T12:00:00.000Z");
      const futureIso = "2026-06-01T15:00:00.000Z";
      const statePath = writeState({
        version: 1,
        checkedAt: futureIso,
        latest: "0.7.0",
        lastFailureAt: futureIso,
        lastFailureReason: "old future failure",
      });

      const fetchImpl = createFetchMock("0.7.0");
      const outcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: baseEnv(),
        now: () => now,
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });

      expect(outcome).toEqual({ kind: "current", latest: "0.7.0" });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const saved = readUpdateState(statePath);
      expect(saved.checkedAt).toBe(now.toISOString());
      expect(saved.lastFailureAt).toBeUndefined();
    });

    it("lost-update protection preserves external state mutations written during install", async () => {
      const now = new Date("2026-06-01T12:00:00.000Z");
      const statePath = resolveStatePaths(baseEnv(), homeDir).statePath;

      const spawnImpl = createSpawnSuccess({
        onSpawn: () => {
          // Simulate another process mutating state while install is in flight
          const current = readUpdateState(statePath);
          writeUpdateState(statePath, {
            ...current,
            notifiedVersion: "0.7.1",
            notifiedAt: "2026-06-01T12:00:01.000Z",
          });
        },
      });

      const outcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        reexec: false,
        env: baseEnv(),
        now: () => now,
        stderr: () => {},
        detectLocationImpl: vi
          .fn()
          .mockReturnValueOnce(pnpmLocation("0.7.0"))
          .mockReturnValueOnce(pnpmLocation("0.7.1")),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
        spawnImpl: spawnImpl as unknown as SpawnLike,
        readVersionImpl: () => "0.7.1",
      });

      expect(outcome).toEqual({
        kind: "updated",
        from: "0.7.0",
        to: "0.7.1",
        reexeced: false,
      });

      const finalState = readUpdateState(statePath);
      expect(finalState.notifiedVersion).toBe("0.7.1");
      expect(finalState.notifiedAt).toBe("2026-06-01T12:00:01.000Z");
      expect(finalState.lastInstall).toEqual({
        version: "0.7.1",
        at: now.toISOString(),
        ok: true,
      });
    });

    it("sanitizes ANSI, bidi, and newlines from external error messages written to stderr", async () => {
      const stderrLines: string[] = [];
      const outcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        env: baseEnv(),
        stderr: (line) => stderrLines.push(line),
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
        spawnImpl: createSpawnSuccess({
          exitCode: 1,
          stderrText: "\x1b[31mBOOM\x1b[0m\u202espoof\nsecond line\n",
        }) as unknown as SpawnLike,
      });

      expect(outcome.kind).toBe("failed");
      for (const line of stderrLines) {
        expect(line).not.toContain("\n");
        expect(line).not.toContain("\x1b");
        expect(line).not.toContain("\u202e");
      }
    });

    it("uses injected env.HOME for .npmrc and state dir when homeDir is omitted without touching host os.homedir()", async () => {
      const injectedHome = path.join(tmpDir, "isolated-env-home");
      fs.mkdirSync(injectedHome, { recursive: true });
      fs.writeFileSync(
        path.join(injectedHome, ".npmrc"),
        "registry=https://injected-run-home.example.com/\n",
        "utf8",
      );

      const hostCacheDir = path.join(os.homedir(), ".cache", "buzz-trace");
      const hostCacheExistedBefore = fs.existsSync(hostCacheDir);
      const fetchedUrls: string[] = [];
      const fetchImpl = vi.fn(async (url: string) => {
        fetchedUrls.push(url);
        return jsonResponse({ latest: "0.7.0" }, 200);
      });

      const outcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        platform: process.platform,
        env: {
          HOME: injectedHome,
          BUZZ_TRACE_AUTO_UPDATE: "on",
        },
        now: () => new Date("2026-06-01T12:00:00.000Z"),
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });

      expect(outcome).toEqual({ kind: "current", latest: "0.7.0" });
      expect(fetchedUrls).toEqual([
        "https://injected-run-home.example.com/-/package/buzz-trace/dist-tags",
      ]);

      const expectedStatePath = path.join(
        injectedHome,
        ".cache",
        "buzz-trace",
        "update-state.json",
      );
      expect(fs.existsSync(expectedStatePath)).toBe(true);
      expect(readUpdateState(expectedStatePath).latest).toBe("0.7.0");
      if (!hostCacheExistedBefore) {
        expect(fs.existsSync(hostCacheDir)).toBe(false);
      }
    });

    it("returns failed on unexpected throws in manual mode while failing open to skipped in automatic mode", async () => {
      const manualAfterFetch = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        manual: true,
        reexec: false,
        env: baseEnv(),
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        fetchImpl: createFetchMock("0.7.1") as unknown as typeof fetch,
        spawnImpl: createSpawnSuccess() as unknown as SpawnLike,
        readVersionImpl: () => {
          throw new Error("unexpected fs read crash");
        },
      });
      expect(manualAfterFetch.kind).toBe("failed");
      if (manualAfterFetch.kind === "failed") {
        expect(manualAfterFetch.latest).toBe("0.7.1");
        expect(manualAfterFetch.reason).toContain("unexpected self-update error: unexpected fs read crash");
      }

      const autoThrow = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        manual: false,
        env: baseEnv(),
        stderr: () => {},
        detectLocationImpl: () => {
          throw new Error("unexpected detect crash");
        },
      });
      expect(autoThrow.kind).toBe("skipped");
      if (autoThrow.kind === "skipped") {
        expect(autoThrow.reason).toContain("unexpected self-update error: unexpected detect crash");
      }
    });
  });

  describe("runSelfUpdateCommand", () => {
    function baseCommandOptions(
      overrides: Partial<RunSelfUpdateOptions> = {},
    ): RunSelfUpdateOptions {
      return {
        packageName: "buzz-trace",
        currentVersion: "0.7.0",
        binName: "buzz-trace",
        homeDir,
        binPath: pnpmLocation("0.7.0").binPath,
        env: baseEnv({ CI: "1", VITEST: "1", BUZZ_TRACE_AUTO_UPDATE: "off" }),
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.7.0"),
        ...overrides,
      };
    }

    it("--check makes exactly 1 fetch call, never installs, and outputs key=value lines for current & update-available", async () => {
      const spawnImpl = createSpawnSuccess();
      const fetchCurrent = createFetchMock("0.7.0");

      const currentRes = await runSelfUpdateCommand({
        ...baseCommandOptions({
          fetchImpl: fetchCurrent as unknown as typeof fetch,
          spawnImpl: spawnImpl as unknown as SpawnLike,
        }),
        checkOnly: true,
      });

      expect(currentRes.exitCode).toBe(0);
      expect(fetchCurrent).toHaveBeenCalledTimes(1);
      expect(spawnImpl).not.toHaveBeenCalled();
      expect(currentRes.report.result).toBe("current");
      expect(currentRes.report.update_available).toBe(false);
      expect(currentRes.output).toContain("package=buzz-trace");
      expect(currentRes.output).toContain("installed=0.7.0");
      expect(currentRes.output).toContain("latest=0.7.0");
      expect(currentRes.output).toContain("result=current");

      const fetchAvail = createFetchMock("0.7.1");
      const availRes = await runSelfUpdateCommand({
        ...baseCommandOptions({
          fetchImpl: fetchAvail as unknown as typeof fetch,
          spawnImpl: spawnImpl as unknown as SpawnLike,
        }),
        checkOnly: true,
        json: true,
      });

      expect(availRes.exitCode).toBe(0);
      expect(fetchAvail).toHaveBeenCalledTimes(1);
      expect(spawnImpl).not.toHaveBeenCalled();
      const parsed = JSON.parse(availRes.output) as Record<string, unknown>;
      expect(parsed.package).toBe("buzz-trace");
      expect(parsed.installed).toBe("0.7.0");
      expect(parsed.latest).toBe("0.7.1");
      expect(parsed.update_available).toBe(true);
      expect(parsed.result).toBe("update-available");
      expect(typeof parsed.manual_command).toBe("string");
    });

    it("--check with flat: true emits valid single-line JSON", async () => {
      const res = await runSelfUpdateCommand({
        ...baseCommandOptions({
          fetchImpl: createFetchMock("0.7.0") as unknown as typeof fetch,
        }),
        checkOnly: true,
        flat: true,
      });

      expect(res.exitCode).toBe(0);
      expect(res.output).not.toContain("\n");
      expect(JSON.parse(res.output)).toMatchObject({
        package: "buzz-trace",
        installed: "0.7.0",
        latest: "0.7.0",
        result: "current",
      });
    });

    it("--check exits 1 and reports unknown when registry is unreachable", async () => {
      const fetchErr = createFetchMock(new Error("connect ECONNREFUSED\n\x1b[31mraw\x1b[0m"));
      const res = await runSelfUpdateCommand({
        ...baseCommandOptions({
          fetchImpl: fetchErr as unknown as typeof fetch,
        }),
        checkOnly: true,
      });

      expect(res.exitCode).toBe(1);
      expect(fetchErr).toHaveBeenCalledTimes(1);
      expect(res.report.result).toBe("unknown");
      expect(res.report.latest).toBeNull();
      expect(res.output).toContain("result=unknown");
      expect(res.output).not.toContain("\x1b");
    });

    it("non-check makes exactly 1 fetch call (no double fetch!), installs when newer & writable, outputs result=updated and exits 0", async () => {
      const fetchImpl = createFetchMock("0.7.1");
      const spawnImpl = createSpawnSuccess();
      const stderrLines: string[] = [];

      const res = await runSelfUpdateCommand({
        ...baseCommandOptions({
          fetchImpl: fetchImpl as unknown as typeof fetch,
          spawnImpl: spawnImpl as unknown as SpawnLike,
          stderr: (line) => stderrLines.push(line),
          detectLocationImpl: vi
            .fn()
            .mockReturnValueOnce(pnpmLocation("0.7.0"))
            .mockReturnValueOnce(pnpmLocation("0.7.1")),
          readVersionImpl: () => "0.7.1",
        }),
      });

      expect(res.exitCode).toBe(0);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(spawnImpl).toHaveBeenCalledTimes(1);
      expect(res.report.result).toBe("updated");
      expect(res.report.updated_to).toBe("0.7.1");
      expect(res.output).toContain("result=updated");
      expect(res.output).toContain("updated_to=0.7.1");
    });

    it("non-check with json: true allows major upgrade with 1 fetch call and zero stderr", async () => {
      const fetchImpl = createFetchMock("1.0.0");
      const spawnImpl = createSpawnSuccess();
      const stderrLines: string[] = [];

      const res = await runSelfUpdateCommand({
        ...baseCommandOptions({
          fetchImpl: fetchImpl as unknown as typeof fetch,
          spawnImpl: spawnImpl as unknown as SpawnLike,
          stderr: (line) => stderrLines.push(line),
          detectLocationImpl: vi
            .fn()
            .mockReturnValueOnce(pnpmLocation("0.7.0"))
            .mockReturnValueOnce(pnpmLocation("1.0.0")),
          readVersionImpl: () => "1.0.0",
        }),
        json: true,
      });

      expect(res.exitCode).toBe(0);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(spawnImpl).toHaveBeenCalledTimes(1);
      expect(stderrLines).toEqual([]);
      const parsed = JSON.parse(res.output) as Record<string, unknown>;
      expect(parsed.result).toBe("updated");
      expect(parsed.updated_to).toBe("1.0.0");
    });

    it("non-check exits 0 for current, notified (non-writable), and skipped (local)", async () => {
      // current
      const fetchCurrent = createFetchMock("0.7.0");
      const currentRes = await runSelfUpdateCommand({
        ...baseCommandOptions({ fetchImpl: fetchCurrent as unknown as typeof fetch }),
      });
      expect(currentRes.exitCode).toBe(0);
      expect(fetchCurrent).toHaveBeenCalledTimes(1);
      expect(currentRes.report.result).toBe("current");

      // notified (non-writable)
      const fetchNotify = createFetchMock("0.7.1");
      const notifyRes = await runSelfUpdateCommand({
        ...baseCommandOptions({
          fetchImpl: fetchNotify as unknown as typeof fetch,
          detectLocationImpl: () => pnpmLocation("0.7.0", false),
        }),
      });
      expect(notifyRes.exitCode).toBe(0);
      expect(fetchNotify).toHaveBeenCalledTimes(1);
      expect(notifyRes.report.result).toBe("notified");
      expect(notifyRes.report.manual_command).toBe("pnpm add -g buzz-trace@0.7.1");

      // skipped (local)
      const fetchLocal = createFetchMock("0.7.1");
      const localRes = await runSelfUpdateCommand({
        ...baseCommandOptions({
          fetchImpl: fetchLocal as unknown as typeof fetch,
          detectLocationImpl: () => ({
            kind: "local",
            binPath: "/repo/bin/buzz-trace.js",
            packageDir: "/repo",
            writable: true,
          }),
        }),
      });
      expect(localRes.exitCode).toBe(0);
      expect(fetchLocal).toHaveBeenCalledTimes(1);
      expect(localRes.report.result).toBe("skipped");
    });

    it("non-check exits 1 on install failure or unreachable registry with exactly 1 fetch call", async () => {
      // Install failure
      const fetchForFail = createFetchMock("0.7.1");
      const failRes = await runSelfUpdateCommand({
        ...baseCommandOptions({
          fetchImpl: fetchForFail as unknown as typeof fetch,
          spawnImpl: createSpawnSuccess({
            exitCode: 1,
            stderrText: "ERR_PNPM_EACCES",
          }) as unknown as SpawnLike,
        }),
      });
      expect(failRes.exitCode).toBe(1);
      expect(fetchForFail).toHaveBeenCalledTimes(1);
      expect(failRes.report.result).toBe("failed");
      expect(failRes.output).toContain("result=failed");

      // Unreachable registry
      const fetchOffline = createFetchMock({ status: 503 });
      const offlineRes = await runSelfUpdateCommand({
        ...baseCommandOptions({
          fetchImpl: fetchOffline as unknown as typeof fetch,
        }),
      });
      expect(offlineRes.exitCode).toBe(1);
      expect(fetchOffline).toHaveBeenCalledTimes(1);
      expect(offlineRes.report.result).toBe("failed");
      expect(offlineRes.output).toContain("result=failed");
    });

    it("non-check returns result=failed and exitCode=1 when an unexpected throw occurs during manual self-update", async () => {
      const fetchImpl = createFetchMock("0.7.1");
      const res = await runSelfUpdateCommand({
        ...baseCommandOptions({
          fetchImpl: fetchImpl as unknown as typeof fetch,
          spawnImpl: createSpawnSuccess() as unknown as SpawnLike,
          readVersionImpl: () => {
            throw new Error("unexpected post-install crash");
          },
        }),
      });

      expect(res.exitCode).toBe(1);
      expect(res.report.result).toBe("failed");
      expect(res.report.reason).toContain(
        "unexpected self-update error: unexpected post-install crash",
      );
      expect(res.output).toContain("result=failed");
    });

    it("invokes syncSkillsImpl with verifyDir on verified auto & manual updates, fails open on throw, and honors BUZZ_TRACE_AUTO_SKILL_SYNC=off", async () => {
      const okReport = (packageDir?: string): SkillSyncReport => ({
        ok: true,
        sourceDir: path.join(packageDir ?? "", "skills", "buzz-trace"),
        runtime: "linux",
        detectedCount: 1,
        results: [],
        summary: {
          installed: 1,
          updated: 0,
          upToDate: 0,
          preservedLinks: 0,
          skipped: 0,
          failed: 0,
        },
      });

      // 1. Verified auto-update calls syncSkillsImpl with post-install verifyDir and stamps skillSyncedVersion
      const autoSyncSpy = vi.fn((opts) => okReport(opts.packageDir));
      const statePath = writeState({
        version: 1,
        skillSyncedVersion: "0.8.0",
      });
      const autoOutcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.8.0",
        binName: "buzz-trace",
        homeDir,
        reexec: false,
        env: baseEnv(),
        stderr: () => {},
        detectLocationImpl: vi
          .fn()
          .mockReturnValueOnce(pnpmLocation("0.8.0"))
          .mockReturnValueOnce(pnpmLocation("0.8.1")),
        fetchImpl: createFetchMock("0.8.1") as unknown as typeof fetch,
        spawnImpl: createSpawnSuccess() as unknown as SpawnLike,
        readVersionImpl: () => "0.8.1",
        syncSkillsImpl: autoSyncSpy,
      });

      expect(autoOutcome).toEqual({
        kind: "updated",
        from: "0.8.0",
        to: "0.8.1",
        reexeced: false,
      });
      expect(autoSyncSpy).toHaveBeenCalledTimes(1);
      expect(autoSyncSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          packageDir: pnpmLocation("0.8.1").packageDir,
          homeDir,
        }),
      );
      expect(readUpdateState(statePath).skillSyncedVersion).toBe("0.8.1");

      // 2. Verified manual self-update calls syncSkillsImpl with verifyDir and stamps skillSyncedVersion
      const manualSyncSpy = vi.fn((opts) => okReport(opts.packageDir));
      const manualStateDir = path.join(tmpDir, "state-manual-sync");
      const manualRes = await runSelfUpdateCommand({
        ...baseCommandOptions({
          currentVersion: "0.8.0",
          env: baseEnv({ BUZZ_TRACE_STATE_DIR: manualStateDir }),
          fetchImpl: createFetchMock("0.8.2") as unknown as typeof fetch,
          spawnImpl: createSpawnSuccess() as unknown as SpawnLike,
          detectLocationImpl: vi
            .fn()
            .mockReturnValueOnce(pnpmLocation("0.8.0"))
            .mockReturnValueOnce(pnpmLocation("0.8.2")),
          readVersionImpl: () => "0.8.2",
          syncSkillsImpl: manualSyncSpy,
        }),
        json: true,
      });

      expect(manualRes.exitCode).toBe(0);
      expect(manualRes.report.result).toBe("updated");
      expect(manualSyncSpy).toHaveBeenCalledTimes(1);
      expect(manualSyncSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          packageDir: pnpmLocation("0.8.2").packageDir,
          homeDir,
        }),
      );
      expect(
        readUpdateState(resolveStatePaths(baseEnv({ BUZZ_TRACE_STATE_DIR: manualStateDir }), homeDir).statePath)
          .skillSyncedVersion,
      ).toBe("0.8.2");

      // 3. Fails open when syncSkillsImpl throws (update still succeeds, zero stderr when quiet, no stamp)
      const throwStateDir = path.join(tmpDir, "state-throw-sync");
      const stderrThrow: string[] = [];
      const throwOutcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.8.0",
        binName: "buzz-trace",
        homeDir,
        reexec: false,
        quiet: true,
        env: baseEnv({ BUZZ_TRACE_STATE_DIR: throwStateDir }),
        stderr: (line) => stderrThrow.push(line),
        detectLocationImpl: vi
          .fn()
          .mockReturnValueOnce(pnpmLocation("0.8.0"))
          .mockReturnValueOnce(pnpmLocation("0.8.1")),
        fetchImpl: createFetchMock("0.8.1") as unknown as typeof fetch,
        spawnImpl: createSpawnSuccess() as unknown as SpawnLike,
        readVersionImpl: () => "0.8.1",
        syncSkillsImpl: () => {
          throw new Error("simulated skill sync crash");
        },
      });

      expect(throwOutcome).toEqual({
        kind: "updated",
        from: "0.8.0",
        to: "0.8.1",
        reexeced: false,
      });
      expect(stderrThrow).toEqual([]);
      expect(
        readUpdateState(resolveStatePaths(baseEnv({ BUZZ_TRACE_STATE_DIR: throwStateDir }), homeDir).statePath)
          .skillSyncedVersion,
      ).toBeUndefined();

      // 4. Skips syncSkillsImpl completely when BUZZ_TRACE_AUTO_SKILL_SYNC=off
      const offSyncSpy = vi.fn((opts) => okReport(opts.packageDir));
      const offStateDir = path.join(tmpDir, "state-off-sync");
      const offOutcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.8.0",
        binName: "buzz-trace",
        homeDir,
        reexec: false,
        env: baseEnv({
          BUZZ_TRACE_STATE_DIR: offStateDir,
          BUZZ_TRACE_AUTO_SKILL_SYNC: "off",
        }),
        stderr: () => {},
        detectLocationImpl: vi
          .fn()
          .mockReturnValueOnce(pnpmLocation("0.8.0"))
          .mockReturnValueOnce(pnpmLocation("0.8.1")),
        fetchImpl: createFetchMock("0.8.1") as unknown as typeof fetch,
        spawnImpl: createSpawnSuccess() as unknown as SpawnLike,
        readVersionImpl: () => "0.8.1",
        syncSkillsImpl: offSyncSpy,
      });

      expect(offOutcome.kind).toBe("updated");
      expect(offSyncSpy).not.toHaveBeenCalled();

      // 5. Opportunistic first-run sync runs when skillSyncedVersion !== currentVersion even if no newer release exists
      const firstRunSpy = vi.fn((opts) => okReport(opts.packageDir));
      const firstRunStateDir = path.join(tmpDir, "state-first-run-sync");
      const firstRunOutcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.8.0",
        binName: "buzz-trace",
        homeDir,
        reexec: false,
        env: baseEnv({ BUZZ_TRACE_STATE_DIR: firstRunStateDir }),
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.8.0"),
        fetchImpl: createFetchMock("0.8.0") as unknown as typeof fetch,
        syncSkillsImpl: firstRunSpy,
      });

      expect(firstRunOutcome).toEqual({ kind: "current", latest: "0.8.0" });
      expect(firstRunSpy).toHaveBeenCalledTimes(1);
      expect(firstRunSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          packageDir: pnpmLocation("0.8.0").packageDir,
          homeDir,
        }),
      );
      expect(
        readUpdateState(
          resolveStatePaths(baseEnv({ BUZZ_TRACE_STATE_DIR: firstRunStateDir }), homeDir).statePath,
        ).skillSyncedVersion,
      ).toBe("0.8.0");

      // 6. Opportunistic first-run sync MUST NOT run for command="install-skill" (prevents mutating disk on --dry-run / --target / fresh install-skill)
      const installSkillSpy = vi.fn((opts) => okReport(opts.packageDir));
      const installSkillStateDir = path.join(tmpDir, "state-install-skill-skip");
      const installSkillOutcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.8.0",
        binName: "buzz-trace",
        command: "install-skill",
        homeDir,
        reexec: false,
        env: baseEnv({ BUZZ_TRACE_STATE_DIR: installSkillStateDir }),
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.8.0"),
        fetchImpl: createFetchMock("0.8.0") as unknown as typeof fetch,
        syncSkillsImpl: installSkillSpy,
      });

      expect(installSkillOutcome).toEqual({ kind: "current", latest: "0.8.0" });
      expect(installSkillSpy).not.toHaveBeenCalled();
      expect(
        readUpdateState(
          resolveStatePaths(baseEnv({ BUZZ_TRACE_STATE_DIR: installSkillStateDir }), homeDir)
            .statePath,
        ).skillSyncedVersion,
      ).toBeUndefined();

      // 7. Windows Git Bash home resolution delegates to tryResolveUserHomeDir (HOMEDRIVE+HOMEPATH beats POSIX HOME=/c/...)
      const winGitBashSpy = vi.fn((opts) => okReport(opts.packageDir));
      const winGitBashStateDir = path.join(tmpDir, "state-win-gitbash-home");
      const winOutcome = await runSelfUpdate({
        packageName: "buzz-trace",
        currentVersion: "0.8.0",
        binName: "buzz-trace",
        platform: "win32",
        reexec: false,
        env: baseEnv({
          BUZZ_TRACE_STATE_DIR: winGitBashStateDir,
          USERPROFILE: "",
          HOMEDRIVE: "C:",
          HOMEPATH: "\\Users\\alice",
          HOME: "/c/Users/alice",
        }),
        stderr: () => {},
        detectLocationImpl: () => pnpmLocation("0.8.0"),
        fetchImpl: createFetchMock("0.8.0") as unknown as typeof fetch,
        syncSkillsImpl: winGitBashSpy,
      });

      expect(winOutcome).toEqual({ kind: "current", latest: "0.8.0" });
      expect(winGitBashSpy).toHaveBeenCalledTimes(1);
      expect(winGitBashSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          homeDir: "C:\\Users\\alice",
        }),
      );

      // 8. runSelfUpdateCommand does NOT fall back to os.tmpdir() for skill sync when no valid user home resolves
      const noHomeSyncSpy = vi.fn((opts) => okReport(opts.packageDir));
      const noHomeStateDir = path.join(tmpDir, "state-no-home-command");
      const oppositePlatform: NodeJS.Platform = process.platform === "win32" ? "linux" : "win32";
      const noHomeRes = await runSelfUpdateCommand({
        ...baseCommandOptions({
          currentVersion: "0.8.0",
          homeDir: undefined,
          platform: oppositePlatform,
          env: {
            HOME: "/",
            BUZZ_TRACE_STATE_DIR: noHomeStateDir,
          },
          fetchImpl: createFetchMock("0.8.1") as unknown as typeof fetch,
          spawnImpl: createSpawnSuccess() as unknown as SpawnLike,
          detectLocationImpl: vi
            .fn()
            .mockReturnValueOnce(pnpmLocation("0.8.0"))
            .mockReturnValueOnce(pnpmLocation("0.8.1")),
          readVersionImpl: () => "0.8.1",
          syncSkillsImpl: noHomeSyncSpy,
        }),
        json: true,
      });

      expect(noHomeRes.exitCode).toBe(0);
      expect(noHomeRes.report.result).toBe("updated");
      expect(noHomeRes.report.updated_to).toBe("0.8.1");
      expect(noHomeSyncSpy).not.toHaveBeenCalled();
    });
  });
});
