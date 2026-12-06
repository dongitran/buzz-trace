import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectInstallLocation,
  isUpgradableKind,
} from "../src/self-update/install-location.js";
import {
  checkEarlySkip,
  DEFAULT_CHECK_INTERVAL_MINUTES,
  isTruthyFlag,
  parsePolicy,
  REEXEC_MARKER_ENV,
  resolveCheckIntervalMs,
  resolveInstallPolicy,
  type InstallKind,
} from "../src/self-update/policy.js";

describe("self-update policy", () => {
  describe("constants", () => {
    it("exports expected default interval and reexec marker names", () => {
      expect(DEFAULT_CHECK_INTERVAL_MINUTES).toBe(60);
      expect(REEXEC_MARKER_ENV).toBe("BUZZ_TRACE_SELF_UPDATE_REEXEC");
    });
  });

  describe("isTruthyFlag", () => {
    it.each([
      [undefined, false],
      ["", false],
      ["   ", false],
      ["0", false],
      [" 0 ", false],
      ["false", false],
      ["FALSE", false],
      ["False", false],
      ["no", false],
      ["NO", false],
      ["off", false],
      ["OFF", false],
      ["1", true],
      ["true", true],
      ["TRUE", true],
      ["yes", true],
      ["anything", true],
      ["on", true],
    ])("maps %j -> %s", (raw, want) => {
      expect(isTruthyFlag(raw)).toBe(want);
    });
  });

  describe("parsePolicy", () => {
    it.each([
      ["on", "on"],
      ["ON", "on"],
      [" 1 ", "on"],
      ["true", "on"],
      ["YES", "on"],
      ["auto", "on"],
      [" Always ", "on"],
      ["notify", "notify"],
      ["NOTIFY", "notify"],
      [" check ", "notify"],
      ["off", "off"],
      ["OFF", "off"],
      ["0", "off"],
      ["false", "off"],
      ["no", "off"],
      ["never", "off"],
      [" disabled ", "off"],
      [undefined, undefined],
      ["", undefined],
      ["   ", undefined],
      ["unknown", undefined],
      ["maybe", undefined],
      ["2", undefined],
      ["constructor", undefined],
      ["__proto__", undefined],
      ["toString", undefined],
      ["valueOf", undefined],
      ["hasOwnProperty", undefined],
    ])("parses %j -> %j", (raw, want) => {
      expect(parsePolicy(raw)).toBe(want);
    });
  });

  describe("resolveCheckIntervalMs", () => {
    it.each([
      [{}, 3_600_000],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "" }, 3_600_000],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "   " }, 3_600_000],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "0" }, 0],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: " 0 " }, 0],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "-0" }, 0],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "0.5" }, 30_000],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "15" }, 900_000],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "-5" }, 3_600_000],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "abc" }, 3_600_000],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "Infinity" }, 3_600_000],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "-Infinity" }, 3_600_000],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "NaN" }, 3_600_000],
      [{ BUZZ_TRACE_UPDATE_INTERVAL_MINUTES: "1e308" }, 3_600_000],
    ])("resolves %j -> %d ms", (env, want) => {
      expect(resolveCheckIntervalMs(env)).toBe(want);
    });
  });

  describe("checkEarlySkip", () => {
    it("skips when REEXEC_MARKER_ENV is truthy even if BUZZ_TRACE_AUTO_UPDATE=on", () => {
      const res = checkEarlySkip({
        env: { [REEXEC_MARKER_ENV]: "1", BUZZ_TRACE_AUTO_UPDATE: "on" },
      });
      expect(res.skip).toBe(true);
    });

    it("skips when noUpdateFlag is true even if BUZZ_TRACE_AUTO_UPDATE=on", () => {
      const res = checkEarlySkip({
        noUpdateFlag: true,
        env: { BUZZ_TRACE_AUTO_UPDATE: "on" },
      });
      expect(res.skip).toBe(true);
    });

    it("skips for command 'self-update' and any command in skipCommands", () => {
      expect(
        checkEarlySkip({
          command: "self-update",
          env: { BUZZ_TRACE_AUTO_UPDATE: "on" },
        }).skip,
      ).toBe(true);

      expect(
        checkEarlySkip({
          command: "completion",
          skipCommands: ["completion", "version"],
          env: { BUZZ_TRACE_AUTO_UPDATE: "on" },
        }).skip,
      ).toBe(true);

      expect(
        checkEarlySkip({
          command: "thread",
          skipCommands: ["completion", "version"],
          env: {},
        }),
      ).toEqual({ skip: false });
    });

    it("skips when BUZZ_TRACE_AUTO_UPDATE is off", () => {
      for (const value of ["off", "0", "false", "no", "never", "disabled"]) {
        expect(
          checkEarlySkip({ env: { BUZZ_TRACE_AUTO_UPDATE: value } }).skip,
        ).toBe(true);
      }
    });

    it("skips for ambient opt-out env vars when BUZZ_TRACE_AUTO_UPDATE is unset or invalid", () => {
      expect(checkEarlySkip({ env: { NO_UPDATE_NOTIFIER: "1" } }).skip).toBe(true);
      expect(checkEarlySkip({ env: { CI: "true" } }).skip).toBe(true);
      expect(checkEarlySkip({ env: { CI: "1" } }).skip).toBe(true);
      expect(checkEarlySkip({ env: { NODE_ENV: "test" } }).skip).toBe(true);
      expect(checkEarlySkip({ env: { NODE_ENV: "TEST" } }).skip).toBe(true);
      expect(checkEarlySkip({ env: { VITEST: "true" } }).skip).toBe(true);
      expect(checkEarlySkip({ env: { VITEST: "1" } }).skip).toBe(true);
      expect(
        checkEarlySkip({ env: { CI: "true", BUZZ_TRACE_AUTO_UPDATE: "bogus" } }).skip,
      ).toBe(true);
      expect(
        checkEarlySkip({ env: { CI: "1", BUZZ_TRACE_AUTO_UPDATE: "constructor" } }).skip,
      ).toBe(true);
      expect(
        checkEarlySkip({ env: { VITEST: "1", BUZZ_TRACE_AUTO_UPDATE: "constructor" } }).skip,
      ).toBe(true);
      expect(
        checkEarlySkip({ env: { CI: "1", BUZZ_TRACE_AUTO_UPDATE: "__proto__" } }).skip,
      ).toBe(true);
      expect(
        checkEarlySkip({ env: { VITEST: "1", BUZZ_TRACE_AUTO_UPDATE: "toString" } }).skip,
      ).toBe(true);
    });

    it("does not skip for falsy ambient vars or non-test NODE_ENV", () => {
      expect(
        checkEarlySkip({
          env: {
            NO_UPDATE_NOTIFIER: "0",
            CI: "false",
            NODE_ENV: "production",
            VITEST: "0",
            [REEXEC_MARKER_ENV]: "0",
          },
        }),
      ).toEqual({ skip: false });
    });

    it("allows explicit BUZZ_TRACE_AUTO_UPDATE=on or notify to override ambient opt-outs", () => {
      const ambientEnv = {
        NO_UPDATE_NOTIFIER: "1",
        CI: "true",
        NODE_ENV: "test",
        VITEST: "true",
      };
      expect(
        checkEarlySkip({ env: { ...ambientEnv, BUZZ_TRACE_AUTO_UPDATE: "on" } }),
      ).toEqual({ skip: false });
      expect(
        checkEarlySkip({ env: { ...ambientEnv, BUZZ_TRACE_AUTO_UPDATE: "notify" } }),
      ).toEqual({ skip: false });
    });

    it("never skips when manual is true regardless of env, command, or flags", () => {
      expect(
        checkEarlySkip({
          manual: true,
          noUpdateFlag: true,
          command: "self-update",
          skipCommands: ["self-update"],
          env: {
            [REEXEC_MARKER_ENV]: "1",
            BUZZ_TRACE_AUTO_UPDATE: "off",
            NO_UPDATE_NOTIFIER: "1",
            CI: "1",
            NODE_ENV: "test",
            VITEST: "true",
          },
        }),
      ).toEqual({ skip: false });
    });
  });

  describe("resolveInstallPolicy", () => {
    it("always returns off for local and npx, even in manual mode", () => {
      for (const kind of ["local", "npx"] as const) {
        for (const manual of [false, true]) {
          for (const writable of [false, true]) {
            expect(
              resolveInstallPolicy({
                manual,
                env: { BUZZ_TRACE_AUTO_UPDATE: "on" },
                location: { kind, writable },
              }).mode,
            ).toBe("off");
          }
        }
      }
    });

    it("always returns notify for unknown install kind", () => {
      for (const manual of [false, true]) {
        for (const writable of [false, true]) {
          expect(
            resolveInstallPolicy({
              manual,
              env: { BUZZ_TRACE_AUTO_UPDATE: "on" },
              location: { kind: "unknown", writable },
            }).mode,
          ).toBe("notify");
        }
      }
    });

    it("downgrades non-writable upgradable installs to notify even in manual mode", () => {
      const upgradable: readonly InstallKind[] = [
        "npm-global",
        "pnpm-global",
        "yarn-global",
        "bun-global",
        "volta",
      ];
      for (const kind of upgradable) {
        expect(
          resolveInstallPolicy({
            manual: false,
            env: { BUZZ_TRACE_AUTO_UPDATE: "on" },
            location: { kind, writable: false },
          }).mode,
        ).toBe("notify");

        expect(
          resolveInstallPolicy({
            manual: true,
            env: {},
            location: { kind, writable: false },
          }).mode,
        ).toBe("notify");
      }
    });

    it("returns on for writable upgradable installs, respecting notify and off overrides in non-manual mode", () => {
      expect(
        resolveInstallPolicy({
          manual: false,
          env: {},
          location: { kind: "npm-global", writable: true },
        }).mode,
      ).toBe("on");

      expect(
        resolveInstallPolicy({
          manual: false,
          env: { BUZZ_TRACE_AUTO_UPDATE: "notify" },
          location: { kind: "pnpm-global", writable: true },
        }).mode,
      ).toBe("notify");

      expect(
        resolveInstallPolicy({
          manual: true,
          env: { BUZZ_TRACE_AUTO_UPDATE: "notify" },
          location: { kind: "pnpm-global", writable: true },
        }).mode,
      ).toBe("on");

      expect(
        resolveInstallPolicy({
          manual: false,
          env: { BUZZ_TRACE_AUTO_UPDATE: "off" },
          location: { kind: "npm-global", writable: true },
        }).mode,
      ).toBe("off");
    });
  });
});

