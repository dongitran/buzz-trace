import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSkillSyncDebugLogger,
  evaluatePostinstallPolicy,
  evaluateRuntimeSkillSyncPolicy,
  runPostinstallSkillSync,
  syncInstalledGlobalSkills,
  syncSkillDirectoryToTarget,
  type SkillSyncFsOps,
} from "../src/skill-sync/index.js";

const IS_WIN = process.platform === "win32";
const HOST_PLATFORM = process.platform;

function mkdir(target: string): void {
  fs.mkdirSync(target, { recursive: true });
}

function writeFile(target: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, "utf8");
  if (mode !== undefined) {
    fs.chmodSync(target, mode);
  }
}

function createSampleSkillSource(sourceDir: string, versionTag = "v1"): void {
  writeFile(
    path.join(sourceDir, "SKILL.md"),
    `---\nname: buzz-trace\ndescription: Use when debugging ${versionTag}\n---\n# Buzz Trace ${versionTag}\n`,
  );
  writeFile(path.join(sourceDir, "references", "guide.md"), `Reference guide ${versionTag}\n`);
  writeFile(path.join(sourceDir, "scripts", "helper.sh"), `#!/bin/sh\necho ${versionTag}\n`, 0o755);
}

describe("skill-sync engine", () => {
  let tmpDir: string;
  let sourceDir: string;
  let fakeHome: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-sync-"));
    sourceDir = path.join(tmpDir, "pkg", "skills", "buzz-trace");
    fakeHome = path.join(tmpDir, "home");
    createSampleSkillSource(sourceDir, "v1");
    mkdir(fakeHome);
  });

  afterEach(() => {
    // Restore permissions in case a read-only test left a 0o555 directory behind.
    try {
      const walkRestore = (dir: string): void => {
        try {
          fs.chmodSync(dir, 0o755);
        } catch {
          return;
        }
        for (const entry of fs.readdirSync(dir)) {
          const full = path.join(dir, entry);
          const stat = fs.lstatSync(full);
          if (stat.isDirectory()) {
            walkRestore(full);
          }
        }
      };
      walkRestore(tmpDir);
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("installs into existing agent root without skills/, updates outdated copies, prunes stale files, and is idempotent", () => {
    const codexRoot = path.join(fakeHome, ".codex");
    mkdir(codexRoot);
    // Add a symlink inside sourceDir to verify symlink traversal is skipped during copy.
    fs.symlinkSync(
      path.join(tmpDir, "outside-secret"),
      path.join(sourceDir, "ignored-link"),
      IS_WIN ? "junction" : "dir",
    );

    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      // 1. Fresh install creates .codex/skills/buzz-trace and copies nested files
      const first = syncInstalledGlobalSkills({
        sourceDir,
        homeDir: fakeHome,
        env: {},
        platform: HOST_PLATFORM,
      });
      expect(first.ok).toBe(true);
      expect(first.detectedCount).toBe(1);
      expect(first.summary.installed).toBe(1);
      expect(first.results[0].status).toBe("installed");

      const installedDir = path.join(codexRoot, "skills", "buzz-trace");
      expect(fs.readFileSync(path.join(installedDir, "SKILL.md"), "utf8")).toContain("v1");
      expect(fs.readFileSync(path.join(installedDir, "references", "guide.md"), "utf8")).toContain(
        "v1",
      );
      expect(fs.existsSync(path.join(installedDir, "ignored-link"))).toBe(false);

      // 2. Identical repeat run returns up-to-date with zero disk writes (inode and mtime unchanged)
      const statBefore = fs.statSync(path.join(installedDir, "SKILL.md"));
      const second = syncInstalledGlobalSkills({
        sourceDir,
        homeDir: fakeHome,
        env: {},
        platform: HOST_PLATFORM,
      });
      expect(second.ok).toBe(true);
      expect(second.summary.upToDate).toBe(1);
      expect(second.results[0].status).toBe("up-to-date");

      const statAfter = fs.statSync(path.join(installedDir, "SKILL.md"));
      expect(statAfter.ino).toBe(statBefore.ino);
      expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);

      // 3. Outdated copy + stale file & stale dir are replaced and pruned
      writeFile(path.join(installedDir, "stale.txt"), "old junk");
      writeFile(path.join(installedDir, "stale-dir", "old.md"), "old nested");
      createSampleSkillSource(sourceDir, "v2");

      const third = syncInstalledGlobalSkills({
        sourceDir,
        homeDir: fakeHome,
        env: {},
        platform: HOST_PLATFORM,
      });
      expect(third.ok).toBe(true);
      expect(third.summary.updated).toBe(1);
      expect(third.results[0].status).toBe("updated");
      expect(fs.readFileSync(path.join(installedDir, "SKILL.md"), "utf8")).toContain("v2");
      expect(fs.existsSync(path.join(installedDir, "stale.txt"))).toBe(false);
      expect(fs.existsSync(path.join(installedDir, "stale-dir"))).toBe(false);

      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(consoleLogSpy).not.toHaveBeenCalled();
    } finally {
      stdoutSpy.mockRestore();
      consoleLogSpy.mockRestore();
    }
  });

  it("replaces symlinks pointing to sourceDir or dangling targets with standalone copies without harming source", () => {
    const claudeSkills = path.join(fakeHome, ".claude", "skills");
    const cursorSkills = path.join(fakeHome, ".cursor", "skills");
    mkdir(claudeSkills);
    mkdir(cursorSkills);

    const claudeLink = path.join(claudeSkills, "buzz-trace");
    const cursorLink = path.join(cursorSkills, "buzz-trace");
    fs.symlinkSync(sourceDir, claudeLink, IS_WIN ? "junction" : "dir");
    fs.symlinkSync(
      path.join(tmpDir, "nonexistent-node-modules", "buzz-trace"),
      cursorLink,
      IS_WIN ? "junction" : "dir",
    );

    const report = syncInstalledGlobalSkills({
      sourceDir,
      homeDir: fakeHome,
      env: {},
      platform: HOST_PLATFORM,
    });

    expect(report.ok).toBe(true);
    expect(report.summary.updated).toBe(2);

    // Source directory must remain completely intact
    expect(fs.readFileSync(path.join(sourceDir, "SKILL.md"), "utf8")).toContain("v1");

    for (const dest of [claudeLink, cursorLink]) {
      const stat = fs.lstatSync(dest);
      expect(stat.isSymbolicLink()).toBe(false);
      expect(stat.isDirectory()).toBe(true);
      expect(fs.readFileSync(path.join(dest, "SKILL.md"), "utf8")).toContain("v1");
    }
  });

  it("preserves a user's shared symlink (absolute or relative) pointing to another active synced agent skills directory", () => {
    const agentsSkills = path.join(fakeHome, ".agents", "skills");
    const claudeSkills = path.join(fakeHome, ".claude", "skills");
    const cursorSkills = path.join(fakeHome, ".cursor", "skills");
    mkdir(agentsSkills);
    mkdir(claudeSkills);
    mkdir(cursorSkills);

    // Symlinks created before .agents/skills/buzz-trace exists yet — engine syncs non-symlinks first.
    const claudeSkillLink = path.join(claudeSkills, "buzz-trace");
    const cursorSkillLink = path.join(cursorSkills, "buzz-trace");
    fs.symlinkSync(
      path.join(agentsSkills, "buzz-trace"),
      claudeSkillLink,
      IS_WIN ? "junction" : "dir",
    );

    let createdRelativeLink = false;
    try {
      fs.symlinkSync(
        path.relative(cursorSkills, path.join(agentsSkills, "buzz-trace")),
        cursorSkillLink,
        "dir",
      );
      createdRelativeLink = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!IS_WIN || code !== "EPERM") {
        throw err;
      }
      // Unprivileged Windows without Developer Mode blocks relative dir symlinks; fall back to
      // removing .cursor so the absolute junction assertion stays exact while mocked coverage
      // tests relative symlinks on every host OS.
      fs.rmSync(path.join(fakeHome, ".cursor"), { recursive: true, force: true });
    }

    const report = syncInstalledGlobalSkills({
      sourceDir,
      homeDir: fakeHome,
      env: {},
      platform: HOST_PLATFORM,
    });

    expect(report.ok).toBe(true);
    expect(report.detectedCount).toBe(createdRelativeLink ? 3 : 2);
    const byId = new Map(report.results.map((r) => [r.agentId, r]));
    expect(byId.get("agents-universal")?.status).toBe("installed");
    expect(byId.get("claude-code")?.status).toBe("preserved-link");
    expect(report.summary.preservedLinks).toBe(createdRelativeLink ? 2 : 1);
    expect(fs.lstatSync(claudeSkillLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(claudeSkillLink, "SKILL.md"), "utf8")).toContain("v1");
    if (createdRelativeLink) {
      expect(byId.get("cursor")?.status).toBe("preserved-link");
      expect(fs.lstatSync(cursorSkillLink).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(path.join(cursorSkillLink, "SKILL.md"), "utf8")).toContain("v1");
    }
  });

  it("preserves shared symlinks during chained 0.7.2 -> 0.8.0 upgrades and rejects non-exact or non-directory targets", () => {
    // 1. Chained upgrade: ~/.claude/skills/buzz-trace -> ../../.agents/skills/buzz-trace
    //    AND ~/.agents/skills/buzz-trace -> <old 0.7.2 pkg>/skills/buzz-trace (dangling)
    const agentsSkills = path.join(fakeHome, ".agents", "skills");
    const claudeSkills = path.join(fakeHome, ".claude", "skills");
    const cursorSkills = path.join(fakeHome, ".cursor", "skills");
    const codexSkills = path.join(fakeHome, ".codex", "skills");
    const otherSkillDir = path.join(agentsSkills, "other-skill");
    mkdir(agentsSkills);
    mkdir(claudeSkills);
    mkdir(cursorSkills);
    mkdir(codexSkills);
    mkdir(otherSkillDir);
    writeFile(path.join(otherSkillDir, "SKILL.md"), "# Other Skill\n");

    const agentsLink = path.join(agentsSkills, "buzz-trace");
    const claudeLink = path.join(claudeSkills, "buzz-trace");
    const cursorLink = path.join(cursorSkills, "buzz-trace");
    const codexLink = path.join(codexSkills, "buzz-trace");

    // 0.7.2 symlink pointing to deleted old package directory
    fs.symlinkSync(
      path.join(tmpDir, "old-pkg-0.7.2", "skills", "buzz-trace"),
      agentsLink,
      IS_WIN ? "junction" : "dir",
    );
    // Shared link from claude -> agents/skills/buzz-trace (relative on POSIX, junction on Windows)
    if (IS_WIN) {
      fs.symlinkSync(agentsLink, claudeLink, "junction");
    } else {
      fs.symlinkSync(path.relative(claudeSkills, agentsLink), claudeLink, "dir");
    }
    // Overly broad / wrong targets that MUST NOT be preserved:
    // cursor -> ~/.agents/skills/other-skill (wrong skill name)
    fs.symlinkSync(otherSkillDir, cursorLink, IS_WIN ? "junction" : "dir");
    // codex -> ~/.agents/skills (parent skills root, not buzz-trace)
    fs.symlinkSync(agentsSkills, codexLink, IS_WIN ? "junction" : "dir");

    const report = syncInstalledGlobalSkills({
      sourceDir,
      homeDir: fakeHome,
      env: {},
      platform: HOST_PLATFORM,
    });

    expect(report.ok).toBe(true);
    const byId = new Map(report.results.map((r) => [r.agentId, r]));
    // Pass 2 materializes ~/.agents/skills/buzz-trace as a standalone copy BEFORE Pass 3 checks claude-code
    expect(byId.get("agents-universal")?.status).toBe("updated");
    expect(fs.lstatSync(agentsLink).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(agentsLink).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(agentsLink, "SKILL.md"), "utf8")).toContain("v1");

    // claude-code's chained symlink is preserved!
    expect(byId.get("claude-code")?.status).toBe("preserved-link");
    expect(fs.lstatSync(claudeLink).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(claudeLink, "SKILL.md"), "utf8")).toContain("v1");

    // cursor (pointing to other-skill) and codex (pointing to skills root) are NOT preserved
    expect(byId.get("cursor")?.status).toBe("updated");
    expect(fs.lstatSync(cursorLink).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(cursorLink, "SKILL.md"), "utf8")).toContain("v1");

    expect(byId.get("codex")?.status).toBe("updated");
    expect(fs.lstatSync(codexLink).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(codexLink, "SKILL.md"), "utf8")).toContain("v1");

    // Also verify a symlink resolving to a regular file at activeDir/buzz-trace is NOT preserved
    const fileDestSkills = path.join(tmpDir, "file-active", "skills");
    const fileDest = path.join(fileDestSkills, "buzz-trace");
    writeFile(fileDest, "regular file pretending to be a skill");
    const linkToFile = path.join(fakeHome, ".grok", "skills", "buzz-trace");
    mkdir(path.dirname(linkToFile));
    const linkToFileRes = syncSkillDirectoryToTarget(sourceDir, linkToFile, {
      platform: HOST_PLATFORM,
      activeSkillsDirs: [fileDestSkills],
      fsOps: {
        lstatSync: (p) => {
          if (p === linkToFile) {
            return {
              isSymbolicLink: () => true,
              isDirectory: () => false,
              isFile: () => false,
              size: 0,
              mode: 0o120777,
            } as unknown as fs.Stats;
          }
          return fs.lstatSync(p);
        },
        readlinkSync: (p) => (p === linkToFile ? fileDest : fs.readlinkSync(p)),
        realpathSync: (p) => (p === linkToFile ? fs.realpathSync(fileDest) : fs.realpathSync(p)),
        unlinkSync: (p) => {
          if (p === linkToFile) {
            return;
          }
          fs.unlinkSync(p);
        },
      },
    });
    expect(linkToFileRes.status).toBe("updated");
  });

  it("handles Windows \\\\?\\ / \\\\?\\UNC\\ extended paths and macOS mixed-case comparisons cleanly", () => {
    // 1. Windows \\?\C:\... self-overwrite detection and shared symlink preservation
    const makeStat = (kind: "dir" | "file" | "link", size = 32): fs.Stats =>
      ({
        isDirectory: () => kind === "dir",
        isFile: () => kind === "file",
        isSymbolicLink: () => kind === "link",
        size,
        mode: 0o644,
      }) as unknown as fs.Stats;

    const winSource = "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\buzz-trace\\skills\\buzz-trace";
    const winOverlapRes = syncSkillDirectoryToTarget(winSource, `\\\\?\\${winSource}`, {
      platform: "win32",
      fsOps: {
        statSync: () => makeStat("dir"),
        lstatSync: (p) => makeStat(p.endsWith("SKILL.md") ? "file" : "dir"),
        realpathSync: (p) => `\\\\?\\${p.replace(/^\\\\\?\\/, "")}`,
      },
    });
    expect(winOverlapRes.status).toBe("skipped");
    expect(winOverlapRes.reason).toContain("overlaps");

    // Windows \\?\unc\... shared symlink preserved when realpathSync returns \\?\UNC\...
    const winClaudeTarget = "C:\\Users\\alice\\.claude\\skills\\buzz-trace";
    const winUncAgentsSkills = "\\\\filesrv\\home\\alice\\.agents\\skills";
    const winUncPreserved = syncSkillDirectoryToTarget(winSource, winClaudeTarget, {
      platform: "win32",
      activeSkillsDirs: [`\\\\?\\unc\\filesrv\\home\\alice\\.agents\\skills`],
      fsOps: {
        statSync: () => makeStat("dir"),
        lstatSync: (p) => {
          if (p.toLowerCase() === winClaudeTarget.toLowerCase()) {
            return makeStat("link");
          }
          return makeStat(p.endsWith("SKILL.md") ? "file" : "dir");
        },
        readlinkSync: () => "\\\\?\\UNC\\filesrv\\home\\alice\\.agents\\skills\\buzz-trace",
        realpathSync: (p) => {
          if (p.toLowerCase() === winClaudeTarget.toLowerCase()) {
            return "\\\\?\\UNC\\filesrv\\home\\alice\\.agents\\skills\\buzz-trace";
          }
          if (p.toLowerCase().startsWith(winUncAgentsSkills.toLowerCase())) {
            return `\\\\?\\UNC\\${p.slice(2)}`;
          }
          return `\\\\?\\${p.replace(/^\\\\\?\\/, "")}`;
        },
      },
    });
    expect(winUncPreserved.status).toBe("preserved-link");

    // 2. macOS (darwin) mixed-case self-overwrite detection
    const macSource = "/Users/Alice/pkg/skills/buzz-trace";
    const macMixedTarget = "/Users/alice/pkg/skills/BUZZ-TRACE";
    const macOverlapRes = syncSkillDirectoryToTarget(macSource, macMixedTarget, {
      platform: "darwin",
      fsOps: {
        statSync: () => makeStat("dir"),
        lstatSync: (p) => makeStat(p.endsWith("SKILL.md") ? "file" : "dir"),
        realpathSync: (p) => p,
      },
    });
    expect(macOverlapRes.status).toBe("skipped");
    expect(macOverlapRes.reason).toContain("overlaps");

    // 3. Pure fsOps relative shared symlink preservation (works deterministically on unprivileged Windows)
    const relTarget = "C:\\Users\\alice\\.cursor\\skills\\buzz-trace";
    const relAgentsSkills = "C:\\Users\\alice\\.agents\\skills";
    const relPreserved = syncSkillDirectoryToTarget(winSource, relTarget, {
      platform: "win32",
      activeSkillsDirs: [relAgentsSkills],
      fsOps: {
        statSync: () => makeStat("dir"),
        lstatSync: (p) => {
          if (p.toLowerCase() === relTarget.toLowerCase()) {
            return makeStat("link");
          }
          return makeStat(p.endsWith("SKILL.md") ? "file" : "dir");
        },
        readlinkSync: () => "..\\..\\.agents\\skills\\buzz-trace",
        realpathSync: (p) =>
          p.toLowerCase() === relTarget.toLowerCase()
            ? `${relAgentsSkills}\\buzz-trace`
            : p,
      },
    });
    expect(relPreserved.status).toBe("preserved-link");
  });

  it("reports failure without throwing when source SKILL.md is missing or empty", () => {
    const emptySource = path.join(tmpDir, "empty-source");
    mkdir(emptySource);
    writeFile(path.join(emptySource, "SKILL.md"), "");

    const targetDir = path.join(fakeHome, ".claude", "skills", "buzz-trace");
    const emptyRes = syncSkillDirectoryToTarget(emptySource, targetDir, {
      platform: HOST_PLATFORM,
    });
    expect(emptyRes.status).toBe("failed");
    expect(emptyRes.error).toContain("non-empty regular file");

    const missingRes = syncSkillDirectoryToTarget(path.join(tmpDir, "no-such-dir"), targetDir, {
      platform: HOST_PLATFORM,
    });
    expect(missingRes.status).toBe("failed");
  });

  it("skips regular files and non-skill directories (including directory named SKILL.md) unless force is true", () => {
    const fileTarget = path.join(fakeHome, ".claude", "skills", "buzz-trace");
    writeFile(fileTarget, "not a directory");

    const nonSkillTarget = path.join(fakeHome, ".cursor", "skills", "buzz-trace");
    writeFile(path.join(nonSkillTarget, "notes.txt"), "user data");

    const dirNamedSkillMd = path.join(fakeHome, ".codex", "skills", "buzz-trace");
    mkdir(path.join(dirNamedSkillMd, "SKILL.md"));

    let fileRes = syncSkillDirectoryToTarget(sourceDir, fileTarget, { platform: HOST_PLATFORM });
    expect(fileRes.status).toBe("skipped");
    expect(fs.readFileSync(fileTarget, "utf8")).toBe("not a directory");

    let dirRes = syncSkillDirectoryToTarget(sourceDir, nonSkillTarget, { platform: HOST_PLATFORM });
    expect(dirRes.status).toBe("skipped");
    expect(fs.readFileSync(path.join(nonSkillTarget, "notes.txt"), "utf8")).toBe("user data");

    let skillMdDirRes = syncSkillDirectoryToTarget(sourceDir, dirNamedSkillMd, {
      platform: HOST_PLATFORM,
    });
    expect(skillMdDirRes.status).toBe("skipped");
    expect(fs.lstatSync(path.join(dirNamedSkillMd, "SKILL.md")).isDirectory()).toBe(true);

    // With force: true all are replaced cleanly
    fileRes = syncSkillDirectoryToTarget(sourceDir, fileTarget, {
      force: true,
      platform: HOST_PLATFORM,
    });
    expect(fileRes.status).toBe("updated");
    expect(fs.lstatSync(fileTarget).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(fileTarget, "SKILL.md"), "utf8")).toContain("v1");

    dirRes = syncSkillDirectoryToTarget(sourceDir, nonSkillTarget, {
      force: true,
      platform: HOST_PLATFORM,
    });
    expect(dirRes.status).toBe("updated");
    expect(fs.existsSync(path.join(nonSkillTarget, "notes.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(nonSkillTarget, "SKILL.md"), "utf8")).toContain("v1");

    skillMdDirRes = syncSkillDirectoryToTarget(sourceDir, dirNamedSkillMd, {
      force: true,
      platform: HOST_PLATFORM,
    });
    expect(skillMdDirRes.status).toBe("updated");
    expect(fs.lstatSync(path.join(dirNamedSkillMd, "SKILL.md")).isFile()).toBe(true);
  });

  it("rejects self-overwrite, ancestor/descendant overlap, root paths, and mismatched basenames", () => {
    // Exact self-overwrite
    expect(
      syncSkillDirectoryToTarget(sourceDir, sourceDir, { platform: HOST_PLATFORM }).status,
    ).toBe("skipped");

    // Descendant inside sourceDir
    const nested = path.join(sourceDir, "sub", "buzz-trace");
    expect(
      syncSkillDirectoryToTarget(sourceDir, nested, { platform: HOST_PLATFORM }).status,
    ).toBe("skipped");

    // Ancestor containing sourceDir
    const ancestorRoot = path.join(tmpDir, "buzz-trace");
    const innerSource = path.join(ancestorRoot, "pkg", "skills", "buzz-trace");
    createSampleSkillSource(innerSource, "v1");
    expect(
      syncSkillDirectoryToTarget(innerSource, ancestorRoot, { platform: HOST_PLATFORM }).status,
    ).toBe("skipped");

    // Wrong basename and root path
    expect(
      syncSkillDirectoryToTarget(sourceDir, path.join(fakeHome, "other-name"), {
        platform: HOST_PLATFORM,
      }).status,
    ).toBe("skipped");
    expect(
      syncSkillDirectoryToTarget(sourceDir, path.parse(tmpDir).root, {
        platform: HOST_PLATFORM,
      }).status,
    ).toBe("skipped");
  });

  it("supports dry-run mode without writing to disk", () => {
    const targetDir = path.join(fakeHome, ".codex", "skills", "buzz-trace");
    const result = syncSkillDirectoryToTarget(sourceDir, targetDir, {
      dryRun: true,
      platform: HOST_PLATFORM,
    });

    expect(result.status).toBe("installed");
    expect(fs.existsSync(targetDir)).toBe(false);
  });

  it("rolls back original directory if the second rename in backup swap fails", () => {
    const targetDir = path.join(fakeHome, ".claude", "skills", "buzz-trace");
    writeFile(path.join(targetDir, "SKILL.md"), "ORIGINAL CONTENT");

    let renameCall = 0;
    const failingFsOps: Partial<SkillSyncFsOps> = {
      renameSync: (oldPath, newPath) => {
        renameCall += 1;
        if (renameCall === 2) {
          const err = new Error("EXDEV simulated swap failure") as NodeJS.ErrnoException;
          err.code = "EXDEV";
          throw err;
        }
        fs.renameSync(oldPath, newPath);
      },
    };

    const result = syncSkillDirectoryToTarget(sourceDir, targetDir, {
      platform: HOST_PLATFORM,
      fsOps: failingFsOps,
    });

    expect(result.status).toBe("failed");
    expect(result.error).toContain("EXDEV");
    // Original content must be fully restored and no temp stage directories left behind
    expect(fs.readFileSync(path.join(targetDir, "SKILL.md"), "utf8")).toBe("ORIGINAL CONTENT");
    const remaining = fs.readdirSync(path.dirname(targetDir));
    expect(remaining).toEqual(["buzz-trace"]);
  });

  it("falls back to in-place per-file sync when directory rename fails with EPERM or EBUSY", () => {
    for (const lockCode of ["EPERM", "EBUSY"] as const) {
      const targetDir = path.join(fakeHome, `.agent-${lockCode}`, "skills", "buzz-trace");
      writeFile(path.join(targetDir, "SKILL.md"), "OLD SKILL");
      writeFile(path.join(targetDir, "stale-file.txt"), "remove me");
      writeFile(path.join(targetDir, "stale-subdir", "nested.txt"), "remove dir");
      // Put a subdirectory obstacle at references/guide.md to verify non-file clearing before write
      mkdir(path.join(targetDir, "references", "guide.md"));

      const chmodCalls: Array<{ path: string; mode: fs.Mode }> = [];
      const lockedFsOps: Partial<SkillSyncFsOps> = {
        renameSync: (oldPath, newPath) => {
          // Simulate Windows directory handle lock on the existing targetDir rename,
          // and also block per-file rename on EBUSY to exercise direct copyFileSync fallback.
          if (oldPath === targetDir || (lockCode === "EBUSY" && newPath.endsWith("SKILL.md"))) {
            const err = new Error(`${lockCode}: locked`) as NodeJS.ErrnoException;
            err.code = lockCode;
            throw err;
          }
          fs.renameSync(oldPath, newPath);
        },
        chmodSync: (p, mode) => {
          chmodCalls.push({ path: p, mode });
          fs.chmodSync(p, mode);
        },
      };

      const result = syncSkillDirectoryToTarget(sourceDir, targetDir, {
        platform: HOST_PLATFORM,
        fsOps: lockedFsOps,
      });

      expect(result.status).toBe("updated");
      expect(fs.readFileSync(path.join(targetDir, "SKILL.md"), "utf8")).toContain("v1");
      expect(fs.readFileSync(path.join(targetDir, "references", "guide.md"), "utf8")).toContain(
        "v1",
      );
      expect(fs.existsSync(path.join(targetDir, "stale-file.txt"))).toBe(false);
      expect(fs.existsSync(path.join(targetDir, "stale-subdir"))).toBe(false);
      if (lockCode === "EBUSY") {
        // Fallback overwrite must chmod target file 0o644 before copyFileSync for Windows read-only files
        expect(
          chmodCalls.some(
            (call) => call.path === path.join(targetDir, "SKILL.md") && call.mode === 0o644,
          ),
        ).toBe(true);
      }
    }
  });

  it("preserves differently-cased entries and ignores locked stale files during in-place sync on case-insensitive FS and WSL DrvFs", () => {
    const runCaseInsensitiveScenario = (
      label: string,
      realTargetDir: string,
      virtualTargetDir: string,
      platform: NodeJS.Platform,
    ): void => {
      writeFile(path.join(realTargetDir, "skill.md"), "OLD LOWERCASE SKILL");
      writeFile(path.join(realTargetDir, "References", "Guide.md"), "OLD MIXED CASE GUIDE");
      writeFile(path.join(realTargetDir, "stale-removable.txt"), "prune me");
      writeFile(path.join(realTargetDir, "stale-locked.txt"), "locked stale leftover");

      const pathMod = platform === "win32" ? path.win32 : path.posix;
      const virtualSkillsDir = pathMod.dirname(virtualTargetDir);
      const realSkillsDir = path.dirname(realTargetDir);
      const toRealPath = (p: string): string => {
        if (p === virtualSkillsDir) {
          return realSkillsDir;
        }
        if (p === virtualTargetDir) {
          return realTargetDir;
        }
        const targetPrefix = `${virtualTargetDir}${pathMod.sep}`;
        if (p.startsWith(targetPrefix)) {
          const relParts = p.slice(targetPrefix.length).split(/[\\/]+/);
          // Resolve existing segments case-insensitively to mimic NTFS/APFS/DrvFs casing preservation.
          let current = realTargetDir;
          for (let i = 0; i < relParts.length; i++) {
            const seg = relParts[i];
            if (fs.existsSync(current) && fs.lstatSync(current).isDirectory()) {
              const match = fs
                .readdirSync(current)
                .find((entry) => entry.toLowerCase() === seg.toLowerCase());
              if (match !== undefined) {
                current = path.join(current, match);
                continue;
              }
            }
            current = path.join(current, ...relParts.slice(i));
            break;
          }
          return current;
        }
        const skillsPrefix = `${virtualSkillsDir}${pathMod.sep}`;
        if (p.startsWith(skillsPrefix)) {
          const relParts = p.slice(skillsPrefix.length).split(/[\\/]+/);
          return path.join(realSkillsDir, ...relParts);
        }
        return p;
      };

      const ciFsOps: Partial<SkillSyncFsOps> = {
        lstatSync: (p) => fs.lstatSync(toRealPath(p)),
        statSync: (p) => fs.statSync(toRealPath(p)),
        realpathSync: (p) => {
          const mapped = toRealPath(p);
          const real = fs.realpathSync(mapped);
          if (real === fs.realpathSync(realTargetDir)) {
            return virtualTargetDir;
          }
          if (real === fs.realpathSync(realSkillsDir)) {
            return virtualSkillsDir;
          }
          return p.startsWith(virtualSkillsDir) ? p : real;
        },
        readdirSync: (p) => fs.readdirSync(toRealPath(p)),
        readFileSync: (p) => fs.readFileSync(toRealPath(p)),
        mkdirSync: (p, opts) => {
          const mapped = toRealPath(p);
          if (mapped === realSkillsDir || fs.existsSync(mapped)) {
            return undefined;
          }
          return fs.mkdirSync(mapped, opts);
        },
        copyFileSync: (src, dest) => fs.copyFileSync(toRealPath(src), toRealPath(dest)),
        chmodSync: (p, mode) => fs.chmodSync(toRealPath(p), mode),
        renameSync: (oldPath, newPath) => {
          // Force directory rename lock -> syncDirectoryInPlace, AND force file rename lock so
          // copyFileSync overwrites existing `skill.md` and `References/Guide.md` preserving casing!
          if (oldPath === virtualTargetDir || newPath.startsWith(`${virtualTargetDir}${pathMod.sep}`)) {
            const err = new Error("EBUSY: simulated lock") as NodeJS.ErrnoException;
            err.code = oldPath === virtualTargetDir ? "EPERM" : "EBUSY";
            throw err;
          }
          fs.renameSync(toRealPath(oldPath), toRealPath(newPath));
        },
        unlinkSync: (p) => {
          if (p.toLowerCase().endsWith("stale-locked.txt")) {
            const err = new Error("EBUSY: stale file locked") as NodeJS.ErrnoException;
            err.code = "EBUSY";
            throw err;
          }
          fs.unlinkSync(toRealPath(p));
        },
        rmSync: (p, opts) => fs.rmSync(toRealPath(p), opts),
      };

      const result = syncSkillDirectoryToTarget(sourceDir, virtualTargetDir, {
        platform,
        fsOps: ciFsOps,
      });

      expect(result.status, label).toBe("updated");
      // Existing differently-cased files MUST survive pruning with updated v1 contents!
      expect(fs.readFileSync(path.join(realTargetDir, "skill.md"), "utf8"), label).toContain("v1");
      expect(
        fs.readFileSync(path.join(realTargetDir, "References", "Guide.md"), "utf8"),
        label,
      ).toContain("v1");
      expect(fs.existsSync(path.join(realTargetDir, "stale-removable.txt")), label).toBe(false);
      // Locked stale leftover is ignored cleanly rather than aborting after live files updated
      expect(fs.existsSync(path.join(realTargetDir, "stale-locked.txt")), label).toBe(true);
    };

    // Case 1: macOS APFS case-insensitive path
    if (!IS_WIN) {
      const apfsTarget = path.join(fakeHome, ".apfs", "skills", "buzz-trace");
      runCaseInsensitiveScenario("darwin-apfs", apfsTarget, apfsTarget, "darwin");

      // Case 2: WSL DrvFs path (/mnt/c/...) on linux host
      const drvfsReal = path.join(fakeHome, ".drvfs", "skills", "buzz-trace");
      runCaseInsensitiveScenario(
        "wsl-drvfs",
        drvfsReal,
        "/mnt/c/Users/alice/.claude/skills/buzz-trace",
        "linux",
      );
    } else {
      // On real Windows NTFS host, test directly with win32
      const ntfsTarget = path.join(fakeHome, ".ntfs", "skills", "buzz-trace");
      runCaseInsensitiveScenario("win32-ntfs", ntfsTarget, ntfsTarget, "win32");
    }
  });

  it("isolates per-target failures so one read-only target does not abort healthy targets", () => {
    const claudeSkills = path.join(fakeHome, ".claude", "skills");
    const codexRoot = path.join(fakeHome, ".codex");
    mkdir(claudeSkills);
    mkdir(codexRoot);

    const runningAsRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const useInjectedEacces = IS_WIN || runningAsRoot;
    if (!useInjectedEacces) {
      fs.chmodSync(claudeSkills, 0o555);
    }

    const report = syncInstalledGlobalSkills({
      sourceDir,
      homeDir: fakeHome,
      env: {},
      platform: HOST_PLATFORM,
      fsOps: useInjectedEacces
        ? {
            mkdirSync: (p, opts) => {
              if (p.toLowerCase().startsWith(claudeSkills.toLowerCase())) {
                const err = new Error("EACCES: read-only") as NodeJS.ErrnoException;
                err.code = "EACCES";
                throw err;
              }
              return fs.mkdirSync(p, opts);
            },
          }
        : undefined,
    });

    expect(report.ok).toBe(false);
    expect(report.detectedCount).toBe(2);
    expect(report.summary.failed).toBe(1);
    expect(report.summary.installed).toBe(1);

    const byId = new Map(report.results.map((r) => [r.agentId, r]));
    expect(byId.get("claude-code")?.status).toBe("failed");
    expect(byId.get("codex")?.status).toBe("installed");
    expect(
      fs.readFileSync(path.join(codexRoot, "skills", "buzz-trace", "SKILL.md"), "utf8"),
    ).toContain("v1");
  });

  it("emits sanitized debug diagnostics only to stderr when debug env flags are truthy", () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    try {
      mkdir(path.join(fakeHome, ".claude"));
      runPostinstallSkillSync({
        packageDir: path.join(tmpDir, "pkg"),
        homeDir: fakeHome,
        env: { BUZZ_TRACE_AUTO_SKILL_SYNC: "off" },
        platform: HOST_PLATFORM,
      });
      expect(stderrSpy).not.toHaveBeenCalled();
      expect(stdoutSpy).not.toHaveBeenCalled();

      runPostinstallSkillSync({
        packageDir: path.join(tmpDir, "pkg"),
        homeDir: fakeHome,
        env: { BUZZ_TRACE_AUTO_SKILL_SYNC: "off", BUZZ_TRACE_SKILL_SYNC_DEBUG: "1" },
        platform: HOST_PLATFORM,
      });
      expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining("postinstall skipped"));
      expect(stdoutSpy).not.toHaveBeenCalled();

      // Debug logger sanitizes ANSI escapes, control chars, bidi overrides, and newlines
      stderrSpy.mockClear();
      const debugLog = createSkillSyncDebugLogger({ BUZZ_TRACE_SKILL_SYNC_DEBUG: "1" });
      debugLog?.("bad\x1b[31mred\nline2\u202espoof");
      expect(stderrSpy).toHaveBeenCalledTimes(1);
      const written = String(stderrSpy.mock.calls[0]?.[0] ?? "");
      expect(written.endsWith("\n")).toBe(true);
      expect(written.slice(0, -1)).not.toContain("\n");
      expect(written).not.toContain("\x1b");
      expect(written).not.toContain("\u202e");

      // Allowed global postinstall syncs detected agents and never throws or writes to stdout
      writeFile(
        path.join(tmpDir, "pkg", "package.json"),
        JSON.stringify({ name: "buzz-trace", version: "0.7.2" }),
      );
      const outcome = runPostinstallSkillSync({
        packageDir: path.join(tmpDir, "pkg"),
        homeDir: fakeHome,
        env: { npm_config_global: "true", BUZZ_TRACE_UPDATE_DEBUG: "yes" },
        platform: HOST_PLATFORM,
        getuid: () => 1000,
      });
      expect(outcome.ran).toBe(true);
      expect(outcome.report?.ok).toBe(true);
      expect(outcome.report?.summary.installed).toBe(1);
      expect(
        fs.readFileSync(path.join(fakeHome, ".claude", "skills", "buzz-trace", "SKILL.md"), "utf8"),
      ).toContain("v1");
      expect(stdoutSpy).not.toHaveBeenCalled();

      // Fail-open when policy probe throws unexpectedly
      const failedSafely = runPostinstallSkillSync({
        packageDir: path.join(tmpDir, "pkg"),
        homeDir: fakeHome,
        env: {},
        platform: HOST_PLATFORM,
        getuid: () => 1000,
        exists: () => {
          throw new Error("unexpected probe error");
        },
      });
      expect(failedSafely.ran).toBe(false);
      expect(failedSafely.reason).toContain("unexpected probe error");
    } finally {
      stderrSpy.mockRestore();
      stdoutSpy.mockRestore();
    }
  });
});

