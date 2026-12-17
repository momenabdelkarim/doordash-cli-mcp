import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Runtime } from "./runtime.js";
import { createServer } from "./server.js";

/**
 * Optional loopback-only Streamable HTTP transport.
 *
 * - Binds 127.0.0.1 only (hard-coded; not configurable).
 * - Fail-closed: refuses to start without DOORDASH_MCP_HTTP_TOKEN (≥ 32 chars).
 * - Every request: loopback peer, exact Host allowlist, Origin allowlist
 *   (DNS-rebinding protection), then constant-time Bearer check.
 * - Stateless: one MCP server + transport per POST; GET/DELETE return 405.
 */

export const HTTP_BIND_HOST = "127.0.0.1";
export const MCP_PATH = "/mcp";
export const MIN_TOKEN_LENGTH = 32;
const MAX_BODY_BYTES = 1024 * 1024;
/** Authenticated requests processed at once; more get 503 (nothing is started for them). */
export const DEFAULT_MAX_INFLIGHT_REQUESTS = 16;
const MAX_CONNECTIONS = 64;
const LOOPBACK_PEERS = new Set(["127.0.0.1", "::ffff:127.0.0.1", "::1"]);

export interface HttpOptions {
  readonly port: number;
  readonly token: string | undefined;
  /** Extra exact Host header values (e.g. a tunnel hostname that rewrites to loopback). */
  readonly extraAllowedHosts?: readonly string[];
  /** Cap on concurrently processed authenticated requests (default 16). */
  readonly maxInflightRequests?: number;
}

export interface RunningHttpServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

export function assertUsableToken(token: string | undefined): string {
  if (token === undefined || token.trim() === "") {
    throw new Error("Refusing to start HTTP transport: DOORDASH_MCP_HTTP_TOKEN is not set (fail-closed).");
  }
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(`Refusing to start HTTP transport: DOORDASH_MCP_HTTP_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters.`);
  }
  if (/\s/.test(token)) throw new Error("Refusing to start HTTP transport: DOORDASH_MCP_HTTP_TOKEN must not contain whitespace.");
  return token;
}

export function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  if (!/^\d{1,5}$/.test(raw.trim())) throw new Error(`Invalid port: ${raw}`);
  const n = Number.parseInt(raw.trim(), 10);
  if (n < 0 || n > 65_535) throw new Error(`Invalid port: ${raw}`);
  return n;
}

function digest(s: string): Buffer {
  return createHash("sha256").update(s, "utf8").digest();
}

export function bearerMatches(header: string | undefined, expected: string): boolean {
  if (typeof header !== "string") return false;
  const m = /^Bearer ([^\s]+)$/.exec(header.trim());
  if (!m || m[1] === undefined) return false;
  return timingSafeEqual(digest(m[1]), digest(expected));
}

function send(res: ServerResponse, status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function rpcError(code: number, message: string): Record<string, unknown> {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
}

async function readBody(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) return { ok: false, status: 413, message: "Request body too large" };
    chunks.push(buf);
  }
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown };
  } catch {
    return { ok: false, status: 400, message: "Parse error: body must be JSON" };
  }
}

export async function startHttpServer(runtime: Runtime, options: HttpOptions): Promise<RunningHttpServer> {
  const token = assertUsableToken(options.token);
  const maxInflight = Math.max(1, Math.floor(options.maxInflightRequests ?? DEFAULT_MAX_INFLIGHT_REQUESTS));
  let inflight = 0;
  let boundPort = options.port;
  const extraHosts = (options.extraAllowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter((h) => h !== "");

  const allowedHosts = (): Set<string> => new Set([`${HTTP_BIND_HOST}:${boundPort}`, `localhost:${boundPort}`, ...extraHosts]);
  const allowedOrigins = (): Set<string> =>
    new Set([
      `http://${HTTP_BIND_HOST}:${boundPort}`,
      `http://localhost:${boundPort}`,
      ...extraHosts.map((h) => `https://${h}`),
    ]);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    // 1. Peer must be loopback (defence in depth; we only bind 127.0.0.1).
    if (!LOOPBACK_PEERS.has(req.socket.remoteAddress ?? "")) {
      send(res, 403, rpcError(-32000, "Forbidden: non-loopback peer"));
      return;
    }
    // 2. DNS-rebinding protection: exact Host allowlist.
    const host = (req.headers.host ?? "").toLowerCase();
    if (!allowedHosts().has(host)) {
      send(res, 403, rpcError(-32000, "Forbidden: Host header not allowed"));
      return;
    }
    // 3. Browsers send Origin; if present it must be a loopback origin we serve.
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedOrigins().has(origin.toLowerCase())) {
      send(res, 403, rpcError(-32000, "Forbidden: Origin not allowed"));
      return;
    }
    // 4. Path.
    const path = new URL(req.url ?? "/", "http://placeholder").pathname;
    if (path !== MCP_PATH) {
      send(res, 404, rpcError(-32000, "Not found"));
      return;
    }
    // 5. Bearer token (constant-time).
    if (!bearerMatches(req.headers.authorization, token)) {
      send(res, 401, rpcError(-32001, "Unauthorized"), { "WWW-Authenticate": 'Bearer realm="doordash-cli-mcp"' });
      return;
    }
    // 6. Stateless: POST only.
    if (req.method !== "POST") {
      send(res, 405, rpcError(-32000, "Method not allowed"), { Allow: "POST" });
      return;
    }
    // 7. Bounded concurrency: refuse instead of queueing unboundedly.
    if (inflight >= maxInflight) {
      send(res, 503, rpcError(-32000, "Server busy: too many concurrent requests"), { "Retry-After": "2" });
      return;
    }
    inflight += 1;
    let released = false;
    const releaseSlot = (): void => {
      if (released) return;
      released = true;
      inflight -= 1;
    };
    res.on("close", releaseSlot);
    req.on("error", releaseSlot);
    const body = await readBody(req);
    if (!body.ok) {
      send(res, body.status, rpcError(-32700, body.message));
      return;
    }

    const server = createServer(runtime);
    // No sessionIdGenerator: stateless mode.
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
      enableDnsRebindingProtection: true,
      allowedHosts: [...allowedHosts()],
      allowedOrigins: [...allowedOrigins()],
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body.value);
  };

  const httpServer = createHttpServer((req, res) => {
    handle(req, res).catch(() => send(res, 500, rpcError(-32603, "Internal error")));
  });
  httpServer.headersTimeout = 15_000;
  httpServer.requestTimeout = 180_000;
  httpServer.maxConnections = MAX_CONNECTIONS;

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(options.port, HTTP_BIND_HOST, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });
  const addr = httpServer.address() as AddressInfo;
  boundPort = addr.port;

  return {
    server: httpServer,
    host: addr.address,
    port: addr.port,
    url: `http://${HTTP_BIND_HOST}:${addr.port}${MCP_PATH}`,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections();
        httpServer.close(() => resolve());
      }),
  };
}
