/**
 * Every test runs on an empty machine: a home of its own and none of the developer's PHOENIX_* or BUZZ_TRACE_* / XDG cache
 * variables, so a test passes or fails with the code and not with the machine it runs on.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
for (const name of [
  "PHOENIX_ENDPOINT",
  "PHOENIX_URL",
  "PHOENIX_COLLECTOR_ENDPOINT",
  "PHOENIX_UI_ENDPOINT",
  "PHOENIX_PROJECT",
  "PHOENIX_API_KEY",
  "PHOENIX_EMAIL",
  "PHOENIX_PASSWORD",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GROK_HOME",
  "COPILOT_HOME",
  "OPENCODE_CONFIG_DIR",
  "GEMINI_CLI_HOME",
  "VIBE_HOME",
  "SUDO_USER",
  "PNPM_HOME",
  "BUN_INSTALL",
  "VOLTA_HOME",
  "BUZZ_TRACE_AUTO_UPDATE",
  "BUZZ_TRACE_UPDATE_INTERVAL_MINUTES",
  "BUZZ_TRACE_NPM_REGISTRY",
  "BUZZ_TRACE_STATE_DIR",
  "BUZZ_TRACE_UPDATE_DEBUG",
  "BUZZ_TRACE_SELF_UPDATE_REEXEC",
  "BUZZ_TRACE_AUTO_SKILL_SYNC",
  "BUZZ_TRACE_SKILL_SYNC_DEBUG",
  "BUZZ_TRACE_SKILL_EXTRA_DIRS",
  "NO_UPDATE_NOTIFIER",
  "npm_config_registry",
  "NPM_CONFIG_REGISTRY",
  "npm_config_global",
  "NPM_CONFIG_GLOBAL",
  "YARN_GLOBAL",
  "npm_config_dry_run",
  "NPM_CONFIG_DRY_RUN",
]) {
  delete process.env[name];
}
process.on("exit", () => {
  fs.rmSync(home, { recursive: true, force: true });
});
