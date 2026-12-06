import * as fs from "node:fs";
import * as path from "node:path";
import {
  isRootPath,
  resolveEnvDir,
  resolveXdgConfigHome,
  stripWindowsExtendedPrefix,
  tryResolveUserHomeDir,
} from "./platform.js";

/** Default skill directory name synced into detected global AI agent directories. */
export const DEFAULT_SKILL_NAME = "buzz-trace";

/** Environment variable specifying extra skill directories to synchronize. */
export const SKILL_EXTRA_DIRS_ENV = "BUZZ_TRACE_SKILL_EXTRA_DIRS";

/** A detected installed global AI agent target eligible for skill synchronization. */
export interface DetectedAgentTarget {
  readonly agentId: string;
  readonly displayName: string;
  readonly detectedRoot: string;
  readonly skillsDir: string;
  readonly skillDestDir: string;
}

/** Dependency-injected options for `detectInstalledGlobalTargets`. */
export interface DetectTargetsOptions {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly skillName?: string;
  readonly lstatSync?: (targetPath: string) => fs.Stats;
  readonly statSync?: (targetPath: string) => fs.Stats;
  readonly realpathSync?: (targetPath: string) => string;
}

type PathApi = typeof path.posix;

interface ProbeContext {
  readonly homeDir: string;
  readonly configHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly isWin: boolean;
  readonly caseInsensitive: boolean;
  readonly pathMod: PathApi;
  readonly skillName: string;
  readonly isDir: (targetPath: string) => boolean;
  readonly isFile: (targetPath: string) => boolean;
  readonly pathExists: (targetPath: string) => boolean;
}

type AgentDetector = (ctx: ProbeContext) => DetectedAgentTarget | undefined;

