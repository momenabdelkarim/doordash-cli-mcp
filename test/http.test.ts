import { request } from "node:http";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { startHttpServer, type RunningHttpServer } from "../src/http.js";
import { cleanupMocks, createMockCli, makeRuntime } from "./helpers.js";

const TOKEN = "test-token-0123456789-abcdefghijklmnop";
let running: RunningHttpServer | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});
afterAll(cleanupMocks);

async function start(extraAllowedHosts: string[] = []): Promise<RunningHttpServer> {
  running = await startHttpServer(makeRuntime(createMockCli()), { port: 0, token: TOKEN, extraAllowedHosts });
  return running;
}

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "0" } },
};

/** Raw HTTP so the test controls the Host and Origin headers exactly. */
function raw(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: unknown },
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
    const req = request(
      {
        host: "127.0.0.1",
        port,
        method: opts.method ?? "POST",
        path: opts.path ?? "/mcp",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(payload ? { "Content-Length": Buffer.byteLength(payload).toString() } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c: Buffer) => (data += c.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe("loopback HTTP transport", () => {
  it("refuses to start without a bearer token (fail-closed)", async () => {
    const runtime = makeRuntime(createMockCli());
    await expect(startHttpServer(runtime, { port: 0, token: undefined })).rejects.toThrow(/fail-closed/);
    await expect(startHttpServer(runtime, { port: 0, token: "" })).rejects.toThrow(/fail-closed/);
    await expect(startHttpServer(runtime, { port: 0, token: "too-short" })).rejects.toThrow(/at least 32/);
  });

  it("binds to 127.0.0.1 only", async () => {
    const s = await start();
    expect(s.host).toBe("127.0.0.1");
    expect(s.url).toBe(`http://127.0.0.1:${s.port}/mcp`);
  });

  it("rejects missing and wrong bearer tokens with 401", async () => {
    const s = await start();
    const host = { Host: `127.0.0.1:${s.port}` };
    expect((await raw(s.port, { headers: host, body: INIT })).status).toBe(401);
    expect((await raw(s.port, { headers: { ...host, Authorization: `Bearer ${TOKEN}x` }, body: INIT })).status).toBe(401);
    expect((await raw(s.port, { headers: { ...host, Authorization: `Basic ${TOKEN}` }, body: INIT })).status).toBe(401);
    expect((await raw(s.port, { headers: { ...host, Authorization: TOKEN }, body: INIT })).status).toBe(401);
  });

  it("rejects bad Host headers (DNS rebinding) with 403, even with a valid token", async () => {
    const s = await start();
    for (const h of ["evil.example", `evil.example:${s.port}`, "127.0.0.1", `127.0.0.1:${s.port + 1}`, `localhost.evil.example:${s.port}`]) {
      const r = await raw(s.port, { headers: { Host: h, Authorization: `Bearer ${TOKEN}` }, body: INIT });
      expect(r.status, h).toBe(403);
    }
  });

  it("rejects non-loopback Origins with 403, even with a valid token", async () => {
    const s = await start();
    for (const o of ["https://evil.example", "null", `http://127.0.0.1:${s.port + 1}`, `https://127.0.0.1:${s.port}`]) {
      const r = await raw(s.port, { headers: { Host: `127.0.0.1:${s.port}`, Origin: o, Authorization: `Bearer ${TOKEN}` }, body: INIT });
      expect(r.status, o).toBe(403);
    }
  });

  it("only serves POST /mcp", async () => {
    const s = await start();
    const auth = { Host: `127.0.0.1:${s.port}`, Authorization: `Bearer ${TOKEN}` };
    expect((await raw(s.port, { path: "/", headers: auth, body: INIT })).status).toBe(404);
    expect((await raw(s.port, { method: "GET", headers: auth })).status).toBe(405);
    expect((await raw(s.port, { method: "DELETE", headers: auth })).status).toBe(405);
    expect((await raw(s.port, { headers: auth, body: undefined })).status).toBe(400);
  });

  it("accepts a valid bearer from a loopback Host/Origin", async () => {
    const s = await start();
    const r = await raw(s.port, {
      headers: { Host: `localhost:${s.port}`, Origin: `http://localhost:${s.port}`, Authorization: `Bearer ${TOKEN}` },
      body: INIT,
    });
    expect(r.status).toBe(200);
    expect(r.body).toContain("doordash-cli-mcp");
  });

  it("works end-to-end with the SDK Streamable HTTP client", async () => {
    const s = await start();
    const transport = new StreamableHTTPClientTransport(new URL(s.url), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    });
    const client = new Client({ name: "http-test", version: "0.0.0" });
    await client.connect(transport);
    try {
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toContain("dd_order_checkout_url");
      expect(names).not.toContain("dd_order_submit");
      const res = (await client.callTool({ name: "dd_address_list", arguments: {} })) as CallToolResult;
      expect(res.isError).toBeFalsy();
    } finally {
      await client.close();
    }
  });

  it("the SDK client is rejected without the bearer", async () => {
    const s = await start();
    const client = new Client({ name: "http-test", version: "0.0.0" });
    await expect(client.connect(new StreamableHTTPClientTransport(new URL(s.url)))).rejects.toThrow();
  });

  it("allows an explicitly configured extra Host", async () => {
    const s = await start(["dd-mcp.internal.test"]);
    const r = await raw(s.port, { headers: { Host: "dd-mcp.internal.test", Authorization: `Bearer ${TOKEN}` }, body: INIT });
    expect(r.status).toBe(200);
  });
});
