import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeNpmRegistry } from "./helpers/fake-registry.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";

interface ExecResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface StubPayload {
  readonly version: string;
  readonly argv: readonly string[];
  readonly reexecEnv: string | null;
}

interface FakePrefixInstall {
  readonly prefix: string;
  readonly packageDir: string;
  readonly binPath: string;
  readonly readInstalledVersion: () => string;
}

interface CliTestContext {
  readonly prefixInstall: FakePrefixInstall;
  readonly homeDir: string;
  readonly stateDir: string;
  readonly npmCacheDir: string;
  readonly runCli: (
    args: readonly string[],
    envOverrides?: Readonly<Record<string, string | undefined>>,
    timeoutMs?: number,
  ) => Promise<ExecResult>;
}

const STRIPPED_INHERITED_ENV_KEYS = [
  "VITEST",
  "NODE_ENV",
  "CI",
  "NO_UPDATE_NOTIFIER",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "COPILOT_HOME",
  "OPENCODE_CONFIG_DIR",
  "GEMINI_CLI_HOME",
  "VIBE_HOME",
  "SUDO_USER",
  "PNPM_HOME",
  "BUN_INSTALL",
  "VOLTA_HOME",
  "BUZZ_TRACE_AUTO_SKILL_SYNC",
  "BUZZ_TRACE_SKILL_SYNC_DEBUG",
  "BUZZ_TRACE_SKILL_EXTRA_DIRS",
  "npm_config_global",
  "NPM_CONFIG_GLOBAL",
  "YARN_GLOBAL",
  "npm_config_dry_run",
  "NPM_CONFIG_DRY_RUN",
  "npm_config_registry",
  "NPM_CONFIG_REGISTRY",
  "npm_config_prefix",
  "NPM_CONFIG_PREFIX",
  "npm_config_userconfig",
  "NPM_CONFIG_USERCONFIG",
  "npm_config_globalconfig",
  "NPM_CONFIG_GLOBALCONFIG",
  "npm_config_offline",
  "NPM_CONFIG_OFFLINE",
  "npm_config_prefer_offline",
  "NPM_CONFIG_PREFER_OFFLINE",
  "npm_config_cache",
  "NPM_CONFIG_CACHE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

function resolveNpmCommand(): { readonly file: string; readonly leadingArgs: readonly string[] } {
  const binDir = path.dirname(process.execPath);
  if (IS_WIN) {
    const npmCliJs = path.join(binDir, "node_modules", "npm", "bin", "npm-cli.js");
    if (fs.existsSync(npmCliJs)) {
      return { file: process.execPath, leadingArgs: [npmCliJs] };
    }
    return { file: "npm.cmd", leadingArgs: [] };
  }

  const siblingNpm = path.join(binDir, "npm");
  if (fs.existsSync(siblingNpm)) {
    try {
      const target = fs.realpathSync(siblingNpm);
      return target.endsWith(".js")
        ? { file: process.execPath, leadingArgs: [target] }
        : { file: target, leadingArgs: [] };
    } catch {
      // Fall back to PATH lookup if sibling npm is a dangling symlink.
    }
  }
  return { file: "npm", leadingArgs: [] };
}

function execAsync(
  file: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  },
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let settled = false;

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Process may already have exited.
      }
    }, options.timeoutMs);
    timer.unref?.();

    const finish = (cb: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cb();
    };

    child.once("error", (err) => {
      finish(() => {
        reject(err);
      });
    });

    child.once("close", (exitCode, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      finish(() => {
        if (timedOut) {
          reject(
            new Error(
              `Command timed out after ${String(options.timeoutMs)}ms: ${file} ${args.join(" ")}\nstdout:\n${stdout}\nstderr:\n${stderr}`,
            ),
          );
          return;
        }
        resolve({ exitCode, signal, stdout, stderr });
      });
    });
  });
}

function buildCleanBaseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const strippedLower = new Set(STRIPPED_INHERITED_ENV_KEYS.map((k) => k.toLowerCase()));

  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase();
    if (strippedLower.has(lower) || lower.startsWith("buzz_trace_")) {
      delete env[key];
    }
  }
  return env;
}

