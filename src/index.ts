#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { parsePort, startHttpServer } from "./http.js";
import { Runtime } from "./runtime.js";
import { createServer, toolNames } from "./server.js";
import { VERSION } from "./version.js";

const DEFAULT_HTTP_PORT = 8848;

const HELP = `doordash-cli-mcp ${VERSION}
Local single-user MCP server wrapping the DoorDash dd-cli binary.

Usage:
  doordash-cli-mcp                 stdio transport (default)
  doordash-cli-mcp --http [--port N]
                                   loopback Streamable HTTP on 127.0.0.1:N/mcp
                                   (requires DOORDASH_MCP_HTTP_TOKEN, >= 32 chars)
  doordash-cli-mcp --list-tools    print the tools this configuration exposes
  doordash-cli-mcp --version | --help

Environment (see README):
  DOORDASH_CLI_PATH                  dd-cli binary (default ~/.local/bin/dd-cli)
  DOORDASH_MCP_TIMEOUT_MS            per-call timeout, 1000-120000 (default 30000)
  DOORDASH_MCP_HTTP_PORT             enable HTTP on this port
  DOORDASH_MCP_HTTP_TOKEN            bearer token for HTTP (required for HTTP)
  DOORDASH_MCP_ALLOW_ORDER_SUBMIT    "true" registers dd_order_submit (real money). Default off.
  DOORDASH_MCP_MAX_TIP_CENTS         tip cap for dd_order_submit (default 2000)
  DOORDASH_MCP_ALLOW_ADDRESS_CHANGES "true" registers address find/add/set. Default off.
`;

interface Cli {
  http: boolean;
  port: number | undefined;
  help: boolean;
  version: boolean;
  listTools: boolean;
}

function parseArgs(argv: readonly string[]): Cli {
  const cli: Cli = { http: false, port: undefined, help: false, version: false, listTools: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--http") cli.http = true;
    else if (a === "--help" || a === "-h") cli.help = true;
    else if (a === "--version" || a === "-v") cli.version = true;
    else if (a === "--list-tools") cli.listTools = true;
    else if (a === "--port") {
      cli.port = parsePort(argv[++i]);
      cli.http = true;
    } else if (a.startsWith("--port=")) {
      cli.port = parsePort(a.slice("--port=".length));
      cli.http = true;
    } else throw new Error(`Unknown argument: ${a}`);
  }
  return cli;
}

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.help) {
    process.stdout.write(HELP);
    return;
  }
  if (cli.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  const config = loadConfig();
  const runtime = new Runtime(config);

  if (cli.listTools) {
    process.stdout.write(`${toolNames(runtime).join("\n")}\n`);
    return;
  }

  const envPort = parsePort(process.env.DOORDASH_MCP_HTTP_PORT);
  const useHttp = cli.http || envPort !== undefined;

  if (useHttp) {
    const port = cli.port ?? envPort ?? DEFAULT_HTTP_PORT;
    const extraAllowedHosts = (process.env.DOORDASH_MCP_ALLOWED_HOSTS ?? "").split(",");
    const running = await startHttpServer(runtime, { port, token: process.env.DOORDASH_MCP_HTTP_TOKEN, extraAllowedHosts });
    process.stderr.write(`doordash-cli-mcp ${VERSION}: listening on ${running.url} (bearer auth required)\n`);
    installShutdown(async () => {
      await running.close();
      await runtime.shutdown();
    });
    return;
  }

  const server = createServer(runtime);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(
    `doordash-cli-mcp ${VERSION}: stdio ready (order submit ${config.allowOrderSubmit ? "ENABLED" : "disabled"})\n`,
  );
  const stop = installShutdown(async () => {
    // Stop dd-cli children first (they get a short grace period), then close the transport.
    await runtime.shutdown();
    await server.close();
  });
  // The client closed the transport: shut down cleanly too.
  server.server.onclose = () => stop();
  // stdio EOF: listen on stdin directly as well, so children are terminated
  // even if the SDK transport never fires `onclose`.
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
}

/**
 * Run `cleanup` once on SIGINT / SIGTERM / SIGHUP (or when the returned
 * function is called), terminating any running dd-cli children, then exit.
 * A hard deadline guarantees the process exits even if cleanup hangs.
 */
function installShutdown(cleanup: () => Promise<void>): () => void {
  let started = false;
  const stop = (): void => {
    if (started) return;
    started = true;
    setTimeout(() => process.exit(1), 10_000).unref();
    cleanup()
      .catch(() => undefined)
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGHUP", stop);
  return stop;
}

main().catch((err: unknown) => {
  process.stderr.write(`doordash-cli-mcp: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
