import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createSkillSyncDebugLogger,
  evaluatePostinstallPolicy,
} from "./policy.js";
import { DEFAULT_SKILL_NAME } from "./registry.js";
import {
  findSkillPackageRoot,
  syncInstalledGlobalSkills,
  type SkillSyncFsOps,
  type SkillSyncReport,
} from "./sync.js";

/** Dependency-injected options for `runPostinstallSkillSync`. */
export interface RunPostinstallSkillSyncOptions {
  readonly packageDir?: string;
  readonly sourceDir?: string;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly skillName?: string;
  readonly getuid?: () => number;
  readonly exists?: (targetPath: string) => boolean;
  readonly debugLog?: (message: string) => void;
  readonly fsOps?: Partial<SkillSyncFsOps>;
}

/** Structured outcome returned by `runPostinstallSkillSync`. */
export interface PostinstallSkillSyncOutcome {
  readonly ran: boolean;
  readonly reason: string;
  readonly report?: SkillSyncReport;
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hasMatchingPackageJson(
  dir: string,
  expectedName: string,
  platform: NodeJS.Platform,
): boolean {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  try {
    const parsed = JSON.parse(
      fs.readFileSync(pathMod.join(dir, "package.json"), "utf8"),
    ) as unknown;
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).name === expectedName
    );
  } catch {
    return false;
  }
}

function resolvePostinstallPackageDir(
  explicitPackageDir: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  if (explicitPackageDir !== undefined && explicitPackageDir.trim() !== "") {
    const resolved = pathMod.resolve(explicitPackageDir);
    if (hasMatchingPackageJson(resolved, DEFAULT_SKILL_NAME, platform)) {
      return resolved;
    }
    try {
      if (fs.existsSync(pathMod.join(resolved, "skills"))) {
        return resolved;
      }
    } catch {
      // Fall through to walk-up lookup.
    }
    return findSkillPackageRoot(resolved, DEFAULT_SKILL_NAME, platform) ?? resolved;
  }

  // fileURLToPath(import.meta.url) yields a host-OS path regardless of an injected platform option.
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  return findSkillPackageRoot(moduleDir, DEFAULT_SKILL_NAME, process.platform);
}

/**
 * Runs fail-open automatic global skill synchronization during package `postinstall`.
 * Evaluates postinstall policy guards, synchronizes detected global AI agents when permitted,
 * logs diagnostics only to `stderr` when debug mode is active, and never throws.
 */
export function runPostinstallSkillSync(
  options?: RunPostinstallSkillSyncOptions,
): PostinstallSkillSyncOutcome {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const debugLog = createSkillSyncDebugLogger(env, options?.debugLog);

  try {
    const packageDir = resolvePostinstallPackageDir(options?.packageDir, platform);
    if (packageDir === undefined) {
      const reason = `could not locate ${DEFAULT_SKILL_NAME} package root`;
      debugLog?.(`postinstall skipped: ${reason}`);
      return { ran: false, reason };
    }

    const decision = evaluatePostinstallPolicy({
      packageDir,
      env,
      platform,
      homeDir: options?.homeDir,
      getuid: options?.getuid,
      statSync: options?.fsOps?.statSync,
      exists: options?.exists,
    });

    if (!decision.allow) {
      debugLog?.(`postinstall skipped: ${decision.reason}`);
      return { ran: false, reason: decision.reason };
    }

    const report = syncInstalledGlobalSkills({
      packageDir,
      sourceDir: options?.sourceDir,
      homeDir: options?.homeDir,
      env,
      platform,
      skillName: options?.skillName,
      debugLog,
      fsOps: options?.fsOps,
    });

    debugLog?.(
      `postinstall synced ${report.detectedCount} target(s): ` +
        `installed=${report.summary.installed} updated=${report.summary.updated} ` +
        `upToDate=${report.summary.upToDate} preservedLinks=${report.summary.preservedLinks} ` +
        `skipped=${report.summary.skipped} failed=${report.summary.failed}`,
    );

    return {
      ran: true,
      reason: decision.reason,
      report,
    };
  } catch (err) {
    const reason = `postinstall failed safely: ${formatError(err)}`;
    debugLog?.(reason);
    return { ran: false, reason };
  }
}