function eqSegment(a: string, b: string, caseInsensitive: boolean): boolean {
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function makeTarget(
  agentId: string,
  displayName: string,
  detectedRoot: string,
  skillsDir: string,
  ctx: ProbeContext,
): DetectedAgentTarget {
  return {
    agentId,
    displayName,
    detectedRoot,
    skillsDir,
    skillDestDir: ctx.pathMod.join(skillsDir, ctx.skillName),
  };
}

function standardDirDetector(
  agentId: string,
  displayName: string,
  resolveRoot: (ctx: ProbeContext) => string,
): AgentDetector {
  return (ctx) => {
    const root = resolveRoot(ctx);
    if (!ctx.isDir(root)) {
      return undefined;
    }
    return makeTarget(agentId, displayName, root, ctx.pathMod.join(root, "skills"), ctx);
  };
}

function envOrHomeDotdir(envKey: string, dotdir: string): (ctx: ProbeContext) => string {
  return (ctx) =>
    resolveEnvDir(ctx.env[envKey], ctx.homeDir, ctx.platform) ??
    ctx.pathMod.join(ctx.homeDir, dotdir);
}

const AGENT_DETECTORS: readonly AgentDetector[] = [
  // 1. Claude Code
  standardDirDetector("claude-code", "Claude Code", envOrHomeDotdir("CLAUDE_CONFIG_DIR", ".claude")),

  // 2. Antigravity (unified ~/.gemini/config/skills)
  (ctx) => {
    const geminiConfig = ctx.pathMod.join(ctx.homeDir, ".gemini", "config");
    const geminiAntigravity = ctx.pathMod.join(ctx.homeDir, ".gemini", "antigravity");
    const geminiAntigravityCli = ctx.pathMod.join(ctx.homeDir, ".gemini", "antigravity-cli");

    const detectedRoot = ctx.isDir(geminiConfig)
      ? geminiConfig
      : ctx.isDir(geminiAntigravity)
        ? geminiAntigravity
        : ctx.isDir(geminiAntigravityCli)
          ? geminiAntigravityCli
          : undefined;

    if (detectedRoot === undefined) {
      return undefined;
    }
    return makeTarget(
      "antigravity",
      "Antigravity",
      detectedRoot,
      ctx.pathMod.join(geminiConfig, "skills"),
      ctx,
    );
  },

  // 3. Antigravity IDE (legacy)
  (ctx) => {
    const agDir = ctx.pathMod.join(ctx.homeDir, ".gemini", "antigravity");
    const agSkills = ctx.pathMod.join(agDir, "skills");
    const geminiConfig = ctx.pathMod.join(ctx.homeDir, ".gemini", "config");

    if (ctx.isDir(agSkills) || (ctx.isDir(agDir) && !ctx.isDir(geminiConfig))) {
      return makeTarget("antigravity-legacy", "Antigravity IDE (legacy)", agDir, agSkills, ctx);
    }
    return undefined;
  },

  // 4. Antigravity CLI
  (ctx) => {
    const agCliDir = ctx.pathMod.join(ctx.homeDir, ".gemini", "antigravity-cli");
    const agCliSkills = ctx.pathMod.join(agCliDir, "skills");
    const agCliSkillDest = ctx.pathMod.join(agCliSkills, ctx.skillName);
    const geminiConfig = ctx.pathMod.join(ctx.homeDir, ".gemini", "config");

    if (ctx.pathExists(agCliSkillDest) || (ctx.isDir(agCliSkills) && !ctx.isDir(geminiConfig))) {
      return makeTarget("antigravity-cli", "Antigravity CLI", agCliDir, agCliSkills, ctx);
    }
    return undefined;
  },

  // 5. Codex
  standardDirDetector("codex", "Codex", envOrHomeDotdir("CODEX_HOME", ".codex")),

  // 6. Cursor
  standardDirDetector("cursor", "Cursor", (ctx) => ctx.pathMod.join(ctx.homeDir, ".cursor")),

  // 7. Grok
  standardDirDetector("grok", "Grok", envOrHomeDotdir("GROK_HOME", ".grok")),

  // 8. Gemini CLI (marker-gated so Antigravity-only ~/.gemini dirs do not false-positive)
  (ctx) => {
    const geminiCliHome = resolveEnvDir(ctx.env.GEMINI_CLI_HOME, ctx.homeDir, ctx.platform);
    const geminiRoot = ctx.pathMod.join(geminiCliHome ?? ctx.homeDir, ".gemini");
    const geminiSkills = ctx.pathMod.join(geminiRoot, "skills");
    const geminiSettings = ctx.pathMod.join(geminiRoot, "settings.json");
    const geminiOauth = ctx.pathMod.join(geminiRoot, "oauth_creds.json");
    const geminiAccounts = ctx.pathMod.join(geminiRoot, "google_accounts.json");
    const geminiExtensions = ctx.pathMod.join(geminiRoot, "extensions");

    const detectedRoot = ctx.isDir(geminiSkills)
      ? geminiSkills
      : ctx.isFile(geminiSettings)
        ? geminiSettings
        : ctx.isFile(geminiOauth)
          ? geminiOauth
          : ctx.isFile(geminiAccounts)
            ? geminiAccounts
            : ctx.isDir(geminiExtensions)
              ? geminiExtensions
              : undefined;

    if (detectedRoot === undefined) {
      return undefined;
    }
    return makeTarget("gemini-cli", "Gemini CLI", detectedRoot, geminiSkills, ctx);
  },

  // 9. Windsurf
  standardDirDetector("windsurf", "Windsurf", (ctx) =>
    ctx.pathMod.join(ctx.homeDir, ".codeium", "windsurf"),
  ),
  standardDirDetector("windsurf-home", "Windsurf", (ctx) =>
    ctx.pathMod.join(ctx.homeDir, ".windsurf"),
  ),

  // 10. GitHub Copilot
  standardDirDetector(
    "github-copilot",
    "GitHub Copilot",
    envOrHomeDotdir("COPILOT_HOME", ".copilot"),
  ),

  // 11. OpenCode
  standardDirDetector(
    "opencode",
    "OpenCode",
    (ctx) =>
      resolveEnvDir(ctx.env.OPENCODE_CONFIG_DIR, ctx.homeDir, ctx.platform) ??
      ctx.pathMod.join(ctx.configHome, "opencode"),
  ),
  standardDirDetector("opencode-home", "OpenCode", (ctx) =>
    ctx.pathMod.join(ctx.homeDir, ".opencode"),
  ),

  // 12. Cline
  standardDirDetector("cline", "Cline", (ctx) => ctx.pathMod.join(ctx.homeDir, ".cline")),

  // 13. Roo Code
  standardDirDetector("roo", "Roo Code", (ctx) => ctx.pathMod.join(ctx.homeDir, ".roo")),

  // 14. Kiro CLI
  standardDirDetector("kiro-cli", "Kiro CLI", (ctx) => ctx.pathMod.join(ctx.homeDir, ".kiro")),

  // 15. Amp (root is <configHome>/amp, skills live in <configHome>/agents/skills)
  (ctx) => {
    const ampRoot = ctx.pathMod.join(ctx.configHome, "amp");
    if (!ctx.isDir(ampRoot)) {
      return undefined;
    }
    const skillsDir = ctx.pathMod.join(ctx.configHome, "agents", "skills");
    return makeTarget("amp", "Amp", ampRoot, skillsDir, ctx);
  },

  // 16. Goose
  standardDirDetector("goose", "Goose", (ctx) => ctx.pathMod.join(ctx.configHome, "goose")),

  // 17. Factory Droid
  standardDirDetector("droid", "Factory Droid", (ctx) => ctx.pathMod.join(ctx.homeDir, ".factory")),

  // 18. OpenHands
  standardDirDetector("openhands", "OpenHands", (ctx) =>
    ctx.pathMod.join(ctx.homeDir, ".openhands"),
  ),

  // 19. Trae & Trae CN
  standardDirDetector("trae", "Trae", (ctx) => ctx.pathMod.join(ctx.homeDir, ".trae")),
  standardDirDetector("trae-cn", "Trae CN", (ctx) => ctx.pathMod.join(ctx.homeDir, ".trae-cn")),

  // 20. Kilo Code & legacy
  standardDirDetector("kilo", "Kilo Code", (ctx) => ctx.pathMod.join(ctx.homeDir, ".kilo")),
  standardDirDetector("kilo-legacy", "Kilo Code (legacy)", (ctx) =>
    ctx.pathMod.join(ctx.homeDir, ".kilocode"),
  ),

  // 21. Augment
  standardDirDetector("augment", "Augment", (ctx) => ctx.pathMod.join(ctx.homeDir, ".augment")),

  // 22. Continue
  standardDirDetector("continue", "Continue", (ctx) => ctx.pathMod.join(ctx.homeDir, ".continue")),

  // 23. Junie
  standardDirDetector("junie", "Junie", (ctx) => ctx.pathMod.join(ctx.homeDir, ".junie")),

  // 24. Qwen Code
  standardDirDetector("qwen-code", "Qwen Code", (ctx) => ctx.pathMod.join(ctx.homeDir, ".qwen")),

  // 25. Mistral Vibe
  standardDirDetector("mistral-vibe", "Mistral Vibe", envOrHomeDotdir("VIBE_HOME", ".vibe")),

  // 26. Universal Agents
  standardDirDetector("agents-universal", "Universal Agents", (ctx) =>
    ctx.pathMod.join(ctx.homeDir, ".agents"),
  ),
];

function detectExtraDirTargets(ctx: ProbeContext): DetectedAgentTarget[] {
  const raw = ctx.env[SKILL_EXTRA_DIRS_ENV];
  if (raw === undefined || raw.trim() === "") {
    return [];
  }

  const separator = ctx.isWin ? ";" : ":";
  const entries = raw
    .split(separator)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const detected: DetectedAgentTarget[] = [];
  let index = 0;

  for (const entry of entries) {
    const resolved = resolveEnvDir(entry, ctx.homeDir, ctx.platform);
    if (resolved === undefined || isRootPath(resolved, ctx.platform)) {
      continue;
    }

    const base = ctx.pathMod.basename(resolved);
    const endsWithSkillName = eqSegment(base, ctx.skillName, ctx.caseInsensitive);
    const skillsDir = endsWithSkillName ? ctx.pathMod.dirname(resolved) : resolved;
    if (isRootPath(skillsDir, ctx.platform)) {
      continue;
    }
    const skillDestDir = endsWithSkillName ? resolved : ctx.pathMod.join(resolved, ctx.skillName);

    let detectedRoot: string | undefined;
    if (ctx.isDir(skillsDir)) {
      detectedRoot = skillsDir;
    } else if (eqSegment(ctx.pathMod.basename(skillsDir), "skills", ctx.caseInsensitive)) {
      const parent = ctx.pathMod.dirname(skillsDir);
      if (!isRootPath(parent, ctx.platform) && ctx.isDir(parent)) {
        detectedRoot = parent;
      }
    }

    if (detectedRoot === undefined) {
      continue;
    }

    index += 1;
    detected.push({
      agentId: `extra-${index}`,
      displayName: "Extra Skills Dir",
      detectedRoot,
      skillsDir,
      skillDestDir,
    });
  }

  return detected;
}

/**
 * Resolves `targetPath` to its canonical real path even when the leaf directory does not
 * exist yet by walking up to the nearest existing ancestor and re-joining the tail.
 */
export function canonicalizePathWithExistingAncestor(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
  realpathSync: (p: string) => string = fs.realpathSync,
): string {
  const isWin = platform === "win32";
  const pathMod = isWin ? path.win32 : path.posix;
  const cleaned = isWin ? stripWindowsExtendedPrefix(targetPath) : targetPath;
  const resolved = pathMod.resolve(cleaned);
  const tail: string[] = [];
  let current = resolved;

  while (true) {
    try {
      const rawReal = realpathSync(current);
      const real = isWin ? stripWindowsExtendedPrefix(rawReal) : rawReal;
      return tail.length === 0 ? real : pathMod.join(real, ...tail.reverse());
    } catch {
      const parent = pathMod.dirname(current);
      if (parent === current) {
        return resolved;
      }
      tail.push(pathMod.basename(current));
      current = parent;
    }
  }
}

/**
 * Detects all globally installed AI coding agent directories on the current machine.
 * Only returns targets whose root directory (or marker file for `gemini-cli`) already exists
 * on disk — never creates directories for uninstalled agents. Deduplicates targets whose
 * canonical `skillsDir` resolves to the same destination.
 */
export function detectInstalledGlobalTargets(
  options?: DetectTargetsOptions,
): readonly DetectedAgentTarget[] {
  const platform = options?.platform ?? process.platform;
  const isWin = platform === "win32";
  const caseInsensitive = isWin || platform === "darwin";
  const pathMod = isWin ? path.win32 : path.posix;
  const env = options?.env ?? process.env;
  const homeDir = tryResolveUserHomeDir({ homeDir: options?.homeDir, env, platform });
  if (homeDir === undefined) {
    return [];
  }
  const configHome = resolveXdgConfigHome(homeDir, env, platform);
  const skillName = options?.skillName?.trim() || DEFAULT_SKILL_NAME;

  const statFn = options?.statSync ?? fs.statSync;
  // When only statSync is injected (e.g., virtual filesystem tests), reuse it for lstat probes.
  const lstatFn = options?.lstatSync ?? options?.statSync ?? fs.lstatSync;
  const realpathFn = options?.realpathSync ?? fs.realpathSync;

  const ctx: ProbeContext = {
    homeDir,
    configHome,
    env,
    platform,
    isWin,
    caseInsensitive,
    pathMod,
    skillName,
    isDir: (targetPath: string): boolean => {
      try {
        return statFn(targetPath).isDirectory();
      } catch {
        return false;
      }
    },
    isFile: (targetPath: string): boolean => {
      try {
        return statFn(targetPath).isFile();
      } catch {
        return false;
      }
    },
    pathExists: (targetPath: string): boolean => {
      try {
        lstatFn(targetPath);
        return true;
      } catch {
        return false;
      }
    },
  };

  const candidates: DetectedAgentTarget[] = [];
  for (const detect of AGENT_DETECTORS) {
    const target = detect(ctx);
    if (target !== undefined) {
      candidates.push(target);
    }
  }
  candidates.push(...detectExtraDirTargets(ctx));

  // Canonicalize each target's skillsDir (not skillDestDir itself) so symlinked skills
  // directories (e.g., ~/.claude/skills -> ~/.agents/skills) are deduplicated, while
  // per-skill symlinks (e.g., ~/.claude/skills/buzz-trace -> ~/.agents/skills/buzz-trace)
  // remain distinct and can be preserved by the sync engine.
  const seenKeys = new Set<string>();
  const deduped: DetectedAgentTarget[] = [];

  for (const target of candidates) {
    const canonicalSkillsDir = canonicalizePathWithExistingAncestor(
      target.skillsDir,
      platform,
      realpathFn,
    );
    const canonicalDest = pathMod.normalize(
      pathMod.join(canonicalSkillsDir, pathMod.basename(target.skillDestDir)),
    );
    const key = caseInsensitive ? canonicalDest.toLowerCase() : canonicalDest;
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    deduped.push(target);
  }

  return deduped;
}
