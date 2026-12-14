import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";

import {
  startStaticWebServer,
  metroNodeOptions,
  waitForMetro,
  warmMetro,
} from "../e2e/support/global-setup";
import { getE2EWebBaseURL, getE2EWebOrigin } from "../e2e/support/web-url";

class MetroPort {
  private readonly responses = new Map<string, { status: number; body: string }>();
  readonly requests: string[] = [];

  private constructor(
    readonly port: number,
    private readonly server: Server,
  ) {}

  static async listen(): Promise<MetroPort> {
    let endpoint!: MetroPort;
    const server = createServer((request, response) => {
      const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
      endpoint.requests.push(pathname);
      const served = endpoint.responses.get(pathname) ?? { status: 500, body: "fallback" };
      response.writeHead(served.status, { "content-type": "text/plain" });
      response.end(served.body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Failed to listen for Metro readiness test");
    }
    endpoint = new MetroPort(address.port, server);
    return endpoint;
  }

  serveMetro(): void {
    this.responses.set("/status", { status: 200, body: "packager-status:running" });
  }

  serveWarmableDocument(): void {
    this.responses.set("/", {
      status: 200,
      body: '<html><script src="/index.bundle?platform=web"></script></html>',
    });
    this.responses.set("/index.bundle", {
      status: 200,
      body: '"/lazy.bundle?platform=web&modulesOnly=true&runModule=false"',
    });
    this.responses.set("/lazy.bundle", { status: 200, body: "lazy chunk" });
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

let endpoint: MetroPort | null = null;

afterEach(async () => {
  await endpoint?.close();
  endpoint = null;
});

test("Metro readiness rejects another HTTP listener on the selected port", async () => {
  endpoint = await MetroPort.listen();

  await expect(waitForMetro(endpoint.port, { label: "Metro", timeoutMs: 150 })).rejects.toThrow(
    "Expected Metro status",
  );

  endpoint.serveMetro();
  await expect(waitForMetro(endpoint.port, { label: "Metro", timeoutMs: 150 })).resolves.toBe(
    undefined,
  );
});

test("Metro warmup compiles the document's same-origin scripts before tests start", async () => {
  endpoint = await MetroPort.listen();
  endpoint.serveWarmableDocument();

  await warmMetro(endpoint.port, { baseURL: "http://127.0.0.1:" + endpoint.port + "/override" });

  expect(endpoint.requests).toEqual(["/", "/index.bundle", "/lazy.bundle"]);
});

test("Metro warmup can skip lazy chunks when only the entry bundle is needed", async () => {
  endpoint = await MetroPort.listen();
  endpoint.serveWarmableDocument();

  await warmMetro(endpoint.port, { includeLazyChunks: false });

  expect(endpoint.requests).toEqual(["/", "/index.bundle"]);
});

test("static web server serves assets, falls back SPA routes to index.html, and rejects missing static chunks", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "paseo-static-web-test-"));
  mkdirSync(path.join(dir, "_expo/static/js/web"), { recursive: true });
  writeFileSync(path.join(dir, "index.html"), "<!doctype html><html><body>app</body></html>");
  writeFileSync(path.join(dir, "_expo/static/js/web/app.js"), "console.log('ok');");
  const server = await startStaticWebServer(dir);
  try {
    const root = await fetch(`http://127.0.0.1:${server.port}/`);
    expect(root.status).toBe(200);
    expect(root.headers.get("content-type")).toContain("text/html");
    expect(await root.text()).toContain("app");

    const spaRoute = await fetch(`http://127.0.0.1:${server.port}/h/srv_1/workspace/ws_1`);
    expect(spaRoute.status).toBe(200);
    expect(await spaRoute.text()).toContain("app");

    const script = await fetch(`http://127.0.0.1:${server.port}/_expo/static/js/web/app.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toContain("application/javascript");
    expect(await script.text()).toBe("console.log('ok');");

    const missingChunk = await fetch(
      `http://127.0.0.1:${server.port}/_expo/static/js/web/missing.js`,
    );
    expect(missingChunk.status).toBe(404);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Metro appends IPv4 DNS ordering after inherited Node options", async () => {
  const options = metroNodeOptions("--dns-result-order=ipv6first --trace-warnings");
  const child = spawnSync(
    process.execPath,
    ["-e", "process.stdout.write(require('node:dns').getDefaultResultOrder())"],
    { env: { ...process.env, NODE_OPTIONS: options }, encoding: "utf8" },
  );

  expect(child.status).toBe(0);
  expect(child.stdout).toBe("ipv4first");
});

test("E2E web origins use IPv4 loopback and preserve configured base URL overrides", () => {
  expect(getE2EWebBaseURL(8081, {})).toBe("http://127.0.0.1:8081");
  expect(getE2EWebBaseURL(8081, { E2E_WEB_BASE_URL: "http://127.0.0.1:9000/custom" })).toBe(
    "http://127.0.0.1:9000/custom",
  );
  expect(
    getE2EWebBaseURL(8081, {
      E2E_BASE_URL: "http://127.0.0.1:6767",
      E2E_WEB_BASE_URL: "http://127.0.0.1:9000",
    }),
  ).toBe("http://127.0.0.1:6767");
  expect(getE2EWebOrigin(8081, { E2E_WEB_BASE_URL: "http://127.0.0.1:9000/custom" })).toBe(
    "http://127.0.0.1:9000",
  );
});
