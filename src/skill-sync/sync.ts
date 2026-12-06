import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectRuntimeEnvironment,
  isRootPath,
  isWindowsDrvFsPath,
  stripWindowsExtendedPrefix,
  type RuntimeEnvironment,
} from "./platform.js";
import { createSkillSyncDebugLogger } from "./policy.js";
import {
  canonicalizePathWithExistingAncestor,
  DEFAULT_SKILL_NAME,
  detectInstalledGlobalTargets,
  type DetectedAgentTarget,
} from "./registry.js";

/** Per-target outcome status emitted by skill synchronization. */
export type SkillSyncStatus =
  | "installed"
  | "updated"
  | "up-to-date"
  | "preserved-link"
  | "skipped"
  | "failed";

/** Sync result for a single global AI agent skill target. */
export interface SkillSyncTargetResult {
  readonly agentId: string;
  readonly displayName: string;
  readonly targetDir: string;
  readonly status: SkillSyncStatus;
  readonly reason?: string;
  readonly error?: string;
}

/** Aggregated counts across all evaluated targets in a `SkillSyncReport`. */
export interface SkillSyncSummary {
  readonly installed: number;
  readonly updated: number;
  readonly upToDate: number;
  readonly preservedLinks: number;
  readonly skipped: number;
  readonly failed: number;
}

/** Structured aggregate report returned by `syncInstalledGlobalSkills`. */
export interface SkillSyncReport {
  readonly ok: boolean;
  readonly sourceDir: string;
  readonly runtime: RuntimeEnvironment;
  readonly detectedCount: number;
  readonly results: readonly SkillSyncTargetResult[];
  readonly summary: SkillSyncSummary;
}

/** Filesystem operations abstraction used for dependency injection in tests. */
export interface SkillSyncFsOps {
  readonly lstatSync: (targetPath: string) => fs.Stats;
  readonly statSync: (targetPath: string) => fs.Stats;
  readonly realpathSync: (targetPath: string) => string;
  readonly readlinkSync: (targetPath: string) => string;
  readonly readdirSync: (targetPath: string) => string[];
  readonly readFileSync: (targetPath: string) => Buffer;
  readonly mkdirSync: (targetPath: string, options?: fs.MakeDirectoryOptions) => string | undefined;
  readonly copyFileSync: (src: string, dest: string) => void;
  readonly chmodSync: (targetPath: string, mode: fs.Mode) => void;
  readonly renameSync: (oldPath: string, newPath: string) => void;
  readonly unlinkSync: (targetPath: string) => void;
  readonly rmSync: (targetPath: string, options?: fs.RmOptions) => void;
}

/** Options for synchronizing a single skill target directory. */
export interface SyncSingleTargetOptions {
  readonly agentId?: string;
  readonly displayName?: string;
  readonly activeSkillsDirs?: readonly string[];
  readonly force?: boolean;
  readonly dryRun?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly skillName?: string;
  readonly debugLog?: (message: string) => void;
  readonly fsOps?: Partial<SkillSyncFsOps>;
}

/** Options for synchronizing skills across all detected global AI agents. */
export interface SyncInstalledSkillsOptions {
  readonly sourceDir?: string;
  readonly packageDir?: string;
  readonly targets?: readonly DetectedAgentTarget[];
  readonly activeSkillsDirs?: readonly string[];
  readonly force?: boolean;
  readonly dryRun?: boolean;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly skillName?: string;
  readonly debugLog?: (message: string) => void;
  readonly fsOps?: Partial<SkillSyncFsOps>;
}

type PathApi = typeof path.posix;

const MAX_PACKAGE_ROOT_WALK = 6;
const REPLACE_LOCK_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
const STALE_PRUNE_IGNORE_CODES: ReadonlySet<string> = new Set(["ENOENT", "EBUSY", "EPERM"]);

const DEFAULT_FS_OPS: SkillSyncFsOps = {
  lstatSync: (p) => fs.lstatSync(p),
  statSync: (p) => fs.statSync(p),
  realpathSync: (p) => fs.realpathSync(p),
  readlinkSync: (p) => fs.readlinkSync(p),
  readdirSync: (p) => fs.readdirSync(p),
  readFileSync: (p) => fs.readFileSync(p),
  mkdirSync: (p, opts) => fs.mkdirSync(p, opts),
  copyFileSync: (src, dest) => fs.copyFileSync(src, dest),
  chmodSync: (p, mode) => fs.chmodSync(p, mode),
  renameSync: (oldPath, newPath) => fs.renameSync(oldPath, newPath),
  unlinkSync: (p) => fs.unlinkSync(p),
  rmSync: (p, opts) => fs.rmSync(p, opts),
};

