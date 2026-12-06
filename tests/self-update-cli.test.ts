import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import * as pkgExports from "../src/index.js";

function readPackageVersionFromDisk(): string {
  const pkgPath = new URL("../package.json", import.meta.url);
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as { version: string };
  return pkg.version;
}

function createFakeNpmGlobalBin(baseDir: string, version: string): string {
  const prefix = path.join(baseDir, "npm-prefix");
  const pkgDir =
    process.platform === "win32"
      ? path.join(prefix, "node_modules", "buzz-trace")
      : path.join(prefix, "lib", "node_modules", "buzz-trace");
  const binDir = process.platform === "win32" ? prefix : path.join(prefix, "bin");
  const binPath = path.join(pkgDir, "bin", "buzz-trace.js");

  fs.mkdirSync(path.dirname(binPath), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(prefix, "buzz-trace.cmd"), "@echo off\r\n");
  }
  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "buzz-trace", version }),
  );
  fs.writeFileSync(binPath, "#!/usr/bin/env node\n");
  return binPath;
}

async function withArgv1<T>(binPath: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.argv[1];
  process.argv[1] = binPath;
  try {
    return await fn();
  } finally {
    process.argv[1] = previous;
  }
}

function stubRegistryLatestFetch(latest: string) {
  const fetchSpy = vi.fn(async () => {
    return new Response(JSON.stringify({ latest }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

describe("CLI self-update integration", () => {
  let tmpDir: string;
  let out: string[];
  let err: string[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-cli-su-"));
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      out.push(args.join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      err.push(args.join(" "));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("documents self-update, --no-update, --check, and BUZZ_TRACE_AUTO_UPDATE in --help", async () => {
    const code = await main(["--help"]);
    expect(code).toBe(0);

    const help = out.join("\n");
    expect(help).toContain("self-update");
    expect(help).toContain("--no-update");
    expect(help).toContain("--check");
    expect(help).toContain("BUZZ_TRACE_AUTO_UPDATE");
    expect(help).toContain("BUZZ_TRACE_AUTO_SKILL_SYNC");
    expect(help).toContain("BUZZ_TRACE_SKILL_SYNC_DEBUG");
    expect(help).toContain("BUZZ_TRACE_SKILL_EXTRA_DIRS");
  });

  it("prints dynamic package version on --version without triggering update checks", async () => {
    const expectedVersion = readPackageVersionFromDisk();
    const fakeBin = createFakeNpmGlobalBin(tmpDir, expectedVersion);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("BUZZ_TRACE_AUTO_UPDATE", "on");

    const code = await withArgv1(fakeBin, () => main(["--version"]));
    expect(code).toBe(0);
    expect(out.join("\n")).toBe(`buzz-trace ${expectedVersion}`);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("runs self-update --check --json through main() and emits structured JSON", async () => {
    const expectedVersion = readPackageVersionFromDisk();
    const fetchSpy = stubRegistryLatestFetch(expectedVersion);

    const code = await main(["self-update", "--check", "--json"]);
    expect(code).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const parsed = JSON.parse(out.join("\n")) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      package: "buzz-trace",
      installed: expectedVersion,
      latest: expectedVersion,
      update_available: false,
      check_only: true,
      result: "current",
    });
  });

  it("runs self-update --check --flat as single-line JSON", async () => {
    const expectedVersion = readPackageVersionFromDisk();
    stubRegistryLatestFetch(expectedVersion);

    const code = await main(["self-update", "--check", "--flat"]);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).not.toContain("\n");
    const parsed = JSON.parse(out[0]) as Record<string, unknown>;
    expect(parsed.result).toBe("current");
  });

  it("exits 1 and prints result=unknown when registry is unreachable on self-update --check", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:443");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const code = await main(["self-update", "--check"]);
    expect(code).toBe(1);
    const printed = out.join("\n");
    expect(printed).toContain("result=unknown");
    expect(printed).toContain("latest=unknown");
  });

  it("reports update-available with exit code 0 on self-update --check --json when newer release exists", async () => {
    const expectedVersion = readPackageVersionFromDisk();
    stubRegistryLatestFetch("99.0.0");

    const code = await main(["self-update", "--check", "--json"]);
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join("\n")) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      package: "buzz-trace",
      installed: expectedVersion,
      latest: "99.0.0",
      update_available: true,
      check_only: true,
      result: "update-available",
    });
    expect(typeof parsed.manual_command).toBe("string");
  });

  it("runs self-update (without --check) and reports current, skipped (local), or failed cleanly", async () => {
    const expectedVersion = readPackageVersionFromDisk();
    const fakeBin = createFakeNpmGlobalBin(tmpDir, expectedVersion);
    vi.stubEnv("BUZZ_TRACE_STATE_DIR", path.join(tmpDir, "state"));
    stubRegistryLatestFetch(expectedVersion);

    expect(await withArgv1(fakeBin, () => main(["self-update"]))).toBe(0);
    expect(out.join("\n")).toContain("result=current");

    out.length = 0;
    expect(await main(["self-update"])).toBe(0);
    expect(out.join("\n")).toContain("result=skipped");
    expect(out.join("\n")).toContain("install_kind=local");

    out.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    expect(await withArgv1(fakeBin, () => main(["self-update", "--json"]))).toBe(1);
    const parsed = JSON.parse(out.join("\n")) as Record<string, unknown>;
    expect(parsed.result).toBe("failed");
  });

  it("triggers zero fetch calls on normal CLI command in Vitest (VITEST=true)", async () => {
    expect(process.env.VITEST).toBe("true");
    const expectedVersion = readPackageVersionFromDisk();
    const fakeBin = createFakeNpmGlobalBin(tmpDir, expectedVersion);
    const stateDir = path.join(tmpDir, "state-vitest");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("BUZZ_TRACE_STATE_DIR", stateDir);

    const targetDir = path.join(tmpDir, "skills", "buzz-trace");
    const code = await withArgv1(fakeBin, () =>
      main(["install-skill", "--dry-run", "--target", targetDir]),
    );
    expect(code).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(stateDir)).toBe(false);
  });

  it("runs pre-command update check on known command when BUZZ_TRACE_AUTO_UPDATE=on", async () => {
    const expectedVersion = readPackageVersionFromDisk();
    const fakeBin = createFakeNpmGlobalBin(tmpDir, expectedVersion);
    const fetchSpy = stubRegistryLatestFetch(expectedVersion);
    vi.stubEnv("BUZZ_TRACE_AUTO_UPDATE", "on");
    vi.stubEnv("BUZZ_TRACE_STATE_DIR", path.join(tmpDir, "state"));

    const targetDir = path.join(tmpDir, "skills-auto-on", "buzz-trace");
    const code = await withArgv1(fakeBin, () =>
      main(["install-skill", "--dry-run", "--target", targetDir]),
    );
    expect(code).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("accepts --no-update on normal commands and skips update checks even when BUZZ_TRACE_AUTO_UPDATE=on", async () => {
    const expectedVersion = readPackageVersionFromDisk();
    const fakeBin = createFakeNpmGlobalBin(tmpDir, expectedVersion);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("BUZZ_TRACE_AUTO_UPDATE", "on");
    vi.stubEnv("BUZZ_TRACE_STATE_DIR", path.join(tmpDir, "state"));

    const targetDir = path.join(tmpDir, "skills-no-update", "buzz-trace");
    const code = await withArgv1(fakeBin, () =>
      main(["install-skill", "--dry-run", "--target", targetDir, "--no-update"]),
    );
    expect(code).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("exits 1 on unknown command without triggering update checks even when BUZZ_TRACE_AUTO_UPDATE=on", async () => {
    const expectedVersion = readPackageVersionFromDisk();
    const fakeBin = createFakeNpmGlobalBin(tmpDir, expectedVersion);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    vi.stubEnv("BUZZ_TRACE_AUTO_UPDATE", "on");
    vi.stubEnv("BUZZ_TRACE_STATE_DIR", path.join(tmpDir, "state"));

    const code = await withArgv1(fakeBin, () => main(["not-a-cmd"]));
    expect(code).toBe(1);
    expect(err.join("\n")).toContain("Unknown command: not-a-cmd");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails open and still runs the CLI command if runSelfUpdate throws unexpectedly", async () => {
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    });

    vi.resetModules();
    vi.doMock("../src/self-update/index.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../src/self-update/index.js")>();
      return {
        ...actual,
        runSelfUpdate: async () => {
          throw new Error("boom\n\x1b[31mhook-crash\x1b[0m");
        },
      };
    });

    try {
      const { main: mockedMain } = await import("../src/cli.js");
      const targetDir = path.join(tmpDir, "skills-hook-throw", "buzz-trace");

      // Default: silent fail-open
      const code1 = await mockedMain(["install-skill", "--dry-run", "--target", targetDir]);
      expect(code1).toBe(0);
      expect(stderrChunks).toEqual([]);

      // Debug mode: sanitized single-line stderr notice, still fails open
      vi.stubEnv("BUZZ_TRACE_UPDATE_DEBUG", "1");
      const code2 = await mockedMain(["install-skill", "--dry-run", "--target", targetDir]);
      expect(code2).toBe(0);
      expect(stderrChunks.join("")).toContain("[self-update] unexpected hook error: boom");
      expect(stderrChunks.join("")).not.toContain("\x1b");
    } finally {
      vi.doUnmock("../src/self-update/index.js");
      vi.resetModules();
    }
  });

  it("re-exports self-update and skill-sync APIs from src/index.ts", () => {
    expect(typeof pkgExports.readPackageMetadata).toBe("function");
    expect(typeof pkgExports.runSelfUpdate).toBe("function");
    expect(typeof pkgExports.runSelfUpdateCommand).toBe("function");
    expect(typeof pkgExports.detectInstalledGlobalTargets).toBe("function");
    expect(typeof pkgExports.syncInstalledGlobalSkills).toBe("function");
    expect(typeof pkgExports.runPostinstallSkillSync).toBe("function");
    expect(typeof pkgExports.evaluatePostinstallPolicy).toBe("function");
    expect(typeof pkgExports.evaluateRuntimeSkillSyncPolicy).toBe("function");
  });
});
