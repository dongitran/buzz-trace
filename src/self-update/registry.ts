import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sanitizeSingleLine } from "./sanitize.js";
import { parseStrictStableVersion } from "./semver.js";

/** Default public npm registry origin. */
export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

/** Default timeout (in milliseconds) for registry metadata checks. */
export const DEFAULT_CHECK_TIMEOUT_MS = 2_000;

/** Discriminated result of checking the latest stable package version on an npm registry. */
export type RegistryCheckResult =
  | { readonly ok: true; readonly latest: string }
  | { readonly ok: false; readonly reason: string; readonly status?: number };

const FALLBACK_HTTP_STATUSES = new Set([404, 405, 501]);
const REDIRECT_HTTP_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function readTrimmedNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveHomeDir(
  explicitHomeDir: string | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  if (explicitHomeDir !== undefined) {
    return explicitHomeDir;
  }
  const envHome =
    platform === "win32"
      ? (readTrimmedNonEmpty(env.USERPROFILE) ?? readTrimmedNonEmpty(env.HOME))
      : readTrimmedNonEmpty(env.HOME);
  if (envHome !== undefined) {
    return envHome;
  }
  try {
    return os.homedir();
  } catch {
    return os.tmpdir();
  }
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasAuthorityAtSign(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  const rest =
    schemeEnd !== -1
      ? rawUrl.slice(schemeEnd + 3)
      : rawUrl.startsWith("//")
        ? rawUrl.slice(2)
        : undefined;
  if (rest === undefined) {
    return false;
  }
  const pathStart = rest.search(/[/?#]/);
  const authority = pathStart === -1 ? rest : rest.slice(0, pathStart);
  return authority.includes("@");
}

function validateFetchTargetUrl(rawUrl: string, baseUrl?: string): string | undefined {
  if (typeof rawUrl !== "string" || hasControlChar(rawUrl)) {
    return undefined;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || hasAuthorityAtSign(trimmed)) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = baseUrl !== undefined ? new URL(trimmed, baseUrl) : new URL(trimmed);
  } catch {
    return undefined;
  }

  if (hasControlChar(parsed.href) || hasAuthorityAtSign(parsed.href)) {
    return undefined;
  }

  if (parsed.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return undefined;
    }
  } else if (parsed.protocol !== "https:") {
    return undefined;
  }

  if (parsed.hostname.length === 0 || parsed.username !== "" || parsed.password !== "") {
    return undefined;
  }

  return parsed.href;
}

function formatDisallowedRedirectReason(rawUrl: string, baseUrl?: string): string {
  if (hasAuthorityAtSign(rawUrl)) {
    return "disallowed redirect target (credentials not allowed)";
  }
  try {
    const parsed = baseUrl !== undefined ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
    if (parsed.username !== "" || parsed.password !== "") {
      return "disallowed redirect target (credentials not allowed)";
    }
  } catch {
    // Fall through to sanitized URL reason
  }
  return sanitizeSingleLine(`disallowed redirect target: ${rawUrl}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNpmrcValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.startsWith('"')) {
    const match = /^"([^"]*)"(?:\s*[#;].*)?$/.exec(trimmed);
    if (match !== null) {
      return match[1] ?? "";
    }
  }
  if (trimmed.startsWith("'")) {
    const match = /^'([^']*)'(?:\s*[#;].*)?$/.exec(trimmed);
    if (match !== null) {
      return match[1] ?? "";
    }
  }
  return trimmed.replace(/\s+[#;].*$/, "").trim();
}

function extractPackageScope(packageName: string): string | undefined {
  if (!packageName.startsWith("@")) {
    return undefined;
  }
  const slashIdx = packageName.indexOf("/");
  if (slashIdx <= 1) {
    return undefined;
  }
  return packageName.slice(0, slashIdx);
}

/**
 * Validates and normalizes an npm registry URL, enforcing `https://` for non-loopback hosts
 * (`http://` allowed only for `localhost`, `127.0.0.1`, `[::1]`, `::1`), rejecting embedded
 * credentials, whitespace, control characters, query strings, and hash fragments.
 */
export function normalizeRegistryUrl(raw: string): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    /\s/.test(trimmed) ||
    hasControlChar(trimmed) ||
    hasAuthorityAtSign(trimmed) ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }

  if (parsed.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return undefined;
    }
  } else if (parsed.protocol !== "https:") {
    return undefined;
  }

  if (
    parsed.hostname.length === 0 ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.search !== "" ||
    parsed.hash !== "" ||
    parsed.href.includes("?") ||
    parsed.href.includes("#")
  ) {
    return undefined;
  }

  return parsed.href.replace(/\/+$/, "");
}