function mergeFsOps(overrides?: Partial<SkillSyncFsOps>): SkillSyncFsOps {
  if (overrides === undefined) {
    return DEFAULT_FS_OPS;
  }
  return {
    lstatSync: overrides.lstatSync ?? DEFAULT_FS_OPS.lstatSync,
    statSync: overrides.statSync ?? DEFAULT_FS_OPS.statSync,
    realpathSync: overrides.realpathSync ?? DEFAULT_FS_OPS.realpathSync,
    readlinkSync: overrides.readlinkSync ?? DEFAULT_FS_OPS.readlinkSync,
    readdirSync: overrides.readdirSync ?? DEFAULT_FS_OPS.readdirSync,
    readFileSync: overrides.readFileSync ?? DEFAULT_FS_OPS.readFileSync,
    mkdirSync: overrides.mkdirSync ?? DEFAULT_FS_OPS.mkdirSync,
    copyFileSync: overrides.copyFileSync ?? DEFAULT_FS_OPS.copyFileSync,
    chmodSync: overrides.chmodSync ?? DEFAULT_FS_OPS.chmodSync,
    renameSync: overrides.renameSync ?? DEFAULT_FS_OPS.renameSync,
    unlinkSync: overrides.unlinkSync ?? DEFAULT_FS_OPS.unlinkSync,
    rmSync: overrides.rmSync ?? DEFAULT_FS_OPS.rmSync,
  };
}

