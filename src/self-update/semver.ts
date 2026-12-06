/** Parsed SemVer 2.0.0 version (build metadata omitted as irrelevant to precedence). */
export interface Semver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (string | number)[];
}

/** Canonical stable `major.minor.patch` pattern (no whitespace, `v` prefix, prerelease, or build metadata). */
export const CANONICAL_STABLE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

const PRERELEASE_ID_SOURCE = "(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)";
const BUILD_ID_SOURCE = "[0-9a-zA-Z-]+";
const SEMVER_RE = new RegExp(
  `^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${PRERELEASE_ID_SOURCE}(?:\\.${PRERELEASE_ID_SOURCE})*))?(?:\\+${BUILD_ID_SOURCE}(?:\\.${BUILD_ID_SOURCE})*)?$`,
);
const NUMERIC_ID_RE = /^(?:0|[1-9]\d*)$/;

function compareNumbers(a: number, b: number): -1 | 0 | 1 {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function comparePrereleaseIdentifier(a: string | number, b: string | number): -1 | 0 | 1 {
  if (a === b) {
    return 0;
  }

  const aIsNum = typeof a === "number";
  const bIsNum = typeof b === "number";
  if (aIsNum && bIsNum) {
    return compareNumbers(a, b);
  }
  // SemVer 2.0.0 §11.4.3: numeric identifiers always precede non-numeric identifiers.
  if (aIsNum) {
    return -1;
  }
  if (bIsNum) {
    return 1;
  }

  return a < b ? -1 : 1;
}

function parseUpgradePair(
  candidateRaw: string,
  currentRaw: string,
): { readonly candidate: Semver; readonly current: Semver } | undefined {
  const candidate = parseStrictStableVersion(candidateRaw);
  const current = parseSemver(currentRaw);
  if (!candidate || !current) {
    return undefined;
  }
  return { candidate, current };
}

/**
 * Parses a strict canonical stable version (`major.minor.patch`) without whitespace,
 * `v` prefix, prerelease identifiers, or build metadata.
 */
export function parseStrictStableVersion(raw: string): Semver | undefined {
  if (typeof raw !== "string" || !CANONICAL_STABLE_SEMVER_RE.test(raw)) {
    return undefined;
  }
  return parseSemver(raw);
}

/**
 * Parses a strict SemVer 2.0.0 version (supporting optional `-prerelease` and `+build`,
 * while rejecting whitespace, control characters, `v` prefixes, and leading zeros).
 */
export function parseSemver(raw: string): Semver | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }

  const match = SEMVER_RE.exec(raw);
  if (!match) {
    return undefined;
  }

  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return undefined;
  }

  const prerelease: (string | number)[] = [];
  if (match[4] !== undefined) {
    for (const part of match[4].split(".")) {
      if (NUMERIC_ID_RE.test(part)) {
        const num = Number(part);
        if (!Number.isSafeInteger(num)) {
          return undefined;
        }
        prerelease.push(num);
      } else {
        prerelease.push(part);
      }
    }
  }

  return { major, minor, patch, prerelease };
}

/**
 * Compares two parsed SemVer 2.0.0 versions according to SemVer precedence rules.
 */
export function compareSemver(a: Semver, b: Semver): -1 | 0 | 1 {
  const majorCmp = compareNumbers(a.major, b.major);
  if (majorCmp !== 0) {
    return majorCmp;
  }
  const minorCmp = compareNumbers(a.minor, b.minor);
  if (minorCmp !== 0) {
    return minorCmp;
  }
  const patchCmp = compareNumbers(a.patch, b.patch);
  if (patchCmp !== 0) {
    return patchCmp;
  }

  const aLen = a.prerelease.length;
  const bLen = b.prerelease.length;
  if (aLen === 0 && bLen === 0) {
    return 0;
  }
  if (aLen === 0) {
    return 1;
  }
  if (bLen === 0) {
    return -1;
  }

  const minLen = Math.min(aLen, bLen);
  for (let i = 0; i < minLen; i++) {
    const aId = a.prerelease[i];
    const bId = b.prerelease[i];
    if (aId !== undefined && bId !== undefined) {
      const idCmp = comparePrereleaseIdentifier(aId, bId);
      if (idCmp !== 0) {
        return idCmp;
      }
    }
  }

  return compareNumbers(aLen, bLen);
}

/**
 * Returns `true` only when `candidateRaw` is a canonical stable SemVer release strictly
 * newer than `currentRaw` (which may include prerelease/build metadata).
 */
export function isNewerStableRelease(candidateRaw: string, currentRaw: string): boolean {
  const pair = parseUpgradePair(candidateRaw, currentRaw);
  return pair !== undefined && compareSemver(pair.candidate, pair.current) === 1;
}

/**
 * Returns `true` when `candidateRaw` is a canonical stable SemVer release whose major
 * version exceeds `currentRaw`'s major version.
 */
export function isMajorUpgrade(candidateRaw: string, currentRaw: string): boolean {
  const pair = parseUpgradePair(candidateRaw, currentRaw);
  return pair !== undefined && pair.candidate.major > pair.current.major;
}
