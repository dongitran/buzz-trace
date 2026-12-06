import * as fs from "node:fs";
import * as path from "node:path";
import { findPackageMetadata } from "./package-metadata.js";
import type { InstallKind } from "./policy.js";

/** Detected CLI installation kind, resolved paths, and writability status. */
export interface InstallLocation {
  readonly kind: InstallKind;
  readonly binPath: string;
  readonly resolvedBinPath?: string;
  readonly packageDir?: string;
  readonly prefix?: string;
  readonly writable: boolean;
}

/** Dependency-injected options for `detectInstallLocation`. */
export interface DetectInstallLocationOptions {
  readonly binPath: string;
  readonly packageName: string;
  readonly binName: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly realpath?: (p: string) => string;
  readonly exists?: (p: string) => boolean;
  readonly isWritable?: (p: string) => boolean;
  readonly findMetadata?: (
    startDir: string,
    expectedName: string,
  ) => { readonly packageDir: string } | undefined;
}

type PathApi = typeof path.posix;

interface ClassifiedLocation {
  readonly kind: InstallKind;
  readonly prefix?: string;
  readonly writablePaths: readonly string[];
}

const EPHEMERAL_RUNNER_RE =
  /\/(?:_npx|dlx-\d+(?:-[^/]+)?|pnpm\/dlx|\.cache\/pnpm\/dlx|pnpm-cache\/dlx|bunx-[^/]+)\//;