async function compileCliToTempDir(outDir: string): Promise<void> {
  const tscBin = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
  const tsconfigPath = path.join(REPO_ROOT, "tsconfig.json");
  const res = await execAsync(
    process.execPath,
    [tscBin, "--project", tsconfigPath, "--outDir", outDir],
    {
      cwd: REPO_ROOT,
      env: buildCleanBaseEnv(),
      timeoutMs: 60_000,
    },
  );
  if (res.exitCode !== 0 || !fs.existsSync(path.join(outDir, "cli.js"))) {
    throw new Error(
      `Failed to compile CLI into ${outDir} (exit=${String(res.exitCode)})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
  }
}

async function packStubTarball(workDir: string, version: string): Promise<Buffer> {
  const stageDir = path.join(workDir, `stage-${version}`);
  const binDir = path.join(stageDir, "bin");
  const packDest = path.join(workDir, `packed-${version}`);
  const packHome = path.join(workDir, `pack-home-${version}`);
  const npmCacheDir = path.join(workDir, `pack-cache-${version}`);
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(packDest, { recursive: true });
  fs.mkdirSync(packHome, { recursive: true });
  fs.mkdirSync(npmCacheDir, { recursive: true });

  const pkgJson = {
    name: "buzz-trace",
    version,
    type: "module",
    bin: {
      "buzz-trace": "bin/buzz-trace.js",
    },
    files: ["bin"],
    dependencies: {},
  };
  fs.writeFileSync(path.join(stageDir, "package.json"), `${JSON.stringify(pkgJson, null, 2)}\n`, "utf8");

  const stubScript = [
    "#!/usr/bin/env node",
    "const argv = process.argv.slice(2);",
    "const payload = {",
    `  version: ${JSON.stringify(version)},`,
    "  argv,",
    "  reexecEnv: process.env.BUZZ_TRACE_SELF_UPDATE_REEXEC ?? null,",
    "};",
    "process.stdout.write(`${JSON.stringify(payload)}\\n`);",
    "if (argv.includes(\"--exit7\")) {",
    "  process.exit(7);",
    "}",
    "",
  ].join("\n");
  const binFile = path.join(binDir, "buzz-trace.js");
  fs.writeFileSync(binFile, stubScript, { encoding: "utf8", mode: 0o755 });
  if (!IS_WIN) {
    fs.chmodSync(binFile, 0o755);
  }

  const npmCmd = resolveNpmCommand();
  const env = buildCleanBaseEnv();
  env.HOME = packHome;
  env.USERPROFILE = packHome;
  env.npm_config_cache = npmCacheDir;
  env.NO_UPDATE_NOTIFIER = "1";
  env.npm_config_update_notifier = "false";

  const res = await execAsync(
    npmCmd.file,
    [...npmCmd.leadingArgs, "pack", "--pack-destination", packDest, "--loglevel=error"],
    {
      cwd: stageDir,
      env,
      timeoutMs: 30_000,
    },
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `npm pack failed for stub ${version} (exit=${String(res.exitCode)})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
  }

  const tgzPath = path.join(packDest, `buzz-trace-${version}.tgz`);
  if (!fs.existsSync(tgzPath)) {
    throw new Error(`Expected packed tarball at ${tgzPath}, stdout=${res.stdout}`);
  }
  return fs.readFileSync(tgzPath);
}

describe("self-update real local-registry E2E suite", () => {
  let tmpRoot = "";
  let compiledDistDir = "";
  let registry: FakeNpmRegistry | undefined;
  let caseCounter = 0;

  function getRegistry(): FakeNpmRegistry {
    if (registry === undefined) {
      throw new Error("FakeNpmRegistry was not initialized in beforeAll");
    }
    return registry;
  }

  function installFakeGlobalPrefix(version: string): FakePrefixInstall {
    caseCounter += 1;
    const prefix = path.join(tmpRoot, `prefix-${String(caseCounter)}`);
    const packageDir = IS_WIN
      ? path.join(prefix, "node_modules", "buzz-trace")
      : path.join(prefix, "lib", "node_modules", "buzz-trace");
    const pkgBinDir = path.join(packageDir, "bin");
    const pkgNodeModulesDir = path.join(packageDir, "node_modules");

    fs.mkdirSync(pkgBinDir, { recursive: true });
    fs.mkdirSync(pkgNodeModulesDir, { recursive: true });

    const pkgJson = {
      name: "buzz-trace",
      version,
      type: "module",
      main: "dist/index.js",
      bin: {
        "buzz-trace": "bin/buzz-trace.js",
      },
      dependencies: {
        "gpt-tokenizer": "^4.1.0",
      },
    };
    fs.writeFileSync(
      path.join(packageDir, "package.json"),
      `${JSON.stringify(pkgJson, null, 2)}\n`,
      "utf8",
    );

    const destBinScript = path.join(pkgBinDir, "buzz-trace.js");
    fs.copyFileSync(path.join(REPO_ROOT, "bin", "buzz-trace.js"), destBinScript);
    if (!IS_WIN) {
      fs.chmodSync(destBinScript, 0o755);
    }

    fs.cpSync(compiledDistDir, path.join(packageDir, "dist"), { recursive: true });
    fs.cpSync(path.join(REPO_ROOT, "skills"), path.join(packageDir, "skills"), { recursive: true });

    const repoTokenizerDir = path.join(REPO_ROOT, "node_modules", "gpt-tokenizer");
    fs.symlinkSync(
      repoTokenizerDir,
      path.join(pkgNodeModulesDir, "gpt-tokenizer"),
      IS_WIN ? "junction" : "dir",
    );

    let binPath: string;
    if (IS_WIN) {
      fs.writeFileSync(path.join(prefix, "buzz-trace.cmd"), "@echo off\r\n", "utf8");
      binPath = destBinScript;
    } else {
      const prefixBinDir = path.join(prefix, "bin");
      fs.mkdirSync(prefixBinDir, { recursive: true });
      binPath = path.join(prefixBinDir, "buzz-trace");
      fs.symlinkSync("../lib/node_modules/buzz-trace/bin/buzz-trace.js", binPath);
    }

    return {
      prefix,
      packageDir,
      binPath,
      readInstalledVersion: (): string => {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(packageDir, "package.json"), "utf8"),
        ) as { version: string };
        return parsed.version;
      },
    };
  }

  function createTestContext(installedVersion = "0.7.0"): CliTestContext {
    const prefixInstall = installFakeGlobalPrefix(installedVersion);
    const caseDir = path.join(tmpRoot, `case-${String(caseCounter)}`);
    const homeDir = path.join(caseDir, "home");
    const stateDir = path.join(caseDir, "state");
    const npmCacheDir = path.join(caseDir, "npm-cache");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(npmCacheDir, { recursive: true });

    const runCli = (
      args: readonly string[],
      envOverrides: Readonly<Record<string, string | undefined>> = {},
      timeoutMs = 30_000,
    ): Promise<ExecResult> => {
      const env = buildCleanBaseEnv();
      env.HOME = homeDir;
      env.USERPROFILE = homeDir;
      env.BUZZ_TRACE_STATE_DIR = stateDir;
      env.BUZZ_TRACE_NPM_REGISTRY = getRegistry().url;
      env.BUZZ_TRACE_AUTO_UPDATE = "on";
      env.npm_config_cache = npmCacheDir;

      for (const [key, value] of Object.entries(envOverrides)) {
        if (value === undefined) {
          delete env[key];
        } else {
          env[key] = value;
        }
      }

      return execAsync(process.execPath, [prefixInstall.binPath, ...args], {
        cwd: homeDir,
        env,
        timeoutMs,
      });
    };

    return {
      prefixInstall,
      homeDir,
      stateDir,
      npmCacheDir,
      runCli,
    };
  }

  beforeAll(async () => {
    tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-self-update-e2e-")));
    compiledDistDir = path.join(tmpRoot, "dist");

    await compileCliToTempDir(compiledDistDir);

    const [tarball071, tarball100, tarball1000] = await Promise.all([
      packStubTarball(tmpRoot, "0.7.1"),
      packStubTarball(tmpRoot, "1.0.0"),
      packStubTarball(tmpRoot, "10.0.0"),
    ]);

    const activeRegistry = new FakeNpmRegistry({
      packageName: "buzz-trace",
      initialLatest: "0.7.1",
    });
    activeRegistry.registerVersion("0.7.1", tarball071);
    activeRegistry.registerVersion("1.0.0", tarball100);
    activeRegistry.registerVersion("10.0.0", tarball1000);
    registry = activeRegistry;
    await activeRegistry.start();
  }, 90_000);

  beforeEach(() => {
    getRegistry().reset("0.7.1");
  });

  afterAll(async () => {
    if (registry !== undefined) {
      await registry.close();
    }
    if (tmpRoot !== "") {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("1. performs full auto-update via real npm install -g and re-execs onto 0.7.1 preserving argv and exit code", async () => {
    const activeRegistry = getRegistry();
    activeRegistry.setLatest("0.7.1");
    const ctx = createTestContext("0.7.0");

    const args = ["install-skill", "--dry-run", "--", "--exit7"];
    const res = await ctx.runCli(args);

    expect(res.exitCode).toBe(7);
    expect(res.stderr).toContain("Updating buzz-trace 0.7.0 -> 0.7.1...");
    expect(res.stderr).toContain("Updated buzz-trace to 0.7.1.");

    const payload = JSON.parse(res.stdout.trim()) as StubPayload;
    expect(payload).toEqual({
      version: "0.7.1",
      argv: args,
      reexecEnv: "1",
    });

    expect(ctx.prefixInstall.readInstalledVersion()).toBe("0.7.1");
    expect(fs.existsSync(path.join(ctx.stateDir, "update.lock"))).toBe(false);

    const savedState = JSON.parse(
      fs.readFileSync(path.join(ctx.stateDir, "update-state.json"), "utf8"),
    ) as {
      latest?: string;
      lastInstall?: { version: string; ok: boolean };
    };
    expect(savedState.latest).toBe("0.7.1");
    expect(savedState.lastInstall?.version).toBe("0.7.1");
    expect(savedState.lastInstall?.ok).toBe(true);

    expect(activeRegistry.requests.some((r) => r.url === "/-/package/buzz-trace/dist-tags")).toBe(true);
    expect(activeRegistry.requests.some((r) => r.url === "/tarballs/0.7.1.tgz")).toBe(true);
  }, 45_000);

  it("2. updates and re-execs silently in quiet --json mode with empty stderr and pure JSON stdout", async () => {
    getRegistry().setLatest("0.7.1");
    const ctx = createTestContext("0.7.0");

    const args = ["install-skill", "--dry-run", "--json"];
    const res = await ctx.runCli(args);

    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");

    const payload = JSON.parse(res.stdout.trim()) as StubPayload;
    expect(payload).toEqual({
      version: "0.7.1",
      argv: args,
      reexecEnv: "1",
    });
    expect(ctx.prefixInstall.readInstalledVersion()).toBe("0.7.1");
  }, 45_000);

  it("3. skips immediately on fast-path flags/env with 0 registry requests and without creating state dir", async () => {
    const activeRegistry = getRegistry();
    activeRegistry.setLatest("0.7.1");

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string | undefined>>;
      readonly expectedStdout: string;
    }> = [
      {
        label: "--version",
        args: ["--version"],
        env: { BUZZ_TRACE_AUTO_UPDATE: "on" },
        expectedStdout: "buzz-trace 0.7.0",
      },
      {
        label: "--help",
        args: ["--help"],
        env: { BUZZ_TRACE_AUTO_UPDATE: "on" },
        expectedStdout: "USAGE:",
      },
      {
        label: "--no-update",
        args: ["install-skill", "--dry-run", "--no-update"],
        env: { BUZZ_TRACE_AUTO_UPDATE: "on" },
        expectedStdout: "[dry-run]",
      },
      {
        label: "BUZZ_TRACE_AUTO_UPDATE=off",
        args: ["install-skill", "--dry-run"],
        env: { BUZZ_TRACE_AUTO_UPDATE: "off" },
        expectedStdout: "[dry-run]",
      },
      {
        label: "CI=1",
        args: ["install-skill", "--dry-run"],
        env: { BUZZ_TRACE_AUTO_UPDATE: undefined, CI: "1" },
        expectedStdout: "[dry-run]",
      },
    ];

    for (const c of cases) {
      activeRegistry.clearRequests();
      const ctx = createTestContext("0.7.0");

      const res = await ctx.runCli(c.args, c.env);

      expect(res.exitCode, `${c.label} exitCode`).toBe(0);
      expect(res.stderr, `${c.label} stderr`).toBe("");
      expect(res.stdout, `${c.label} stdout`).toContain(c.expectedStdout);
      expect(activeRegistry.requests, `${c.label} registry requests`).toHaveLength(0);
      expect(fs.existsSync(ctx.stateDir), `${c.label} stateDir exists`).toBe(false);
      expect(ctx.prefixInstall.readInstalledVersion(), `${c.label} installed version`).toBe("0.7.0");
    }
  }, 20_000);

  it("4. uses cached up-to-date result within TTL and makes 0 registry requests on the second run", async () => {
    const activeRegistry = getRegistry();
    activeRegistry.setLatest("0.7.0");
    const ctx = createTestContext("0.7.0");

    const first = await ctx.runCli(["install-skill", "--dry-run"]);
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.stdout).toContain("[dry-run]");
    expect(activeRegistry.requests).toEqual([{ method: "GET", url: "/-/package/buzz-trace/dist-tags" }]);

    activeRegistry.clearRequests();

    const second = await ctx.runCli(["install-skill", "--dry-run"]);
    expect(second.exitCode).toBe(0);
    expect(second.stderr).toBe("");
    expect(second.stdout).toContain("[dry-run]");
    expect(activeRegistry.requests).toHaveLength(0);
    expect(ctx.prefixInstall.readInstalledVersion()).toBe("0.7.0");
  }, 20_000);

  it("5. guards against futile offline installs when expired cache points to 0.7.1 and registry fails", async () => {
    const activeRegistry = getRegistry();
    const ctx = createTestContext("0.7.0");
    fs.mkdirSync(ctx.stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(ctx.stateDir, "update-state.json"),
      `${JSON.stringify({
        version: 1,
        checkedAt: "2020-01-01T00:00:00.000Z",
        latest: "0.7.1",
      })}\n`,
      "utf8",
    );

    activeRegistry.statusCode = 503;
    const beforeMs = Date.now();
    const res = await ctx.runCli(["install-skill", "--dry-run"]);

    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("[dry-run]");
    expect(ctx.prefixInstall.readInstalledVersion()).toBe("0.7.0");
    expect(activeRegistry.requests).toEqual([{ method: "GET", url: "/-/package/buzz-trace/dist-tags" }]);

    const savedState = JSON.parse(
      fs.readFileSync(path.join(ctx.stateDir, "update-state.json"), "utf8"),
    ) as {
      lastFailureAt?: string;
      lastFailureReason?: string;
    };
    expect(savedState.lastFailureAt).toBeDefined();
    expect(Date.parse(savedState.lastFailureAt ?? "")).toBeGreaterThanOrEqual(beforeMs - 1_000);
    expect(savedState.lastFailureReason).toContain("503");

    // Subsequent run within failure backoff skips registry completely even if registry recovers.
    activeRegistry.reset("0.7.1");
    const second = await ctx.runCli(["install-skill", "--dry-run"]);
    expect(second.exitCode).toBe(0);
    expect(second.stderr).toBe("");
    expect(activeRegistry.requests).toHaveLength(0);
    expect(ctx.prefixInstall.readInstalledVersion()).toBe("0.7.0");

    // Also verify when the registry server is completely shut down (unreachable loopback port).
    const shutDownRegistry = new FakeNpmRegistry({ packageName: "buzz-trace", initialLatest: "0.7.1" });
    const unreachableUrl = await shutDownRegistry.start();
    await shutDownRegistry.close();

    const offlineCtx = createTestContext("0.7.0");
    fs.mkdirSync(offlineCtx.stateDir, { recursive: true });
    fs.writeFileSync(
      path.join(offlineCtx.stateDir, "update-state.json"),
      `${JSON.stringify({
        version: 1,
        checkedAt: "2020-01-01T00:00:00.000Z",
        latest: "0.7.1",
      })}\n`,
      "utf8",
    );

    const offlineBeforeMs = Date.now();
    const offlineRes = await offlineCtx.runCli(["install-skill", "--dry-run"], {
      BUZZ_TRACE_NPM_REGISTRY: unreachableUrl,
    });
    expect(offlineRes.exitCode).toBe(0);
    expect(offlineRes.stderr).toBe("");
    expect(offlineRes.stdout).toContain("[dry-run]");
    expect(offlineCtx.prefixInstall.readInstalledVersion()).toBe("0.7.0");

    const offlineState = JSON.parse(
      fs.readFileSync(path.join(offlineCtx.stateDir, "update-state.json"), "utf8"),
    ) as { lastFailureAt?: string };
    expect(offlineState.lastFailureAt).toBeDefined();
    expect(Date.parse(offlineState.lastFailureAt ?? "")).toBeGreaterThanOrEqual(
      offlineBeforeMs - 1_000,
    );
  }, 20_000);

  it("6. automatically installs and re-execs cross-major 0.7.0 -> 10.0.0 upgrades, and supports manual self-update --json for 1.0.0", async () => {
    const activeRegistry = getRegistry();

    // Automatic cross-major jump (0.7.0 -> 10.0.0) installs and re-execs without gating.
    activeRegistry.setLatest("10.0.0");
    const autoCtx = createTestContext("0.7.0");
    const autoRun = await autoCtx.runCli(["install-skill", "--dry-run"]);
    expect(autoRun.exitCode).toBe(0);
    expect(autoRun.stderr).toContain("Updating buzz-trace 0.7.0 -> 10.0.0...");
    expect(autoRun.stderr).toContain("Updated buzz-trace to 10.0.0.");

    const autoPayload = JSON.parse(autoRun.stdout.trim()) as StubPayload;
    expect(autoPayload.version).toBe("10.0.0");
    expect(autoPayload.argv).toEqual(["install-skill", "--dry-run"]);
    expect(autoPayload.reexecEnv).toBe("1");
    expect(autoCtx.prefixInstall.readInstalledVersion()).toBe("10.0.0");

    // Manual self-update --json installs 1.0.0 with exactly 1 dist-tags request.
    activeRegistry.setLatest("1.0.0");
    activeRegistry.clearRequests();
    const ctx2 = createTestContext("0.7.0");
    const manualRun = await ctx2.runCli(["self-update", "--json"]);
    expect(manualRun.exitCode).toBe(0);
    expect(manualRun.stderr).toBe("");

    const report = JSON.parse(manualRun.stdout.trim()) as {
      package: string;
      installed: string;
      latest: string | null;
      update_available: boolean;
      install_kind: string;
      writable: boolean;
      policy: string;
      check_only: boolean;
      result: string;
      updated_to?: string;
    };
    expect(report.package).toBe("buzz-trace");
    expect(report.installed).toBe("0.7.0");
    expect(report.latest).toBe("1.0.0");
    expect(report.update_available).toBe(true);
    expect(report.install_kind).toBe("npm-global");
    expect(report.writable).toBe(true);
    expect(report.policy).toBe("on");
    expect(report.check_only).toBe(false);
    expect(report.result).toBe("updated");
    expect(report.updated_to).toBe("1.0.0");

    expect(ctx2.prefixInstall.readInstalledVersion()).toBe("1.0.0");

    const distTagRequests = activeRegistry.requests.filter(
      (r) => r.url === "/-/package/buzz-trace/dist-tags",
    );
    expect(distTagRequests).toHaveLength(1);
    expect(activeRegistry.requests.some((r) => r.url === "/tarballs/1.0.0.tgz")).toBe(true);

    // Invoking the prefix binary now executes the newly installed 1.0.0 binary.
    const postRun = await ctx2.runCli(["--version"]);
    expect(postRun.exitCode).toBe(0);
    const postPayload = JSON.parse(postRun.stdout.trim()) as StubPayload;
    expect(postPayload.version).toBe("1.0.0");
  }, 45_000);

  it("7. runs manual self-update --check --json with exactly 1 registry request without installing", async () => {
    const activeRegistry = getRegistry();
    activeRegistry.setLatest("0.7.1");
    const ctx = createTestContext("0.7.0");

    const res = await ctx.runCli(["self-update", "--check", "--json"]);

    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");
    expect(activeRegistry.requests).toEqual([{ method: "GET", url: "/-/package/buzz-trace/dist-tags" }]);

    const report = JSON.parse(res.stdout.trim()) as {
      package: string;
      installed: string;
      latest: string | null;
      update_available: boolean;
      check_only: boolean;
      result: string;
      manual_command?: string;
    };
    expect(report.package).toBe("buzz-trace");
    expect(report.installed).toBe("0.7.0");
    expect(report.latest).toBe("0.7.1");
    expect(report.update_available).toBe(true);
    expect(report.check_only).toBe(true);
    expect(report.result).toBe("update-available");
    expect(report.manual_command).toBe("npm install -g buzz-trace@0.7.1");
    expect(ctx.prefixInstall.readInstalledVersion()).toBe("0.7.0");
  }, 20_000);

  it("8. skips automatic install immediately when a live-PID update lock exists", async () => {
    const activeRegistry = getRegistry();
    activeRegistry.setLatest("0.7.1");
    const ctx = createTestContext("0.7.0");

    fs.mkdirSync(ctx.stateDir, { recursive: true });
    const lockPath = path.join(ctx.stateDir, "update.lock");
    const lockBody = `${JSON.stringify({
      pid: process.pid,
      token: "live-lock-e2e-token",
      at: new Date().toISOString(),
    })}\n`;
    fs.writeFileSync(lockPath, lockBody, { encoding: "utf8", mode: 0o600 });

    const res = await ctx.runCli(["install-skill", "--dry-run"]);

    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("[dry-run]");
    expect(ctx.prefixInstall.readInstalledVersion()).toBe("0.7.0");
    expect(activeRegistry.requests).toEqual([{ method: "GET", url: "/-/package/buzz-trace/dist-tags" }]);
    expect(fs.readFileSync(lockPath, "utf8")).toBe(lockBody);
  }, 20_000);

  it("9. falls back from dist-tags 404 to abbreviated packument in real CLI process", async () => {
    const activeRegistry = getRegistry();
    activeRegistry.setLatest("0.7.1");
    activeRegistry.distTagsStatus = 404;
    const ctx = createTestContext("0.7.0");

    const res = await ctx.runCli(["self-update", "--check", "--json"]);

    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");
    expect(activeRegistry.requests).toEqual([
      { method: "GET", url: "/-/package/buzz-trace/dist-tags" },
      { method: "GET", url: "/buzz-trace" },
    ]);

    const report = JSON.parse(res.stdout.trim()) as {
      latest: string | null;
      update_available: boolean;
      result: string;
    };
    expect(report.latest).toBe("0.7.1");
    expect(report.update_available).toBe(true);
    expect(report.result).toBe("update-available");
    expect(ctx.prefixInstall.readInstalledVersion()).toBe("0.7.0");
  }, 20_000);
});
