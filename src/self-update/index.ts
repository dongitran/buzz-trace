export {
  findPackageMetadata,
  readPackageMetadata,
  readPackageVersion,
  type PackageMetadata,
} from "./package-metadata.js";

export {
  CANONICAL_STABLE_SEMVER_RE,
  compareSemver,
  isMajorUpgrade,
  isNewerStableRelease,
  parseSemver,
  parseStrictStableVersion,
  type Semver,
} from "./semver.js";

export { sanitizeSingleLine } from "./sanitize.js";

export {
  checkEarlySkip,
  DEFAULT_CHECK_INTERVAL_MINUTES,
  isTruthyFlag,
  parsePolicy,
  REEXEC_MARKER_ENV,
  resolveCheckIntervalMs,
  resolveInstallPolicy,
  type FastSkipResult,
  type InstallKind,
  type ResolvedPolicy,
  type UpdatePolicyMode,
} from "./policy.js";

export {
  detectInstallLocation,
  isUpgradableKind,
  type DetectInstallLocationOptions,
  type InstallLocation,
} from "./install-location.js";

export {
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
  writeFileAtomicSync,
  writeUpdateState,
  type InstallAttempt,
  type LockAcquireResult,
  type StatePaths,
  type UpdateState,
} from "./state.js";

export {
  DEFAULT_CHECK_TIMEOUT_MS,
  DEFAULT_NPM_REGISTRY,
  fetchLatestVersion,
  normalizeRegistryUrl,
  readUserNpmrc,
  resolveRegistryUrl,
  type RegistryCheckResult,
} from "./registry.js";

export {
  buildInstallCommand,
  DEFAULT_INSTALL_TIMEOUT_MS,
  manualInstallCommand,
  runInstall,
  type InstallCommand,
  type InstallOutcome,
  type SpawnLike,
} from "./installer.js";

export {
  buildReexecEnv,
  reexecProcess,
  type ReexecOutcome,
  type ReexecProcessOptions,
} from "./reexec.js";

export {
  FAILURE_BACKOFF_MS,
  INSTALL_RETRY_BACKOFF_MS,
  NOTIFY_INTERVAL_MS,
  runSelfUpdate,
  runSelfUpdateCommand,
  type RunSelfUpdateOptions,
  type SelfUpdateCommandOptions,
  type SelfUpdateCommandResult,
  type SelfUpdateOutcome,
  type SelfUpdateReport,
  type SelfUpdateReportResult,
} from "./run.js";