describe("install-location", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe("isUpgradableKind", () => {
    it.each<[InstallKind, boolean]>([
      ["npm-global", true],
      ["pnpm-global", true],
      ["yarn-global", true],
      ["bun-global", true],
      ["volta", true],
      ["npx", false],
      ["local", false],
      ["unknown", false],
    ])("classifies %s -> %s", (kind, want) => {
      expect(isUpgradableKind(kind)).toBe(want);
    });
  });

  describe("detectInstallLocation (injected POSIX & simulated Windows)", () => {
    it("detects POSIX npm-global and checks [packageDir, node_modules, prefix/bin] writability", () => {
      const pkgDir = "/home/u/.nvm/versions/node/v24/lib/node_modules/buzz-trace";
      const nodeModulesDir = "/home/u/.nvm/versions/node/v24/lib/node_modules";
      const binDir = "/home/u/.nvm/versions/node/v24/bin";
      const checked: string[] = [];

      const loc = detectInstallLocation({
        binPath: `${binDir}/buzz-trace`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "linux",
        env: {},
        realpath: () => `${pkgDir}/bin/buzz-trace.js`,
        exists: () => false,
        isWritable: (p) => {
          checked.push(p);
          return true;
        },
        findMetadata: () => ({ packageDir: pkgDir }),
      });

      expect(loc).toEqual({
        kind: "npm-global",
        binPath: `${binDir}/buzz-trace`,
        resolvedBinPath: `${pkgDir}/bin/buzz-trace.js`,
        packageDir: pkgDir,
        prefix: "/home/u/.nvm/versions/node/v24",
        writable: true,
      });
      expect(checked).toEqual([pkgDir, nodeModulesDir, binDir]);

      // Any single non-writable target must mark writable: false
      for (const denied of [pkgDir, nodeModulesDir, binDir]) {
        const res = detectInstallLocation({
          binPath: `${binDir}/buzz-trace`,
          packageName: "buzz-trace",
          binName: "buzz-trace",
          platform: "linux",
          env: {},
          realpath: () => `${pkgDir}/bin/buzz-trace.js`,
          exists: () => false,
          isWritable: (p) => p !== denied,
          findMetadata: () => ({ packageDir: pkgDir }),
        });
        expect(res.writable).toBe(false);
      }
    });

    it("detects scoped POSIX npm-global with correct prefix", () => {
      const pkgDir = "/usr/local/lib/node_modules/@org/cli";
      const checked: string[] = [];

      const loc = detectInstallLocation({
        binPath: "/usr/local/bin/cli",
        packageName: "@org/cli",
        binName: "cli",
        platform: "darwin",
        env: {},
        realpath: () => `${pkgDir}/dist/cli.js`,
        exists: () => false,
        isWritable: (p) => {
          checked.push(p);
          return true;
        },
        findMetadata: () => ({ packageDir: pkgDir }),
      });

      expect(loc.kind).toBe("npm-global");
      expect(loc.prefix).toBe("/usr/local");
      expect(loc.writable).toBe(true);
      expect(checked).toEqual([
        "/usr/local/lib/node_modules/@org/cli",
        "/usr/local/lib/node_modules",
        "/usr/local/bin",
      ]);
    });

    it("detects Windows default AppData npm-global install", () => {
      const prefix = "C:\\Users\\u\\AppData\\Roaming\\npm";
      const pkgDir = `${prefix}\\node_modules\\buzz-trace`;
      const checked: string[] = [];

      const loc = detectInstallLocation({
        binPath: `${pkgDir}\\bin\\buzz-trace.js`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "win32",
        env: {},
        realpath: () => `${pkgDir}\\bin\\buzz-trace.js`,
        exists: () => false,
        isWritable: (p) => {
          checked.push(p);
          return true;
        },
        findMetadata: () => ({ packageDir: pkgDir }),
      });

      expect(loc).toEqual({
        kind: "npm-global",
        binPath: `${pkgDir}\\bin\\buzz-trace.js`,
        resolvedBinPath: `${pkgDir}\\bin\\buzz-trace.js`,
        packageDir: pkgDir,
        prefix,
        writable: true,
      });
      expect(checked).toEqual([pkgDir, `${prefix}\\node_modules`, prefix]);
    });

    it("detects Windows nvm/fnm/custom prefix npm-global via <binName>.cmd or npm.cmd", () => {
      const prefix = "C:\\Program Files\\nodejs";
      const pkgDir = `${prefix}\\node_modules\\buzz-trace`;

      const withBinCmd = detectInstallLocation({
        binPath: `${pkgDir}\\bin\\buzz-trace.js`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "win32",
        env: {},
        realpath: () => `${pkgDir}\\bin\\buzz-trace.js`,
        exists: (p) => p === `${prefix}\\buzz-trace.cmd`,
        isWritable: (p) => p !== prefix,
        findMetadata: () => ({ packageDir: pkgDir }),
      });
      expect(withBinCmd.kind).toBe("npm-global");
      expect(withBinCmd.prefix).toBe(prefix);
      expect(withBinCmd.writable).toBe(false);

      const fnmPrefix = "C:\\Users\\u\\.fnm\\node-versions\\v22.0.0\\installation";
      const scopedPkgDir = `${fnmPrefix}\\node_modules\\@org\\cli`;
      const withNpmCmd = detectInstallLocation({
        binPath: `${scopedPkgDir}\\bin\\cli.js`,
        packageName: "@org/cli",
        binName: "cli",
        platform: "win32",
        env: {},
        realpath: () => `${scopedPkgDir}\\bin\\cli.js`,
        exists: (p) => p === `${fnmPrefix}\\npm.cmd`,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: scopedPkgDir }),
      });
      expect(withNpmCmd.kind).toBe("npm-global");
      expect(withNpmCmd.prefix).toBe(fnmPrefix);
      expect(withNpmCmd.writable).toBe(true);
    });

    it("detects pnpm-global and checks global root + dirname(binPath) instead of versioned .pnpm dir", () => {
      const globalRoot = "/home/u/.local/share/pnpm/global/5";
      const pkgDir = `${globalRoot}/.pnpm/buzz-trace@0.7.0/node_modules/buzz-trace`;
      const binDir = "/home/u/.local/share/pnpm";
      const checked: string[] = [];

      const loc = detectInstallLocation({
        binPath: `${binDir}/buzz-trace`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "linux",
        env: {},
        realpath: () => `${pkgDir}/bin/buzz-trace.js`,
        exists: () => false,
        isWritable: (p) => {
          checked.push(p);
          // Even if the versioned .pnpm package dir itself is NOT writable,
          // global root + bin dir writable means pnpm can upgrade cleanly.
          return p === globalRoot || p === binDir;
        },
        findMetadata: () => ({ packageDir: pkgDir }),
      });

      expect(loc.kind).toBe("pnpm-global");
      expect(loc.prefix).toBe(globalRoot);
      expect(loc.writable).toBe(true);
      expect(checked).toEqual([globalRoot, binDir]);

      // Unwritable binDir makes writable: false
      const unwritableBin = detectInstallLocation({
        binPath: `${binDir}/buzz-trace`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "linux",
        env: {},
        realpath: () => `${pkgDir}/bin/buzz-trace.js`,
        exists: () => false,
        isWritable: (p) => p === globalRoot,
        findMetadata: () => ({ packageDir: pkgDir }),
      });
      expect(unwritableBin.writable).toBe(false);
    });

    it("respects PNPM_HOME for custom pnpm global paths and Windows pnpm-global", () => {
      const customHome = "/opt/custom-store";
      const customRoot = `${customHome}/global/5`;
      const customPkg = `${customRoot}/.pnpm/buzz-trace@0.7.0/node_modules/buzz-trace`;

      const customLoc = detectInstallLocation({
        binPath: `${customHome}/buzz-trace`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "linux",
        env: { PNPM_HOME: customHome },
        realpath: () => `${customPkg}/bin/buzz-trace.js`,
        exists: () => false,
        isWritable: (p) => p === customRoot || p === customHome,
        findMetadata: () => ({ packageDir: customPkg }),
      });
      expect(customLoc.kind).toBe("pnpm-global");
      expect(customLoc.prefix).toBe(customRoot);
      expect(customLoc.writable).toBe(true);

      const winBinDir = "C:\\Users\\u\\AppData\\Local\\pnpm";
      const winGlobalRoot = `${winBinDir}\\global\\5`;
      const winPkg = `${winGlobalRoot}\\.pnpm\\buzz-trace@0.7.0\\node_modules\\buzz-trace`;
      const winLoc = detectInstallLocation({
        binPath: `${winBinDir}\\buzz-trace.cmd`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "win32",
        env: { PNPM_HOME: winBinDir },
        realpath: () => `${winPkg}\\bin\\buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: winPkg }),
      });
      expect(winLoc.kind).toBe("pnpm-global");
      expect(winLoc.prefix).toBe(winGlobalRoot);
      expect(winLoc.writable).toBe(true);
    });

    it("detects yarn-global on POSIX and Windows", () => {
      const xdgPrefix = "/home/u/.config/yarn/global";
      const xdgPkg = `${xdgPrefix}/node_modules/buzz-trace`;
      const xdgLoc = detectInstallLocation({
        binPath: "/home/u/.yarn/bin/buzz-trace",
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "linux",
        env: {},
        realpath: () => `${xdgPkg}/bin/buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: xdgPkg }),
      });
      expect(xdgLoc.kind).toBe("yarn-global");
      expect(xdgLoc.prefix).toBe(xdgPrefix);
      expect(xdgLoc.writable).toBe(true);

      const dotYarnPrefix = "/home/u/.yarn/global";
      const dotYarnPkg = `${dotYarnPrefix}/node_modules/@org/cli`;
      const dotYarnLoc = detectInstallLocation({
        binPath: "/home/u/.yarn/bin/cli",
        packageName: "@org/cli",
        binName: "cli",
        platform: "darwin",
        env: {},
        realpath: () => `${dotYarnPkg}/bin/cli.js`,
        exists: () => false,
        isWritable: (p) => p !== "/home/u/.yarn/bin",
        findMetadata: () => ({ packageDir: dotYarnPkg }),
      });
      expect(dotYarnLoc.kind).toBe("yarn-global");
      expect(dotYarnLoc.prefix).toBe(dotYarnPrefix);
      expect(dotYarnLoc.writable).toBe(false);

      const winPrefix = "C:\\Users\\u\\AppData\\Local\\Yarn\\Data\\global";
      const winPkg = `${winPrefix}\\node_modules\\buzz-trace`;
      const winLoc = detectInstallLocation({
        binPath: "C:\\Users\\u\\AppData\\Local\\Yarn\\bin\\buzz-trace.cmd",
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "win32",
        env: {},
        realpath: () => `${winPkg}\\bin\\buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: winPkg }),
      });
      expect(winLoc.kind).toBe("yarn-global");
      expect(winLoc.prefix).toBe(winPrefix);
    });

    it("detects bun-global on POSIX and Windows (including BUN_INSTALL)", () => {
      const bunPkg = "/home/u/.bun/install/global/node_modules/buzz-trace";
      const bunLoc = detectInstallLocation({
        binPath: "/home/u/.bun/bin/buzz-trace",
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "linux",
        env: {},
        realpath: () => `${bunPkg}/bin/buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: bunPkg }),
      });
      expect(bunLoc.kind).toBe("bun-global");
      expect(bunLoc.prefix).toBe("/home/u/.bun");
      expect(bunLoc.writable).toBe(true);

      const customBun = "/opt/my-bun";
      const customPkg = `${customBun}/install/global/node_modules/buzz-trace`;
      const customLoc = detectInstallLocation({
        binPath: `${customBun}/bin/buzz-trace`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "linux",
        env: { BUN_INSTALL: customBun },
        realpath: () => `${customPkg}/bin/buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: customPkg }),
      });
      expect(customLoc.kind).toBe("bun-global");
      expect(customLoc.prefix).toBe(customBun);

      const winPkg = "C:\\Users\\u\\.bun\\install\\global\\node_modules\\buzz-trace";
      const winLoc = detectInstallLocation({
        binPath: "C:\\Users\\u\\.bun\\bin\\buzz-trace.exe",
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "win32",
        env: {},
        realpath: () => `${winPkg}\\bin\\buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: winPkg }),
      });
      expect(winLoc.kind).toBe("bun-global");
      expect(winLoc.prefix).toBe("C:\\Users\\u\\.bun");
    });

    it("detects volta on POSIX and Windows without misclassifying as npm-global", () => {
      const posixPkg = "/home/u/.volta/tools/image/packages/buzz-trace/lib/node_modules/buzz-trace";
      const posixLoc = detectInstallLocation({
        binPath: `${posixPkg}/bin/buzz-trace.js`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "linux",
        env: {},
        realpath: () => `${posixPkg}/bin/buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: posixPkg }),
      });
      expect(posixLoc.kind).toBe("volta");
      expect(posixLoc.prefix).toBe("/home/u/.volta");
      expect(posixLoc.writable).toBe(true);

      const winVolta = "C:\\Users\\u\\AppData\\Local\\Volta";
      const winPkg = `${winVolta}\\tools\\image\\packages\\buzz-trace\\node_modules\\buzz-trace`;
      const winLoc = detectInstallLocation({
        binPath: `${winPkg}\\bin\\buzz-trace.js`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "win32",
        env: {},
        realpath: () => `${winPkg}\\bin\\buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: winPkg }),
      });
      expect(winLoc.kind).toBe("volta");
      expect(winLoc.prefix).toBe(winVolta);

      // Trailing separators on VOLTA_HOME / PNPM_HOME / BUN_INSTALL strip cleanly while preserving roots
      const customVoltaPkg = "/opt/volta/tools/image/packages/buzz-trace/lib/node_modules/buzz-trace";
      const trailingPosixVolta = detectInstallLocation({
        binPath: `${customVoltaPkg}/bin/buzz-trace.js`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "linux",
        env: { VOLTA_HOME: "/opt/volta///" },
        realpath: () => `${customVoltaPkg}/bin/buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: customVoltaPkg }),
      });
      expect(trailingPosixVolta.kind).toBe("volta");
      expect(trailingPosixVolta.prefix).toBe("/opt/volta");

      const trailingWinVolta = detectInstallLocation({
        binPath: `${winPkg}\\bin\\buzz-trace.js`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "win32",
        env: { VOLTA_HOME: `${winVolta}\\\\` },
        realpath: () => `${winPkg}\\bin\\buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: winPkg }),
      });
      expect(trailingWinVolta.kind).toBe("volta");
      expect(trailingWinVolta.prefix).toBe(winVolta);
    });

    it.each<[string, NodeJS.Platform]>([
      ["/home/u/.npm/_npx/abcdef/node_modules/buzz-trace", "linux"],
      ["/tmp/dlx-123/node_modules/buzz-trace", "linux"],
      ["/home/u/.local/share/pnpm/dlx/abcdef/node_modules/buzz-trace", "linux"],
      ["/home/u/.cache/pnpm/dlx/abcdef/node_modules/buzz-trace", "linux"],
      ["C:\\Users\\u\\AppData\\Local\\pnpm-cache\\dlx\\abcdef\\node_modules\\buzz-trace", "win32"],
      ["/tmp/bunx-1000-buzz-trace@0.7.0/node_modules/buzz-trace", "linux"],
    ])("detects ephemeral npx/dlx install at %s (%s)", (pkgDir, platform) => {
      const sep = platform === "win32" ? "\\" : "/";
      const binPath = `${pkgDir}${sep}bin${sep}buzz-trace.js`;
      const loc = detectInstallLocation({
        binPath,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform,
        env: {},
        realpath: () => binPath,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: pkgDir }),
      });
      expect(loc.kind).toBe("npx");
      expect(loc.writable).toBe(false);
    });

    it("detects local source checkouts and project-local dependencies (including local pnpm and Windows)", () => {
      const checkout = "/home/u/buzz-trace";
      expect(
        detectInstallLocation({
          binPath: `${checkout}/bin/buzz-trace.js`,
          packageName: "buzz-trace",
          binName: "buzz-trace",
          platform: "linux",
          env: {},
          realpath: () => `${checkout}/bin/buzz-trace.js`,
          exists: () => false,
          isWritable: () => true,
          findMetadata: () => ({ packageDir: checkout }),
        }).kind,
      ).toBe("local");

      const projLocal = "/home/u/proj/node_modules/buzz-trace";
      expect(
        detectInstallLocation({
          binPath: "/home/u/proj/node_modules/.bin/buzz-trace",
          packageName: "buzz-trace",
          binName: "buzz-trace",
          platform: "linux",
          env: {},
          realpath: () => `${projLocal}/bin/buzz-trace.js`,
          exists: () => false,
          isWritable: () => true,
          findMetadata: () => ({ packageDir: projLocal }),
        }).kind,
      ).toBe("local");

      const localPnpm = "/home/u/proj/node_modules/.pnpm/buzz-trace@0.7.0/node_modules/buzz-trace";
      expect(
        detectInstallLocation({
          binPath: "/home/u/proj/node_modules/.bin/buzz-trace",
          packageName: "buzz-trace",
          binName: "buzz-trace",
          platform: "linux",
          env: { PNPM_HOME: "/home/u/.local/share/pnpm" },
          realpath: () => `${localPnpm}/bin/buzz-trace.js`,
          exists: () => false,
          isWritable: () => true,
          findMetadata: () => ({ packageDir: localPnpm }),
        }).kind,
      ).toBe("local");

      const winLocal = "C:\\Users\\u\\proj\\node_modules\\buzz-trace";
      expect(
        detectInstallLocation({
          binPath: `${winLocal}\\bin\\buzz-trace.js`,
          packageName: "buzz-trace",
          binName: "buzz-trace",
          platform: "win32",
          env: {},
          realpath: () => `${winLocal}\\bin\\buzz-trace.js`,
          exists: () => false,
          isWritable: () => true,
          findMetadata: () => ({ packageDir: winLocal }),
        }).kind,
      ).toBe("local");

      const nestedDep = "/usr/local/lib/node_modules/other/node_modules/buzz-trace";
      expect(
        detectInstallLocation({
          binPath: `${nestedDep}/bin/buzz-trace.js`,
          packageName: "buzz-trace",
          binName: "buzz-trace",
          platform: "linux",
          env: {},
          realpath: () => `${nestedDep}/bin/buzz-trace.js`,
          exists: () => false,
          isWritable: () => true,
          findMetadata: () => ({ packageDir: nestedDep }),
        }).kind,
      ).toBe("local");
    });

    it("handles root prefixes cleanly on POSIX (/) and Windows (D:\\) as well as pnpm/global/node_modules", () => {
      const posixRootPkg = "/lib/node_modules/buzz-trace";
      const posixRootLoc = detectInstallLocation({
        binPath: "/bin/buzz-trace",
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "linux",
        env: {},
        realpath: () => `${posixRootPkg}/bin/buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: posixRootPkg }),
      });
      expect(posixRootLoc.kind).toBe("npm-global");
      expect(posixRootLoc.prefix).toBe("/");

      const winDrivePkg = "D:\\node_modules\\buzz-trace";
      const checked: string[] = [];
      const winDriveLoc = detectInstallLocation({
        binPath: `${winDrivePkg}\\bin\\buzz-trace.js`,
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "win32",
        env: {},
        realpath: () => `${winDrivePkg}\\bin\\buzz-trace.js`,
        exists: (p) => p === "D:\\npm.cmd",
        isWritable: (p) => {
          checked.push(p);
          return true;
        },
        findMetadata: () => ({ packageDir: winDrivePkg }),
      });
      expect(winDriveLoc.kind).toBe("npm-global");
      expect(winDriveLoc.prefix).toBe("D:\\");
      expect(checked).toEqual([winDrivePkg, "D:\\node_modules", "D:\\"]);

      const directPnpmGlobal = "/home/u/.local/share/pnpm/global";
      const directPnpmPkg = `${directPnpmGlobal}/node_modules/buzz-trace`;
      const directPnpmLoc = detectInstallLocation({
        binPath: "/home/u/.local/share/pnpm/buzz-trace",
        packageName: "buzz-trace",
        binName: "buzz-trace",
        platform: "linux",
        env: {},
        realpath: () => `${directPnpmPkg}/bin/buzz-trace.js`,
        exists: () => false,
        isWritable: () => true,
        findMetadata: () => ({ packageDir: directPnpmPkg }),
      });
      expect(directPnpmLoc.kind).toBe("pnpm-global");
      expect(directPnpmLoc.prefix).toBe(directPnpmGlobal);
    });

    it("returns unknown when realpath throws, findMetadata returns undefined, or binPath is empty", () => {
      expect(
        detectInstallLocation({
          binPath: "/missing/bin/buzz-trace",
          packageName: "buzz-trace",
          binName: "buzz-trace",
          platform: "linux",
          realpath: () => {
            throw new Error("ENOENT");
          },
        }),
      ).toEqual({
        kind: "unknown",
        binPath: "/missing/bin/buzz-trace",
        writable: false,
      });

      expect(
        detectInstallLocation({
          binPath: "/some/script.js",
          packageName: "buzz-trace",
          binName: "buzz-trace",
          platform: "linux",
          realpath: () => "/some/script.js",
          findMetadata: () => undefined,
        }),
      ).toEqual({
        kind: "unknown",
        binPath: "/some/script.js",
        resolvedBinPath: "/some/script.js",
        writable: false,
      });

      expect(
        detectInstallLocation({
          binPath: "",
          packageName: "buzz-trace",
          binName: "buzz-trace",
          platform: "linux",
        }),
      ).toEqual({
        kind: "unknown",
        binPath: "",
        writable: false,
      });
    });
  });

  describe("detectInstallLocation (real filesystem integration)", () => {
    it("resolves real symlinks, package.json metadata, and directory writability on disk", () => {
      const prefix = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-loc-"));
      tempDirs.push(prefix);

      const pkgDir = path.join(prefix, "lib", "node_modules", "buzz-trace");
      const entryDir = path.join(pkgDir, "bin");
      const entryFile = path.join(entryDir, "buzz-trace.js");
      const binDir = path.join(prefix, "bin");
      const symlinkPath = path.join(binDir, "buzz-trace");

      fs.mkdirSync(entryDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "buzz-trace", version: "0.7.0" }),
      );
      fs.writeFileSync(entryFile, "#!/usr/bin/env node\n");
      fs.symlinkSync(entryFile, symlinkPath);

      const loc = detectInstallLocation({
        binPath: symlinkPath,
        packageName: "buzz-trace",
        binName: "buzz-trace",
      });

      expect(loc.kind).toBe(process.platform === "win32" ? "local" : "npm-global");
      expect(loc.resolvedBinPath).toBe(fs.realpathSync(entryFile));
      expect(loc.packageDir).toBe(fs.realpathSync(pkgDir));
      expect(loc.writable).toBe(true);
    });
  });
});