/**
 * Reads `<homeDir>/.npmrc` and parses `key=value` pairs ignoring `#` and `;` comments,
 * unwrapping quoted values, and applying last-match-wins semantics.
 */
export function readUserNpmrc(
  homeDir: string,
  readFile: (p: string) => string = (p: string) => fs.readFileSync(p, "utf8"),
): Record<string, string> {
  if (!homeDir) {
    return {};
  }

  let content: string;
  try {
    content = readFile(path.join(homeDir, ".npmrc"));
  } catch {
    return {};
  }
  if (typeof content !== "string") {
    return {};
  }

  const entries: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith(";")) {
      continue;
    }

    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }

    const key = trimmed.slice(0, eqIdx).trim();
    if (key.length === 0) {
      continue;
    }

    const value = parseNpmrcValue(trimmed.slice(eqIdx + 1));
    Object.defineProperty(entries, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  return entries;
}

/**
 * Resolves the active npm registry URL following strict precedence:
 * `BUZZ_TRACE_NPM_REGISTRY` > `npm_config_registry` > `NPM_CONFIG_REGISTRY` >
 * `@scope:registry` (in `~/.npmrc`, scoped packages only) > `registry` (in `~/.npmrc`) >
 * `DEFAULT_NPM_REGISTRY`, falling through invalid entries.
 */
export function resolveRegistryUrl(options: {
  readonly packageName: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly readFile?: (p: string) => string;
}): string {
  const env = options.env ?? process.env;
  const envCandidates = [
    env.BUZZ_TRACE_NPM_REGISTRY,
    env.npm_config_registry,
    env.NPM_CONFIG_REGISTRY,
  ];
  for (const candidate of envCandidates) {
    if (candidate !== undefined) {
      const normalized = normalizeRegistryUrl(candidate);
      if (normalized !== undefined) {
        return normalized;
      }
    }
  }

  const platform = options.platform ?? process.platform;
  const homeDir = resolveHomeDir(options.homeDir, env, platform);
  const npmrc = readUserNpmrc(homeDir, options.readFile);
  const scope = extractPackageScope(options.packageName);
  const npmrcCandidates: (string | undefined)[] = [];

  if (scope !== undefined) {
    const scopedKey = `${scope}:registry`;
    if (Object.hasOwn(npmrc, scopedKey)) {
      npmrcCandidates.push(npmrc[scopedKey]);
    }
  }
  if (Object.hasOwn(npmrc, "registry")) {
    npmrcCandidates.push(npmrc.registry);
  }

  for (const candidate of npmrcCandidates) {
    if (candidate !== undefined) {
      const normalized = normalizeRegistryUrl(candidate);
      if (normalized !== undefined) {
        return normalized;
      }
    }
  }

  return DEFAULT_NPM_REGISTRY;
}

