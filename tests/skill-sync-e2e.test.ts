import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeNpmRegistry } from "./helpers/fake-registry.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";
const IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;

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

const STRIPPED_EXACT_ENV_KEYS = new Set(
  [
    "vitest",
    "node_env",
    "ci",
    "no_update_notifier",
    "yarn_global",
    "sudo_user",
    "claude_config_dir",
    "codex_home",
    "grok_home",
    "copilot_home",
    "opencode_config_dir",
    "gemini_cli_home",
    "vibe_home",
    "pnpm_home",
    "bun_install",
    "volta_home",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "phoenix_endpoint",
    "phoenix_url",
    "phoenix_project",
    "phoenix_api_key",
    "phoenix_email",
    "phoenix_password",
  ],
);

function buildCleanChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase();
    if (
      STRIPPED_EXACT_ENV_KEYS.has(lower) ||
      lower.startsWith("npm_config_") ||
      lower.startsWith("xdg_") ||
      lower.startsWith("buzz_trace_")
    ) {
      delete env[key];
    }
  }
  return env;
}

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

async function compileCliToTempDir(outDir: string): Promise<void> {
  const tscBin = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
  const tsconfigPath = path.join(REPO_ROOT, "tsconfig.json");
  const res = await execAsync(
    process.execPath,
    [tscBin, "--project", tsconfigPath, "--outDir", outDir],
    {
      cwd: REPO_ROOT,
      env: buildCleanChildEnv(),
      timeoutMs: 60_000,
    },
  );
  if (res.exitCode !== 0 || !fs.existsSync(path.join(outDir, "skill-sync", "postinstall.js"))) {
    throw new Error(
      `Failed to compile project into ${outDir} (exit=${String(res.exitCode)})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
  }
}

async function packCurrentPackageTarball(
  workDir: string,
  compiledDistDir: string,
): Promise<string> {
  const stageDir = path.join(workDir, "stage-current");
  const packDest = path.join(workDir, "packed-current");
  const packHome = path.join(workDir, "pack-home-current");
  const npmCacheDir = path.join(workDir, "pack-cache-current");

  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(packDest, { recursive: true });
  fs.mkdirSync(packHome, { recursive: true });
  fs.mkdirSync(npmCacheDir, { recursive: true });

  const repoPkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
  ) as {
    name: string;
    version: string;
    type: string;
    main: string;
    bin: Record<string, string>;
    files: string[];
    scripts: Record<string, string>;
  };

  if (repoPkg.scripts.postinstall !== "node bin/postinstall.js") {
    throw new Error(
      `Expected package.json scripts.postinstall to be "node bin/postinstall.js", got ${String(repoPkg.scripts.postinstall)}`,
    );
  }

  // Keep real postinstall script, files list, bin, dist, and skills while omitting external
  // runtime dependencies so `npm install -g <tarball>` stays 100% hermetic and offline.
  const stagedPkg = {
    name: repoPkg.name,
    version: repoPkg.version,
    type: repoPkg.type,
    main: repoPkg.main,
    bin: repoPkg.bin,
    files: repoPkg.files,
    scripts: {
      postinstall: repoPkg.scripts.postinstall,
    },
    dependencies: {},
  };
  fs.writeFileSync(
    path.join(stageDir, "package.json"),
    `${JSON.stringify(stagedPkg, null, 2)}\n`,
    "utf8",
  );
  fs.cpSync(path.join(REPO_ROOT, "bin"), path.join(stageDir, "bin"), { recursive: true });
  fs.cpSync(compiledDistDir, path.join(stageDir, "dist"), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, "skills"), path.join(stageDir, "skills"), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, "README.md"), path.join(stageDir, "README.md"));
  fs.copyFileSync(path.join(REPO_ROOT, "LICENSE"), path.join(stageDir, "LICENSE"));

  const npmCmd = resolveNpmCommand();
  const env = buildCleanChildEnv();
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
      `npm pack failed for current package (exit=${String(res.exitCode)})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
  }

  const tgzPath = path.join(packDest, `buzz-trace-${repoPkg.version}.tgz`);
  if (!fs.existsSync(tgzPath)) {
    throw new Error(`Expected packed tarball at ${tgzPath}, stdout=${res.stdout}`);
  }
  return tgzPath;
}

async function packUpgradeTarballWithSkill(
  workDir: string,
  version: string,
  skillMarker: string,
): Promise<Buffer> {
  const stageDir = path.join(workDir, `stage-${version}`);
  const binDir = path.join(stageDir, "bin");
  const skillDir = path.join(stageDir, "skills", "buzz-trace");
  const packDest = path.join(workDir, `packed-${version}`);
  const packHome = path.join(workDir, `pack-home-${version}`);
  const npmCacheDir = path.join(workDir, `pack-cache-${version}`);

  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });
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
    files: ["bin", "skills"],
    dependencies: {},
  };
  fs.writeFileSync(
    path.join(stageDir, "package.json"),
    `${JSON.stringify(pkgJson, null, 2)}\n`,
    "utf8",
  );

  const stubScript = [
    "#!/usr/bin/env node",
    "const argv = process.argv.slice(2);",
    "const payload = {",
    `  version: ${JSON.stringify(version)},`,
    "  argv,",
    "  reexecEnv: process.env.BUZZ_TRACE_SELF_UPDATE_REEXEC ?? null,",
    "};",
    "process.stdout.write(`${JSON.stringify(payload)}\\n`);",
    "",
  ].join("\n");
  const binFile = path.join(binDir, "buzz-trace.js");
  fs.writeFileSync(binFile, stubScript, { encoding: "utf8", mode: 0o755 });
  if (!IS_WIN) {
    fs.chmodSync(binFile, 0o755);
  }

  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    `---\nname: buzz-trace\ndescription: Use when testing ${skillMarker}\n---\n# buzz-trace ${skillMarker}\n`,
    "utf8",
  );

  const npmCmd = resolveNpmCommand();
  const env = buildCleanChildEnv();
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
      `npm pack failed for upgrade ${version} (exit=${String(res.exitCode)})\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`,
    );
  }

  const tgzPath = path.join(packDest, `buzz-trace-${version}.tgz`);
  return fs.readFileSync(tgzPath);
}