describe("skill-sync policies", () => {
  describe("evaluatePostinstallPolicy", () => {
    const noGit = () => false;

    it("honors explicit BUZZ_TRACE_AUTO_SKILL_SYNC on/off overrides", () => {
      for (const offVal of ["off", "0", "false", "no", "never", "disabled", " OFF "]) {
        const res = evaluatePostinstallPolicy({
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: { BUZZ_TRACE_AUTO_SKILL_SYNC: offVal, npm_config_global: "true" },
          platform: "linux",
          exists: noGit,
        });
        expect(res.allow, offVal).toBe(false);
      }

      for (const onVal of ["on", "1", "true", "yes", "always", " ON "]) {
        const res = evaluatePostinstallPolicy({
          packageDir: "/workspace/local-project/node_modules/buzz-trace",
          env: { BUZZ_TRACE_AUTO_SKILL_SYNC: onVal, CI: "1", VITEST: "1", NODE_ENV: "test" },
          platform: "linux",
          getuid: () => 1000,
          exists: () => true,
        });
        expect(res.allow, onVal).toBe(true);
      }

      // P1-3: explicit BUZZ_TRACE_AUTO_SKILL_SYNC=on MUST still be denied under dry-run and POSIX sudo
      expect(
        evaluatePostinstallPolicy({
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: {
            BUZZ_TRACE_AUTO_SKILL_SYNC: "on",
            npm_config_dry_run: "true",
            npm_config_global: "true",
          },
          platform: "linux",
          getuid: () => 1000,
          exists: noGit,
        }).allow,
      ).toBe(false);

      expect(
        evaluatePostinstallPolicy({
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: {
            BUZZ_TRACE_AUTO_SKILL_SYNC: "on",
            NPM_CONFIG_DRY_RUN: "true",
            npm_config_global: "true",
          },
          platform: "linux",
          getuid: () => 1000,
          exists: noGit,
        }).allow,
      ).toBe(false);

      expect(
        evaluatePostinstallPolicy({
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: {
            BUZZ_TRACE_AUTO_SKILL_SYNC: "on",
            SUDO_USER: "alice",
            npm_config_global: "true",
          },
          platform: "linux",
          getuid: () => 0,
          exists: noGit,
        }).allow,
      ).toBe(false);

      expect(
        evaluatePostinstallPolicy({
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: {
            BUZZ_TRACE_AUTO_SKILL_SYNC: "on",
            HOME: "/home/alice",
            npm_config_global: "true",
          },
          platform: "linux",
          homeDir: "/home/alice",
          getuid: () => 0,
          statSync: () => ({ uid: 1000 }),
          exists: noGit,
        }).allow,
      ).toBe(false);
    });

    it("allows global installs across npm, pnpm, yarn, bun, and volta", () => {
      expect(
        evaluatePostinstallPolicy({
          packageDir: "/custom/path/buzz-trace",
          env: { npm_config_global: "true" },
          platform: "linux",
          getuid: () => 1000,
          exists: noGit,
        }).allow,
      ).toBe(true);

      expect(
        evaluatePostinstallPolicy({
          packageDir: "/custom/path/buzz-trace",
          env: { NPM_CONFIG_GLOBAL: "true" },
          platform: "linux",
          getuid: () => 1000,
          exists: noGit,
        }).allow,
      ).toBe(true);

      expect(
        evaluatePostinstallPolicy({
          packageDir: "/custom/path/buzz-trace",
          env: { YARN_GLOBAL: "true" },
          platform: "linux",
          getuid: () => 1000,
          exists: noGit,
        }).allow,
      ).toBe(true);

      const globalCases: Array<{
        label: string;
        packageDir: string;
        platform: NodeJS.Platform;
        env?: NodeJS.ProcessEnv;
      }> = [
        {
          label: "POSIX npm global",
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          platform: "linux",
        },
        {
          label: "Windows npm global",
          packageDir: "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\buzz-trace",
          platform: "win32",
        },
        {
          label: "pnpm global layout",
          packageDir:
            "/home/alice/.local/share/pnpm/global/5/.pnpm/buzz-trace@0.7.2/node_modules/buzz-trace",
          platform: "linux",
        },
        {
          label: "pnpm PNPM_HOME",
          packageDir: "/opt/pnpm-home/global/5/node_modules/buzz-trace",
          platform: "linux",
          env: { PNPM_HOME: "/opt/pnpm-home" },
        },
        {
          label: "yarn ~/.config/yarn/global",
          packageDir: "/home/alice/.config/yarn/global/node_modules/buzz-trace",
          platform: "linux",
        },
        {
          label: "yarn ~/.yarn/global",
          packageDir: "/home/alice/.yarn/global/node_modules/buzz-trace",
          platform: "linux",
        },
        {
          label: "bun global layout",
          packageDir: "/home/alice/.bun/install/global/node_modules/buzz-trace",
          platform: "linux",
        },
        {
          label: "bun BUN_INSTALL",
          packageDir: "/opt/bun/install/global/node_modules/buzz-trace",
          platform: "linux",
          env: { BUN_INSTALL: "/opt/bun" },
        },
        {
          label: "volta layout",
          packageDir: "/home/alice/.volta/tools/image/packages/buzz-trace/lib/node_modules/buzz-trace",
          platform: "linux",
        },
        {
          label: "volta VOLTA_HOME",
          packageDir: "/opt/volta/tools/image/packages/buzz-trace",
          platform: "linux",
          env: { VOLTA_HOME: "/opt/volta" },
        },
      ];

      for (const tc of globalCases) {
        const res = evaluatePostinstallPolicy({
          packageDir: tc.packageDir,
          env: tc.env ?? {},
          platform: tc.platform,
          getuid: () => 1000,
          exists: noGit,
        });
        expect(res.allow, tc.label).toBe(true);
      }
    });

    it("denies local installs, ephemeral runners, git checkouts, CI/test/dry-run, and POSIX sudo", () => {
      const deniedCases: Array<{
        label: string;
        packageDir: string;
        env: NodeJS.ProcessEnv;
        platform?: NodeJS.Platform;
        homeDir?: string;
        getuid?: () => number;
        statSync?: (p: string) => { readonly uid: number };
        exists?: (p: string) => boolean;
      }> = [
        {
          label: "local project install",
          packageDir: "/home/alice/my-app/node_modules/buzz-trace",
          env: {},
        },
        {
          label: "npx cache",
          packageDir: "/home/alice/.npm/_npx/12345/node_modules/buzz-trace",
          env: { npm_config_global: "true" },
        },
        {
          label: "yarn/pnpm dlx-",
          packageDir: "/tmp/dlx-9876/node_modules/buzz-trace",
          env: { npm_config_global: "true" },
        },
        {
          label: "pnpm/dlx",
          packageDir: "/home/alice/.cache/pnpm/dlx/abc/node_modules/buzz-trace",
          env: { npm_config_global: "true" },
        },
        {
          label: "pnpm-cache/dlx",
          packageDir: "C:\\Users\\alice\\AppData\\Local\\pnpm-cache\\dlx\\abc\\node_modules\\buzz-trace",
          platform: "win32",
          env: { NPM_CONFIG_GLOBAL: "true" },
        },
        {
          label: "NPM_CONFIG_DRY_RUN=true",
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: { NPM_CONFIG_DRY_RUN: "true", NPM_CONFIG_GLOBAL: "true" },
        },
        {
          label: "bunx-",
          packageDir: "/tmp/bunx-1000-buzz-trace@latest/node_modules/buzz-trace",
          env: { npm_config_global: "true" },
        },
        {
          label: "git checkout",
          packageDir: "/home/alice/buzz-trace",
          env: { npm_config_global: "true" },
          exists: (p) => p.endsWith("/.git"),
        },
        {
          label: "CI=1",
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: { CI: "1", npm_config_global: "true" },
        },
        {
          label: "VITEST=1",
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: { VITEST: "1", npm_config_global: "true" },
        },
        {
          label: "NODE_ENV=test",
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: { NODE_ENV: "test", npm_config_global: "true" },
        },
        {
          label: "npm_config_dry_run=true",
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: { npm_config_dry_run: "true", npm_config_global: "true" },
        },
        {
          label: "BUZZ_TRACE_SELF_UPDATE_REEXEC=1",
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: { BUZZ_TRACE_SELF_UPDATE_REEXEC: "1", npm_config_global: "true" },
        },
        {
          label: "BUZZ_TRACE_SELF_UPDATE_REEXEC=1 even when AUTO_SKILL_SYNC=on",
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: {
            BUZZ_TRACE_SELF_UPDATE_REEXEC: "1",
            BUZZ_TRACE_AUTO_SKILL_SYNC: "on",
            npm_config_global: "true",
          },
        },
        {
          label: "POSIX sudo with non-root SUDO_USER",
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: { SUDO_USER: "alice", npm_config_global: "true" },
          getuid: () => 0,
        },
        {
          label: "POSIX sudo with uid 0 and non-root home directory owner (stripped SUDO_USER)",
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: { HOME: "/home/alice", npm_config_global: "true" },
          getuid: () => 0,
          homeDir: "/home/alice",
          statSync: () => ({ uid: 1000 }),
        },
      ];

      for (const tc of deniedCases) {
        const res = evaluatePostinstallPolicy({
          packageDir: tc.packageDir,
          env: tc.env,
          platform: tc.platform ?? "linux",
          homeDir: tc.homeDir,
          getuid: tc.getuid ?? (() => 1000),
          statSync: tc.statSync,
          exists: tc.exists ?? noGit,
        });
        expect(res.allow, tc.label).toBe(false);
      }

      // Container root (uid 0 without SUDO_USER and root-owned /root) is NOT blocked by sudo guard
      expect(
        evaluatePostinstallPolicy({
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: { HOME: "/root", npm_config_global: "true" },
          platform: "linux",
          homeDir: "/root",
          getuid: () => 0,
          statSync: () => ({ uid: 0 }),
          exists: noGit,
        }).allow,
      ).toBe(true);

      // Missing home dir under uid 0 without SUDO_USER fails open (not treated as sudo)
      expect(
        evaluatePostinstallPolicy({
          packageDir: "/usr/local/lib/node_modules/buzz-trace",
          env: { HOME: "/nonexistent-root", npm_config_global: "true" },
          platform: "linux",
          homeDir: "/nonexistent-root",
          getuid: () => 0,
          statSync: () => {
            const err = new Error("ENOENT") as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          },
          exists: noGit,
        }).allow,
      ).toBe(true);
    });
  });

  describe("evaluateRuntimeSkillSyncPolicy", () => {
    it("enforces explicit off, POSIX sudo, and non-manual CI/test guards", () => {
      expect(
        evaluateRuntimeSkillSyncPolicy({ env: {}, platform: "linux", getuid: () => 1000 }).allow,
      ).toBe(true);

      expect(
        evaluateRuntimeSkillSyncPolicy({
          env: { BUZZ_TRACE_AUTO_SKILL_SYNC: "off" },
          platform: "linux",
          getuid: () => 1000,
          manual: true,
        }).allow,
      ).toBe(false);

      expect(
        evaluateRuntimeSkillSyncPolicy({
          env: { SUDO_USER: "alice" },
          platform: "linux",
          getuid: () => 0,
          manual: true,
        }).allow,
      ).toBe(false);

      expect(
        evaluateRuntimeSkillSyncPolicy({
          env: { HOME: "/home/alice" },
          platform: "linux",
          homeDir: "/home/alice",
          getuid: () => 0,
          statSync: () => ({ uid: 1000 }),
          manual: true,
        }).allow,
      ).toBe(false);

      expect(
        evaluateRuntimeSkillSyncPolicy({
          env: { HOME: "/root" },
          platform: "linux",
          homeDir: "/root",
          getuid: () => 0,
          statSync: () => ({ uid: 0 }),
          manual: true,
        }).allow,
      ).toBe(true);

      for (const env of [{ CI: "true" }, { NODE_ENV: "test" }, { VITEST: "1" }]) {
        expect(
          evaluateRuntimeSkillSyncPolicy({
            env,
            platform: "linux",
            getuid: () => 1000,
            manual: false,
          }).allow,
        ).toBe(false);

        expect(
          evaluateRuntimeSkillSyncPolicy({
            env,
            platform: "linux",
            getuid: () => 1000,
            manual: true,
          }).allow,
        ).toBe(true);

        expect(
          evaluateRuntimeSkillSyncPolicy({
            env: { ...env, BUZZ_TRACE_AUTO_SKILL_SYNC: "on" },
            platform: "linux",
            getuid: () => 1000,
            manual: false,
          }).allow,
        ).toBe(true);
      }
    });
  });
});

