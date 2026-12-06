import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  findPackageMetadata,
  readPackageMetadata,
  readPackageVersion,
} from "../src/self-update/package-metadata.js";
import { sanitizeSingleLine } from "../src/self-update/sanitize.js";
import {
  CANONICAL_STABLE_SEMVER_RE,
  compareSemver,
  isMajorUpgrade,
  isNewerStableRelease,
  parseSemver,
  parseStrictStableVersion,
} from "../src/self-update/semver.js";

describe("package-metadata", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-meta-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("readPackageVersion", () => {
    it("returns the version string for a matching package", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "buzz-trace", version: "0.7.0" }),
      );
      expect(readPackageVersion(tmpDir, "buzz-trace")).toBe("0.7.0");
    });

    it("returns undefined for missing file, malformed JSON, mismatched name, or invalid version", () => {
      expect(readPackageVersion(tmpDir, "buzz-trace")).toBeUndefined();

      fs.writeFileSync(path.join(tmpDir, "package.json"), "{invalid json");
      expect(readPackageVersion(tmpDir, "buzz-trace")).toBeUndefined();

      fs.writeFileSync(path.join(tmpDir, "package.json"), "[]");
      expect(readPackageVersion(tmpDir, "buzz-trace")).toBeUndefined();

      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "other-pkg", version: "1.0.0" }),
      );
      expect(readPackageVersion(tmpDir, "buzz-trace")).toBeUndefined();

      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "buzz-trace", version: "" }),
      );
      expect(readPackageVersion(tmpDir, "buzz-trace")).toBeUndefined();

      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "buzz-trace", version: "   \t\n " }),
      );
      expect(readPackageVersion(tmpDir, "buzz-trace")).toBeUndefined();

      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "buzz-trace", version: 42 }),
      );
      expect(readPackageVersion(tmpDir, "buzz-trace")).toBeUndefined();

      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "buzz-trace" }),
      );
      expect(readPackageVersion(tmpDir, "buzz-trace")).toBeUndefined();
    });
  });

  describe("findPackageMetadata", () => {
    it("finds matching package.json in startDir and walks up at most 6 parent directories", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "buzz-trace", version: "0.7.0" }),
      );

      expect(findPackageMetadata(tmpDir, "buzz-trace")).toEqual({
        name: "buzz-trace",
        version: "0.7.0",
        packageDir: tmpDir,
      });

      const sixDeep = path.join(tmpDir, "a", "b", "c", "d", "e", "f");
      fs.mkdirSync(sixDeep, { recursive: true });
      expect(findPackageMetadata(sixDeep, "buzz-trace")).toEqual({
        name: "buzz-trace",
        version: "0.7.0",
        packageDir: tmpDir,
      });

      const sevenDeep = path.join(sixDeep, "g");
      fs.mkdirSync(sevenDeep, { recursive: true });
      expect(findPackageMetadata(sevenDeep, "buzz-trace")).toBeUndefined();
    });

    it("ignores non-matching names, malformed JSON, and missing/empty versions while walking up", () => {
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "buzz-trace", version: "0.6.0" }),
      );

      const level1 = path.join(tmpDir, "level1");
      const level2 = path.join(level1, "level2");
      const level3 = path.join(level2, "level3");
      fs.mkdirSync(level3, { recursive: true });

      fs.writeFileSync(
        path.join(level1, "package.json"),
        JSON.stringify({ name: "other-pkg", version: "9.9.9" }),
      );
      fs.writeFileSync(path.join(level2, "package.json"), "{not valid json");
      fs.writeFileSync(
        path.join(level3, "package.json"),
        JSON.stringify({ name: "buzz-trace", version: "   " }),
      );

      expect(findPackageMetadata(level3, "buzz-trace")).toEqual({
        name: "buzz-trace",
        version: "0.6.0",
        packageDir: tmpDir,
      });
    });
  });

  describe("readPackageMetadata", () => {
    it("resolves buzz-trace real package.json from moduleUrl", () => {
      const meta = readPackageMetadata(import.meta.url, "buzz-trace");
      const expectedPkg = JSON.parse(
        fs.readFileSync(path.join(meta.packageDir, "package.json"), "utf8"),
      ) as { name: string; version: string };

      expect(meta.name).toBe("buzz-trace");
      expect(meta.version).toBe(expectedPkg.version);
      expect(fs.existsSync(path.join(meta.packageDir, "package.json"))).toBe(true);
    });

    it("throws a clear Error when expectedName does not match", () => {
      const dummyModule = path.join(tmpDir, "entry.js");
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "other-pkg", version: "1.0.0" }),
      );

      expect(() => readPackageMetadata(pathToFileURL(dummyModule).href, "buzz-trace")).toThrow(
        /buzz-trace/,
      );
      expect(() => readPackageMetadata(import.meta.url, "non-existent-pkg-name")).toThrow(
        /non-existent-pkg-name/,
      );
    });
  });
});

