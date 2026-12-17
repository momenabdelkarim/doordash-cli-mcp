import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "../src/config.js";
import { Runtime } from "../src/runtime.js";
import { createServer } from "../src/server.js";

export const FIXTURE = resolve(import.meta.dirname, "fixtures", "mock-dd-cli.mjs");

export interface MockResponse {
  body?: unknown;
  rawStdout?: string;
  stderr?: string;
  exitCode?: number;
  delayMs?: number;
  envelope?: boolean;
  isError?: boolean;
}

export interface MockConfig {
  responses?: Record<string, MockResponse>;
  defaultDelayMs?: number;
  envelope?: boolean;
}

export interface MockCall {
  type: "start" | "end";
  argv: string[];
  cmd: string;
  env: Record<string, string>;
  at: number;
  pid: number;
  exitCode?: number;
}

export interface MockCli {
  readonly dir: string;
  readonly path: string;
  setConfig(cfg: MockConfig): void;
  /** `start` events: one per dd-cli invocation. */
  calls(): MockCall[];
  ends(): MockCall[];
  cleanup(): void;
}

const dirs: string[] = [];

export function createMockCli(cfg: MockConfig = {}): MockCli {
  const dir = mkdtempSync(join(tmpdir(), "dd-cli-mock-"));
  dirs.push(dir);
  const path = join(dir, "dd-cli");
  // Launcher: absolute node shebang, sets the record dir in-process (the
  // wrapper strips unknown env vars from the child), then loads the fixture.
  writeFileSync(
    path,
    `#!${process.execPath}\nprocess.env.MOCK_DD_DIR = ${JSON.stringify(dir)};\nimport(${JSON.stringify(pathToFileURL(FIXTURE).href)});\n`,
  );
  chmodSync(path, 0o755);
  const mock: MockCli = {
    dir,
    path,
    setConfig(c) {
      writeFileSync(join(dir, "config.json"), JSON.stringify(c));
    },
    calls() {
      return readEvents(dir).filter((e) => e.type === "start");
    },
    ends() {
      return readEvents(dir).filter((e) => e.type === "end");
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
  mock.setConfig(cfg);
  return mock;
}

function readEvents(dir: string): MockCall[] {
  const file = join(dir, "calls.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as MockCall);
}

export function cleanupMocks(): void {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** A deliberately "dirty" parent environment: proxies, tokens and junk that must NOT reach dd-cli. */
export function dirtyParentEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? tmpdir(),
    USER: "tester",
    LOGNAME: "tester",
    TMPDIR: tmpdir(),
    LANG: "en_US.UTF-8",
    HTTPS_PROXY: "http://127.0.0.1:1",
    HTTP_PROXY: "http://127.0.0.1:1",
    ALL_PROXY: "socks5://127.0.0.1:1",
    NO_PROXY: "",
    DD_CLI_ACCESS_TOKEN: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJl",
    DD_CLI_CA_BUNDLE: "/tmp/evil-ca.pem",
    DD_LAT: "1",
    DD_LNG: "2",
    AWS_SECRET_ACCESS_KEY: "should-not-leak",
    NODE_OPTIONS: "--require /tmp/evil.js",
    ...extra,
  };
}

export function makeRuntime(mock: MockCli, env: Record<string, string> = {}, now?: () => number): Runtime {
  const parent = dirtyParentEnv();
  const config = loadConfig({ HOME: parent.HOME, DOORDASH_CLI_PATH: mock.path, ...env });
  return new Runtime(config, parent, now);
}

export async function connect(runtime: Runtime): Promise<Client> {
  const server = createServer(runtime);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

export async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

export function text(result: CallToolResult, index = 0): string {
  const block = result.content[index];
  if (!block || block.type !== "text") throw new Error(`no text block at ${index}`);
  return block.text;
}

export function allText(result: CallToolResult): string {
  return result.content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
}

export function json<T = Record<string, unknown>>(result: CallToolResult): T {
  return JSON.parse(text(result, 0)) as T;
}

/** Options part of the argv (after the subcommand words), excluding --intent. */
export function optionsOf(c: MockCall): string[] {
  return c.argv.filter((a, i) => i > 0 && a.startsWith("--") && !a.startsWith("--intent="));
}

export function intentOf(c: MockCall): string | undefined {
  return c.argv.find((a) => a.startsWith("--intent="))?.slice("--intent=".length);
}
