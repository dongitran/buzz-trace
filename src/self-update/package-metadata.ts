import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_WALK_UP = 6;

/** Resolved metadata for an installed package root. */
export interface PackageMetadata {
  readonly name: string;
  readonly version: string;
  readonly packageDir: string;
}

/**
 * Reads `package.json` from `packageDir` and returns its trimmed `version` only when
 * `name` matches `expectedName` and `version` is a non-empty string.
 */
export function readPackageVersion(packageDir: string, expectedName: string): string | undefined {
  if (!expectedName) {
    return undefined;
  }

  const pkgJsonPath = path.join(packageDir, "package.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  } catch {
    return undefined;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }

  const record = parsed as Record<string, unknown>;
  if (record.name !== expectedName || typeof record.version !== "string") {
    return undefined;
  }

  const version = record.version.trim();
  return version.length > 0 ? version : undefined;
}

/**
 * Walks up from `startDir` (at most 6 parent directories) to locate the package root
 * whose `package.json` matches `expectedName`.
 */
export function findPackageMetadata(startDir: string, expectedName: string): PackageMetadata | undefined {
  let currentDir = path.resolve(startDir);

  for (let depth = 0; depth <= MAX_WALK_UP; depth++) {
    const version = readPackageVersion(currentDir, expectedName);
    if (version !== undefined) {
      return { name: expectedName, version, packageDir: currentDir };
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      break;
    }
    currentDir = parentDir;
  }

  return undefined;
}

/**
 * Resolves package metadata starting from a module's `import.meta.url`, throwing if no
 * matching `package.json` is found within range.
 */
export function readPackageMetadata(moduleUrl: string, expectedName: string): PackageMetadata {
  const startDir = path.dirname(fileURLToPath(moduleUrl));
  const metadata = findPackageMetadata(startDir, expectedName);
  if (!metadata) {
    throw new Error(
      `Could not find package.json for "${expectedName}" within ${MAX_WALK_UP} parent directories of ${startDir}`,
    );
  }
  return metadata;
}
