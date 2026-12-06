import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstallLocation } from "../src/self-update/install-location.js";
import {
  buildInstallCommand,
  DEFAULT_INSTALL_TIMEOUT_MS,
  manualInstallCommand,
  runInstall,
  type SpawnLike,
} from "../src/self-update/installer.js";
import { REEXEC_MARKER_ENV } from "../src/self-update/policy.js";
import {
  DEFAULT_CHECK_TIMEOUT_MS,
  DEFAULT_NPM_REGISTRY,
  fetchLatestVersion,
  normalizeRegistryUrl,
  readUserNpmrc,
  resolveRegistryUrl,
} from "../src/self-update/registry.js";

function createFakeChild(pid = 4242): EventEmitter & {
  pid: number;
  stderr: PassThrough;
  kill: ReturnType<typeof vi.fn>;
} {
  const child = new EventEmitter() as EventEmitter & {
    pid: number;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.pid = pid;
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

describe("self-update registry client & package manager installer", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "buzz-trace-reg-inst-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("normalizeRegistryUrl", () => {
    it("accepts https URLs, strips trailing slashes, and preserves path prefixes", () => {
      expect(normalizeRegistryUrl("https://registry.npmjs.org")).toBe("https://registry.npmjs.org");
      expect(normalizeRegistryUrl("https://registry.npmjs.org/")).toBe("https://registry.npmjs.org");
      expect(normalizeRegistryUrl("https://registry.npmjs.org///")).toBe("https://registry.npmjs.org");
      expect(normalizeRegistryUrl("HTTPS://Registry.Example.COM/npm/feed/")).toBe(
        "https://registry.example.com/npm/feed",
      );
      expect(normalizeRegistryUrl("  https://registry.npmjs.org/  ")).toBe(
        "https://registry.npmjs.org",
      );
    });

    it("allows plaintext http ONLY for loopback hosts (localhost, 127.0.0.1, [::1])", () => {
      expect(normalizeRegistryUrl("http://127.0.0.1:4873")).toBe("http://127.0.0.1:4873");
      expect(normalizeRegistryUrl("http://127.0.0.1:4873/")).toBe("http://127.0.0.1:4873");
      expect(normalizeRegistryUrl("http://localhost:8080/")).toBe("http://localhost:8080");
      expect(normalizeRegistryUrl("http://LOCALHOST")).toBe("http://localhost");
      expect(normalizeRegistryUrl("http://[::1]:4873/")).toBe("http://[::1]:4873");
    });

    it("rejects remote plaintext http, non-http schemes, credentials, whitespace, queries/hashes, and invalid URLs", () => {
      const invalidUrls = [
        "",
        "   ",
        "not-a-url",
        "http://evil.example.com",
        "http://registry.npmjs.org",
        "http://127.0.0.2:4873",
        "http://0.0.0.0:4873",
        "ftp://registry.npmjs.org",
        "file:///tmp/registry",
        "https://user:pass@registry.npmjs.org",
        "https://token@registry.npmjs.org",
        "https://:pass@registry.npmjs.org",
        "http://user:pass@localhost:4873",
        "https://registry.npmjs.org/ path",
        "https://registry.\nnpmjs.org",
        "https://registry.npmjs.org/\x00",
        "https://registry.npmjs.org/?token=1",
        "https://registry.npmjs.org/#frag",
        "https://registry.npmjs.org/?",
        "https://registry.npmjs.org/#",
        "https://registry.npmjs.org?",
        "https://registry.npmjs.org#",
      ];

      for (const raw of invalidUrls) {
        expect(normalizeRegistryUrl(raw), raw).toBeUndefined();
      }
    });
  });

  describe("readUserNpmrc & resolveRegistryUrl", () => {
    it("parses .npmrc ignoring # and ; comments, handling quotes, with last-match-wins", () => {
      const npmrcText = [
        "# leading hash comment",
        "; leading semicolon comment",
        "",
        "malformed line without equals",
        "=emptykey",
        "registry = https://first.example.com/",
        '@acme:registry="https://acme-old.example.com/"',
        "registry = 'https://second.example.com/' ; inline comment",
        '@acme:registry = "https://acme-new.example.com/" # inline hash comment',
        "authToken = abc123",
      ].join("\n");

      const parsed = readUserNpmrc("/home/tester", (filePath) => {
        expect(filePath).toBe(path.join("/home/tester", ".npmrc"));
        return npmrcText;
      });

      expect(parsed).toEqual({
        registry: "https://second.example.com/",
        "@acme:registry": "https://acme-new.example.com/",
        authToken: "abc123",
      });
    });

    it("reads .npmrc from disk when readFile is omitted and returns {} when missing", () => {
      expect(readUserNpmrc(tmpDir)).toEqual({});

      const npmrcPath = path.join(tmpDir, ".npmrc");
      fs.writeFileSync(npmrcPath, "registry=https://disk.example.com/\n", "utf8");
      expect(readUserNpmrc(tmpDir)).toEqual({ registry: "https://disk.example.com/" });
    });

    it("resolves registry precedence: BUZZ_TRACE_NPM_REGISTRY > npm_config_registry > NPM_CONFIG_REGISTRY > @scope:registry > registry > default", () => {
      const npmrc = [
        "@acme:registry=https://scoped.example.com/",
        "registry=https://global-npmrc.example.com/",
      ].join("\n");
      const readFile = () => npmrc;

      expect(
        resolveRegistryUrl({
          packageName: "@acme/buzz-trace",
          homeDir: "/home/u",
          readFile,
          env: {
            BUZZ_TRACE_NPM_REGISTRY: "https://explicit.example.com/",
            npm_config_registry: "https://lower.example.com/",
            NPM_CONFIG_REGISTRY: "https://upper.example.com/",
          },
        }),
      ).toBe("https://explicit.example.com");

      expect(
        resolveRegistryUrl({
          packageName: "@acme/buzz-trace",
          homeDir: "/home/u",
          readFile,
          env: {
            npm_config_registry: "https://lower.example.com/",
            NPM_CONFIG_REGISTRY: "https://upper.example.com/",
          },
        }),
      ).toBe("https://lower.example.com");

      expect(
        resolveRegistryUrl({
          packageName: "@acme/buzz-trace",
          homeDir: "/home/u",
          readFile,
          env: {
            NPM_CONFIG_REGISTRY: "https://upper.example.com/",
          },
        }),
      ).toBe("https://upper.example.com");

      expect(
        resolveRegistryUrl({
          packageName: "@acme/buzz-trace",
          homeDir: "/home/u",
          readFile,
          env: {},
        }),
      ).toBe("https://scoped.example.com");

      expect(
        resolveRegistryUrl({
          packageName: "buzz-trace",
          homeDir: "/home/u",
          readFile,
          env: {},
        }),
      ).toBe("https://global-npmrc.example.com");

      expect(
        resolveRegistryUrl({
          packageName: "buzz-trace",
          homeDir: "/home/u",
          readFile: () => "",
          env: {},
        }),
      ).toBe(DEFAULT_NPM_REGISTRY);
    });

    it("ignores @scope:registry entries for unscoped packages and safely handles __proto__ keys", () => {
      const npmrc = [
        "__proto__=polluted",
        "@buzz-trace:registry=https://wrong-scoped.example.com/",
        "registry=https://correct.example.com/",
      ].join("\n");

      const parsed = readUserNpmrc("/home/u", () => npmrc);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(parsed, "__proto__")?.value).toBe("polluted");

      expect(
        resolveRegistryUrl({
          packageName: "buzz-trace",
          homeDir: "/home/u",
          readFile: () => npmrc,
          env: {},
        }),
      ).toBe("https://correct.example.com");
    });

    it("falls through invalid overrides to the next valid registry source", () => {
      const readFile = () =>
        [
          "@acme:registry=http://insecure-scoped.example.com",
          "registry=https://fallback-npmrc.example.com/",
        ].join("\n");

      expect(
        resolveRegistryUrl({
          packageName: "@acme/buzz-trace",
          homeDir: "/home/u",
          readFile,
          env: {
            BUZZ_TRACE_NPM_REGISTRY: "http://evil.example.com",
            npm_config_registry: "https://user:pass@bad.example.com",
            NPM_CONFIG_REGISTRY: "not a url",
          },
        }),
      ).toBe("https://fallback-npmrc.example.com");
    });

    it("prefers injected env.HOME / env.USERPROFILE over host os.homedir() when homeDir is omitted", () => {
      const injectedHome = path.join(tmpDir, "injected-home");
      fs.mkdirSync(injectedHome, { recursive: true });
      fs.writeFileSync(
        path.join(injectedHome, ".npmrc"),
        "registry=https://injected-env.example.com/\n",
        "utf8",
      );

      // Put a decoy .npmrc in the test process's os.homedir() to prove it is NOT read.
      const hostNpmrc = path.join(os.homedir(), ".npmrc");
      const hadHostNpmrc = fs.existsSync(hostNpmrc);
      const prevHostNpmrc = hadHostNpmrc ? fs.readFileSync(hostNpmrc, "utf8") : undefined;
      fs.writeFileSync(hostNpmrc, "registry=https://host-decoy.example.com/\n", "utf8");
      try {
        expect(
          resolveRegistryUrl({
            packageName: "buzz-trace",
            env: { HOME: `  ${injectedHome}  ` },
            platform: "linux",
          }),
        ).toBe("https://injected-env.example.com");

        expect(
          resolveRegistryUrl({
            packageName: "buzz-trace",
            env: { USERPROFILE: injectedHome, HOME: os.homedir() },
            platform: "win32",
          }),
        ).toBe("https://injected-env.example.com");
      } finally {
        if (hadHostNpmrc && prevHostNpmrc !== undefined) {
          fs.writeFileSync(hostNpmrc, prevHostNpmrc, "utf8");
        } else {
          fs.rmSync(hostNpmrc, { force: true });
        }
      }
    });
  });

  describe("fetchLatestVersion", () => {
    it("exports the expected default timeout constant", () => {
      expect(DEFAULT_CHECK_TIMEOUT_MS).toBe(2_000);
    });

    it("uses primary dist-tags endpoint on 200 with a single fetch call", async () => {
      const fetchMock = vi.fn(async () => {
        return new Response(JSON.stringify({ latest: "0.7.1", next: "0.8.0-rc.1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });

      const res = await fetchLatestVersion({
        packageName: "buzz-trace",
        registryUrl: "https://registry.npmjs.org/",
        userAgent: "buzz-trace/0.6.0",
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      expect(res).toEqual({ ok: true, latest: "0.7.1" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("https://registry.npmjs.org/-/package/buzz-trace/dist-tags");
      expect(new Headers(init.headers).get("accept")).toBe("application/json");
      expect(new Headers(init.headers).get("user-agent")).toBe("buzz-trace/0.6.0");
      expect(init.signal).toBeInstanceOf(AbortSignal);
    });

    it("URL-encodes scoped package names", async () => {
      const fetchMock = vi.fn(async () => {
        return new Response(JSON.stringify({ latest: "1.2.3" }), { status: 200 });
      });

      const res = await fetchLatestVersion({
        packageName: "@acme/buzz-trace",
        registryUrl: "https://registry.npmjs.org",
        userAgent: "buzz-trace/0.6.0",
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      expect(res).toEqual({ ok: true, latest: "1.2.3" });
      expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe(
        "https://registry.npmjs.org/-/package/%40acme%2Fbuzz-trace/dist-tags",
      );
    });

    it.each([404, 405, 501])(
      "falls back to abbreviated packument ONLY on HTTP %i",
      async (statusCode) => {
        const fetchMock = vi
          .fn()
          .mockResolvedValueOnce(new Response("not supported", { status: statusCode }))
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ "dist-tags": { latest: "0.7.2" } }), { status: 200 }),
          );

        const res = await fetchLatestVersion({
          packageName: "buzz-trace",
          registryUrl: "https://mirror.example.com",
          userAgent: "buzz-trace/0.6.0",
          fetchImpl: fetchMock as unknown as typeof fetch,
        });

        expect(res).toEqual({ ok: true, latest: "0.7.2" });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const [fallbackUrl, fallbackInit] = fetchMock.mock.calls[1] as unknown as [
          string,
          RequestInit,
        ];
        expect(fallbackUrl).toBe("https://mirror.example.com/buzz-trace");
        expect(new Headers(fallbackInit.headers).get("accept")).toBe(
          "application/vnd.npm.install-v1+json",
        );
      },
    );

    it.each([401, 403, 500, 503])(
      "does NOT fall back on HTTP %i (exactly 1 fetch call)",
      async (statusCode) => {
        const fetchMock = vi.fn(async () => new Response("error", { status: statusCode }));

        const res = await fetchLatestVersion({
          packageName: "buzz-trace",
          registryUrl: "https://registry.npmjs.org",
          userAgent: "buzz-trace/0.6.0",
          fetchImpl: fetchMock as unknown as typeof fetch,
        });

        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.status).toBe(statusCode);
        }
        expect(fetchMock).toHaveBeenCalledTimes(1);
      },
    );

    it("does NOT fall back on network failure or timeout and sanitizes error reason", async () => {
      const fetchMock = vi.fn(async () => {
        throw new Error("connect ECONNREFUSED\n\x1b[31msecret\x1b[0m");
      });

      const res = await fetchLatestVersion({
        packageName: "buzz-trace",
        registryUrl: "https://registry.npmjs.org",
        userAgent: "buzz-trace/0.6.0",
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBeUndefined();
        expect(res.reason).not.toContain("\n");
        expect(res.reason).not.toContain("\x1b");
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("rejects non-canonical latest strings and non-string values with ok: false", async () => {
      const badPayloads = [
        { latest: "v0.7.1" },
        { latest: " 0.7.1\n" },
        { latest: "0.7.1-rc.1" },
        { latest: "0.7.1+build.42" },
        { latest: "01.2.3" },
        { latest: 71 },
        { latest: null },
        {},
        { latest: "0.7.1\x1b[31m\u202e" },
      ];

      for (const payload of badPayloads) {
        const fetchMock = vi.fn(
          async () => new Response(JSON.stringify(payload), { status: 200 }),
        );
        const res = await fetchLatestVersion({
          packageName: "buzz-trace",
          registryUrl: "https://registry.npmjs.org",
          userAgent: "buzz-trace/0.6.0",
          fetchImpl: fetchMock as unknown as typeof fetch,
        });
        expect(res.ok, JSON.stringify(payload)).toBe(false);
        if (!res.ok) {
          expect(res.reason).not.toContain("\x1b");
          expect(res.reason).not.toContain("\u202e");
          expect(res.reason).not.toContain("\n");
        }
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }
    });

    it("rejects insecure or malformed registry URLs without calling fetch", async () => {
      const fetchMock = vi.fn();
      const res = await fetchLatestVersion({
        packageName: "buzz-trace",
        registryUrl: "http://evil.example.com",
        userAgent: "buzz-trace/0.6.0",
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      expect(res.ok).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns fallback HTTP failure when both dist-tags and packument fail and does not fallback on 200 invalid JSON", async () => {
      const fetch404 = vi
        .fn()
        .mockResolvedValueOnce(new Response("missing", { status: 404 }))
        .mockResolvedValueOnce(new Response("still missing", { status: 404 }));

      const res404 = await fetchLatestVersion({
        packageName: "buzz-trace",
        registryUrl: "https://registry.npmjs.org",
        userAgent: "buzz-trace/0.6.0",
        fetchImpl: fetch404 as unknown as typeof fetch,
      });
      expect(res404.ok).toBe(false);
      if (!res404.ok) {
        expect(res404.status).toBe(404);
      }
      expect(fetch404).toHaveBeenCalledTimes(2);

      const fetchBadJson = vi.fn(
        async () => new Response("not-json{", { status: 200 }),
      );
      const resBadJson = await fetchLatestVersion({
        packageName: "buzz-trace",
        registryUrl: "https://registry.npmjs.org",
        userAgent: "buzz-trace/0.6.0",
        fetchImpl: fetchBadJson as unknown as typeof fetch,
      });
      expect(resBadJson.ok).toBe(false);
      expect(fetchBadJson).toHaveBeenCalledTimes(1);
    });

    it("aborts slow fetch requests via timeoutMs signal", async () => {
      const fetchSlow = vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new DOMException("The operation was aborted", "TimeoutError"));
          });
        });
      });

      const res = await fetchLatestVersion({
        packageName: "buzz-trace",
        registryUrl: "https://registry.npmjs.org",
        userAgent: "buzz-trace/0.6.0",
        timeoutMs: 25,
        fetchImpl: fetchSlow as unknown as typeof fetch,
      });

      expect(res.ok).toBe(false);
      expect(fetchSlow).toHaveBeenCalledTimes(1);
    });

    it("follows valid HTTPS->HTTPS redirects (including signed CDN query strings) with manual redirect mode and shared AbortSignal", async () => {
      const seenSignals: (AbortSignal | null | undefined)[] = [];
      const seenRedirects: (RequestRedirect | undefined)[] = [];
      const seenUrls: string[] = [];

      const fetchMock = vi
        .fn(async (url: string, init?: RequestInit) => {
          seenUrls.push(url);
          seenSignals.push(init?.signal);
          seenRedirects.push(init?.redirect);
          if (seenUrls.length === 1) {
            return new Response(null, {
              status: 302,
              headers: {
                location: "https://cdn.example.com/dist-tags?token=abc&sig=xyz@1",
              },
            });
          }
          return new Response(JSON.stringify({ latest: "0.8.0" }), { status: 200 });
        });

      const res = await fetchLatestVersion({
        packageName: "buzz-trace",
        registryUrl: "https://registry.npmjs.org",
        userAgent: "buzz-trace/0.6.0",
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      expect(res).toEqual({ ok: true, latest: "0.8.0" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(seenUrls).toEqual([
        "https://registry.npmjs.org/-/package/buzz-trace/dist-tags",
        "https://cdn.example.com/dist-tags?token=abc&sig=xyz@1",
      ]);
      expect(seenRedirects).toEqual(["manual", "manual"]);
      expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
      expect(seenSignals[1]).toBe(seenSignals[0]);
    });

    it("rejects HTTPS->remote HTTP downgrade redirects without following them", async () => {
      const fetchMock = vi.fn(async () => {
        return new Response(null, {
          status: 301,
          headers: { location: "http://evil.example.com/dist-tags" },
        });
      });

      const res = await fetchLatestVersion({
        packageName: "buzz-trace",
        registryUrl: "https://registry.npmjs.org",
        userAgent: "buzz-trace/0.6.0",
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toContain("disallowed redirect target");
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("rejects redirects with embedded credentials or invalid response.url from custom fetchImpl", async () => {
      for (const badLocation of [
        "https://user:pass@cdn.example.com/dist-tags",
        "https://@cdn.example.com/dist-tags",
        "//user:pass@cdn.example.com/dist-tags",
      ]) {
        const fetchMock = vi.fn(async () => {
          return new Response(null, {
            status: 302,
            headers: { location: badLocation },
          });
        });

        const res = await fetchLatestVersion({
          packageName: "buzz-trace",
          registryUrl: "https://registry.npmjs.org",
          userAgent: "buzz-trace/0.6.0",
          fetchImpl: fetchMock as unknown as typeof fetch,
        });

        expect(res.ok, badLocation).toBe(false);
        if (!res.ok) {
          expect(res.reason).toContain("disallowed redirect target");
          expect(res.reason).not.toContain("pass");
        }
        expect(fetchMock).toHaveBeenCalledTimes(1);
      }

      // Custom fetchImpl that ignored redirect: "manual" and followed to remote HTTP
      const fetchFollowedHttp = vi.fn(async () => {
        const response = new Response(JSON.stringify({ latest: "0.8.0" }), { status: 200 });
        Object.defineProperty(response, "url", {
          value: "http://evil.example.com/dist-tags",
        });
        return response;
      });
      const resFollowed = await fetchLatestVersion({
        packageName: "buzz-trace",
        registryUrl: "https://registry.npmjs.org",
        userAgent: "buzz-trace/0.6.0",
        fetchImpl: fetchFollowedHttp as unknown as typeof fetch,
      });
      expect(resFollowed.ok).toBe(false);
      if (!resFollowed.ok) {
        expect(resFollowed.reason).toContain("disallowed redirect target");
      }
    });

    it("rejects redirect loops exceeding 5 hops", async () => {
      let hop = 0;
      const fetchMock = vi.fn(async () => {
        hop += 1;
        return new Response(null, {
          status: 307,
          headers: { location: `https://registry.npmjs.org/hop/${String(hop)}` },
        });
      });

      const res = await fetchLatestVersion({
        packageName: "buzz-trace",
        registryUrl: "https://registry.npmjs.org",
        userAgent: "buzz-trace/0.6.0",
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toContain("too many redirects");
      }
      // Initial request + 5 redirects = 6 fetches before rejecting the 6th redirect response
      expect(fetchMock).toHaveBeenCalledTimes(6);
    });
  });

  describe("buildInstallCommand & manualInstallCommand", () => {
    const baseLocation = (kind: InstallLocation["kind"], prefix?: string): InstallLocation => ({
      kind,
      binPath: "/usr/local/bin/buzz-trace",
      resolvedBinPath: "/usr/local/lib/node_modules/buzz-trace/bin/buzz-trace.js",
      packageDir: "/usr/local/lib/node_modules/buzz-trace",
      prefix,
      writable: true,
    });

    it("rejects non-canonical versions, unsafe package names, and invalid registry URLs", () => {
      const loc = baseLocation("npm-global", "/usr/local");
      expect(
        buildInstallCommand({
          location: loc,
          packageName: "buzz-trace",
          version: "0.7.1 && rm -rf /",
          registryUrl: "https://registry.npmjs.org",
        }),
      ).toBeUndefined();

      expect(
        buildInstallCommand({
          location: loc,
          packageName: "buzz-trace",
          version: "v0.7.1",
          registryUrl: "https://registry.npmjs.org",
        }),
      ).toBeUndefined();

      expect(
        buildInstallCommand({
          location: loc,
          packageName: "buzz-trace",
          version: "0.7.1-rc.1",
          registryUrl: "https://registry.npmjs.org",
        }),
      ).toBeUndefined();

      expect(
        buildInstallCommand({
          location: loc,
          packageName: "buzz-trace",
          version: "0.7.1",
          registryUrl: "http://evil.example.com",
        }),
      ).toBeUndefined();

      expect(
        buildInstallCommand({
          location: loc,
          packageName: "--malicious-flag",
          version: "0.7.1",
          registryUrl: "https://registry.npmjs.org",
        }),
      ).toBeUndefined();
    });

    it("builds npm-global POSIX command via resolved sibling npm-cli.js and strips prefix env keys", () => {
      const cmd = buildInstallCommand({
        location: baseLocation("npm-global", "/home/u/.nvm/versions/node/v24"),
        packageName: "buzz-trace",
        version: "0.7.1",
        registryUrl: "https://registry.npmjs.org/",
        execPath: "/home/u/.nvm/versions/node/v24/bin/node",
        platform: "linux",
        exists: (p) => p === "/home/u/.nvm/versions/node/v24/bin/npm",
        realpath: () => "/home/u/.nvm/versions/node/v24/lib/node_modules/npm/bin/npm-cli.js",
      });

      expect(cmd).toEqual({
        file: "/home/u/.nvm/versions/node/v24/bin/node",
        args: [
          "/home/u/.nvm/versions/node/v24/lib/node_modules/npm/bin/npm-cli.js",
          "install",
          "--global",
          "--prefix",
          "/home/u/.nvm/versions/node/v24",
          "buzz-trace@0.7.1",
          "--registry",
          "https://registry.npmjs.org",
          "--ignore-scripts",
          "--no-fund",
          "--no-audit",
          "--no-update-notifier",
          "--loglevel=error",
        ],
        stripEnvKeys: ["npm_config_prefix", "NPM_CONFIG_PREFIX"],
      });
    });

    it("builds npm-global Windows command via sibling npm-cli.js and refuses .cmd shims when missing", () => {
      const winLoc: InstallLocation = {
        kind: "npm-global",
        binPath: "C:\\Users\\u\\AppData\\Roaming\\npm\\buzz-trace.cmd",
        prefix: "C:\\Users\\u\\AppData\\Roaming\\npm",
        writable: true,
      };

      const cmd = buildInstallCommand({
        location: winLoc,
        packageName: "buzz-trace",
        version: "0.7.1",
        registryUrl: "https://registry.npmjs.org",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        platform: "win32",
        exists: (p) => p === "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
      });

      expect(cmd).toEqual({
        file: "C:\\Program Files\\nodejs\\node.exe",
        args: [
          "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
          "install",
          "--global",
          "--prefix",
          "C:\\Users\\u\\AppData\\Roaming\\npm",
          "buzz-trace@0.7.1",
          "--registry",
          "https://registry.npmjs.org",
          "--ignore-scripts",
          "--no-fund",
          "--no-audit",
          "--no-update-notifier",
          "--loglevel=error",
        ],
        stripEnvKeys: ["npm_config_prefix", "NPM_CONFIG_PREFIX"],
      });

      const missingCli = buildInstallCommand({
        location: winLoc,
        packageName: "buzz-trace",
        version: "0.7.1",
        registryUrl: "https://registry.npmjs.org",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        platform: "win32",
        exists: (p) => p.endsWith("npm.cmd"),
      });
      expect(missingCli).toBeUndefined();
    });

    it("handles POSIX non-.js sibling npm, dangling symlink fallback to PATH, and missing prefix", () => {
      const nonJsCmd = buildInstallCommand({
        location: baseLocation("npm-global", "/usr/local"),
        packageName: "buzz-trace",
        version: "0.7.1",
        registryUrl: "https://registry.npmjs.org",
        execPath: "/usr/local/bin/node",
        platform: "linux",
        exists: (p) => p === "/usr/local/bin/npm",
        realpath: () => "/usr/local/bin/npm-bin",
      });
      expect(nonJsCmd?.file).toBe("/usr/local/bin/npm-bin");
      expect(nonJsCmd?.args[0]).toBe("install");

      const danglingCmd = buildInstallCommand({
        location: baseLocation("npm-global", "/usr/local"),
        packageName: "buzz-trace",
        version: "0.7.1",
        registryUrl: "https://registry.npmjs.org",
        execPath: "/usr/local/bin/node",
        platform: "linux",
        exists: () => true,
        realpath: () => {
          throw new Error("ENOENT");
        },
      });
      expect(danglingCmd?.file).toBe("npm");
      expect(danglingCmd?.args[0]).toBe("install");

      expect(
        buildInstallCommand({
          location: baseLocation("npm-global", undefined),
          packageName: "buzz-trace",
          version: "0.7.1",
          registryUrl: "https://registry.npmjs.org",
        }),
      ).toBeUndefined();
    });

    it("builds commands for pnpm-global, yarn-global, bun-global, and volta, and returns undefined for local/npx/unknown", () => {
      expect(
        buildInstallCommand({
          location: baseLocation("pnpm-global", "/home/u/.local/share/pnpm/global/5"),
          packageName: "buzz-trace",
          version: "0.7.1",
          registryUrl: "https://reg.example.com/",
        }),
      ).toEqual({
        file: "pnpm",
        args: ["add", "--global", "buzz-trace@0.7.1", "--registry", "https://reg.example.com"],
      });

      expect(
        buildInstallCommand({
          location: baseLocation("yarn-global", "/home/u/.yarn/global"),
          packageName: "buzz-trace",
          version: "0.7.1",
          registryUrl: "https://reg.example.com",
        }),
      ).toEqual({
        file: "yarn",
        args: ["global", "add", "buzz-trace@0.7.1", "--registry", "https://reg.example.com"],
      });

      expect(
        buildInstallCommand({
          location: baseLocation("bun-global", "/home/u/.bun"),
          packageName: "buzz-trace",
          version: "0.7.1",
          registryUrl: "https://reg.example.com",
        }),
      ).toEqual({
        file: "bun",
        args: ["add", "--global", "buzz-trace@0.7.1", "--registry", "https://reg.example.com"],
      });

      expect(
        buildInstallCommand({
          location: baseLocation("volta", "/home/u/.volta"),
          packageName: "buzz-trace",
          version: "0.7.1",
          registryUrl: "https://reg.example.com/",
        }),
      ).toEqual({
        file: "volta",
        args: ["install", "buzz-trace@0.7.1"],
        envOverrides: { npm_config_registry: "https://reg.example.com" },
        stripEnvKeys: ["NPM_CONFIG_REGISTRY"],
      });

      for (const nonUpgradable of ["local", "npx", "unknown"] as const) {
        expect(
          buildInstallCommand({
            location: baseLocation(nonUpgradable),
            packageName: "buzz-trace",
            version: "0.7.1",
            registryUrl: "https://registry.npmjs.org",
          }),
        ).toBeUndefined();
      }
    });

    it("formats manualInstallCommand for every InstallKind", () => {
      expect(manualInstallCommand("npm-global", "buzz-trace", "0.7.1")).toBe(
        "npm install -g buzz-trace@0.7.1",
      );
      expect(manualInstallCommand("pnpm-global", "buzz-trace", "0.7.1")).toBe(
        "pnpm add -g buzz-trace@0.7.1",
      );
      expect(manualInstallCommand("yarn-global", "buzz-trace", "0.7.1")).toBe(
        "yarn global add buzz-trace@0.7.1",
      );
      expect(manualInstallCommand("bun-global", "buzz-trace", "0.7.1")).toBe(
        "bun add -g buzz-trace@0.7.1",
      );
      expect(manualInstallCommand("volta", "buzz-trace", "0.7.1")).toBe(
        "volta install buzz-trace@0.7.1",
      );
      expect(manualInstallCommand("local", "buzz-trace", "0.7.1")).toBe(
        "npm install -g buzz-trace@0.7.1",
      );
      expect(manualInstallCommand("npx", "buzz-trace", "0.7.1")).toBe(
        "npm install -g buzz-trace@0.7.1",
      );
      expect(manualInstallCommand("unknown", "buzz-trace", "0.7.1")).toBe(
        "npm install -g buzz-trace@0.7.1",
      );

      const sanitized = manualInstallCommand(
        "npm-global",
        "buzz-trace\n\x1b[31m",
        "0.7.1\u202e",
      );
      expect(sanitized).not.toContain("\n");
      expect(sanitized).not.toContain("\x1b");
      expect(sanitized).not.toContain("\u202e");
    });
  });

  describe("runInstall", () => {
    it("exports the expected default install timeout constant", () => {
      expect(DEFAULT_INSTALL_TIMEOUT_MS).toBe(180_000);
    });

    it("spawns with hardened stdio/cwd/shell/windowsHide and scrubbed/overridden env", async () => {
      const child = createFakeChild(5555);
      let capturedFile = "";
      let capturedArgs: readonly string[] = [];
      let capturedOpts: Record<string, unknown> = {};

      const spawnMock = vi.fn((file: string, args: readonly string[], opts: Record<string, unknown>) => {
        capturedFile = file;
        capturedArgs = args;
        capturedOpts = opts;
        queueMicrotask(() => {
          child.stderr.end();
          child.emit("exit", 0, null);
        });
        return child;
      });

      const outcome = await runInstall(
        {
          file: "npm",
          args: ["install", "--global", "buzz-trace@0.7.1"],
          stripEnvKeys: ["npm_config_prefix", "NPM_CONFIG_PREFIX"],
          envOverrides: { npm_config_registry: "https://reg.example.com" },
        },
        {
          platform: "linux",
          env: {
            PATH: "/usr/bin",
            BUZZ_TRACE_AUTO_UPDATE: "on",
            [REEXEC_MARKER_ENV]: "0",
            PHOENIX_API_KEY: "secret-key",
            PHOENIX_PASSWORD: "secret-password",
            PHOENIX_EMAIL: "secret@example.com",
            npm_config_prefix: "/bad/prefix",
            NPM_CONFIG_PREFIX: "/bad/prefix2",
          },
          spawnImpl: spawnMock as unknown as SpawnLike,
        },
      );

      expect(outcome).toEqual({
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
      });
      expect(capturedFile).toBe("npm");
      expect(capturedArgs).toEqual(["install", "--global", "buzz-trace@0.7.1"]);
      expect(capturedOpts.stdio).toEqual(["ignore", "ignore", "pipe"]);
      expect(Boolean(capturedOpts.shell)).toBe(false);
      expect(capturedOpts.cwd).toBe(os.tmpdir());
      expect(capturedOpts.windowsHide).toBe(true);
      expect(capturedOpts.detached).toBe(true);

      const childEnv = capturedOpts.env as Record<string, string | undefined>;
      expect(childEnv.BUZZ_TRACE_AUTO_UPDATE).toBe("off");
      expect(childEnv[REEXEC_MARKER_ENV]).toBe("1");
      expect(childEnv.npm_config_registry).toBe("https://reg.example.com");
      expect(childEnv.PATH).toBe("/usr/bin");
      expect(childEnv.PHOENIX_API_KEY).toBeUndefined();
      expect(childEnv.PHOENIX_PASSWORD).toBeUndefined();
      expect(childEnv.PHOENIX_EMAIL).toBeUndefined();
      expect(childEnv.npm_config_prefix).toBeUndefined();
      expect(childEnv.NPM_CONFIG_PREFIX).toBeUndefined();
    });

    it("completes cleanly without deadlock when real child writes >128 KB to stdout", async () => {
      const outcome = await runInstall(
        {
          file: process.execPath,
          args: ["-e", "process.stdout.write('x'.repeat(256 * 1024));"],
        },
        { timeoutMs: 5_000 },
      );

      expect(outcome).toEqual({
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
      });
    });

    it("captures bounded last 4000 chars of stderr and returns sanitized last non-empty line", async () => {
      const script = [
        "process.stderr.write('A'.repeat(5000) + '\\n');",
        "process.stderr.write('\\x1b[31mERR!\\x1b[0m \\u202ebad\\tline\\n\\n   \\n');",
        "process.exit(2);",
      ].join(" ");

      const outcome = await runInstall(
        {
          file: process.execPath,
          args: ["-e", script],
        },
        { timeoutMs: 5_000 },
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.exitCode).toBe(2);
      expect(outcome.signal).toBeNull();
      expect(outcome.timedOut).toBe(false);
      expect(outcome.reason).toBeDefined();
      expect(outcome.reason).toContain("exited with code 2");
      expect(outcome.reason).toContain("\\x1b[31mERR!\\x1b[0m \\u202ebad line");
      expect(outcome.reason).not.toContain("\x1b");
      expect(outcome.reason).not.toContain("\u202e");
      expect(outcome.reason).not.toContain("\n");
      expect(outcome.reason!.length).toBeLessThanOrEqual(4_200);
    });

    it("kills POSIX process group on timeout, settles promptly on exit even when stderr stays open, and includes after Ns", async () => {
      const child = createFakeChild(9876);
      const killGroupMock = vi.fn((_pid: number, _sig: NodeJS.Signals) => {
        child.emit("exit", null, "SIGKILL");
      });

      const spawnMock = vi.fn(() => child);

      const started = Date.now();
      const outcome = await runInstall(
        { file: "npm", args: ["install"] },
        {
          platform: "linux",
          timeoutMs: 40,
          spawnImpl: spawnMock as unknown as SpawnLike,
          killGroupImpl: killGroupMock,
        },
      );
      const elapsed = Date.now() - started;

      expect(killGroupMock).toHaveBeenCalledTimes(1);
      expect(killGroupMock).toHaveBeenCalledWith(-9876, "SIGKILL");
      expect(outcome.ok).toBe(false);
      expect(outcome.timedOut).toBe(true);
      expect(outcome.signal).toBe("SIGKILL");
      expect(outcome.reason).toMatch(/\bafter \d+s\b/);
      expect(elapsed).toBeLessThan(1_000);
    });

    it("kills direct child on Windows timeout without calling killGroupImpl", async () => {
      const child = createFakeChild(4321);
      let detachedOpt: unknown;
      child.kill = vi.fn(() => {
        child.emit("exit", null, "SIGKILL");
        return true;
      });
      const killGroupMock = vi.fn();

      const spawnMock = vi.fn((_f: string, _a: readonly string[], opts: Record<string, unknown>) => {
        detachedOpt = opts.detached;
        return child;
      });

      const outcome = await runInstall(
        { file: "node.exe", args: ["npm-cli.js"] },
        {
          platform: "win32",
          timeoutMs: 30,
          spawnImpl: spawnMock as unknown as SpawnLike,
          killGroupImpl: killGroupMock,
        },
      );

      expect(detachedOpt).toBe(false);
      expect(killGroupMock).not.toHaveBeenCalled();
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(outcome.ok).toBe(false);
      expect(outcome.timedOut).toBe(true);
      expect(outcome.reason).toMatch(/\bafter \d+s\b/);
    });

    if (process.platform !== "win32") {
      it("kills real child + grandchild holding stderr on POSIX timeout without hanging", async () => {
        const script = [
          "const { spawn } = require('node:child_process');",
          "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'ignore', process.stderr] });",
          "setTimeout(() => {}, 30000);",
        ].join(" ");

        const started = Date.now();
        const outcome = await runInstall(
          { file: process.execPath, args: ["-e", script] },
          { timeoutMs: 80 },
        );
        const elapsed = Date.now() - started;

        expect(outcome.ok).toBe(false);
        expect(outcome.timedOut).toBe(true);
        expect(outcome.signal).toBe("SIGKILL");
        expect(outcome.reason).toMatch(/\bafter \d+s\b/);
        expect(elapsed).toBeLessThan(3_000);
      });
    }

    it("reports external signal death WITHOUT 'after Ns'", async () => {
      const child = createFakeChild(2222);
      const spawnMock = vi.fn(() => {
        queueMicrotask(() => {
          child.stderr.write("killed externally\n");
          child.stderr.end();
          child.emit("exit", null, "SIGTERM");
        });
        return child;
      });

      const outcome = await runInstall(
        { file: "npm", args: ["install"] },
        {
          timeoutMs: 10_000,
          spawnImpl: spawnMock as unknown as SpawnLike,
        },
      );

      expect(outcome.ok).toBe(false);
      expect(outcome.timedOut).toBe(false);
      expect(outcome.exitCode).toBeNull();
      expect(outcome.signal).toBe("SIGTERM");
      expect(outcome.reason).toContain("SIGTERM");
      expect(outcome.reason).not.toMatch(/\bafter \d+s\b/);
    });

    it("settles after brief drain window on normal exit even if stderr remains open", async () => {
      const child = createFakeChild(3333);
      const spawnMock = vi.fn(() => {
        queueMicrotask(() => {
          child.stderr.write("partial stderr\n");
          child.emit("exit", 1, null);
        });
        return child;
      });

      const started = Date.now();
      const outcome = await runInstall(
        { file: "npm", args: ["install"] },
        {
          timeoutMs: 10_000,
          spawnImpl: spawnMock as unknown as SpawnLike,
        },
      );
      const elapsed = Date.now() - started;

      expect(outcome.ok).toBe(false);
      expect(outcome.exitCode).toBe(1);
      expect(outcome.timedOut).toBe(false);
      expect(outcome.reason).toContain("partial stderr");
      expect(elapsed).toBeGreaterThanOrEqual(150);
      expect(elapsed).toBeLessThan(1_000);
    });

    it("handles synchronous spawn throws, async child errors, and Windows case-insensitive env stripping", async () => {
      const syncFail = await runInstall(
        { file: "npm", args: ["install"] },
        {
          spawnImpl: (() => {
            throw new Error("EACCES\nline2");
          }) as unknown as SpawnLike,
        },
      );
      expect(syncFail).toEqual({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut: false,
        reason: "npm: EACCES line2",
      });

      const missingBin = await runInstall(
        { file: path.join(tmpDir, "does-not-exist-binary"), args: [] },
        { timeoutMs: 2_000 },
      );
      expect(missingBin.ok).toBe(false);
      expect(missingBin.exitCode).toBeNull();
      expect(missingBin.signal).toBeNull();
      expect(missingBin.timedOut).toBe(false);
      expect(missingBin.reason).toContain("does-not-exist-binary");

      const winChild = createFakeChild(4444);
      let winEnv: Record<string, string | undefined> = {};
      const winSpawn = vi.fn((_f: string, _a: readonly string[], opts: Record<string, unknown>) => {
        winEnv = opts.env as Record<string, string | undefined>;
        queueMicrotask(() => {
          winChild.stderr.end();
          winChild.emit("exit", 0, null);
        });
        return winChild;
      });

      await runInstall(
        {
          file: "node.exe",
          args: ["npm-cli.js"],
          stripEnvKeys: ["npm_config_prefix"],
          envOverrides: { npm_config_registry: "https://new.example.com" },
        },
        {
          platform: "win32",
          env: {
            Path: "C:\\Windows",
            Phoenix_Api_Key: "secret",
            Npm_Config_Prefix: "C:\\old",
            NPM_CONFIG_REGISTRY: "https://old.example.com",
          },
          spawnImpl: winSpawn as unknown as SpawnLike,
        },
      );

      expect(winEnv.Phoenix_Api_Key).toBeUndefined();
      expect(winEnv.Npm_Config_Prefix).toBeUndefined();
      expect(winEnv.NPM_CONFIG_REGISTRY).toBeUndefined();
      expect(winEnv.npm_config_registry).toBe("https://new.example.com");
      expect(winEnv.Path).toBe("C:\\Windows");
    });

    it("ignores late child 'error' emitted during post-exit stderr drain window after exit code 0", async () => {
      const child = createFakeChild(6666);
      const spawnMock = vi.fn(() => {
        queueMicrotask(() => {
          child.emit("exit", 0, null);
          setTimeout(() => {
            child.emit("error", new Error("late post-exit stream error"));
            child.stderr.end();
          }, 20);
        });
        return child;
      });

      const outcome = await runInstall(
        { file: "npm", args: ["install"] },
        {
          timeoutMs: 5_000,
          spawnImpl: spawnMock as unknown as SpawnLike,
        },
      );

      expect(outcome).toEqual({
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
      });
    });

    it("strips uppercase NPM_CONFIG_REGISTRY on POSIX for volta install commands", async () => {
      const voltaCmd = buildInstallCommand({
        location: {
          kind: "volta",
          binPath: "/home/u/.volta/bin/buzz-trace",
          prefix: "/home/u/.volta",
          writable: true,
        },
        packageName: "buzz-trace",
        version: "0.7.1",
        registryUrl: "https://reg.example.com",
      });
      expect(voltaCmd).toBeDefined();

      const child = createFakeChild(7777);
      let capturedEnv: Record<string, string | undefined> = {};
      const spawnMock = vi.fn((_f: string, _a: readonly string[], opts: Record<string, unknown>) => {
        capturedEnv = opts.env as Record<string, string | undefined>;
        queueMicrotask(() => {
          child.stderr.end();
          child.emit("exit", 0, null);
        });
        return child;
      });

      const outcome = await runInstall(voltaCmd!, {
        platform: "linux",
        env: {
          PATH: "/usr/bin",
          NPM_CONFIG_REGISTRY: "https://stale-upper.example.com",
          npm_config_registry: "https://stale-lower.example.com",
        },
        spawnImpl: spawnMock as unknown as SpawnLike,
      });

      expect(outcome.ok).toBe(true);
      expect(capturedEnv.NPM_CONFIG_REGISTRY).toBeUndefined();
      expect(capturedEnv.npm_config_registry).toBe("https://reg.example.com");
    });
  });
});