function defaultIsWritable(targetPath: string): boolean {
  try {
    fs.accessSync(targetPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function normalizeForRegex(targetPath: string, isWin: boolean): string {
  const slashed = targetPath.replace(/\\/g, "/");
  return isWin ? slashed.toLowerCase() : slashed;
}

function eqSegment(a: string, b: string, isWin: boolean): boolean {
  return isWin ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function cleanAbsoluteEnvDir(
  raw: string | undefined,
  pathMod: PathApi,
): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === "" || !pathMod.isAbsolute(trimmed)) {
    return undefined;
  }
  return pathMod.normalize(trimmed);
}

function relativeNormalized(
  from: string,
  to: string,
  pathMod: PathApi,
  isWin: boolean,
): string {
  const normFrom = pathMod.normalize(from);
  const normTo = pathMod.normalize(to);
  return pathMod.relative(
    isWin ? normFrom.toLowerCase() : normFrom,
    isWin ? normTo.toLowerCase() : normTo,
  );
}

function isSamePath(a: string, b: string, pathMod: PathApi, isWin: boolean): boolean {
  return relativeNormalized(a, b, pathMod, isWin) === "";
}

function isPathInside(
  child: string,
  parent: string,
  pathMod: PathApi,
  isWin: boolean,
): boolean {
  const rel = relativeNormalized(parent, child, pathMod, isWin);
  return rel !== "" && !rel.startsWith("..") && !pathMod.isAbsolute(rel);
}

function isSameOrInside(
  child: string,
  parent: string,
  pathMod: PathApi,
  isWin: boolean,
): boolean {
  const rel = relativeNormalized(parent, child, pathMod, isWin);
  return rel === "" || (!rel.startsWith("..") && !pathMod.isAbsolute(rel));
}

function arePathsWritable(
  paths: readonly string[],
  isWritable: (p: string) => boolean,
): boolean {
  const seen = new Set<string>();
  for (const target of paths) {
    if (seen.has(target)) {
      continue;
    }
    seen.add(target);
    if (!isWritable(target)) {
      return false;
    }
  }
  return true;
}

function getNodeModulesDir(
  packageDir: string,
  pathMod: PathApi,
  isWin: boolean,
): string | undefined {
  const parent = pathMod.dirname(packageDir);
  const candidate = pathMod.basename(parent).startsWith("@")
    ? pathMod.dirname(parent)
    : parent;
  return eqSegment(pathMod.basename(candidate), "node_modules", isWin)
    ? candidate
    : undefined;
}

function binDirIfExternal(
  binPath: string,
  packageDir: string,
  pathMod: PathApi,
  isWin: boolean,
): readonly string[] {
  return isSameOrInside(binPath, packageDir, pathMod, isWin)
    ? []
    : [pathMod.dirname(binPath)];
}

function isEphemeralNpx(paths: readonly string[], isWin: boolean): boolean {
  return paths.some((p) => EPHEMERAL_RUNNER_RE.test(normalizeForRegex(p, isWin)));
}

function detectVolta(
  packageDir: string,
  resolvedBinPath: string,
  binPath: string,
  env: NodeJS.ProcessEnv,
  pathMod: PathApi,
  isWin: boolean,
): ClassifiedLocation | undefined {
  let prefix: string | undefined;
  const voltaHome = cleanAbsoluteEnvDir(env.VOLTA_HOME, pathMod);

  if (
    voltaHome !== undefined &&
    (isPathInside(packageDir, voltaHome, pathMod, isWin) ||
      isPathInside(resolvedBinPath, voltaHome, pathMod, isWin) ||
      isPathInside(binPath, voltaHome, pathMod, isWin))
  ) {
    prefix = voltaHome;
  } else {
    let cur = packageDir;
    let child: string | undefined;
    while (true) {
      const base = pathMod.basename(cur);
      if (eqSegment(base, ".volta", isWin)) {
        prefix = cur;
        break;
      }
      if (
        child !== undefined &&
        eqSegment(base, "volta", true) &&
        eqSegment(pathMod.basename(child), "tools", isWin)
      ) {
        prefix = cur;
        break;
      }
      const parent = pathMod.dirname(cur);
      if (parent === cur) {
        break;
      }
      child = cur;
      cur = parent;
    }
  }

  if (prefix === undefined) {
    return undefined;
  }

  return {
    kind: "volta",
    prefix,
    writablePaths: [packageDir, ...binDirIfExternal(binPath, packageDir, pathMod, isWin)],
  };
}

function isPnpmLayoutChild(dir: string | undefined, pathMod: PathApi, isWin: boolean): boolean {
  if (dir === undefined) {
    return false;
  }
  const base = pathMod.basename(dir);
  return eqSegment(base, ".pnpm", isWin) || eqSegment(base, "node_modules", isWin);
}

function detectPnpmGlobal(
  packageDir: string,
  binPath: string,
  env: NodeJS.ProcessEnv,
  pathMod: PathApi,
  isWin: boolean,
): ClassifiedLocation | undefined {
  const pnpmHome = cleanAbsoluteEnvDir(env.PNPM_HOME, pathMod);
  let globalRoot: string | undefined;
  let cur = packageDir;
  let child: string | undefined;

  while (true) {
    if (isPnpmLayoutChild(child, pathMod, isWin)) {
      const parent = pathMod.dirname(cur);
      const grandparent = pathMod.dirname(parent);
      const matchesStandardGlobal =
        eqSegment(pathMod.basename(parent), "global", isWin) &&
        (eqSegment(pathMod.basename(grandparent), "pnpm", isWin) ||
          (pnpmHome !== undefined && isSamePath(grandparent, pnpmHome, pathMod, isWin)));

      const matchesDirectGlobal =
        eqSegment(pathMod.basename(cur), "global", isWin) &&
        (eqSegment(pathMod.basename(parent), "pnpm", isWin) ||
          (pnpmHome !== undefined && isSamePath(parent, pnpmHome, pathMod, isWin)));

      const matchesCustomHomeRoot =
        pnpmHome !== undefined && isSamePath(cur, pnpmHome, pathMod, isWin);

      if (matchesStandardGlobal || matchesDirectGlobal || matchesCustomHomeRoot) {
        globalRoot = cur;
        break;
      }
    }

    const nextParent = pathMod.dirname(cur);
    if (nextParent === cur) {
      break;
    }
    child = cur;
    cur = nextParent;
  }

  if (
    globalRoot === undefined &&
    pnpmHome !== undefined &&
    isPathInside(packageDir, pnpmHome, pathMod, isWin) &&
    isPathInside(binPath, pnpmHome, pathMod, isWin)
  ) {
    globalRoot = pnpmHome;
  }

  if (globalRoot === undefined) {
    return undefined;
  }

  return {
    kind: "pnpm-global",
    prefix: globalRoot,
    writablePaths: [globalRoot, pathMod.dirname(binPath)],
  };
}

function detectYarnGlobal(
  packageDir: string,
  binPath: string,
  pathMod: PathApi,
  isWin: boolean,
): ClassifiedLocation | undefined {
  const nodeModulesDir = getNodeModulesDir(packageDir, pathMod, isWin);
  if (nodeModulesDir === undefined) {
    return undefined;
  }

  const globalDir = pathMod.dirname(nodeModulesDir);
  if (!eqSegment(pathMod.basename(globalDir), "global", isWin)) {
    return undefined;
  }

  const parent = pathMod.dirname(globalDir);
  const parentBase = pathMod.basename(parent);
  const gpBase = pathMod.basename(pathMod.dirname(parent));

  const isYarnGlobal =
    eqSegment(parentBase, ".yarn", isWin) ||
    (eqSegment(parentBase, "yarn", true) && eqSegment(gpBase, ".config", isWin)) ||
    ((eqSegment(parentBase, "data", true) || eqSegment(parentBase, "config", true)) &&
      eqSegment(gpBase, "yarn", true));

  if (!isYarnGlobal) {
    return undefined;
  }

  return {
    kind: "yarn-global",
    prefix: globalDir,
    writablePaths: [
      packageDir,
      nodeModulesDir,
      ...binDirIfExternal(binPath, packageDir, pathMod, isWin),
    ],
  };
}

function detectBunGlobal(
  packageDir: string,
  binPath: string,
  env: NodeJS.ProcessEnv,
  pathMod: PathApi,
  isWin: boolean,
): ClassifiedLocation | undefined {
  const nodeModulesDir = getNodeModulesDir(packageDir, pathMod, isWin);
  if (nodeModulesDir === undefined) {
    return undefined;
  }

  const globalDir = pathMod.dirname(nodeModulesDir);
  const installDir = pathMod.dirname(globalDir);
  if (
    !eqSegment(pathMod.basename(globalDir), "global", isWin) ||
    !eqSegment(pathMod.basename(installDir), "install", isWin)
  ) {
    return undefined;
  }

  const bunRoot = pathMod.dirname(installDir);
  const bunInstall = cleanAbsoluteEnvDir(env.BUN_INSTALL, pathMod);
  const matchesBunRoot =
    eqSegment(pathMod.basename(bunRoot), ".bun", isWin) ||
    (bunInstall !== undefined && isSamePath(bunRoot, bunInstall, pathMod, isWin));

  if (!matchesBunRoot) {
    return undefined;
  }

  return {
    kind: "bun-global",
    prefix: bunRoot,
    writablePaths: [
      packageDir,
      nodeModulesDir,
      ...binDirIfExternal(binPath, packageDir, pathMod, isWin),
    ],
  };
}

function detectNpmGlobal(
  packageDir: string,
  binName: string,
  pathMod: PathApi,
  isWin: boolean,
  exists: (p: string) => boolean,
): ClassifiedLocation | undefined {
  const nodeModulesDir = getNodeModulesDir(packageDir, pathMod, isWin);
  if (nodeModulesDir === undefined) {
    return undefined;
  }

  if (!isWin) {
    const libDir = pathMod.dirname(nodeModulesDir);
    if (!eqSegment(pathMod.basename(libDir), "lib", false)) {
      return undefined;
    }
    const prefix = pathMod.dirname(libDir);
    return {
      kind: "npm-global",
      prefix,
      writablePaths: [packageDir, nodeModulesDir, pathMod.join(prefix, "bin")],
    };
  }

  const prefix = pathMod.dirname(nodeModulesDir);
  const isWinNpmPrefix =
    eqSegment(pathMod.basename(prefix), "npm", true) ||
    exists(pathMod.join(prefix, `${binName}.cmd`)) ||
    exists(pathMod.join(prefix, "npm.cmd"));

  if (!isWinNpmPrefix) {
    return undefined;
  }

  return {
    kind: "npm-global",
    prefix,
    writablePaths: [packageDir, nodeModulesDir, prefix],
  };
}

/**
 * Returns `true` for package-manager-managed global installations that support automated in-place upgrades.
 */
export function isUpgradableKind(kind: InstallKind): boolean {
  return (
    kind === "npm-global" ||
    kind === "pnpm-global" ||
    kind === "yarn-global" ||
    kind === "bun-global" ||
    kind === "volta"
  );
}

/**
 * Resolves the active CLI binary path, classifies how the package was installed,
 * and checks writability across the manager-appropriate directories.
 */
export function detectInstallLocation(
  options: DetectInstallLocationOptions,
): InstallLocation {
  if (!options.binPath) {
    return { kind: "unknown", binPath: options.binPath, writable: false };
  }

  const platform = options.platform ?? process.platform;
  const isWin = platform === "win32";
  const pathMod = isWin ? path.win32 : path.posix;
  const env = options.env ?? process.env;
  const realpath = options.realpath ?? ((p: string) => fs.realpathSync(p));
  const exists = options.exists ?? ((p: string) => fs.existsSync(p));
  const isWritable = options.isWritable ?? defaultIsWritable;
  const findMetadata = options.findMetadata ?? findPackageMetadata;

  let resolvedBinPath: string;
  try {
    resolvedBinPath = realpath(options.binPath);
  } catch {
    return { kind: "unknown", binPath: options.binPath, writable: false };
  }

  const meta = findMetadata(pathMod.dirname(resolvedBinPath), options.packageName);
  if (meta === undefined) {
    return {
      kind: "unknown",
      binPath: options.binPath,
      resolvedBinPath,
      writable: false,
    };
  }

  const { packageDir } = meta;

  if (isEphemeralNpx([packageDir, resolvedBinPath, options.binPath], isWin)) {
    return {
      kind: "npx",
      binPath: options.binPath,
      resolvedBinPath,
      packageDir,
      writable: false,
    };
  }

  const classified =
    detectVolta(packageDir, resolvedBinPath, options.binPath, env, pathMod, isWin) ??
    detectPnpmGlobal(packageDir, options.binPath, env, pathMod, isWin) ??
    detectYarnGlobal(packageDir, options.binPath, pathMod, isWin) ??
    detectBunGlobal(packageDir, options.binPath, env, pathMod, isWin) ??
    detectNpmGlobal(packageDir, options.binName, pathMod, isWin, exists);

  if (classified !== undefined) {
    return {
      kind: classified.kind,
      binPath: options.binPath,
      resolvedBinPath,
      packageDir,
      prefix: classified.prefix,
      writable: arePathsWritable(classified.writablePaths, isWritable),
    };
  }

  return {
    kind: "local",
    binPath: options.binPath,
    resolvedBinPath,
    packageDir,
    writable: isWritable(packageDir),
  };
}
