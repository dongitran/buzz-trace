import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  canonicalizePathWithExistingAncestor,
  detectInstalledGlobalTargets,
  detectRuntimeEnvironment,
  expandLeadingTilde,
  isRootPath,
  isWindowsDrvFsPath,
  resolveEnvDir,
  resolveUserHomeDir,
  resolveXdgConfigHome,
  stripWindowsExtendedPrefix,
  tryResolveUserHomeDir,
} from "../src/skill-sync/index.js";

const IS_WIN = process.platform === "win32";
const HOST_PLATFORM = process.platform;

function mkdir(target: string): void {
  fs.mkdirSync(target, { recursive: true });
}

function writeFile(target: string, content = "{}"): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
}

function makeFakeStat(kind: "dir" | "file"): fs.Stats {
  return {
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
    isSymbolicLink: () => false,
  } as unknown as fs.Stats;
}

describe("skill-sync platform helpers", () => {
  describe("detectRuntimeEnvironment", () => {
    it("classifies win32, darwin, linux, wsl, and other platforms accurately", () => {
      expect(detectRuntimeEnvironment({ platform: "win32", env: {} })).toBe("windows");
      expect(detectRuntimeEnvironment({ platform: "darwin", env: {} })).toBe("macos");
      expect(detectRuntimeEnvironment({ platform: "freebsd", env: {} })).toBe("other");
      expect(detectRuntimeEnvironment({ platform: "aix", env: {} })).toBe("other");

      expect(
        detectRuntimeEnvironment({
          platform: "linux",
          env: { WSL_DISTRO_NAME: "Ubuntu" },
          readProcVersion: () => "Linux version 6.8.0-generic",
        }),
      ).toBe("wsl");

      expect(
        detectRuntimeEnvironment({
          platform: "linux",
          env: { WSL_INTEROP: "/run/WSL/123_interop" },
          readProcVersion: () => "Linux version 6.8.0-generic",
        }),
      ).toBe("wsl");

      expect(
        detectRuntimeEnvironment({
          platform: "linux",
          env: {},
          readProcVersion: () => "Linux version 5.15.153.1-microsoft-standard-WSL2",
        }),
      ).toBe("wsl");

      expect(
        detectRuntimeEnvironment({
          platform: "linux",
          env: {},
          readProcVersion: () => "Linux version 6.8.0-45-generic (gcc)",
        }),
      ).toBe("linux");

      expect(
        detectRuntimeEnvironment({
          platform: "linux",
          env: { WSL_DISTRO_NAME: "   ", WSL_INTEROP: "" },
          readProcVersion: () => {
            throw new Error("EACCES");
          },
        }),
      ).toBe("linux");
    });
  });

  describe("isWindowsDrvFsPath", () => {
    it("detects WSL /mnt/<drive> paths with forward or backslashes", () => {
      expect(isWindowsDrvFsPath("/mnt/c")).toBe(true);
      expect(isWindowsDrvFsPath("/mnt/c/")).toBe(true);
      expect(isWindowsDrvFsPath("/mnt/c/Users/alice")).toBe(true);
      expect(isWindowsDrvFsPath("/mnt/D/projects/buzz-trace")).toBe(true);
      expect(isWindowsDrvFsPath("\\mnt\\e\\work")).toBe(true);

      expect(isWindowsDrvFsPath("/mnt/")).toBe(false);
      expect(isWindowsDrvFsPath("/mnt/cdrom")).toBe(false);
      expect(isWindowsDrvFsPath("/home/alice")).toBe(false);
      expect(isWindowsDrvFsPath("C:\\Users\\alice")).toBe(false);
    });
  });

  describe("stripWindowsExtendedPrefix and canonicalizePathWithExistingAncestor", () => {
    it("strips \\\\?\\ and case-insensitive \\\\?\\UNC\\ prefixes cleanly", () => {
      expect(stripWindowsExtendedPrefix("\\\\?\\C:\\Users\\alice")).toBe("C:\\Users\\alice");
      expect(stripWindowsExtendedPrefix("\\\\?\\c:\\Users\\alice\\skills")).toBe(
        "c:\\Users\\alice\\skills",
      );
      expect(stripWindowsExtendedPrefix("\\\\?\\UNC\\server\\share\\skills")).toBe(
        "\\\\server\\share\\skills",
      );
      expect(stripWindowsExtendedPrefix("\\\\?\\unc\\server\\share\\skills")).toBe(
        "\\\\server\\share\\skills",
      );
      expect(stripWindowsExtendedPrefix("C:\\Users\\alice")).toBe("C:\\Users\\alice");
      expect(stripWindowsExtendedPrefix("/home/alice")).toBe("/home/alice");

      expect(
        canonicalizePathWithExistingAncestor(
          "\\\\?\\C:\\Users\\alice\\.agents\\skills\\buzz-trace",
          "win32",
          (p) => {
            if (p.toLowerCase() === "c:\\users\\alice\\.agents\\skills") {
              return "\\\\?\\C:\\Users\\alice\\.agents\\skills";
            }
            const err = new Error("ENOENT") as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          },
        ),
      ).toBe("C:\\Users\\alice\\.agents\\skills\\buzz-trace");

      expect(
        canonicalizePathWithExistingAncestor(
          "\\\\?\\unc\\filesrv\\team\\skills\\buzz-trace",
          "win32",
          (p) => {
            if (p.toLowerCase() === "\\\\filesrv\\team\\skills") {
              return "\\\\?\\UNC\\filesrv\\team\\skills";
            }
            const err = new Error("ENOENT") as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          },
        ),
      ).toBe("\\\\filesrv\\team\\skills\\buzz-trace");
    });
  });

  describe("isRootPath", () => {
    it("identifies POSIX and Windows filesystem roots", () => {
      expect(isRootPath("/", "linux")).toBe(true);
      expect(isRootPath("///", "linux")).toBe(true);
      expect(isRootPath("/home/alice", "linux")).toBe(false);
      expect(isRootPath("", "linux")).toBe(false);

      expect(isRootPath("C:\\", "win32")).toBe(true);
      expect(isRootPath("C:/", "win32")).toBe(true);
      expect(isRootPath("\\\\?\\C:\\", "win32")).toBe(true);
      expect(isRootPath("\\\\server\\share\\", "win32")).toBe(true);
      expect(isRootPath("\\\\server\\share", "win32")).toBe(true);
      expect(isRootPath("\\\\?\\unc\\server\\share\\", "win32")).toBe(true);
      expect(isRootPath("C:\\Users\\alice", "win32")).toBe(false);
      expect(isRootPath("\\\\server\\share\\alice", "win32")).toBe(false);
    });
  });

  describe("expandLeadingTilde and resolveEnvDir", () => {
    it("expands leading ~ and ~/ on POSIX and also ~\\ on win32 without touching ~user", () => {
      expect(expandLeadingTilde("~", "/home/alice", "linux")).toBe("/home/alice");
      expect(expandLeadingTilde("~/.claude", "/home/alice", "linux")).toBe("/home/alice/.claude");
      expect(expandLeadingTilde("~bob/.claude", "/home/alice", "linux")).toBe("~bob/.claude");
      expect(expandLeadingTilde("~\\foo", "/home/alice", "linux")).toBe("~\\foo");

      expect(expandLeadingTilde("~", "C:\\Users\\alice", "win32")).toBe("C:\\Users\\alice");
      expect(expandLeadingTilde("~/.claude", "C:\\Users\\alice", "win32")).toBe(
        "C:\\Users\\alice\\.claude",
      );
      expect(expandLeadingTilde("~\\.claude\\skills", "C:\\Users\\alice", "win32")).toBe(
        "C:\\Users\\alice\\.claude\\skills",
      );
      expect(expandLeadingTilde("~bob\\.claude", "C:\\Users\\alice", "win32")).toBe(
        "~bob\\.claude",
      );
    });

    it("resolves valid absolute environment directories and rejects blank or relative values", () => {
      expect(resolveEnvDir(undefined, "/home/alice", "linux")).toBeUndefined();
      expect(resolveEnvDir("   ", "/home/alice", "linux")).toBeUndefined();
      expect(resolveEnvDir("relative/dir", "/home/alice", "linux")).toBeUndefined();
      expect(resolveEnvDir(" ~/.claude/../.codex ", "/home/alice", "linux")).toBe(
        "/home/alice/.codex",
      );

      expect(resolveEnvDir("C:\\Users\\alice\\.claude", "C:\\Users\\alice", "win32")).toBe(
        "C:\\Users\\alice\\.claude",
      );
      expect(resolveEnvDir("~/.codex", "C:\\Users\\alice", "win32")).toBe(
        "C:\\Users\\alice\\.codex",
      );
      // Git Bash POSIX path must be rejected on win32
      expect(resolveEnvDir("/c/Users/alice/.claude", "C:\\Users\\alice", "win32")).toBeUndefined();
    });
  });

  describe("resolveUserHomeDir and resolveXdgConfigHome", () => {
    it("follows Windows candidate precedence and rejects Git Bash /c/Users/... and root paths", () => {
      expect(
        resolveUserHomeDir({
          platform: "win32",
          homeDir: "C:\\Users\\explicit",
          env: { USERPROFILE: "C:\\Users\\profile" },
          osHomedir: () => "C:\\Users\\os",
        }),
      ).toBe("C:\\Users\\explicit");

      expect(
        resolveUserHomeDir({
          platform: "win32",
          homeDir: "C:\\",
          env: { USERPROFILE: "C:\\Users\\profile", HOMEDRIVE: "D:", HOMEPATH: "\\Users\\drive" },
          osHomedir: () => "C:\\Users\\os",
        }),
      ).toBe("C:\\Users\\profile");

      expect(
        resolveUserHomeDir({
          platform: "win32",
          env: { USERPROFILE: "C:\\", HOMEDRIVE: "D:", HOMEPATH: "\\Users\\drive" },
          osHomedir: () => "C:\\Users\\os",
        }),
      ).toBe("D:\\Users\\drive");

      // Rejects Git Bash POSIX HOME=/c/Users/alice and falls back to osHomedir
      expect(
        resolveUserHomeDir({
          platform: "win32",
          env: { HOME: "/c/Users/alice" },
          osHomedir: () => "C:\\Users\\alice",
        }),
      ).toBe("C:\\Users\\alice");

      // Accepts genuine Windows absolute HOME when USERPROFILE & HOMEDRIVE+HOMEPATH absent
      expect(
        resolveUserHomeDir({
          platform: "win32",
          env: { HOME: "C:\\Users\\winhome" },
          osHomedir: () => "C:\\Users\\os",
        }),
      ).toBe("C:\\Users\\winhome");

      // Returns undefined (never world-writable os.tmpdir()) when osHomedir throws or is invalid
      expect(
        tryResolveUserHomeDir({
          platform: "win32",
          env: { HOME: "/c/Users/alice" },
          osHomedir: () => {
            throw new Error("no home");
          },
        }),
      ).toBeUndefined();

      expect(
        resolveUserHomeDir({
          platform: "win32",
          env: { HOME: "/c/Users/alice" },
          osHomedir: () => "/c/Users/alice",
        }),
      ).toBeUndefined();

      expect(
        tryResolveUserHomeDir({
          platform: "win32",
          env: {},
          osHomedir: () => "relative\\home",
        }),
      ).toBeUndefined();

      expect(
        tryResolveUserHomeDir({
          platform: "win32",
          env: { USERPROFILE: "\\\\?\\C:\\Users\\extended" },
          osHomedir: () => "C:\\Users\\os",
        }),
      ).toBe("C:\\Users\\extended");
    });

    it("follows POSIX candidate precedence and resolves XDG_CONFIG_HOME", () => {
      expect(
        resolveUserHomeDir({
          platform: "linux",
          homeDir: "/home/explicit",
          env: { HOME: "/home/env" },
          osHomedir: () => "/home/os",
        }),
      ).toBe("/home/explicit");

      expect(
        resolveUserHomeDir({
          platform: "linux",
          homeDir: "/",
          env: { HOME: "/home/env" },
          osHomedir: () => "/home/os",
        }),
      ).toBe("/home/env");

      expect(
        resolveUserHomeDir({
          platform: "linux",
          env: { HOME: "relative/home" },
          osHomedir: () => "/home/os",
        }),
      ).toBe("/home/os");

      // Never falls back to world-writable /tmp or unvalidated relative osHomedir()
      expect(
        tryResolveUserHomeDir({
          platform: "linux",
          env: { HOME: "/" },
          osHomedir: () => "",
        }),
      ).toBeUndefined();

      expect(
        resolveUserHomeDir({
          platform: "linux",
          env: { HOME: "/" },
          osHomedir: () => "relative/os-home",
        }),
      ).toBeUndefined();

      expect(resolveXdgConfigHome("/home/alice", {}, "linux")).toBe("/home/alice/.config");
      expect(
        resolveXdgConfigHome("/home/alice", { XDG_CONFIG_HOME: "~/custom-cfg" }, "linux"),
      ).toBe("/home/alice/custom-cfg");
      expect(
        resolveXdgConfigHome("/home/alice", { XDG_CONFIG_HOME: "relative-cfg" }, "linux"),
      ).toBe("/home/alice/.config");
      expect(resolveXdgConfigHome("C:\\Users\\alice", {}, "win32")).toBe(
        "C:\\Users\\alice\\.config",
      );
    });
  });
});