describe("semver", () => {
  describe("CANONICAL_STABLE_SEMVER_RE & parseStrictStableVersion", () => {
    it("accepts canonical major.minor.patch versions", () => {
      expect(CANONICAL_STABLE_SEMVER_RE.test("0.6.0")).toBe(true);
      expect(parseStrictStableVersion("0.6.0")).toEqual({
        major: 0,
        minor: 6,
        patch: 0,
        prerelease: [],
      });
      expect(parseStrictStableVersion("1.23.45")).toEqual({
        major: 1,
        minor: 23,
        patch: 45,
        prerelease: [],
      });
    });

    it("rejects whitespace, prefixes, build metadata, prereleases, leading zeros, and incomplete versions", () => {
      const invalid = [
        " 0.6.0",
        "0.6.0 ",
        "0.6.0\n",
        "0.6.0\r",
        "v0.6.0",
        "0.6.0+build.1",
        "0.6.0-rc.1",
        "01.2.3",
        "1.02.3",
        "1.2.03",
        "",
        "1.2",
        "1.2.3.4",
      ];
      for (const raw of invalid) {
        expect(CANONICAL_STABLE_SEMVER_RE.test(raw)).toBe(false);
        expect(parseStrictStableVersion(raw)).toBeUndefined();
      }
    });
  });

  describe("parseSemver & compareSemver", () => {
    it("parses prereleases and build metadata while rejecting whitespace, control chars, and leading zeros", () => {
      expect(parseSemver("0.7.0-rc.1")).toEqual({
        major: 0,
        minor: 7,
        patch: 0,
        prerelease: ["rc", 1],
      });
      expect(parseSemver("0.7.0-1+build.42")).toEqual({
        major: 0,
        minor: 7,
        patch: 0,
        prerelease: [1],
      });
      expect(parseSemver("0.7.0-01a")).toEqual({
        major: 0,
        minor: 7,
        patch: 0,
        prerelease: ["01a"],
      });
      expect(parseSemver("0.7.0-0")).toEqual({
        major: 0,
        minor: 7,
        patch: 0,
        prerelease: [0],
      });
      expect(parseSemver("0.7.0+001")).toEqual({
        major: 0,
        minor: 7,
        patch: 0,
        prerelease: [],
      });

      const invalid = [
        " 0.7.0",
        "0.7.0\n",
        "0.7.0\t",
        "0.7.0\x00",
        "v0.7.0",
        "01.2.3",
        "0.7.0-01",
        "0.7.0-rc.01",
        "0.7.0-",
        "0.7.0+",
        "0.7.0-rc..1",
        "0.7.0+a..b",
        "0.7.0-rc_1",
        "99999999999999999999.0.0",
        "0.7.0-99999999999999999999",
      ];
      for (const raw of invalid) {
        expect(parseSemver(raw)).toBeUndefined();
      }
    });

    it("compares versions following SemVer 2.0.0 precedence rules", () => {
      const cmp = (a: string, b: string): -1 | 0 | 1 => {
        const parsedA = parseSemver(a);
        const parsedB = parseSemver(b);
        if (!parsedA || !parsedB) {
          throw new Error(`Unexpected invalid semver in test: ${a} vs ${b}`);
        }
        return compareSemver(parsedA, parsedB);
      };

      expect(cmp("0.7.0-rc.1", "0.7.0-rc.2")).toBe(-1);
      expect(cmp("0.7.0-rc.2", "0.7.0")).toBe(-1);
      expect(cmp("0.7.0", "0.7.0-rc.2")).toBe(1);
      expect(cmp("0.7.0-1", "0.7.0-alpha")).toBe(-1);
      expect(cmp("0.7.0-alpha", "0.7.0-1")).toBe(1);
      expect(cmp("1.0.0-alpha", "1.0.0-alpha.1")).toBe(-1);
      expect(cmp("1.0.0-alpha.1", "1.0.0-alpha.beta")).toBe(-1);
      expect(cmp("1.0.0-beta.2", "1.0.0-beta.11")).toBe(-1);
      expect(cmp("1.0.0-B", "1.0.0-a")).toBe(-1);
      expect(cmp("0.7.0+build.1", "0.7.0+build.2")).toBe(0);
      expect(cmp("1.2.0", "1.10.0")).toBe(-1);
      expect(cmp("0.7.0", "0.7.0")).toBe(0);
    });
  });

  describe("isNewerStableRelease", () => {
    it("returns true only when candidate is strict canonical stable semver newer than current", () => {
      expect(isNewerStableRelease("0.7.1", "0.7.0")).toBe(true);
      expect(isNewerStableRelease("0.7.0", "0.7.0-rc.1")).toBe(true);
      expect(isNewerStableRelease("0.7.0", "0.7.0")).toBe(false);
      expect(isNewerStableRelease("0.6.9", "0.7.0")).toBe(false);
      expect(isNewerStableRelease("0.8.0-beta.1", "0.7.0")).toBe(false);
      expect(isNewerStableRelease("v0.8.0", "0.7.0")).toBe(false);
      expect(isNewerStableRelease("0.8.0\n", "0.7.0")).toBe(false);
      expect(isNewerStableRelease("0.8.0+meta", "0.7.0")).toBe(false);
      expect(isNewerStableRelease(" 0.8.0", "0.7.0")).toBe(false);
      expect(isNewerStableRelease("0.8.0", "not-semver")).toBe(false);
    });
  });

  describe("isMajorUpgrade", () => {
    it("detects major upgrades and rejects non-major or invalid versions", () => {
      expect(isMajorUpgrade("1.0.0", "0.7.0")).toBe(true);
      expect(isMajorUpgrade("2.0.0", "1.9.9")).toBe(true);
      expect(isMajorUpgrade("1.0.0", "0.7.0-rc.1")).toBe(true);
      expect(isMajorUpgrade("0.8.0", "0.7.0")).toBe(false);
      expect(isMajorUpgrade("1.3.0", "1.2.0")).toBe(false);
      expect(isMajorUpgrade("1.0.0", "1.0.0-rc.1")).toBe(false);
      expect(isMajorUpgrade("0.9.0", "1.0.0")).toBe(false);
      expect(isMajorUpgrade("v1.0.0", "0.7.0")).toBe(false);
      expect(isMajorUpgrade("1.0.0-rc.1", "0.7.0")).toBe(false);
      expect(isMajorUpgrade("1.0.0", "invalid")).toBe(false);
    });
  });
});

describe("sanitizeSingleLine", () => {
  it("collapses line breaks and tabs into single spaces, escapes ANSI and bidi controls, and trims", () => {
    expect(sanitizeSingleLine(" \t\r\nhello\r\nworld\rfoo\nbar\t\tbaz \n ")).toBe(
      "hello world foo bar baz",
    );
    expect(sanitizeSingleLine("\x1b[31mError\x1b[0m\t\u202etxt.exe\u202c\nnext\u0007")).toBe(
      "\\x1b[31mError\\x1b[0m \\u202etxt.exe\\u202c next\\x07",
    );
    expect(sanitizeSingleLine("  \u2028line1\u2029line2  ")).toBe("line1 line2");
    expect(sanitizeSingleLine("   \r\n\t  ")).toBe("");
    expect(sanitizeSingleLine("héllo — ok 🙂 日本語")).toBe("héllo — ok 🙂 日本語");
  });
});