async function startStubPhoenixServer(): Promise<{
  readonly url: string;
  readonly close: () => Promise<void>;
}> {
  const server = http.createServer((_req, res) => {
    const body = Buffer.from(JSON.stringify({ data: [] }), "utf8");
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": String(body.length),
    });
    res.end(body);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => resolve());
    server.listen(0, "127.0.0.1");
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

describe("skill-sync real npm & self-update E2E suite", () => {
  let tmpRoot = "";
  let compiledDistDir = "";
  let packedCurrentTgz = "";
  let expectedRepoSkillContent = "";
  let registry: FakeNpmRegistry | undefined;
  let mockPhoenix: { readonly url: string; readonly close: () => Promise<void> } | undefined;
  let caseCounter = 0;

  function nextCaseDir(label: string): string {
    caseCounter += 1;
    const dir = path.join(tmpRoot, `${String(caseCounter)}-${label}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function getRegistry(): FakeNpmRegistry {
    if (registry === undefined) {
      throw new Error("FakeNpmRegistry not initialized");
    }
    return registry;
  }

  function getMockPhoenixUrl(): string {
    if (mockPhoenix === undefined) {
      throw new Error("Mock Phoenix server not initialized");
    }
    return mockPhoenix.url;
  }

  function runGlobalNpmInstall(options: {
    readonly prefix: string;
    readonly homeDir: string;
    readonly cacheDir: string;
    readonly cwd: string;
    readonly envOverrides?: Readonly<Record<string, string | undefined>>;
  }): Promise<ExecResult> {
    const npmCmd = resolveNpmCommand();
    const env = buildCleanChildEnv();
    env.HOME = options.homeDir;
    env.USERPROFILE = options.homeDir;
    env.npm_config_cache = options.cacheDir;
    env.npm_config_update_notifier = "false";
    if (options.envOverrides !== undefined) {
      for (const [k, v] of Object.entries(options.envOverrides)) {
        if (v === undefined) {
          delete env[k];
        } else {
          env[k] = v;
        }
      }
    }

    return execAsync(
      npmCmd.file,
      [
        ...npmCmd.leadingArgs,
        "install",
        "-g",
        "--prefix",
        options.prefix,
        packedCurrentTgz,
        "--no-fund",
        "--no-audit",
        "--no-update-notifier",
        "--loglevel=error",
      ],
      {
        cwd: options.cwd,
        env,
        timeoutMs: 45_000,
      },
    );
  }

  function installFakeGlobalPrefix(version: string): FakePrefixInstall {
    const caseDir = nextCaseDir(`prefix-${version}`);
    const prefix = path.join(caseDir, "prefix");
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

  beforeAll(async () => {
    tmpRoot = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-skill-sync-e2e-")),
    );
    compiledDistDir = path.join(tmpRoot, "dist");
    expectedRepoSkillContent = fs.readFileSync(
      path.join(REPO_ROOT, "skills", "buzz-trace", "SKILL.md"),
      "utf8",
    );

    await compileCliToTempDir(compiledDistDir);

    const [currentTgz, upgrade081Buf, phoenixStub] = await Promise.all([
      packCurrentPackageTarball(tmpRoot, compiledDistDir),
      packUpgradeTarballWithSkill(tmpRoot, "0.8.1", "v0.8.1-marker"),
      startStubPhoenixServer(),
    ]);
    packedCurrentTgz = currentTgz;
    mockPhoenix = phoenixStub;

    const activeRegistry = new FakeNpmRegistry({
      packageName: "buzz-trace",
      initialLatest: "0.8.1",
    });
    activeRegistry.registerVersion("0.8.1", upgrade081Buf);
    registry = activeRegistry;
    await activeRegistry.start();
  }, 90_000);

  beforeEach(() => {
    getRegistry().reset("0.8.1");
  });

  afterAll(async () => {
    if (registry !== undefined) {
      await registry.close();
    }
    if (mockPhoenix !== undefined) {
      await mockPhoenix.close();
    }
    if (tmpRoot !== "") {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("1. real npm install -g fresh install syncs all 6 detected agents and creates zero absent agent dirs", async () => {
    const caseDir = nextCaseDir("fresh-global");
    const prefix = path.join(caseDir, "prefix");
    const fakeHome = path.join(caseDir, "home");
    const cacheDir = path.join(caseDir, "npm-cache");
    fs.mkdirSync(prefix, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    const presentAgents = [
      ".claude",
      path.join(".gemini", "config"),
      ".codex",
      ".cursor",
      ".grok",
      ".agents",
    ];
    for (const rel of presentAgents) {
      fs.mkdirSync(path.join(fakeHome, rel), { recursive: true });
    }

    const res = await runGlobalNpmInstall({
      prefix,
      homeDir: fakeHome,
      cacheDir,
      cwd: caseDir,
    });

    expect(res.exitCode, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`).toBe(0);
    expect(res.stderr).toBe("");

    for (const rel of presentAgents) {
      const skillPath = path.join(fakeHome, rel, "skills", "buzz-trace", "SKILL.md");
      expect(fs.existsSync(skillPath), `expected ${skillPath}`).toBe(true);
      expect(fs.readFileSync(skillPath, "utf8")).toBe(expectedRepoSkillContent);
    }

    // Absent agents and Gemini CLI (Antigravity-only .gemini/config) must NOT be created
    expect(fs.existsSync(path.join(fakeHome, ".windsurf"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".roo"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".kiro"))).toBe(false);
    expect(fs.existsSync(path.join(fakeHome, ".gemini", "skills"))).toBe(false);
  }, 45_000);

  it("2. real npm install -g overwrites stale skills, prunes stale files, and replaces dangling symlinks", async () => {
    const caseDir = nextCaseDir("update-overwrite");
    const prefix = path.join(caseDir, "prefix");
    const fakeHome = path.join(caseDir, "home");
    const cacheDir = path.join(caseDir, "npm-cache");
    fs.mkdirSync(prefix, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    const claudeSkillDir = path.join(fakeHome, ".claude", "skills", "buzz-trace");
    fs.mkdirSync(claudeSkillDir, { recursive: true });
    fs.writeFileSync(path.join(claudeSkillDir, "SKILL.md"), "STALE OLD CONTENT", "utf8");
    fs.writeFileSync(path.join(claudeSkillDir, "old.md"), "STALE EXTRA FILE", "utf8");

    const agentsSkillsDir = path.join(fakeHome, ".agents", "skills");
    fs.mkdirSync(agentsSkillsDir, { recursive: true });
    const danglingLink = path.join(agentsSkillsDir, "buzz-trace");
    fs.symlinkSync(
      path.join(caseDir, "deleted-old-node-modules", "buzz-trace"),
      danglingLink,
      IS_WIN ? "junction" : "dir",
    );

    const res = await runGlobalNpmInstall({
      prefix,
      homeDir: fakeHome,
      cacheDir,
      cwd: caseDir,
    });

    expect(res.exitCode, `stderr:\n${res.stderr}`).toBe(0);
    expect(res.stderr).toBe("");

    // .claude updated & old.md pruned
    expect(fs.readFileSync(path.join(claudeSkillDir, "SKILL.md"), "utf8")).toBe(
      expectedRepoSkillContent,
    );
    expect(fs.existsSync(path.join(claudeSkillDir, "old.md"))).toBe(false);

    // .agents dangling symlink replaced by standalone copy
    const stat = fs.lstatSync(danglingLink);
    expect(stat.isSymbolicLink()).toBe(false);
    expect(stat.isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(danglingLink, "SKILL.md"), "utf8")).toBe(
      expectedRepoSkillContent,
    );
  }, 45_000);

  it("3. isolates read-only target failure during real npm install -g while syncing all writable agents", async () => {
    const caseDir = nextCaseDir("readonly-isolation");
    const prefix = path.join(caseDir, "prefix");
    const fakeHome = path.join(caseDir, "home");
    const cacheDir = path.join(caseDir, "npm-cache");
    fs.mkdirSync(prefix, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    const cursorDir = path.join(fakeHome, ".cursor");
    const writableAgents = [
      ".claude",
      ".codex",
      path.join(".gemini", "config"),
      ".grok",
      ".agents",
    ];
    fs.mkdirSync(cursorDir, { recursive: true });
    for (const rel of writableAgents) {
      fs.mkdirSync(path.join(fakeHome, rel), { recursive: true });
    }

    if (!IS_WIN && !IS_ROOT) {
      fs.chmodSync(cursorDir, 0o555);
    }

    try {
      const res = await runGlobalNpmInstall({
        prefix,
        homeDir: fakeHome,
        cacheDir,
        cwd: caseDir,
      });

      expect(res.exitCode, `stderr:\n${res.stderr}`).toBe(0);
      expect(res.stderr).toBe("");

      for (const rel of writableAgents) {
        const skillPath = path.join(fakeHome, rel, "skills", "buzz-trace", "SKILL.md");
        expect(fs.existsSync(skillPath), `expected ${skillPath}`).toBe(true);
        expect(fs.readFileSync(skillPath, "utf8")).toBe(expectedRepoSkillContent);
      }

      if (!IS_WIN && !IS_ROOT) {
        expect(fs.existsSync(path.join(cursorDir, "skills", "buzz-trace", "SKILL.md"))).toBe(false);
      }
    } finally {
      if (!IS_WIN) {
        try {
          fs.chmodSync(cursorDir, 0o755);
        } catch {
          // ignore cleanup chmod errors
        }
      }
    }
  }, 45_000);

  it("4. real local (non-global) npm install skips postinstall and writes 0 files to fake HOME", async () => {
    const caseDir = nextCaseDir("local-install");
    const projectDir = path.join(caseDir, "local-app");
    const fakeHome = path.join(caseDir, "home");
    const cacheDir = path.join(caseDir, "npm-cache");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, "package.json"),
      `${JSON.stringify({ name: "local-app", version: "1.0.0", private: true })}\n`,
      "utf8",
    );

    for (const rel of [".claude", ".codex", ".cursor"]) {
      fs.mkdirSync(path.join(fakeHome, rel), { recursive: true });
    }

    const npmCmd = resolveNpmCommand();
    const env = buildCleanChildEnv();
    env.HOME = fakeHome;
    env.USERPROFILE = fakeHome;
    env.npm_config_cache = cacheDir;
    env.npm_config_update_notifier = "false";

    const res = await execAsync(
      npmCmd.file,
      [
        ...npmCmd.leadingArgs,
        "install",
        packedCurrentTgz,
        "--no-fund",
        "--no-audit",
        "--no-update-notifier",
        "--loglevel=error",
      ],
      {
        cwd: projectDir,
        env,
        timeoutMs: 45_000,
      },
    );

    expect(res.exitCode, `stderr:\n${res.stderr}`).toBe(0);
    expect(
      fs.existsSync(path.join(projectDir, "node_modules", "buzz-trace", "package.json")),
    ).toBe(true);

    for (const rel of [".claude", ".codex", ".cursor"]) {
      expect(fs.existsSync(path.join(fakeHome, rel, "skills"))).toBe(false);
    }
  }, 45_000);

  it("5. honors BUZZ_TRACE_AUTO_SKILL_SYNC=off opt-out during real npm install -g", async () => {
    const caseDir = nextCaseDir("opt-out-global");
    const prefix = path.join(caseDir, "prefix");
    const fakeHome = path.join(caseDir, "home");
    const cacheDir = path.join(caseDir, "npm-cache");
    fs.mkdirSync(prefix, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    for (const rel of [".claude", ".codex", path.join(".gemini", "config")]) {
      fs.mkdirSync(path.join(fakeHome, rel), { recursive: true });
    }

    const res = await runGlobalNpmInstall({
      prefix,
      homeDir: fakeHome,
      cacheDir,
      cwd: caseDir,
      envOverrides: { BUZZ_TRACE_AUTO_SKILL_SYNC: "off" },
    });

    expect(res.exitCode, `stderr:\n${res.stderr}`).toBe(0);
    expect(res.stderr).toBe("");

    for (const rel of [".claude", ".codex", path.join(".gemini", "config")]) {
      expect(fs.existsSync(path.join(fakeHome, rel, "skills"))).toBe(false);
    }
  }, 45_000);

  it("6. pre-build bin/postinstall.js without dist/ exits 0 silently with zero stdout/stderr", async () => {
    const caseDir = nextCaseDir("prebuild-postinstall");
    const unbuiltPkg = path.join(caseDir, "unbuilt-pkg");
    const fakeHome = path.join(caseDir, "home");
    fs.mkdirSync(path.join(unbuiltPkg, "bin"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(unbuiltPkg, "package.json"),
      `${JSON.stringify({ name: "buzz-trace", version: "0.8.0", type: "module" })}\n`,
      "utf8",
    );
    const copiedWrapper = path.join(unbuiltPkg, "bin", "postinstall.js");
    fs.copyFileSync(path.join(REPO_ROOT, "bin", "postinstall.js"), copiedWrapper);

    const env = buildCleanChildEnv();
    env.HOME = fakeHome;
    env.USERPROFILE = fakeHome;
    env.npm_config_global = "true";

    const res = await execAsync(process.execPath, [copiedWrapper], {
      cwd: unbuiltPkg,
      env,
      timeoutMs: 15_000,
    });

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");
    expect(fs.existsSync(path.join(fakeHome, ".claude", "skills"))).toBe(false);
  }, 20_000);

  it("7. syncs global skills during real auto self-update, manual self-update --json, re-exec (0.7.2 -> 0.8.0), and opportunistic first-run", async () => {
    const activeRegistry = getRegistry();

    // 7a. Automatic pre-command self-update (0.8.0 -> 0.8.1) with --ignore-scripts and silent --json mode
    {
      activeRegistry.setLatest("0.8.1");
      const prefixInstall = installFakeGlobalPrefix("0.8.0");
      const caseDir = nextCaseDir("auto-self-update");
      const fakeHome = path.join(caseDir, "home");
      const stateDir = path.join(caseDir, "state");
      const npmCacheDir = path.join(caseDir, "npm-cache");
      fs.mkdirSync(npmCacheDir, { recursive: true });

      const agents = [".claude", ".codex", path.join(".gemini", "config")];
      for (const rel of agents) {
        const dest = path.join(fakeHome, rel, "skills", "buzz-trace");
        fs.mkdirSync(dest, { recursive: true });
        fs.writeFileSync(path.join(dest, "SKILL.md"), "STALE v0.8.0", "utf8");
      }

      const env = buildCleanChildEnv();
      env.HOME = fakeHome;
      env.USERPROFILE = fakeHome;
      env.BUZZ_TRACE_STATE_DIR = stateDir;
      env.BUZZ_TRACE_NPM_REGISTRY = activeRegistry.url;
      env.BUZZ_TRACE_AUTO_UPDATE = "on";
      env.npm_config_cache = npmCacheDir;

      const args = ["install-skill", "--dry-run", "--json"];
      const res = await execAsync(process.execPath, [prefixInstall.binPath, ...args], {
        cwd: fakeHome,
        env,
        timeoutMs: 45_000,
      });

      expect(res.exitCode, `stderr:\n${res.stderr}`).toBe(0);
      expect(res.stderr).toBe("");
      const payload = JSON.parse(res.stdout.trim()) as StubPayload;
      expect(payload).toEqual({
        version: "0.8.1",
        argv: args,
        reexecEnv: "1",
      });
      expect(prefixInstall.readInstalledVersion()).toBe("0.8.1");

      for (const rel of agents) {
        const content = fs.readFileSync(
          path.join(fakeHome, rel, "skills", "buzz-trace", "SKILL.md"),
          "utf8",
        );
        expect(content, rel).toContain("v0.8.1-marker");
      }

      const savedState = JSON.parse(
        fs.readFileSync(path.join(stateDir, "update-state.json"), "utf8"),
      ) as { skillSyncedVersion?: string };
      expect(savedState.skillSyncedVersion).toBe("0.8.1");
    }

    // 7b. Manual `buzz-trace self-update --json` (0.8.0 -> 0.8.1) with pure JSON stdout and empty stderr
    {
      activeRegistry.setLatest("0.8.1");
      const prefixInstall = installFakeGlobalPrefix("0.8.0");
      const caseDir = nextCaseDir("manual-self-update");
      const fakeHome = path.join(caseDir, "home");
      const stateDir = path.join(caseDir, "state");
      const npmCacheDir = path.join(caseDir, "npm-cache");
      fs.mkdirSync(npmCacheDir, { recursive: true });

      const agents = [".claude", ".cursor"];
      for (const rel of agents) {
        const dest = path.join(fakeHome, rel, "skills", "buzz-trace");
        fs.mkdirSync(dest, { recursive: true });
        fs.writeFileSync(path.join(dest, "SKILL.md"), "STALE MANUAL", "utf8");
      }

      const env = buildCleanChildEnv();
      env.HOME = fakeHome;
      env.USERPROFILE = fakeHome;
      env.BUZZ_TRACE_STATE_DIR = stateDir;
      env.BUZZ_TRACE_NPM_REGISTRY = activeRegistry.url;
      env.npm_config_cache = npmCacheDir;

      const res = await execAsync(
        process.execPath,
        [prefixInstall.binPath, "self-update", "--json"],
        {
          cwd: fakeHome,
          env,
          timeoutMs: 45_000,
        },
      );

      expect(res.exitCode, `stderr:\n${res.stderr}`).toBe(0);
      expect(res.stderr).toBe("");

      const report = JSON.parse(res.stdout.trim()) as {
        result: string;
        updated_to?: string;
      };
      expect(report.result).toBe("updated");
      expect(report.updated_to).toBe("0.8.1");
      expect(prefixInstall.readInstalledVersion()).toBe("0.8.1");

      for (const rel of agents) {
        const content = fs.readFileSync(
          path.join(fakeHome, rel, "skills", "buzz-trace", "SKILL.md"),
          "utf8",
        );
        expect(content, rel).toContain("v0.8.1-marker");
      }

      const savedState = JSON.parse(
        fs.readFileSync(path.join(stateDir, "update-state.json"), "utf8"),
      ) as { skillSyncedVersion?: string };
      expect(savedState.skillSyncedVersion).toBe("0.8.1");
    }

    // 7c. Re-exec upgrade path (BUZZ_TRACE_SELF_UPDATE_REEXEC=1, simulating 0.7.2 -> 0.8.0)
    {
      const prefixInstall = installFakeGlobalPrefix("0.8.0");
      const caseDir = nextCaseDir("reexec-fallback");
      const fakeHome = path.join(caseDir, "home");
      const stateDir = path.join(caseDir, "state");
      fs.mkdirSync(fakeHome, { recursive: true });

      const agents = [".claude", ".codex"];
      for (const rel of agents) {
        const dest = path.join(fakeHome, rel, "skills", "buzz-trace");
        fs.mkdirSync(dest, { recursive: true });
        fs.writeFileSync(path.join(dest, "SKILL.md"), "STALE FROM 0.7.2", "utf8");
      }

      const env = buildCleanChildEnv();
      env.HOME = fakeHome;
      env.USERPROFILE = fakeHome;
      env.BUZZ_TRACE_STATE_DIR = stateDir;
      env.BUZZ_TRACE_AUTO_UPDATE = "on";
      env.BUZZ_TRACE_SELF_UPDATE_REEXEC = "1";

      const res1 = await execAsync(
        process.execPath,
        [prefixInstall.binPath, "sessions", "--endpoint", getMockPhoenixUrl()],
        {
          cwd: fakeHome,
          env,
          timeoutMs: 20_000,
        },
      );

      expect(res1.exitCode, `stderr:\n${res1.stderr}`).toBe(0);
      expect(res1.stderr).toBe("");

      for (const rel of agents) {
        expect(
          fs.readFileSync(path.join(fakeHome, rel, "skills", "buzz-trace", "SKILL.md"), "utf8"),
        ).toBe(expectedRepoSkillContent);
      }

      const savedState = JSON.parse(
        fs.readFileSync(path.join(stateDir, "update-state.json"), "utf8"),
      ) as { skillSyncedVersion?: string };
      expect(savedState.skillSyncedVersion).toBe("0.8.0");

      // Second re-exec run with skillSyncedVersion === "0.8.0" skips redundant sync
      const sentinelFile = path.join(fakeHome, ".claude", "skills", "buzz-trace", "sentinel.txt");
      fs.writeFileSync(sentinelFile, "keep-me", "utf8");
      const res2 = await execAsync(
        process.execPath,
        [prefixInstall.binPath, "sessions", "--endpoint", getMockPhoenixUrl()],
        {
          cwd: fakeHome,
          env,
          timeoutMs: 20_000,
        },
      );
      expect(res2.exitCode).toBe(0);
      expect(res2.stderr).toBe("");
      expect(fs.existsSync(sentinelFile)).toBe(true);
    }

    // 7d. Opportunistic first-run sync when postinstall was skipped (e.g., bun / pnpm v10+ / --ignore-scripts)
    {
      activeRegistry.setLatest("0.8.0");
      const prefixInstall = installFakeGlobalPrefix("0.8.0");
      const caseDir = nextCaseDir("opportunistic-first-run");
      const fakeHome = path.join(caseDir, "home");
      const stateDir = path.join(caseDir, "state");
      const npmCacheDir = path.join(caseDir, "npm-cache");
      fs.mkdirSync(npmCacheDir, { recursive: true });
      fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, ".grok"), { recursive: true });

      const env = buildCleanChildEnv();
      env.HOME = fakeHome;
      env.USERPROFILE = fakeHome;
      env.BUZZ_TRACE_STATE_DIR = stateDir;
      env.BUZZ_TRACE_NPM_REGISTRY = activeRegistry.url;
      env.BUZZ_TRACE_AUTO_UPDATE = "on";
      env.npm_config_cache = npmCacheDir;

      const res = await execAsync(
        process.execPath,
        [prefixInstall.binPath, "sessions", "--endpoint", getMockPhoenixUrl()],
        {
          cwd: fakeHome,
          env,
          timeoutMs: 20_000,
        },
      );

      expect(res.exitCode, `stderr:\n${res.stderr}`).toBe(0);
      expect(res.stderr).toBe("");
      expect(
        fs.readFileSync(path.join(fakeHome, ".claude", "skills", "buzz-trace", "SKILL.md"), "utf8"),
      ).toBe(expectedRepoSkillContent);
      expect(
        fs.readFileSync(path.join(fakeHome, ".grok", "skills", "buzz-trace", "SKILL.md"), "utf8"),
      ).toBe(expectedRepoSkillContent);

      const savedState = JSON.parse(
        fs.readFileSync(path.join(stateDir, "update-state.json"), "utf8"),
      ) as { skillSyncedVersion?: string };
      expect(savedState.skillSyncedVersion).toBe("0.8.0");
    }

    // 7e. `buzz-trace install-skill --dry-run` on global 0.8.0 with unset skillSyncedVersion writes zero skill files
    {
      activeRegistry.setLatest("0.8.0");
      const prefixInstall = installFakeGlobalPrefix("0.8.0");
      const caseDir = nextCaseDir("install-skill-dry-run-no-presync");
      const fakeHome = path.join(caseDir, "home");
      const stateDir = path.join(caseDir, "state");
      const npmCacheDir = path.join(caseDir, "npm-cache");
      fs.mkdirSync(npmCacheDir, { recursive: true });
      fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });

      const env = buildCleanChildEnv();
      env.HOME = fakeHome;
      env.USERPROFILE = fakeHome;
      env.BUZZ_TRACE_STATE_DIR = stateDir;
      env.BUZZ_TRACE_NPM_REGISTRY = activeRegistry.url;
      env.BUZZ_TRACE_AUTO_UPDATE = "on";
      env.npm_config_cache = npmCacheDir;

      const dryRunRes = await execAsync(
        process.execPath,
        [prefixInstall.binPath, "install-skill", "--dry-run"],
        {
          cwd: fakeHome,
          env,
          timeoutMs: 20_000,
        },
      );

      expect(dryRunRes.exitCode, `stderr:\n${dryRunRes.stderr}`).toBe(0);
      expect(dryRunRes.stderr).toBe("");
      expect(dryRunRes.stdout).toContain("[dry-run]");
      expect(fs.existsSync(path.join(fakeHome, ".claude", "skills"))).toBe(false);
      expect(fs.existsSync(path.join(fakeHome, ".codex", "skills"))).toBe(false);

      const stateFile = path.join(stateDir, "update-state.json");
      if (fs.existsSync(stateFile)) {
        const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
          skillSyncedVersion?: string;
        };
        expect(savedState.skillSyncedVersion).toBeUndefined();
      }
    }
  }, 120_000);
});
