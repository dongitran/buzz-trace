import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireUpdateLock,
  clearFailure,
  DEAD_PID_GRACE_MS,
  DEFAULT_LOCK_STALE_MS,
  EMPTY_UPDATE_STATE,
  ensurePrivateDirSync,
  isPidAlive,
  readUpdateState,
  resolveStateDir,
  resolveStatePaths,
  type UpdateState,
  writeFileAtomicSync,
  writeUpdateState,
} from "../src/self-update/state.js";

const isPosix = process.platform !== "win32";

describe("self-update state store & lock", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-state-test-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("resolveStateDir & resolveStatePaths", () => {
    it("gives precedence to BUZZ_TRACE_STATE_DIR over XDG_CACHE_HOME and homeDir", () => {
      const explicitDir = path.join(tmpDir, "explicit-state");
      const xdgDir = path.join(tmpDir, "xdg-cache");
      const homeDir = path.join(tmpDir, "home");

      expect(
        resolveStateDir(
          {
            BUZZ_TRACE_STATE_DIR: explicitDir,
            XDG_CACHE_HOME: xdgDir,
          },
          homeDir,
        ),
      ).toBe(explicitDir);

      expect(resolveStateDir({ XDG_CACHE_HOME: xdgDir }, homeDir)).toBe(
        path.join(xdgDir, "buzz-trace"),
      );

      expect(resolveStateDir({}, homeDir)).toBe(
        path.join(homeDir, ".cache", "buzz-trace"),
      );
    });

    it("ignores blank and whitespace-only env vars and trims surrounding whitespace", () => {
      const xdgDir = path.join(tmpDir, "xdg-cache");
      const homeDir = path.join(tmpDir, "home");

      expect(
        resolveStateDir(
          {
            BUZZ_TRACE_STATE_DIR: "   \t\n ",
            XDG_CACHE_HOME: `  ${xdgDir}  `,
          },
          homeDir,
        ),
      ).toBe(path.join(xdgDir, "buzz-trace"));

      expect(
        resolveStateDir(
          {
            BUZZ_TRACE_STATE_DIR: "",
            XDG_CACHE_HOME: "   ",
          },
          homeDir,
        ),
      ).toBe(path.join(homeDir, ".cache", "buzz-trace"));
    });

    it("resolves dir, statePath, and lockPath consistently", () => {
      const explicitDir = path.join(tmpDir, "custom-state");
      expect(resolveStatePaths({ BUZZ_TRACE_STATE_DIR: explicitDir }, tmpDir)).toEqual({
        dir: explicitDir,
        statePath: path.join(explicitDir, "update-state.json"),
        lockPath: path.join(explicitDir, "update.lock"),
      });
    });
  });

  describe("ensurePrivateDirSync & writeFileAtomicSync", () => {
    it("creates nested parent directories (0o700) and writes file (0o600) with zero .tmp leftovers", () => {
      const nestedDir = path.join(tmpDir, "nested", "state");
      const targetPath = path.join(nestedDir, "data.json");

      writeFileAtomicSync(targetPath, '{"hello":"world"}\n');

      expect(fs.readFileSync(targetPath, "utf8")).toBe('{"hello":"world"}\n');
      expect(fs.readdirSync(nestedDir)).toEqual(["data.json"]);

      if (isPosix) {
        expect(fs.statSync(nestedDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(targetPath).mode & 0o777).toBe(0o600);
      }
    });

    it("tightens pre-existing directory permissions to 0o700 on POSIX", () => {
      const existingDir = path.join(tmpDir, "loose-dir");
      fs.mkdirSync(existingDir, { mode: 0o755 });
      if (isPosix) {
        fs.chmodSync(existingDir, 0o755);
      }

      ensurePrivateDirSync(existingDir);

      if (isPosix) {
        expect(fs.statSync(existingDir).mode & 0o777).toBe(0o700);
      }
    });

    it("cleans up temporary file when renameSync fails", () => {
      const targetAsDir = path.join(tmpDir, "target-dir");
      fs.mkdirSync(targetAsDir, { recursive: true });

      expect(() => writeFileAtomicSync(targetAsDir, "payload")).toThrow();

      const entries = fs.readdirSync(tmpDir);
      expect(entries).toEqual(["target-dir"]);
    });
  });

  describe("readUpdateState, writeUpdateState & clearFailure", () => {
    it("round-trips all UpdateState fields with private permissions and zero .tmp files", () => {
      const stateDir = path.join(tmpDir, "state");
      const statePath = path.join(stateDir, "update-state.json");
      const fullState: UpdateState = {
        version: 1,
        checkedAt: "2026-12-06T12:00:00.000Z",
        latest: "0.7.1",
        lastFailureAt: "2026-12-06T11:00:00.000Z",
        lastFailureReason: "network timeout",
        notifiedVersion: "0.7.1",
        notifiedAt: "2026-12-06T12:00:01.000Z",
        lastInstall: {
          version: "0.7.1",
          at: "2026-12-06T12:01:00.000Z",
          ok: false,
          reason: "EACCES",
        },
      };

      writeUpdateState(statePath, fullState);

      expect(readUpdateState(statePath)).toEqual(fullState);
      expect(fs.readdirSync(stateDir)).toEqual(["update-state.json"]);
      if (isPosix) {
        expect(fs.statSync(stateDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(statePath).mode & 0o777).toBe(0o600);
      }
    });

    it("returns EMPTY_UPDATE_STATE for missing, corrupt, non-object, or wrong-version files", () => {
      const statePath = path.join(tmpDir, "update-state.json");

      expect(readUpdateState(statePath)).toEqual(EMPTY_UPDATE_STATE);

      const badPayloads = [
        "",
        "{broken json",
        "null",
        "[]",
        '"hello"',
        "42",
        JSON.stringify({ version: 2, latest: "0.9.0" }),
        JSON.stringify({ version: "1", latest: "0.9.0" }),
        JSON.stringify({ latest: "0.9.0" }),
      ];

      for (const payload of badPayloads) {
        fs.writeFileSync(statePath, payload, "utf8");
        expect(readUpdateState(statePath)).toEqual({ version: 1 });
      }
    });

    it("drops individually malformed fields while preserving valid sibling fields", () => {
      const statePath = path.join(tmpDir, "update-state.json");
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          checkedAt: "2026-12-06T12:00:00.000Z",
          latest: 71,
          lastFailureAt: "   ",
          lastFailureReason: "offline",
          notifiedVersion: null,
          notifiedAt: "2026-12-06T12:05:00.000Z",
          lastInstall: {
            version: "0.7.1",
            at: "2026-12-06T12:01:00.000Z",
            // ok missing
          },
          unexpectedExtra: "ignored",
        }),
        "utf8",
      );

      expect(readUpdateState(statePath)).toStrictEqual({
        version: 1,
        checkedAt: "2026-12-06T12:00:00.000Z",
        lastFailureReason: "offline",
        notifiedAt: "2026-12-06T12:05:00.000Z",
      });
    });

    it("drops malformed lastInstall.reason while keeping valid lastInstall fields", () => {
      const statePath = path.join(tmpDir, "update-state.json");
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          lastInstall: {
            version: "0.7.1",
            at: "2026-12-06T12:01:00.000Z",
            ok: true,
            reason: 123,
          },
        }),
        "utf8",
      );

      expect(readUpdateState(statePath)).toStrictEqual({
        version: 1,
        lastInstall: {
          version: "0.7.1",
          at: "2026-12-06T12:01:00.000Z",
          ok: true,
        },
      });
    });

    it("clearFailure removes failure fields without mutating the input object", () => {
      const original: UpdateState = {
        version: 1,
        checkedAt: "2026-12-06T12:00:00.000Z",
        latest: "0.7.1",
        lastFailureAt: "2026-12-06T11:00:00.000Z",
        lastFailureReason: "ETIMEDOUT",
        notifiedVersion: "0.7.1",
      };

      const cleared = clearFailure(original);

      expect(cleared).toStrictEqual({
        version: 1,
        checkedAt: "2026-12-06T12:00:00.000Z",
        latest: "0.7.1",
        notifiedVersion: "0.7.1",
      });
      expect(original.lastFailureAt).toBe("2026-12-06T11:00:00.000Z");
      expect(original.lastFailureReason).toBe("ETIMEDOUT");
    });

    it("round-trips skillSyncedVersion cleanly while still rejecting version: 2 and unknown keys", () => {
      const statePath = path.join(tmpDir, "skill-sync-state", "update-state.json");
      const withSkillSync: UpdateState = {
        version: 1,
        checkedAt: "2026-12-06T12:00:00.000Z",
        latest: "0.8.0",
        skillSyncedVersion: "0.8.0",
        lastFailureAt: "2026-12-06T11:00:00.000Z",
        lastFailureReason: "offline",
      };

      writeUpdateState(statePath, withSkillSync);
      expect(readUpdateState(statePath)).toStrictEqual(withSkillSync);
      expect(clearFailure(readUpdateState(statePath))).toStrictEqual({
        version: 1,
        checkedAt: "2026-12-06T12:00:00.000Z",
        latest: "0.8.0",
        skillSyncedVersion: "0.8.0",
      });

      // Preserves valid skillSyncedVersion while stripping unknown keys and dropping malformed fields
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          version: 1,
          skillSyncedVersion: "0.8.0",
          unknownExtra: "stripped",
        }),
        "utf8",
      );
      expect(readUpdateState(statePath)).toStrictEqual({
        version: 1,
        skillSyncedVersion: "0.8.0",
      });

      // Rejects blank / non-string skillSyncedVersion and version: 2
      fs.writeFileSync(
        statePath,
        JSON.stringify({ version: 1, skillSyncedVersion: "   " }),
        "utf8",
      );
      expect(readUpdateState(statePath)).toStrictEqual({ version: 1 });

      fs.writeFileSync(
        statePath,
        JSON.stringify({ version: 2, skillSyncedVersion: "0.8.0" }),
        "utf8",
      );
      expect(readUpdateState(statePath)).toStrictEqual(EMPTY_UPDATE_STATE);
    });
  });

  describe("isPidAlive", () => {
    it("returns true for process.pid and false for 0, negative, and non-integer pids", () => {
      expect(isPidAlive(process.pid)).toBe(true);
      expect(isPidAlive(0)).toBe(false);
      expect(isPidAlive(-1)).toBe(false);
      expect(isPidAlive(1.5)).toBe(false);
      expect(isPidAlive(Number.NaN)).toBe(false);
      expect(isPidAlive(Number.POSITIVE_INFINITY)).toBe(false);
    });

    it("returns false for an exited child process pid and true when kill throws EPERM", () => {
      const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      expect(child.pid).toBeTypeOf("number");
      if (child.pid !== undefined) {
        expect(isPidAlive(child.pid)).toBe(false);
      }

      vi.spyOn(process, "kill").mockImplementation(() => {
        const err = new Error("EPERM") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      });
      expect(isPidAlive(12345)).toBe(true);
    });
  });

  describe("acquireUpdateLock", () => {
    it("acquires lock with { pid, token, at } JSON and 0o600 mode, blocks while live, and re-acquires after release", () => {
      const lockDir = path.join(tmpDir, "locks");
      const lockPath = path.join(lockDir, "update.lock");
      const t0 = new Date("2026-12-06T12:00:00.000Z");

      const first = acquireUpdateLock(lockPath, { now: t0 });
      expect(first.status).toBe("acquired");
      if (first.status !== "acquired") {
        throw new Error("expected acquired");
      }

      const content = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
        pid: number;
        token: string;
        at: string;
      };
      expect(content.pid).toBe(process.pid);
      expect(typeof content.token).toBe("string");
      expect(content.token.length).toBeGreaterThan(8);
      expect(content.at).toBe("2026-12-06T12:00:00.000Z");

      if (isPosix) {
        expect(fs.statSync(lockDir).mode & 0o777).toBe(0o700);
        expect(fs.statSync(lockPath).mode & 0o777).toBe(0o600);
      }

      const second = acquireUpdateLock(lockPath, {
        now: new Date(t0.getTime() + 1_000),
      });
      expect(second.status).toBe("busy");

      first.release();
      expect(fs.existsSync(lockPath)).toBe(false);

      // Calling release a second time must be a safe no-op
      first.release();

      const third = acquireUpdateLock(lockPath, {
        now: new Date(t0.getTime() + 2_000),
      });
      expect(third.status).toBe("acquired");
      if (third.status === "acquired") {
        third.release();
      }
    });

    it("verifies token ownership on release() and does not unlink a replaced lock", () => {
      const lockPath = path.join(tmpDir, "update.lock");
      const t0 = new Date("2026-12-06T12:00:00.000Z");

      const original = acquireUpdateLock(lockPath, { now: t0 });
      expect(original.status).toBe("acquired");
      if (original.status !== "acquired") {
        throw new Error("expected acquired");
      }

      const replacementPayload = JSON.stringify({
        pid: process.pid,
        token: "replacement-owner-token",
        at: new Date(t0.getTime() + 500).toISOString(),
      });
      fs.writeFileSync(lockPath, replacementPayload, "utf8");

      // Original holder calling release() MUST NOT unlink replacement lock
      original.release();

      expect(fs.existsSync(lockPath)).toBe(true);
      expect(JSON.parse(fs.readFileSync(lockPath, "utf8")).token).toBe(
        "replacement-owner-token",
      );
    });

    it("atomically renames and reclaims stale lock older than staleMs without leaving .stale.* files", () => {
      const lockDir = path.join(tmpDir, "stale-lock");
      const lockPath = path.join(lockDir, "update.lock");
      const t0 = new Date("2026-12-06T12:00:00.000Z");

      const first = acquireUpdateLock(lockPath, { now: t0 });
      expect(first.status).toBe("acquired");
      if (first.status !== "acquired") {
        throw new Error("expected acquired");
      }
      const oldToken = (JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string })
        .token;

      // Just before staleMs with live PID -> still busy
      const beforeStale = acquireUpdateLock(lockPath, {
        now: new Date(t0.getTime() + DEFAULT_LOCK_STALE_MS - 1),
        isPidAliveImpl: () => true,
      });
      expect(beforeStale.status).toBe("busy");

      // At/past staleMs even with live PID -> reclaimed cleanly
      const reclaimed = acquireUpdateLock(lockPath, {
        now: new Date(t0.getTime() + DEFAULT_LOCK_STALE_MS + 1),
        isPidAliveImpl: () => true,
      });
      expect(reclaimed.status).toBe("acquired");
      if (reclaimed.status !== "acquired") {
        throw new Error("expected reclaimed");
      }

      const newToken = (JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string })
        .token;
      expect(newToken).not.toBe(oldToken);
      expect(fs.readdirSync(lockDir)).toEqual(["update.lock"]);

      // Old handle releasing after its stale lock was reclaimed must not remove the new lock
      first.release();
      expect(fs.existsSync(lockPath)).toBe(true);

      reclaimed.release();
      expect(fs.readdirSync(lockDir)).toEqual([]);
    });

    it("enforces deadPidGraceMs before reclaiming dead-PID locks, then reclaims before staleMs", () => {
      const lockDir = path.join(tmpDir, "dead-pid");
      const lockPath = path.join(lockDir, "update.lock");
      const t0 = new Date("2026-12-06T12:00:00.000Z");

      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: 424242,
          token: "dead-proc-token",
          at: t0.toISOString(),
        }),
        "utf8",
      );

      // Younger than DEAD_PID_GRACE_MS (5s) -> NOT reclaimed even though PID is dead
      const withinGrace = acquireUpdateLock(lockPath, {
        now: new Date(t0.getTime() + DEAD_PID_GRACE_MS - 1),
        isPidAliveImpl: () => false,
      });
      expect(withinGrace.status).toBe("busy");

      // Live PID stays busy after DEAD_PID_GRACE_MS (until staleMs)
      const liveAfterGrace = acquireUpdateLock(lockPath, {
        now: new Date(t0.getTime() + DEAD_PID_GRACE_MS + 1_000),
        isPidAliveImpl: () => true,
      });
      expect(liveAfterGrace.status).toBe("busy");

      // Dead PID past DEAD_PID_GRACE_MS (6s, well under 10m staleMs) -> reclaimed!
      const deadAfterGrace = acquireUpdateLock(lockPath, {
        now: new Date(t0.getTime() + DEAD_PID_GRACE_MS + 1_000),
        isPidAliveImpl: () => false,
      });
      expect(deadAfterGrace.status).toBe("acquired");
      expect(fs.readdirSync(lockDir)).toEqual(["update.lock"]);

      if (deadAfterGrace.status === "acquired") {
        deadAfterGrace.release();
      }
      expect(fs.readdirSync(lockDir)).toEqual([]);
    });

    it("reclaims stale lock aged via filesystem mtime when now is omitted", () => {
      const lockDir = path.join(tmpDir, "mtime-stale");
      const lockPath = path.join(lockDir, "update.lock");

      const first = acquireUpdateLock(lockPath);
      expect(first.status).toBe("acquired");

      const past = new Date(Date.now() - DEFAULT_LOCK_STALE_MS - 5_000);
      fs.utimesSync(lockPath, past, past);

      const second = acquireUpdateLock(lockPath, { isPidAliveImpl: () => true });
      expect(second.status).toBe("acquired");
      expect(fs.readdirSync(lockDir)).toEqual(["update.lock"]);

      if (second.status === "acquired") {
        second.release();
      }
    });

    it("returns status: 'error' instead of 'busy' for non-EEXIST lock errors", () => {
      // Case 1: parent path is a regular file (ENOTDIR / EEXIST on mkdirSync)
      const regularFile = path.join(tmpDir, "not-a-dir");
      fs.writeFileSync(regularFile, "file-content", "utf8");
      const impossibleLockPath = path.join(regularFile, "update.lock");

      const res1 = acquireUpdateLock(impossibleLockPath);
      expect(res1.status).toBe("error");
      if (res1.status === "error") {
        expect(res1.reason.length).toBeGreaterThan(0);
      }

      // Case 2: lockPath itself is an existing directory
      const dirAsLock = path.join(tmpDir, "lock-is-dir");
      fs.mkdirSync(dirAsLock, { recursive: true });
      const res2 = acquireUpdateLock(dirAsLock);
      expect(res2.status).toBe("error");
      expect(fs.statSync(dirAsLock).isDirectory()).toBe(true);

      // Case 3: read-only parent directory (EACCES when not running as root)
      if (isPosix && process.getuid?.() !== 0) {
        const readOnlyDir = path.join(tmpDir, "ro-dir");
        fs.mkdirSync(readOnlyDir, { mode: 0o555 });
        fs.chmodSync(readOnlyDir, 0o555);
        try {
          const res3 = acquireUpdateLock(path.join(readOnlyDir, "update.lock"));
          expect(res3.status).toBe("error");
        } finally {
          fs.chmodSync(readOnlyDir, 0o755);
        }
      }

      // Case 4: symlink lockPath (dangling or valid) returns error without touching target
      if (isPosix) {
        const symlinkTarget = path.join(tmpDir, "target.txt");
        fs.writeFileSync(symlinkTarget, "keep-me", "utf8");
        const symlinkLock = path.join(tmpDir, "symlink.lock");
        fs.symlinkSync(symlinkTarget, symlinkLock);
        const res4 = acquireUpdateLock(symlinkLock);
        expect(res4.status).toBe("error");
        expect(fs.readFileSync(symlinkTarget, "utf8")).toBe("keep-me");
      }
    });

    it("handles corrupt lockfiles safely (busy within grace, reclaimed past grace)", () => {
      const lockDir = path.join(tmpDir, "corrupt-lock");
      const lockPath = path.join(lockDir, "update.lock");
      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(lockPath, "{truncated", "utf8");

      const withinGrace = acquireUpdateLock(lockPath);
      expect(withinGrace.status).toBe("busy");

      const past = new Date(Date.now() - DEAD_PID_GRACE_MS - 1_000);
      fs.utimesSync(lockPath, past, past);

      const pastGrace = acquireUpdateLock(lockPath);
      expect(pastGrace.status).toBe("acquired");
      expect(fs.readdirSync(lockDir)).toEqual(["update.lock"]);
      if (pastGrace.status === "acquired") {
        pastGrace.release();
      }
    });

    it("cleans up fd and temp/lock files when writeSync fails after openSync", async () => {
      const targetDir = path.join(tmpDir, "write-fail");
      const statePath = path.join(targetDir, "update-state.json");
      const lockPath = path.join(targetDir, "update.lock");
      writeUpdateState(statePath, { version: 1, latest: "0.6.0" });

      vi.resetModules();
      let failWrites = true;
      vi.doMock("node:fs", async (importOriginal) => {
        const actual = await importOriginal<typeof import("node:fs")>();
        return {
          ...actual,
          writeSync: (...args: Parameters<typeof actual.writeSync>) => {
            if (failWrites) {
              const err = new Error("ENOSPC: no space left on device") as NodeJS.ErrnoException;
              err.code = "ENOSPC";
              throw err;
            }
            return actual.writeSync(...args);
          },
        };
      });

      try {
        const mockedState = await import("../src/self-update/state.js");
        expect(() =>
          mockedState.writeFileAtomicSync(statePath, '{"version":1,"latest":"0.7.1"}'),
        ).toThrow(/ENOSPC/);
        // Original state file intact and zero .tmp leftovers
        expect(readUpdateState(statePath)).toEqual({ version: 1, latest: "0.6.0" });
        expect(fs.readdirSync(targetDir)).toEqual(["update-state.json"]);

        const lockRes = mockedState.acquireUpdateLock(lockPath);
        expect(lockRes.status).toBe("error");
        if (lockRes.status === "error") {
          expect(lockRes.reason).toContain("ENOSPC");
        }
        // Orphan lockfile created by openSync MUST be unlinked on writeSync failure
        expect(fs.existsSync(lockPath)).toBe(false);
        expect(fs.readdirSync(targetDir)).toEqual(["update-state.json"]);
      } finally {
        failWrites = false;
        vi.doUnmock("node:fs");
        vi.resetModules();
      }
    });

    it("restores a contender's newer lock if it replaced a stale lock right before renameSync", async () => {
      const lockDir = path.join(tmpDir, "toctou-race");
      const lockPath = path.join(lockDir, "update.lock");
      const t0 = new Date("2026-12-06T12:00:00.000Z");

      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999999, token: "stale-token", at: t0.toISOString() }),
        "utf8",
      );

      const winnerAt = new Date(t0.getTime() + DEFAULT_LOCK_STALE_MS + 1_000);
      vi.resetModules();
      let injectedWinner = false;
      vi.doMock("node:fs", async (importOriginal) => {
        const actual = await importOriginal<typeof import("node:fs")>();
        return {
          ...actual,
          renameSync: (oldPath: fs.PathLike, newPath: fs.PathLike) => {
            if (!injectedWinner && String(oldPath) === lockPath) {
              injectedWinner = true;
              // Simulate another contender reclaiming stale-token and writing winner-token
              // in the race window between inspectExistingLock and renameSync.
              actual.unlinkSync(lockPath);
              actual.writeFileSync(
                lockPath,
                JSON.stringify({
                  pid: process.pid,
                  token: "winner-token",
                  at: winnerAt.toISOString(),
                }),
                "utf8",
              );
            }
            return actual.renameSync(oldPath, newPath);
          },
        };
      });

      try {
        const mockedState = await import("../src/self-update/state.js");
        const res = mockedState.acquireUpdateLock(lockPath, {
          now: winnerAt,
          isPidAliveImpl: (pid) => pid === process.pid,
        });
        expect(res.status).toBe("busy");
        // Winner's lock must still exist intact with winner-token and zero .stale.* leftovers
        expect(fs.readdirSync(lockDir)).toEqual(["update.lock"]);
        const remaining = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string };
        expect(remaining.token).toBe("winner-token");
      } finally {
        vi.doUnmock("node:fs");
        vi.resetModules();
      }
    });

    it("restores a contender's valid lock when replacing a corrupt tokenless lock even with ino === 0", async () => {
      const lockDir = path.join(tmpDir, "toctou-corrupt-race");
      const lockPath = path.join(lockDir, "update.lock");
      const winnerAt = new Date("2026-12-06T12:15:00.000Z");

      fs.mkdirSync(lockDir, { recursive: true });
      fs.writeFileSync(lockPath, "{truncated", "utf8");
      const oldTime = new Date(winnerAt.getTime() - DEFAULT_LOCK_STALE_MS - 1_000);
      fs.utimesSync(lockPath, oldTime, oldTime);

      vi.resetModules();
      let injectedWinner = false;
      vi.doMock("node:fs", async (importOriginal) => {
        const actual = await importOriginal<typeof import("node:fs")>();
        return {
          ...actual,
          lstatSync: (p: fs.PathLike) => {
            const stat = actual.lstatSync(p);
            if (String(p) === lockPath || String(p).startsWith(`${lockPath}.stale.`)) {
              return new Proxy(stat, {
                get(target, prop, receiver) {
                  if (prop === "ino") {
                    return 0;
                  }
                  const val = Reflect.get(target, prop, receiver);
                  return typeof val === "function" ? val.bind(target) : val;
                },
              });
            }
            return stat;
          },
          renameSync: (oldPath: fs.PathLike, newPath: fs.PathLike) => {
            if (!injectedWinner && String(oldPath) === lockPath) {
              injectedWinner = true;
              actual.unlinkSync(lockPath);
              actual.writeFileSync(
                lockPath,
                JSON.stringify({
                  pid: process.pid,
                  token: "fresh-winner-token",
                  at: winnerAt.toISOString(),
                }),
                "utf8",
              );
            }
            return actual.renameSync(oldPath, newPath);
          },
        };
      });

      try {
        const mockedState = await import("../src/self-update/state.js");
        const res = mockedState.acquireUpdateLock(lockPath, {
          now: winnerAt,
          isPidAliveImpl: (pid) => pid === process.pid,
        });
        expect(res.status).toBe("busy");
        expect(fs.readdirSync(lockDir)).toEqual(["update.lock"]);
        const remaining = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token: string };
        expect(remaining.token).toBe("fresh-winner-token");
      } finally {
        vi.doUnmock("node:fs");
        vi.resetModules();
      }
    });
  });
});
