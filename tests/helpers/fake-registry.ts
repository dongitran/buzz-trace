import * as crypto from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRegistryRequest {
  readonly method: string;
  readonly url: string;
}

export interface FakeRegistryVersionEntry {
  readonly version: string;
  readonly tarball: Buffer;
  readonly shasum: string;
  readonly integrity: string;
  readonly bin?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
}

export interface FakeNpmRegistryOptions {
  readonly packageName?: string;
  readonly initialLatest?: string;
}

/**
 * Lightweight local HTTP npm registry bound to `127.0.0.1:0` for real `npm install -g`
 * and `fetchLatestVersion` end-to-end tests without public internet access.
 */
export class FakeNpmRegistry {
  readonly packageName: string;
  latest: string;
  /** When non-null, every incoming HTTP request responds with this status code. */
  statusCode: number | null = null;
  /** When non-null, `GET /-/package/<pkg>/dist-tags` responds with this status code (e.g. 404 fallback). */
  distTagsStatus: number | null = null;
  readonly requests: RecordedRegistryRequest[] = [];

  private readonly versions = new Map<string, FakeRegistryVersionEntry>();
  private server: http.Server | null = null;
  private boundUrl: string | null = null;

  constructor(options: FakeNpmRegistryOptions = {}) {
    this.packageName = options.packageName ?? "buzz-trace";
    this.latest = options.initialLatest ?? "0.0.0";
  }

  get url(): string {
    if (this.boundUrl === null) {
      throw new Error("FakeNpmRegistry has not been started");
    }
    return this.boundUrl;
  }

  registerVersion(
    version: string,
    tarball: Buffer,
    options: {
      readonly bin?: Readonly<Record<string, string>>;
      readonly dependencies?: Readonly<Record<string, string>>;
    } = {},
  ): FakeRegistryVersionEntry {
    const shasum = crypto.createHash("sha1").update(tarball).digest("hex");
    const integrity = `sha512-${crypto.createHash("sha512").update(tarball).digest("base64")}`;
    const entry: FakeRegistryVersionEntry = {
      version,
      tarball,
      shasum,
      integrity,
      bin: options.bin ?? { [this.packageName]: `bin/${this.packageName}.js` },
      dependencies: options.dependencies ?? {},
    };
    this.versions.set(version, entry);
    return entry;
  }

  setLatest(version: string): void {
    this.latest = version;
  }

  clearRequests(): void {
    this.requests.length = 0;
  }

  reset(latest?: string): void {
    this.statusCode = null;
    this.distTagsStatus = null;
    this.clearRequests();
    if (latest !== undefined) {
      this.latest = latest;
    }
  }

  async start(): Promise<string> {
    if (this.server !== null && this.boundUrl !== null) {
      return this.boundUrl;
    }

    const server = http.createServer((req, res) => {
      this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });

    const address = server.address() as AddressInfo | null;
    if (address === null || typeof address === "string") {
      server.close();
      throw new Error("Failed to resolve FakeNpmRegistry listen address");
    }

    this.server = server;
    this.boundUrl = `http://127.0.0.1:${String(address.port)}`;
    return this.boundUrl;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundUrl = null;
    if (server === null) {
      return;
    }

    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeAllConnections?.();
    });
  }

  private sendJson(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    payload: unknown,
  ): void {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": String(body.length),
      "Cache-Control": "no-store",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(body);
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const method = req.method ?? "GET";
    const rawUrl = req.url ?? "/";
    this.requests.push({ method, url: rawUrl });

    if (this.statusCode !== null) {
      this.sendJson(req, res, this.statusCode, {
        error: `simulated HTTP ${String(this.statusCode)}`,
      });
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl, "http://127.0.0.1");
    } catch {
      this.sendJson(req, res, 400, { error: "invalid request URL" });
      return;
    }
    const pathname = parsed.pathname;
    const encodedPkg = encodeURIComponent(this.packageName);

    if (
      pathname === `/-/package/${encodedPkg}/dist-tags` ||
      pathname === `/-/package/${this.packageName}/dist-tags`
    ) {
      if (this.distTagsStatus !== null) {
        this.sendJson(req, res, this.distTagsStatus, {
          error: `simulated dist-tags HTTP ${String(this.distTagsStatus)}`,
        });
        return;
      }
      this.sendJson(req, res, 200, { latest: this.latest });
      return;
    }

    if (pathname === `/${encodedPkg}` || pathname === `/${this.packageName}`) {
      const versions: Record<string, unknown> = {};
      for (const entry of this.versions.values()) {
        versions[entry.version] = {
          name: this.packageName,
          version: entry.version,
          ...(entry.bin !== undefined ? { bin: entry.bin } : {}),
          dependencies: entry.dependencies ?? {},
          dist: {
            tarball: `${this.url}/tarballs/${encodeURIComponent(entry.version)}.tgz`,
            shasum: entry.shasum,
            integrity: entry.integrity,
          },
        };
      }
      this.sendJson(req, res, 200, {
        name: this.packageName,
        modified: "2026-01-01T00:00:00.000Z",
        "dist-tags": { latest: this.latest },
        versions,
      });
      return;
    }

    if (pathname.startsWith("/tarballs/") && pathname.endsWith(".tgz")) {
      const rawVersion = pathname.slice("/tarballs/".length, -".tgz".length);
      let version: string;
      try {
        version = decodeURIComponent(rawVersion);
      } catch {
        this.sendJson(req, res, 400, { error: "malformed tarball version" });
        return;
      }

      const entry = this.versions.get(version);
      if (entry === undefined) {
        this.sendJson(req, res, 404, { error: `tarball not found for ${version}` });
        return;
      }

      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(entry.tarball.length),
        "Cache-Control": "no-store",
      });
      if (method === "HEAD") {
        res.end();
        return;
      }
      res.end(entry.tarball);
      return;
    }

    this.sendJson(req, res, 404, { error: `not found: ${pathname}` });
  }
}