describe("detectInstalledGlobalTargets", () => {
  let tmpDir: string;
  let fakeHome: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-registry-"));
    fakeHome = path.join(tmpDir, "home");
    mkdir(fakeHome);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns empty array on an empty home directory and creates zero directories", () => {
    const targets = detectInstalledGlobalTargets({
      homeDir: fakeHome,
      env: {},
      platform: HOST_PLATFORM,
    });

    expect(targets).toEqual([]);
    expect(fs.readdirSync(fakeHome)).toEqual([]);
  });

  it("detects every supported agent when installed and ignores uninstalled agents", () => {
    const dirsToCreate = [
      ".claude",
      ".gemini/config",
      ".gemini/antigravity/skills",
      ".gemini/antigravity-cli/skills/buzz-trace",
      ".codex",
      ".cursor",
      ".grok",
      ".codeium/windsurf",
      ".windsurf",
      ".copilot",
      ".config/opencode",
      ".opencode",
      ".cline",
      ".roo",
      ".kiro",
      ".config/amp",
      ".config/goose",
      ".factory",
      ".openhands",
      ".trae",
      ".trae-cn",
      ".kilo",
      ".kilocode",
      ".augment",
      ".continue",
      ".junie",
      ".qwen",
      ".vibe",
      ".agents",
    ];
    for (const rel of dirsToCreate) {
      mkdir(path.join(fakeHome, rel));
    }
    writeFile(path.join(fakeHome, ".gemini", "settings.json"), '{"theme":"dark"}');

    const targets = detectInstalledGlobalTargets({
      homeDir: fakeHome,
      env: {},
      platform: HOST_PLATFORM,
    });

    const ids = targets.map((t) => t.agentId);
    expect(ids).toEqual([
      "claude-code",
      "antigravity",
      "antigravity-legacy",
      "antigravity-cli",
      "codex",
      "cursor",
      "grok",
      "gemini-cli",
      "windsurf",
      "windsurf-home",
      "github-copilot",
      "opencode",
      "opencode-home",
      "cline",
      "roo",
      "kiro-cli",
      "amp",
      "goose",
      "droid",
      "openhands",
      "trae",
      "trae-cn",
      "kilo",
      "kilo-legacy",
      "augment",
      "continue",
      "junie",
      "qwen-code",
      "mistral-vibe",
      "agents-universal",
    ]);

    const amp = targets.find((t) => t.agentId === "amp");
    expect(amp).toEqual({
      agentId: "amp",
      displayName: "Amp",
      detectedRoot: path.join(fakeHome, ".config", "amp"),
      skillsDir: path.join(fakeHome, ".config", "agents", "skills"),
      skillDestDir: path.join(fakeHome, ".config", "agents", "skills", "buzz-trace"),
    });
  });

  it("disambiguates Antigravity layouts from Gemini CLI without false positives", () => {
    // Only ~/.gemini/config exists -> antigravity ONLY (not gemini-cli, not legacy, not cli)
    mkdir(path.join(fakeHome, ".gemini", "config"));
    let targets = detectInstalledGlobalTargets({
      homeDir: fakeHome,
      env: {},
      platform: HOST_PLATFORM,
    });
    expect(targets.map((t) => t.agentId)).toEqual(["antigravity"]);
    expect(targets[0].skillDestDir).toBe(
      path.join(fakeHome, ".gemini", "config", "skills", "buzz-trace"),
    );

    // Replace with only ~/.gemini/antigravity (no ~/.gemini/config) -> antigravity + antigravity-legacy, NO gemini-cli
    fs.rmSync(path.join(fakeHome, ".gemini"), { recursive: true, force: true });
    mkdir(path.join(fakeHome, ".gemini", "antigravity"));
    targets = detectInstalledGlobalTargets({ homeDir: fakeHome, env: {}, platform: HOST_PLATFORM });
    expect(targets.map((t) => t.agentId)).toEqual(["antigravity", "antigravity-legacy"]);

    // Adding ~/.gemini/config suppresses antigravity-legacy when antigravity/skills does not exist
    mkdir(path.join(fakeHome, ".gemini", "config"));
    targets = detectInstalledGlobalTargets({ homeDir: fakeHome, env: {}, platform: HOST_PLATFORM });
    expect(targets.map((t) => t.agentId)).toEqual(["antigravity"]);

    // Antigravity CLI detected when ~/.gemini/antigravity-cli/skills/buzz-trace exists (even as dangling symlink)
    mkdir(path.join(fakeHome, ".gemini", "antigravity-cli", "skills"));
    fs.symlinkSync(
      path.join(tmpDir, "missing-target"),
      path.join(fakeHome, ".gemini", "antigravity-cli", "skills", "buzz-trace"),
      IS_WIN ? "junction" : "dir",
    );
    targets = detectInstalledGlobalTargets({ homeDir: fakeHome, env: {}, platform: HOST_PLATFORM });
    expect(targets.map((t) => t.agentId)).toEqual(["antigravity", "antigravity-cli"]);

    // Gemini CLI triggers only on skills dir, settings.json, oauth_creds.json, google_accounts.json, or extensions dir
    fs.rmSync(path.join(fakeHome, ".gemini"), { recursive: true, force: true });
    mkdir(path.join(fakeHome, ".gemini"));
    targets = detectInstalledGlobalTargets({ homeDir: fakeHome, env: {}, platform: HOST_PLATFORM });
    expect(targets).toEqual([]);

    writeFile(path.join(fakeHome, ".gemini", "oauth_creds.json"), "{}");
    targets = detectInstalledGlobalTargets({ homeDir: fakeHome, env: {}, platform: HOST_PLATFORM });
    expect(targets.map((t) => t.agentId)).toEqual(["gemini-cli"]);
    expect(targets[0].skillDestDir).toBe(path.join(fakeHome, ".gemini", "skills", "buzz-trace"));

    fs.rmSync(path.join(fakeHome, ".gemini"), { recursive: true, force: true });
    writeFile(path.join(fakeHome, ".gemini", "google_accounts.json"), "{}");
    targets = detectInstalledGlobalTargets({ homeDir: fakeHome, env: {}, platform: HOST_PLATFORM });
    expect(targets.map((t) => t.agentId)).toEqual(["gemini-cli"]);

    fs.rmSync(path.join(fakeHome, ".gemini"), { recursive: true, force: true });
    mkdir(path.join(fakeHome, ".gemini", "extensions"));
    targets = detectInstalledGlobalTargets({ homeDir: fakeHome, env: {}, platform: HOST_PLATFORM });
    expect(targets.map((t) => t.agentId)).toEqual(["gemini-cli"]);

    fs.rmSync(path.join(fakeHome, ".gemini"), { recursive: true, force: true });
    mkdir(path.join(fakeHome, ".gemini", "skills"));
    targets = detectInstalledGlobalTargets({ homeDir: fakeHome, env: {}, platform: HOST_PLATFORM });
    expect(targets.map((t) => t.agentId)).toEqual(["gemini-cli"]);

    // GEMINI_CLI_HOME redirects Gemini CLI probe to <GEMINI_CLI_HOME>/.gemini and still ignores bare .gemini
    fs.rmSync(path.join(fakeHome, ".gemini"), { recursive: true, force: true });
    const customGeminiHome = path.join(tmpDir, "custom-gemini-home");
    mkdir(path.join(customGeminiHome, ".gemini"));
    targets = detectInstalledGlobalTargets({
      homeDir: fakeHome,
      env: { GEMINI_CLI_HOME: customGeminiHome },
      platform: HOST_PLATFORM,
    });
    expect(targets).toEqual([]);

    writeFile(path.join(customGeminiHome, ".gemini", "google_accounts.json"), "{}");
    targets = detectInstalledGlobalTargets({
      homeDir: fakeHome,
      env: { GEMINI_CLI_HOME: customGeminiHome },
      platform: HOST_PLATFORM,
    });
    expect(targets.map((t) => t.agentId)).toEqual(["gemini-cli"]);
    expect(targets[0].skillDestDir).toBe(
      path.join(customGeminiHome, ".gemini", "skills", "buzz-trace"),
    );

    fs.rmSync(path.join(customGeminiHome, ".gemini", "google_accounts.json"));
    mkdir(path.join(customGeminiHome, ".gemini", "extensions"));
    targets = detectInstalledGlobalTargets({
      homeDir: fakeHome,
      env: { GEMINI_CLI_HOME: customGeminiHome },
      platform: HOST_PLATFORM,
    });
    expect(targets.map((t) => t.agentId)).toEqual(["gemini-cli"]);
    expect(targets[0].skillDestDir).toBe(
      path.join(customGeminiHome, ".gemini", "skills", "buzz-trace"),
    );
  });

  it("supports environment variable overrides and BUZZ_TRACE_SKILL_EXTRA_DIRS on host platform", () => {
    const customClaude = path.join(tmpDir, "custom-claude");
    const customCodex = path.join(tmpDir, "custom-codex");
    const customGrok = path.join(tmpDir, "custom-grok");
    const customCopilot = path.join(tmpDir, "custom-copilot");
    const customOpencode = path.join(tmpDir, "custom-opencode");
    const customVibe = path.join(tmpDir, "custom-vibe");
    const customXdg = path.join(tmpDir, "custom-xdg");
    const extraDirA = path.join(tmpDir, "extra-a");
    const extraParentB = path.join(tmpDir, "extra-parent-b");
    const extraMissing = path.join(tmpDir, "does-not-exist");

    for (const d of [
      customClaude,
      customCodex,
      customGrok,
      customCopilot,
      customOpencode,
      customVibe,
      path.join(customXdg, "goose"),
      extraDirA,
      extraParentB,
    ]) {
      mkdir(d);
    }

    const targets = detectInstalledGlobalTargets({
      homeDir: fakeHome,
      platform: HOST_PLATFORM,
      env: {
        CLAUDE_CONFIG_DIR: customClaude,
        CODEX_HOME: customCodex,
        GROK_HOME: customGrok,
        COPILOT_HOME: customCopilot,
        OPENCODE_CONFIG_DIR: customOpencode,
        VIBE_HOME: customVibe,
        XDG_CONFIG_HOME: customXdg,
        BUZZ_TRACE_SKILL_EXTRA_DIRS: [
          extraDirA,
          path.join(extraParentB, "skills", "buzz-trace"),
          extraMissing,
        ].join(path.delimiter),
      },
    });

    const byId = new Map(targets.map((t) => [t.agentId, t]));
    expect(byId.get("claude-code")?.skillDestDir).toBe(
      path.join(customClaude, "skills", "buzz-trace"),
    );
    expect(byId.get("codex")?.skillDestDir).toBe(path.join(customCodex, "skills", "buzz-trace"));
    expect(byId.get("grok")?.skillDestDir).toBe(path.join(customGrok, "skills", "buzz-trace"));
    expect(byId.get("github-copilot")?.skillDestDir).toBe(
      path.join(customCopilot, "skills", "buzz-trace"),
    );
    expect(byId.get("opencode")?.skillDestDir).toBe(
      path.join(customOpencode, "skills", "buzz-trace"),
    );
    expect(byId.get("goose")?.skillDestDir).toBe(
      path.join(customXdg, "goose", "skills", "buzz-trace"),
    );
    expect(byId.get("mistral-vibe")?.skillDestDir).toBe(
      path.join(customVibe, "skills", "buzz-trace"),
    );
    expect(byId.get("extra-1")?.skillDestDir).toBe(path.join(extraDirA, "buzz-trace"));
    expect(byId.get("extra-2")?.skillDestDir).toBe(
      path.join(extraParentB, "skills", "buzz-trace"),
    );
    expect(byId.has("extra-3")).toBe(false);
  });

  it("supports Windows paths, semicolon-separated BUZZ_TRACE_SKILL_EXTRA_DIRS, and case-insensitive dedup", () => {
    const existingDirs = new Set([
      "c:\\users\\alice\\.claude",
      "c:\\users\\alice\\.agents",
      "c:\\users\\alice\\.agents\\skills",
      "d:\\custom-skills",
    ]);

    const targets = detectInstalledGlobalTargets({
      homeDir: "C:\\Users\\alice",
      platform: "win32",
      env: {
        BUZZ_TRACE_SKILL_EXTRA_DIRS:
          "D:\\Custom-Skills;C:\\Users\\alice\\.agents\\skills\\BUZZ-TRACE;C:\\buzz-trace;Z:\\Missing",
      },
      statSync: (p: string) => {
        if (p === "C:\\" || existingDirs.has(p.toLowerCase())) {
          return makeFakeStat("dir");
        }
        const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      realpathSync: (p: string) => {
        if (existingDirs.has(p.toLowerCase())) {
          return `\\\\?\\${p}`;
        }
        const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
    });

    expect(targets.map((t) => t.agentId)).toEqual(["claude-code", "agents-universal", "extra-1"]);
    expect(targets[0].skillDestDir).toBe("C:\\Users\\alice\\.claude\\skills\\buzz-trace");
    expect(targets[2].skillDestDir).toBe("D:\\Custom-Skills\\buzz-trace");
  });

  it("deduplicates mixed-case targets on macOS (darwin) and rejects root paths in BUZZ_TRACE_SKILL_EXTRA_DIRS", () => {
    const existingDirs = new Set([
      "/users/alice/.agents",
      "/users/alice/.agents/skills",
      "/users/alice/custom-skills",
      "/",
    ]);

    const darwinTargets = detectInstalledGlobalTargets({
      homeDir: "/Users/Alice",
      platform: "darwin",
      env: {
        BUZZ_TRACE_SKILL_EXTRA_DIRS:
          "/Users/alice/.agents/skills/BUZZ-TRACE:/Users/ALICE/Custom-Skills:/buzz-trace",
      },
      statSync: (p: string) => {
        if (existingDirs.has(p.toLowerCase())) {
          return makeFakeStat("dir");
        }
        const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      realpathSync: (p: string) => {
        if (existingDirs.has(p.toLowerCase())) {
          return p;
        }
        const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
    });

    expect(darwinTargets.map((t) => t.agentId)).toEqual(["agents-universal", "extra-2"]);
    expect(darwinTargets[1].skillDestDir).toBe("/Users/ALICE/Custom-Skills/buzz-trace");

    // POSIX root skillsDir via /buzz-trace must be rejected on Linux as well
    const linuxTargets = detectInstalledGlobalTargets({
      homeDir: "/home/alice",
      platform: "linux",
      env: { BUZZ_TRACE_SKILL_EXTRA_DIRS: "/buzz-trace" },
      statSync: (p: string) => {
        if (p === "/") {
          return makeFakeStat("dir");
        }
        const err = new Error(`ENOENT: ${p}`) as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      realpathSync: (p: string) => p,
    });
    expect(linuxTargets).toEqual([]);
  });

  it("returns empty array without probing /tmp when user home directory cannot be resolved", () => {
    let probed = false;
    const targets = detectInstalledGlobalTargets({
      // Opposite platform ensures host os.homedir() fails platform absoluteness check.
      platform: IS_WIN ? "linux" : "win32",
      env: {},
      statSync: () => {
        probed = true;
        return makeFakeStat("dir");
      },
    });

    expect(targets).toEqual([]);
    expect(probed).toBe(false);
  });

  it("deduplicates targets whose skills directory symlinks to another agent's skills directory", () => {
    const agentsSkills = path.join(fakeHome, ".agents", "skills");
    const claudeDir = path.join(fakeHome, ".claude");
    mkdir(agentsSkills);
    mkdir(claudeDir);
    fs.symlinkSync(agentsSkills, path.join(claudeDir, "skills"), IS_WIN ? "junction" : "dir");

    const targets = detectInstalledGlobalTargets({
      homeDir: fakeHome,
      env: {},
      platform: HOST_PLATFORM,
    });

    expect(targets).toHaveLength(1);
    expect(targets[0].agentId).toBe("claude-code");
  });
});