describe("bin/postinstall.js wrapper", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-postinstall-bin-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("exits 0 with empty stdout and stderr when dist/ is absent", () => {
    const pkgDir = path.join(tmpDir, "unbuilt-pkg");
    const binDir = path.join(pkgDir, "bin");
    mkdir(binDir);
    writeFile(path.join(pkgDir, "package.json"), JSON.stringify({ name: "buzz-trace", type: "module" }));

    const repoPostinstall = path.resolve(process.cwd(), "bin", "postinstall.js");
    const copiedPostinstall = path.join(binDir, "postinstall.js");
    fs.copyFileSync(repoPostinstall, copiedPostinstall);

    const res = spawnSync(process.execPath, [copiedPostinstall], {
      cwd: pkgDir,
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });

    expect(res.status).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");
  });

  it("never exits non-zero and never writes to stdout even if dist entry throws", () => {
    const pkgDir = path.join(tmpDir, "broken-dist-pkg");
    const binDir = path.join(pkgDir, "bin");
    mkdir(binDir);
    writeFile(path.join(pkgDir, "package.json"), JSON.stringify({ name: "buzz-trace", type: "module" }));
    writeFile(
      path.join(pkgDir, "dist", "skill-sync", "postinstall.js"),
      "export function runPostinstallSkillSync() { throw new Error('boom\\x1b[31m\\nline2\\u202e'); }\n",
    );

    const repoPostinstall = path.resolve(process.cwd(), "bin", "postinstall.js");
    const copiedPostinstall = path.join(binDir, "postinstall.js");
    fs.copyFileSync(repoPostinstall, copiedPostinstall);

    const silent = spawnSync(process.execPath, [copiedPostinstall], {
      cwd: pkgDir,
      env: { PATH: process.env.PATH ?? "" },
      encoding: "utf8",
    });
    expect(silent.status).toBe(0);
    expect(silent.stdout).toBe("");
    expect(silent.stderr).toBe("");

    const debug = spawnSync(process.execPath, [copiedPostinstall], {
      cwd: pkgDir,
      env: { PATH: process.env.PATH ?? "", BUZZ_TRACE_SKILL_SYNC_DEBUG: "true" },
      encoding: "utf8",
    });
    expect(debug.status).toBe(0);
    expect(debug.stdout).toBe("");
    expect(debug.stderr).toContain("boom");
    expect(debug.stderr.endsWith("\n")).toBe(true);
    expect(debug.stderr.slice(0, -1)).not.toContain("\n");
    expect(debug.stderr).not.toContain("\x1b");
    expect(debug.stderr).not.toContain("\u202e");
  });
});