function eqSegment(a: string, b: string, caseInsensitive: boolean): boolean {
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function relativeNormalized(
  from: string,
  to: string,
  pathMod: PathApi,
  caseInsensitive: boolean,
  isWin: boolean,
): string {
  const cleanFrom = isWin ? stripWindowsExtendedPrefix(from) : from;
  const cleanTo = isWin ? stripWindowsExtendedPrefix(to) : to;
  const normFrom = pathMod.normalize(cleanFrom);
  const normTo = pathMod.normalize(cleanTo);
  return pathMod.relative(
    caseInsensitive ? normFrom.toLowerCase() : normFrom,
    caseInsensitive ? normTo.toLowerCase() : normTo,
  );
}

function isSamePath(
  a: string,
  b: string,
  pathMod: PathApi,
  caseInsensitive: boolean,
  isWin: boolean,
): boolean {
  return relativeNormalized(a, b, pathMod, caseInsensitive, isWin) === "";
}

function isSameOrInside(
  child: string,
  parent: string,
  pathMod: PathApi,
  caseInsensitive: boolean,
  isWin: boolean,
): boolean {
  const rel = relativeNormalized(parent, child, pathMod, caseInsensitive, isWin);
  return rel === "" || (!rel.startsWith("..") && !pathMod.isAbsolute(rel));
}

function pathsOverlap(
  a: string,
  b: string,
  pathMod: PathApi,
  caseInsensitive: boolean,
  isWin: boolean,
): boolean {
  return (
    isSameOrInside(a, b, pathMod, caseInsensitive, isWin) ||
    isSameOrInside(b, a, pathMod, caseInsensitive, isWin)
  );
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isReplaceLockError(err: unknown): boolean {
  const code = getErrorCode(err);
  return code !== undefined && REPLACE_LOCK_CODES.has(code);
}

function tryLstat(targetPath: string, fsOps: SkillSyncFsOps): fs.Stats | null {
  try {
    return fsOps.lstatSync(targetPath);
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function bestEffortRemove(
  targetPath: string,
  fsOps: SkillSyncFsOps,
  debugLog?: (message: string) => void,
): void {
  try {
    fsOps.rmSync(targetPath, { recursive: true, force: true });
  } catch (err) {
    debugLog?.(`cleanup warning for ${targetPath}: ${formatError(err)}`);
  }
}

function bestEffortChmod(targetPath: string, mode: number, fsOps: SkillSyncFsOps): void {
  try {
    fsOps.chmodSync(targetPath, mode);
  } catch {
    // chmod may be unsupported on Windows or DrvFs mounts; ignore safely.
  }
}

function unlinkSymlinkOnly(targetPath: string, fsOps: SkillSyncFsOps): void {
  try {
    fsOps.unlinkSync(targetPath);
  } catch (err) {
    const code = getErrorCode(err);
    // Windows NTFS directory junctions may reject unlinkSync with EPERM/EISDIR; rmSync removes the junction itself without traversing into the target.
    if (code === "EPERM" || code === "EISDIR") {
      fsOps.rmSync(targetPath, { recursive: true, force: true });
      return;
    }
    throw err;
  }
}

interface TreeSnapshot {
  readonly files: ReadonlyMap<string, { readonly fullPath: string; readonly stat: fs.Stats }>;
  readonly dirs: ReadonlySet<string>;
  readonly hasNonRegularEntry: boolean;
}

function collectTreeSnapshot(
  rootDir: string,
  pathMod: PathApi,
  fsOps: SkillSyncFsOps,
  skipSymlinks: boolean,
): TreeSnapshot {
  const files = new Map<string, { readonly fullPath: string; readonly stat: fs.Stats }>();
  const dirs = new Set<string>();
  let hasNonRegularEntry = false;

  const walk = (currentDir: string, relPrefix: string): void => {
    const names = fsOps.readdirSync(currentDir);
    for (const name of names) {
      const fullPath = pathMod.join(currentDir, name);
      const relKey = relPrefix === "" ? name : `${relPrefix}/${name}`;
      const stat = fsOps.lstatSync(fullPath);

      if (stat.isSymbolicLink()) {
        if (!skipSymlinks) {
          hasNonRegularEntry = true;
        }
        continue;
      }
      if (stat.isDirectory()) {
        dirs.add(relKey);
        walk(fullPath, relKey);
        continue;
      }
      if (stat.isFile()) {
        files.set(relKey, { fullPath, stat });
        continue;
      }
      if (!skipSymlinks) {
        hasNonRegularEntry = true;
      }
    }
  };

  walk(rootDir, "");
  return { files, dirs, hasNonRegularEntry };
}

function areSkillDirectoriesIdentical(
  sourceDir: string,
  targetDir: string,
  pathMod: PathApi,
  fsOps: SkillSyncFsOps,
): boolean {
  const srcTree = collectTreeSnapshot(sourceDir, pathMod, fsOps, true);
  const dstTree = collectTreeSnapshot(targetDir, pathMod, fsOps, false);

  if (dstTree.hasNonRegularEntry) {
    return false;
  }
  if (srcTree.dirs.size !== dstTree.dirs.size) {
    return false;
  }
  for (const dirKey of srcTree.dirs) {
    if (!dstTree.dirs.has(dirKey)) {
      return false;
    }
  }
  if (srcTree.files.size !== dstTree.files.size) {
    return false;
  }

  for (const [relKey, srcEntry] of srcTree.files) {
    const dstEntry = dstTree.files.get(relKey);
    if (dstEntry === undefined) {
      return false;
    }
    if (srcEntry.stat.size !== dstEntry.stat.size) {
      return false;
    }
    const srcBuf = fsOps.readFileSync(srcEntry.fullPath);
    const dstBuf = fsOps.readFileSync(dstEntry.fullPath);
    if (!srcBuf.equals(dstBuf)) {
      return false;
    }
  }

  return true;
}

function copyRegularTreeToStage(
  sourceDir: string,
  stageDir: string,
  pathMod: PathApi,
  fsOps: SkillSyncFsOps,
): void {
  fsOps.mkdirSync(stageDir, { recursive: true });

  const walk = (srcCurrent: string, dstCurrent: string): void => {
    const names = fsOps.readdirSync(srcCurrent);
    for (const name of names) {
      const srcPath = pathMod.join(srcCurrent, name);
      const dstPath = pathMod.join(dstCurrent, name);
      const stat = fsOps.lstatSync(srcPath);

      // Ignore symlinks inside sourceDir to prevent symlink traversal outside the skill tree.
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        fsOps.mkdirSync(dstPath, { recursive: true });
        walk(srcPath, dstPath);
        continue;
      }
      if (stat.isFile()) {
        fsOps.copyFileSync(srcPath, dstPath);
        const mode = (stat.mode & 0o111) !== 0 ? 0o755 : 0o644;
        bestEffortChmod(dstPath, mode, fsOps);
      }
    }
  };

  walk(sourceDir, stageDir);
}

function tryRemoveStaleEntry(
  remove: () => void,
  targetPath: string,
  debugLog?: (message: string) => void,
): void {
  try {
    remove();
  } catch (err) {
    const code = getErrorCode(err);
    if (code !== undefined && STALE_PRUNE_IGNORE_CODES.has(code)) {
      debugLog?.(`ignored locked/missing stale entry ${targetPath} (${code})`);
      return;
    }
    throw err;
  }
}

function syncDirectoryInPlace(
  sourceDir: string,
  targetDir: string,
  pathMod: PathApi,
  fsOps: SkillSyncFsOps,
  caseInsensitive: boolean,
  debugLog?: (message: string) => void,
): void {
  const srcTree = collectTreeSnapshot(sourceDir, pathMod, fsOps, true);
  const srcDirsLower = caseInsensitive
    ? new Set([...srcTree.dirs].map((entry) => entry.toLowerCase()))
    : undefined;
  const srcFilesLower = caseInsensitive
    ? new Set([...srcTree.files.keys()].map((entry) => entry.toLowerCase()))
    : undefined;

  const hasSourceDir = (relKey: string): boolean =>
    srcDirsLower !== undefined ? srcDirsLower.has(relKey.toLowerCase()) : srcTree.dirs.has(relKey);
  const hasSourceFile = (relKey: string): boolean =>
    srcFilesLower !== undefined
      ? srcFilesLower.has(relKey.toLowerCase())
      : srcTree.files.has(relKey);

  // Create needed subdirectories first, clearing any non-directory obstacle at that path.
  const sortedDirs = [...srcTree.dirs].sort((a, b) => a.length - b.length);
  for (const relDir of sortedDirs) {
    const dstDir = pathMod.join(targetDir, ...relDir.split("/"));
    const existing = tryLstat(dstDir, fsOps);
    if (existing !== null && (existing.isSymbolicLink() || !existing.isDirectory())) {
      fsOps.rmSync(dstDir, { recursive: true, force: true });
    }
    fsOps.mkdirSync(dstDir, { recursive: true });
  }

  // Replace every source file via sibling temp file + rename (falling back to direct copy if locked).
  for (const [relKey, srcEntry] of srcTree.files) {
    const dstFile = pathMod.join(targetDir, ...relKey.split("/"));
    const dstParent = pathMod.dirname(dstFile);
    const existing = tryLstat(dstFile, fsOps);
    if (existing !== null && !existing.isFile()) {
      fsOps.rmSync(dstFile, { recursive: true, force: true });
    }

    const tmpFile = pathMod.join(
      dstParent,
      `.${pathMod.basename(dstFile)}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
    );
    const mode = (srcEntry.stat.mode & 0o111) !== 0 ? 0o755 : 0o644;

    try {
      fsOps.copyFileSync(srcEntry.fullPath, tmpFile);
      bestEffortChmod(tmpFile, mode, fsOps);
      try {
        fsOps.renameSync(tmpFile, dstFile);
      } catch (renameErr) {
        bestEffortRemove(tmpFile, fsOps);
        if (isReplaceLockError(renameErr)) {
          bestEffortChmod(dstFile, 0o644, fsOps);
          fsOps.copyFileSync(srcEntry.fullPath, dstFile);
          bestEffortChmod(dstFile, mode, fsOps);
        } else {
          throw renameErr;
        }
      }
    } catch (err) {
      bestEffortRemove(tmpFile, fsOps);
      throw err;
    }
  }

  // Prune stale files, symlinks, and subdirectories that no longer exist in sourceDir.
  const prune = (currentDir: string, relPrefix: string): void => {
    const names = fsOps.readdirSync(currentDir);
    for (const name of names) {
      const fullPath = pathMod.join(currentDir, name);
      const relKey = relPrefix === "" ? name : `${relPrefix}/${name}`;
      const stat = tryLstat(fullPath, fsOps);
      if (stat === null) {
        continue;
      }

      if (stat.isSymbolicLink()) {
        tryRemoveStaleEntry(() => unlinkSymlinkOnly(fullPath, fsOps), fullPath, debugLog);
        continue;
      }
      if (stat.isDirectory()) {
        if (!hasSourceDir(relKey)) {
          tryRemoveStaleEntry(
            () => fsOps.rmSync(fullPath, { recursive: true, force: true }),
            fullPath,
            debugLog,
          );
        } else {
          prune(fullPath, relKey);
        }
        continue;
      }
      if (!hasSourceFile(relKey)) {
        tryRemoveStaleEntry(() => fsOps.unlinkSync(fullPath), fullPath, debugLog);
      }
    }
  };
  prune(targetDir, "");

  // Final integrity check on SKILL.md after in-place sync.
  const skillMdStat = fsOps.lstatSync(pathMod.join(targetDir, "SKILL.md"));
  if (!skillMdStat.isFile() || skillMdStat.size <= 0) {
    throw new Error(`in-place sync produced invalid SKILL.md in ${targetDir}`);
  }
}

function shouldPreserveSharedSymlink(
  resolvedTarget: string,
  canonicalSkillsDir: string,
  realSource: string,
  activeSkillsDirs: readonly string[],
  skillName: string,
  platform: NodeJS.Platform,
  pathMod: PathApi,
  caseInsensitive: boolean,
  fsOps: SkillSyncFsOps,
): string | undefined {
  const isWin = platform === "win32";
  // Read link relative to target's parent directory, then verify via realpathSync that it is not dangling.
  try {
    const rawLink = fsOps.readlinkSync(resolvedTarget);
    const cleanedRawLink = isWin ? stripWindowsExtendedPrefix(rawLink) : rawLink;
    // Validate resolution relative to parent dir (ensures readlinkSync succeeds).
    pathMod.resolve(pathMod.dirname(resolvedTarget), cleanedRawLink);
  } catch {
    return undefined;
  }

  let realLinkTarget: string;
  try {
    const rawReal = fsOps.realpathSync(resolvedTarget);
    realLinkTarget = isWin ? stripWindowsExtendedPrefix(rawReal) : rawReal;
  } catch {
    // Dangling or broken symlink: do not preserve, replace with a standalone copy.
    return undefined;
  }

  // Must resolve to an existing directory (not a file or broken special entry).
  try {
    if (!fsOps.statSync(realLinkTarget).isDirectory()) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  // Never preserve a symlink pointing back into the package's own source directory.
  if (pathsOverlap(realSource, realLinkTarget, pathMod, caseInsensitive, isWin)) {
    return undefined;
  }

  for (const activeDir of activeSkillsDirs) {
    const canonicalActiveDir = canonicalizePathWithExistingAncestor(
      activeDir,
      platform,
      fsOps.realpathSync,
    );
    if (isSamePath(canonicalActiveDir, canonicalSkillsDir, pathMod, caseInsensitive, isWin)) {
      continue;
    }
    const expectedSkillDir = pathMod.join(canonicalActiveDir, skillName);
    if (isSamePath(realLinkTarget, expectedSkillDir, pathMod, caseInsensitive, isWin)) {
      return realLinkTarget;
    }
  }

  return undefined;
}

/**
 * Walks up from `startDir` (at most 6 parent directories) to find the `package.json`
 * matching `expectedName` and returns its directory path.
 */
export function findSkillPackageRoot(
  startDir: string,
  expectedName = DEFAULT_SKILL_NAME,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  let current = pathMod.resolve(startDir);

  for (let depth = 0; depth <= MAX_PACKAGE_ROOT_WALK; depth++) {
    try {
      const pkgPath = pathMod.join(current, "package.json");
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).name === expectedName
      ) {
        return current;
      }
    } catch {
      // Continue walking up.
    }

    const parent = pathMod.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return undefined;
}

/**
 * Synchronizes a skill source directory into a single agent skill target directory using
 * byte-for-byte up-to-date checks, symlink preservation for shared agent dirs, and atomic
 * stage-and-swap replacement with rollback and Windows lock fallback.
 */
export function syncSkillDirectoryToTarget(
  sourceDir: string,
  targetDir: string,
  options?: SyncSingleTargetOptions,
): SkillSyncTargetResult {
  const platform = options?.platform ?? process.platform;
  const isWin = platform === "win32";
  const caseInsensitive = isWin || platform === "darwin";
  const pathMod = isWin ? path.win32 : path.posix;
  const skillName = options?.skillName?.trim() || DEFAULT_SKILL_NAME;
  const agentId = options?.agentId ?? "custom";
  const displayName = options?.displayName ?? agentId;
  const force = options?.force ?? false;
  const dryRun = options?.dryRun ?? false;
  const debugLog = options?.debugLog;
  const fsOps = mergeFsOps(options?.fsOps);

  try {
    // 1. Validate sourceDir and sourceDir/SKILL.md.
    if (sourceDir.trim() === "") {
      return {
        agentId,
        displayName,
        targetDir,
        status: "failed",
        error: "source skill directory is empty",
      };
    }

    let sourceDirStat: fs.Stats;
    try {
      sourceDirStat = fsOps.statSync(sourceDir);
    } catch (err) {
      return {
        agentId,
        displayName,
        targetDir,
        status: "failed",
        error: `source skill directory unreadable: ${formatError(err)}`,
      };
    }
    if (!sourceDirStat.isDirectory()) {
      return {
        agentId,
        displayName,
        targetDir,
        status: "failed",
        error: `source skill path is not a directory: ${sourceDir}`,
      };
    }

    const sourceSkillMd = pathMod.join(sourceDir, "SKILL.md");
    let sourceSkillStat: fs.Stats;
    try {
      sourceSkillStat = fsOps.lstatSync(sourceSkillMd);
    } catch (err) {
      return {
        agentId,
        displayName,
        targetDir,
        status: "failed",
        error: `source SKILL.md missing: ${formatError(err)}`,
      };
    }
    if (!sourceSkillStat.isFile() || sourceSkillStat.size <= 0) {
      return {
        agentId,
        displayName,
        targetDir,
        status: "failed",
        error: `source SKILL.md must be a non-empty regular file: ${sourceSkillMd}`,
      };
    }

    // 2. Validate targetDir basename and reject filesystem roots.
    if (targetDir.trim() === "") {
      return {
        agentId,
        displayName,
        targetDir,
        status: "skipped",
        reason: "target path is empty",
      };
    }
    const cleanedTarget = isWin ? stripWindowsExtendedPrefix(targetDir) : targetDir;
    const resolvedTarget = pathMod.resolve(cleanedTarget);
    if (isRootPath(resolvedTarget, platform)) {
      return {
        agentId,
        displayName,
        targetDir: resolvedTarget,
        status: "skipped",
        reason: "target path is a filesystem root",
      };
    }
    const targetBase = pathMod.basename(resolvedTarget);
    if (!eqSegment(targetBase, skillName, caseInsensitive)) {
      return {
        agentId,
        displayName,
        targetDir: resolvedTarget,
        status: "skipped",
        reason: `target basename "${targetBase}" does not match skill "${skillName}"`,
      };
    }

    // 3. Prevent self-overwrite and ancestor/descendant overlap.
    const rawRealSource = fsOps.realpathSync(sourceDir);
    const realSource = isWin ? stripWindowsExtendedPrefix(rawRealSource) : rawRealSource;
    const skillsDir = pathMod.dirname(resolvedTarget);
    const canonicalSkillsDir = canonicalizePathWithExistingAncestor(
      skillsDir,
      platform,
      fsOps.realpathSync,
    );
    const canonicalTargetLocation = pathMod.join(canonicalSkillsDir, targetBase);

    if (pathsOverlap(realSource, canonicalTargetLocation, pathMod, caseInsensitive, isWin)) {
      return {
        agentId,
        displayName,
        targetDir: resolvedTarget,
        status: "skipped",
        reason: "target overlaps source skill directory",
      };
    }

    // 4. Inspect existing entry at targetDir without dereferencing symlinks.
    const targetLstat = tryLstat(resolvedTarget, fsOps);

    if (targetLstat !== null && !targetLstat.isSymbolicLink()) {
      const rawRealTarget = fsOps.realpathSync(resolvedTarget);
      const realTarget = isWin ? stripWindowsExtendedPrefix(rawRealTarget) : rawRealTarget;
      if (pathsOverlap(realSource, realTarget, pathMod, caseInsensitive, isWin)) {
        return {
          agentId,
          displayName,
          targetDir: resolvedTarget,
          status: "skipped",
          reason: "target overlaps source skill directory",
        };
      }
    }

    if (targetLstat !== null && targetLstat.isSymbolicLink()) {
      const preservedDest = shouldPreserveSharedSymlink(
        resolvedTarget,
        canonicalSkillsDir,
        realSource,
        options?.activeSkillsDirs ?? [],
        skillName,
        platform,
        pathMod,
        caseInsensitive,
        fsOps,
      );
      if (preservedDest !== undefined) {
        return {
          agentId,
          displayName,
          targetDir: resolvedTarget,
          status: "preserved-link",
          reason: `preserved shared symlink to ${preservedDest}`,
        };
      }
    } else if (targetLstat !== null && !targetLstat.isDirectory()) {
      if (!force) {
        return {
          agentId,
          displayName,
          targetDir: resolvedTarget,
          status: "skipped",
          reason: "target path is a regular file",
        };
      }
    } else if (targetLstat !== null && targetLstat.isDirectory()) {
      const targetSkillMdStat = tryLstat(pathMod.join(resolvedTarget, "SKILL.md"), fsOps);
      if (targetSkillMdStat === null || !targetSkillMdStat.isFile()) {
        const entries = fsOps.readdirSync(resolvedTarget);
        if (entries.length > 0 && !force) {
          return {
            agentId,
            displayName,
            targetDir: resolvedTarget,
            status: "skipped",
            reason: "target directory does not look like a skill",
          };
        }
      }

      if (areSkillDirectoriesIdentical(sourceDir, resolvedTarget, pathMod, fsOps)) {
        return {
          agentId,
          displayName,
          targetDir: resolvedTarget,
          status: "up-to-date",
        };
      }
    }

    // 5. Dry-run preview without modifying disk.
    if (dryRun) {
      const status: SkillSyncStatus = targetLstat === null ? "installed" : "updated";
      return {
        agentId,
        displayName,
        targetDir: resolvedTarget,
        status,
        reason:
          targetLstat === null
            ? "dry-run: would install skill"
            : "dry-run: would update skill",
      };
    }

    // 6. Atomic stage-and-swap copy.
    fsOps.mkdirSync(skillsDir, { recursive: true });
    const stageDir = pathMod.join(
      skillsDir,
      `.${skillName}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
    );

    try {
      copyRegularTreeToStage(sourceDir, stageDir, pathMod, fsOps);

      const stagedSkillStat = fsOps.lstatSync(pathMod.join(stageDir, "SKILL.md"));
      if (!stagedSkillStat.isFile() || stagedSkillStat.size <= 0) {
        throw new Error(`staged SKILL.md verification failed in ${stageDir}`);
      }

      if (targetLstat === null) {
        fsOps.renameSync(stageDir, resolvedTarget);
        return {
          agentId,
          displayName,
          targetDir: resolvedTarget,
          status: "installed",
        };
      }

      if (targetLstat.isSymbolicLink()) {
        unlinkSymlinkOnly(resolvedTarget, fsOps);
        fsOps.renameSync(stageDir, resolvedTarget);
        return {
          agentId,
          displayName,
          targetDir: resolvedTarget,
          status: "updated",
          reason: "replaced symlink with standalone copy",
        };
      }

      const backupDir = pathMod.join(
        skillsDir,
        `.${skillName}.bak-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
      );
      let movedOriginalToBackup = false;

      try {
        fsOps.renameSync(resolvedTarget, backupDir);
        movedOriginalToBackup = true;
        fsOps.renameSync(stageDir, resolvedTarget);
      } catch (swapErr) {
        if (movedOriginalToBackup) {
          // Restore the original directory if swapping the staged directory into place fails.
          try {
            fsOps.renameSync(backupDir, resolvedTarget);
          } catch (rollbackErr) {
            debugLog?.(`rollback failed for ${resolvedTarget}: ${formatError(rollbackErr)}`);
          }
          throw swapErr;
        }

        // Windows directory handle locks (Explorer/AV/IDE) can block renaming an open directory;
        // fall back to atomic per-file replacement in place.
        if (targetLstat.isDirectory() && isReplaceLockError(swapErr)) {
          debugLog?.(
            `rename blocked (${getErrorCode(swapErr)}) for ${resolvedTarget}; falling back to in-place sync`,
          );
          const inPlaceCaseInsensitive =
            isWin || platform === "darwin" || isWindowsDrvFsPath(resolvedTarget);
          syncDirectoryInPlace(
            sourceDir,
            resolvedTarget,
            pathMod,
            fsOps,
            inPlaceCaseInsensitive,
            debugLog,
          );
          return {
            agentId,
            displayName,
            targetDir: resolvedTarget,
            status: "updated",
            reason: "updated in-place after directory rename lock",
          };
        }

        throw swapErr;
      }

      bestEffortRemove(backupDir, fsOps, debugLog);
      return {
        agentId,
        displayName,
        targetDir: resolvedTarget,
        status: "updated",
      };
    } finally {
      bestEffortRemove(stageDir, fsOps, debugLog);
    }
  } catch (err) {
    const message = formatError(err);
    debugLog?.(`failed syncing ${agentId} (${targetDir}): ${message}`);
    return {
      agentId,
      displayName,
      targetDir,
      status: "failed",
      error: message,
    };
  }
}

function summarizeResults(results: readonly SkillSyncTargetResult[]): SkillSyncSummary {
  let installed = 0;
  let updated = 0;
  let upToDate = 0;
  let preservedLinks = 0;
  let skipped = 0;
  let failed = 0;

  for (const result of results) {
    switch (result.status) {
      case "installed":
        installed += 1;
        break;
      case "updated":
        updated += 1;
        break;
      case "up-to-date":
        upToDate += 1;
        break;
      case "preserved-link":
        preservedLinks += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
      case "failed":
        failed += 1;
        break;
    }
  }

  return { installed, updated, upToDate, preservedLinks, skipped, failed };
}

/**
 * Detects installed global AI coding agents and synchronizes the bundled skill directory
 * into each target with strict per-target fault isolation. Never throws unhandled exceptions
 * and never writes to `stdout`.
 */
export function syncInstalledGlobalSkills(
  options?: SyncInstalledSkillsOptions,
): SkillSyncReport {
  const platform = options?.platform ?? process.platform;
  const isWin = platform === "win32";
  const caseInsensitive = isWin || platform === "darwin";
  const pathMod = isWin ? path.win32 : path.posix;
  const env = options?.env ?? process.env;
  const skillName = options?.skillName?.trim() || DEFAULT_SKILL_NAME;
  const runtime = detectRuntimeEnvironment({ platform, env });
  const debugLog = createSkillSyncDebugLogger(env, options?.debugLog);
  const fsOps = mergeFsOps(options?.fsOps);

  let sourceDir = options?.sourceDir ?? "";
  if (sourceDir === "") {
    if (options?.packageDir !== undefined && options.packageDir.trim() !== "") {
      sourceDir = pathMod.join(options.packageDir, "skills", skillName);
    } else {
      try {
        // fileURLToPath(import.meta.url) yields a host-OS path regardless of an injected platform option.
        const currentDir = path.dirname(fileURLToPath(import.meta.url));
        const pkgRoot = findSkillPackageRoot(currentDir, DEFAULT_SKILL_NAME, process.platform);
        if (pkgRoot !== undefined) {
          sourceDir = path.join(pkgRoot, "skills", skillName);
        }
      } catch (err) {
        debugLog?.(`failed locating package root: ${formatError(err)}`);
      }
    }
  }

  let targets: readonly DetectedAgentTarget[] = [];
  try {
    targets =
      options?.targets !== undefined
        ? [...options.targets]
        : detectInstalledGlobalTargets({
            homeDir: options?.homeDir,
            env,
            platform,
            skillName,
            lstatSync: options?.fsOps?.lstatSync,
            statSync: options?.fsOps?.statSync,
            realpathSync: options?.fsOps?.realpathSync,
          });
  } catch (err) {
    debugLog?.(`target detection failed: ${formatError(err)}`);
    targets = [];
  }

  const activeSkillsDirs = [
    ...targets.map((target) => target.skillsDir),
    ...(options?.activeSkillsDirs ?? []),
  ];
  const canonicalActiveDirs = activeSkillsDirs.map((dir) =>
    canonicalizePathWithExistingAncestor(dir, platform, fsOps.realpathSync),
  );

  // Order synchronization into 3 passes:
  // 1. Non-symlinks (missing, regular files, regular directories),
  // 2. Symlinks whose immediate readlinkSync target does NOT fall inside another active target's
  //    skillsDir (e.g., 0.7.2 package symlinks like ~/.agents/skills/buzz-trace -> <old pkg>),
  // 3. Symlinks whose immediate readlinkSync target points into another active target's skillsDir
  //    (e.g., ~/.claude/skills/buzz-trace -> ../../.agents/skills/buzz-trace), so chained targets
  //    materialize as standalone copies BEFORE shared symlinks are checked for preservation.
  const nonSymlinkIndices: number[] = [];
  const externalSymlinkIndices: number[] = [];
  const sharedSymlinkIndices: number[] = [];

  const pointsImmediatelyToOtherActiveSkillsDir = (target: DetectedAgentTarget): boolean => {
    try {
      const cleanedTarget = isWin
        ? stripWindowsExtendedPrefix(target.skillDestDir)
        : target.skillDestDir;
      const resolvedTarget = pathMod.resolve(cleanedTarget);
      const rawLink = fsOps.readlinkSync(resolvedTarget);
      const cleanedRawLink = isWin ? stripWindowsExtendedPrefix(rawLink) : rawLink;
      const immediateTarget = pathMod.resolve(pathMod.dirname(resolvedTarget), cleanedRawLink);
      if (isRootPath(immediateTarget, platform)) {
        return false;
      }
      // Canonicalize ONLY the parent directory of the immediate link target (without calling
      // realpathSync on the leaf itself) so host aliases like /var -> /private/var match while
      // chained leaf symlinks are never collapsed during classification.
      const immediateParent = canonicalizePathWithExistingAncestor(
        pathMod.dirname(immediateTarget),
        platform,
        fsOps.realpathSync,
      );
      const canonicalImmediateTarget = pathMod.join(
        immediateParent,
        pathMod.basename(immediateTarget),
      );
      const canonicalOwnSkillsDir = canonicalizePathWithExistingAncestor(
        target.skillsDir,
        platform,
        fsOps.realpathSync,
      );
      for (const canonicalActiveDir of canonicalActiveDirs) {
        if (isSamePath(canonicalActiveDir, canonicalOwnSkillsDir, pathMod, caseInsensitive, isWin)) {
          continue;
        }
        if (
          isSameOrInside(
            canonicalImmediateTarget,
            canonicalActiveDir,
            pathMod,
            caseInsensitive,
            isWin,
          )
        ) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  };

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    let isSymlink = false;
    try {
      const stat = tryLstat(target.skillDestDir, fsOps);
      isSymlink = stat !== null && stat.isSymbolicLink();
    } catch {
      isSymlink = false;
    }
    if (!isSymlink) {
      nonSymlinkIndices.push(i);
    } else if (pointsImmediatelyToOtherActiveSkillsDir(target)) {
      sharedSymlinkIndices.push(i);
    } else {
      externalSymlinkIndices.push(i);
    }
  }

  const orderedResults: SkillSyncTargetResult[] = new Array(targets.length);
  for (const index of [...nonSymlinkIndices, ...externalSymlinkIndices, ...sharedSymlinkIndices]) {
    const target = targets[index];
    try {
      orderedResults[index] = syncSkillDirectoryToTarget(sourceDir, target.skillDestDir, {
        agentId: target.agentId,
        displayName: target.displayName,
        activeSkillsDirs,
        force: options?.force,
        dryRun: options?.dryRun,
        platform,
        skillName,
        debugLog,
        fsOps: options?.fsOps,
      });
    } catch (err) {
      const message = formatError(err);
      debugLog?.(`unexpected error syncing ${target.agentId}: ${message}`);
      orderedResults[index] = {
        agentId: target.agentId,
        displayName: target.displayName,
        targetDir: target.skillDestDir,
        status: "failed",
        error: message,
      };
    }
  }

  const summary = summarizeResults(orderedResults);
  return {
    ok: summary.failed === 0,
    sourceDir,
    runtime,
    detectedCount: targets.length,
    results: orderedResults,
    summary,
  };
}
