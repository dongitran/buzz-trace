export {
  detectRuntimeEnvironment,
  expandLeadingTilde,
  isAbsolutePathForPlatform,
  isRootPath,
  isWindowsDrvFsPath,
  resolveEnvDir,
  resolveUserHomeDir,
  resolveXdgConfigHome,
  stripWindowsExtendedPrefix,
  tryResolveUserHomeDir,
  type DetectRuntimeEnvironmentOptions,
  type ResolveUserHomeDirOptions,
  type RuntimeEnvironment,
} from "./platform.js";

export {
  canonicalizePathWithExistingAncestor,
  DEFAULT_SKILL_NAME,
  detectInstalledGlobalTargets,
  SKILL_EXTRA_DIRS_ENV,
  type DetectedAgentTarget,
  type DetectTargetsOptions,
} from "./registry.js";

export {
  findSkillPackageRoot,
  syncInstalledGlobalSkills,
  syncSkillDirectoryToTarget,
  type SkillSyncFsOps,
  type SkillSyncReport,
  type SkillSyncStatus,
  type SkillSyncSummary,
  type SkillSyncTargetResult,
  type SyncInstalledSkillsOptions,
  type SyncSingleTargetOptions,
} from "./sync.js";

export {
  AUTO_SKILL_SYNC_ENV,
  createSkillSyncDebugLogger,
  evaluatePostinstallPolicy,
  evaluateRuntimeSkillSyncPolicy,
  isEphemeralRunnerPath,
  isGlobalInstallLayoutPath,
  isSkillSyncDebugEnabled,
  parseAutoSkillSyncSetting,
  type AutoSkillSyncSetting,
  type PostinstallPolicyOptions,
  type RuntimeSkillSyncPolicyOptions,
  type SkillSyncPolicyDecision,
} from "./policy.js";

export {
  runPostinstallSkillSync,
  type PostinstallSkillSyncOutcome,
  type RunPostinstallSkillSyncOptions,
} from "./postinstall.js";