type JsonFetchResult =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly reason: string; readonly status?: number };

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  accept: string,
  userAgent: string,
  timeoutMs: number,
): Promise<JsonFetchResult> {
  const signal = AbortSignal.timeout(timeoutMs);
  let currentUrl = url;

  for (let redirectCount = 0; ; redirectCount++) {
    let response: Response;
    try {
      response = await fetchImpl(currentUrl, {
        headers: {
          Accept: accept,
          "User-Agent": userAgent,
        },
        signal,
        redirect: "manual",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        reason: sanitizeSingleLine(`${msg} (${currentUrl})`),
      };
    }

    if (
      typeof response.url === "string" &&
      response.url.length > 0 &&
      validateFetchTargetUrl(response.url) === undefined
    ) {
      void response.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        reason: formatDisallowedRedirectReason(response.url),
      };
    }

    if (REDIRECT_HTTP_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      if (location !== null) {
        void response.body?.cancel?.().catch(() => {});
        if (redirectCount >= MAX_REDIRECTS) {
          return {
            ok: false,
            reason: sanitizeSingleLine(
              `too many redirects (max ${String(MAX_REDIRECTS)}) from ${currentUrl}`,
            ),
          };
        }
        const nextUrl = validateFetchTargetUrl(location, currentUrl);
        if (nextUrl === undefined) {
          return {
            ok: false,
            reason: formatDisallowedRedirectReason(location, currentUrl),
          };
        }
        currentUrl = nextUrl;
        continue;
      }
    }

    if (!response.ok) {
      void response.body?.cancel?.().catch(() => {});
      return {
        ok: false,
        status: response.status,
        reason: sanitizeSingleLine(`HTTP ${String(response.status)} from ${currentUrl}`),
      };
    }

    try {
      const body: unknown = await response.json();
      return { ok: true, body };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: response.status,
        reason: sanitizeSingleLine(`invalid JSON from ${currentUrl}: ${msg}`),
      };
    }
  }
}

function extractStrictLatest(
  body: unknown,
  nestedUnderDistTags: boolean,
  sourceLabel: string,
): RegistryCheckResult {
  if (!isRecord(body)) {
    return { ok: false, reason: sanitizeSingleLine(`${sourceLabel} response is not a JSON object`) };
  }
  const tags = nestedUnderDistTags ? body["dist-tags"] : body;
  if (!isRecord(tags)) {
    return { ok: false, reason: sanitizeSingleLine(`${sourceLabel} response has no dist-tags object`) };
  }
  const rawLatest = tags.latest;
  if (typeof rawLatest !== "string" || parseStrictStableVersion(rawLatest) === undefined) {
    return {
      ok: false,
      reason: sanitizeSingleLine(
        `${sourceLabel} response carries invalid latest version: ${String(rawLatest)}`,
      ),
    };
  }
  return { ok: true, latest: rawLatest };
}

/**
 * Fetches the `latest` dist-tag from an npm registry, falling back from the lightweight
 * `/-/package/<pkg>/dist-tags` endpoint to the abbreviated packument ONLY on HTTP 404, 405, or 501.
 * Rejects non-canonical version strings and sanitizes all returned diagnostic reasons.
 */
export async function fetchLatestVersion(options: {
  readonly packageName: string;
  readonly registryUrl: string;
  readonly userAgent: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): Promise<RegistryCheckResult> {
  const baseUrl = normalizeRegistryUrl(options.registryUrl);
  if (baseUrl === undefined) {
    return {
      ok: false,
      reason: sanitizeSingleLine(`invalid registry URL: ${options.registryUrl}`),
    };
  }

  if (!options.packageName || /\s/.test(options.packageName)) {
    return {
      ok: false,
      reason: sanitizeSingleLine(`invalid package name: ${options.packageName}`),
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs =
    options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_CHECK_TIMEOUT_MS;
  const encoded = encodeURIComponent(options.packageName);

  const distTagsUrl = `${baseUrl}/-/package/${encoded}/dist-tags`;
  const distTagsResult = await fetchJson(
    fetchImpl,
    distTagsUrl,
    "application/json",
    options.userAgent,
    timeoutMs,
  );
  if (distTagsResult.ok) {
    return extractStrictLatest(distTagsResult.body, false, "dist-tags");
  }

  if (
    distTagsResult.status === undefined ||
    !FALLBACK_HTTP_STATUSES.has(distTagsResult.status)
  ) {
    return {
      ok: false,
      reason: distTagsResult.reason,
      ...(distTagsResult.status !== undefined ? { status: distTagsResult.status } : {}),
    };
  }

  const packumentUrl = `${baseUrl}/${encoded}`;
  const packumentResult = await fetchJson(
    fetchImpl,
    packumentUrl,
    "application/vnd.npm.install-v1+json",
    options.userAgent,
    timeoutMs,
  );
  if (!packumentResult.ok) {
    return {
      ok: false,
      reason: packumentResult.reason,
      ...(packumentResult.status !== undefined ? { status: packumentResult.status } : {}),
    };
  }

  return extractStrictLatest(packumentResult.body, true, "packument");
}
