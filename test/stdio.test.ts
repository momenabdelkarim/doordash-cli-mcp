import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { cleanupMocks, createMockCli } from "./helpers.js";

const ENTRY = resolve(import.meta.dirname, "..", "dist", "index.js");

afterAll(cleanupMocks);

async function startStdio(env: Record<string, string>): Promise<{ client: Client; close: () => Promise<void> }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp", ...env },
    stderr: "pipe",
  });
  const client = new Client({ name: "stdio-test", version: "0.0.0" });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

describe("stdio transport (built dist/index.js)", () => {
  it("dist entrypoint exists (npm test runs the build first)", () => {
    expect(existsSync(ENTRY)).toBe(true);
  });

  it("lists tools without dd_order_submit by default and invokes a tool end-to-end", async () => {
    const mock = createMockCli();
    const { client, close } = await startStdio({ DOORDASH_CLI_PATH: mock.path });
    try {
      const info = client.getServerVersion();
      expect(info?.name).toBe("doordash-cli-mcp");
      expect(client.getInstructions()).toMatch(/cannot place orders/);
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(names).toHaveLength(26);
      expect(names).toContain("dd_order_checkout_url");
      expect(names).not.toContain("dd_order_submit");

      const res = (await client.callTool({ name: "dd_search_restaurants", arguments: { query: "ramen", address_id: "addr-1" } })) as CallToolResult;
      expect(res.isError).toBeFalsy();
      const first = res.content[0];
      expect(first?.type === "text" ? first.text : "").toContain("Mock Sushi");
      expect(mock.calls()[0]?.argv).toEqual([
        "--json-output",
        "search",
        "--query=ramen",
        "--address-id=addr-1",
        "--intent=MCP tool: search restaurants",
      ]);
    } finally {
      await close();
    }
  });

  it("registers dd_order_submit only when DOORDASH_MCP_ALLOW_ORDER_SUBMIT=true", async () => {
    const mock = createMockCli();
    const { client, close } = await startStdio({ DOORDASH_CLI_PATH: mock.path, DOORDASH_MCP_ALLOW_ORDER_SUBMIT: "true" });
    try {
      const tools = (await client.listTools()).tools;
      const submit = tools.find((t) => t.name === "dd_order_submit");
      expect(submit).toBeDefined();
      expect(submit?.annotations?.destructiveHint).toBe(true);
      expect(JSON.stringify(submit?.inputSchema)).toContain("confirm_live_charge");
      expect(client.getInstructions()).toMatch(/ENABLED and charges real money/);
    } finally {
      await close();
    }
  });

  it("publishes useful JSON schemas (strict objects, recursive nested options)", async () => {
    const mock = createMockCli();
    const { client, close } = await startStdio({ DOORDASH_CLI_PATH: mock.path });
    try {
      const tools = (await client.listTools()).tools;
      const add = tools.find((t) => t.name === "dd_cart_add_items");
      expect(add?.inputSchema.required).toEqual(expect.arrayContaining(["store_id", "menu_id", "items"]));
      expect((add?.inputSchema as { additionalProperties?: unknown }).additionalProperties).toBe(false);
      const preview = tools.find((t) => t.name === "dd_order_preview");
      expect(preview?.description).toMatch(/fulfillment permanently switches/);
    } finally {
      await close();
    }
  });
});
