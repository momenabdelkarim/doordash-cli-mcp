import { afterAll, describe, expect, it } from "vitest";
import { call, cleanupMocks, connect, createMockCli, json, makeRuntime, allText, text } from "./helpers.js";

afterAll(cleanupMocks);

const C = "0a1b2c3d-0000-4000-8000-000000000001";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJlLXZhbHVl";
const SUBMIT_ON = { DOORDASH_MCP_ALLOW_ORDER_SUBMIT: "true" };

async function toolNames(env: Record<string, string> = {}): Promise<string[]> {
  const client = await connect(makeRuntime(createMockCli(), env));
  return (await client.listTools()).tools.map((t) => t.name);
}

describe("order submit registration", () => {
  it("is NOT registered by default", async () => {
    const names = await toolNames();
    expect(names).not.toContain("dd_order_submit");
    expect(names).toContain("dd_order_checkout_url");
    expect(names).toHaveLength(26);
  });

  it.each(["1", "TRUE", "yes", "True", " true"])("is NOT registered for DOORDASH_MCP_ALLOW_ORDER_SUBMIT=%j", async (v) => {
    expect(await toolNames({ DOORDASH_MCP_ALLOW_ORDER_SUBMIT: v })).not.toContain("dd_order_submit");
  });

  it("calling it while disabled fails without running dd-cli", async () => {
    const mock = createMockCli();
    const client = await connect(makeRuntime(mock));
    const res = await call(client, "dd_order_submit", { cart_uuid: C, approved_total_cents: 2137, tip_cents: 0, confirm_live_charge: true });
    expect(res.isError).toBe(true);
    expect(mock.calls()).toHaveLength(0);
  });

  it("is registered ONLY with DOORDASH_MCP_ALLOW_ORDER_SUBMIT=true", async () => {
    const names = await toolNames(SUBMIT_ON);
    expect(names).toContain("dd_order_submit");
    expect(names).toHaveLength(27);
  });

  it("never wraps login, export-token or other credential commands", async () => {
    const names = await toolNames({ ...SUBMIT_ON, DOORDASH_MCP_ALLOW_ADDRESS_CHANGES: "true" });
    expect(names.filter((n) => /login|token|auth|payment_method_set|ddfb|courier|doubledash|group/.test(n))).toEqual([]);
  });

  it("address set/add are opt-in only", async () => {
    expect(await toolNames()).not.toEqual(expect.arrayContaining(["dd_address_set"]));
    const names = await toolNames({ DOORDASH_MCP_ALLOW_ADDRESS_CHANGES: "true" });
    expect(names).toEqual(expect.arrayContaining(["dd_address_find", "dd_address_add", "dd_address_set"]));
  });
});

describe("order submit guards (when opted in)", () => {
  async function setup(env: Record<string, string> = {}) {
    const mock = createMockCli();
    const client = await connect(makeRuntime(mock, { ...SUBMIT_ON, ...env }));
    return { mock, client };
  }

  it("requires confirm_live_charge: true", async () => {
    const { mock, client } = await setup();
    await call(client, "dd_order_preview", { cart_uuid: C });
    for (const confirm of [false, "true", undefined]) {
      const res = await call(client, "dd_order_submit", { cart_uuid: C, approved_total_cents: 2137, tip_cents: 0, ...(confirm === undefined ? {} : { confirm_live_charge: confirm }) });
      expect(res.isError).toBe(true);
    }
    expect(mock.calls().filter((c) => c.cmd === "order submit")).toHaveLength(0);
  });

  it("enforces the tip cap (default 2000 cents) and integer cents", async () => {
    const { mock, client } = await setup();
    await call(client, "dd_order_preview", { cart_uuid: C });
    for (const tip of [2001, 999_999_999, -1, 5.5]) {
      const res = await call(client, "dd_order_submit", { cart_uuid: C, approved_total_cents: 2137, tip_cents: tip, confirm_live_charge: true });
      expect(res.isError).toBe(true);
    }
    expect(mock.calls().filter((c) => c.cmd === "order submit")).toHaveLength(0);
  });

  it("respects a configured lower tip cap", async () => {
    const { mock, client } = await setup({ DOORDASH_MCP_MAX_TIP_CENTS: "500" });
    await call(client, "dd_order_preview", { cart_uuid: C });
    expect((await call(client, "dd_order_submit", { cart_uuid: C, approved_total_cents: 2137, tip_cents: 600, confirm_live_charge: true })).isError).toBe(true);
    expect(mock.calls().filter((c) => c.cmd === "order submit")).toHaveLength(0);
  });

  it("requires a fresh preview with matching options", async () => {
    const { mock, client } = await setup();
    const noPreview = await call(client, "dd_order_submit", { cart_uuid: C, approved_total_cents: 2137, tip_cents: 300, confirm_live_charge: true });
    expect(text(noPreview)).toMatch(/preview/i);
    await call(client, "dd_order_preview", { cart_uuid: C, no_apply_credits: true });
    const mismatch = await call(client, "dd_order_submit", { cart_uuid: C, approved_total_cents: 2137, tip_cents: 300, confirm_live_charge: true });
    expect(text(mismatch)).toMatch(/no_apply_credits/);
    expect(mock.calls().filter((c) => c.cmd === "order submit")).toHaveLength(0);
  });

  it("a cart mutation after preview invalidates it", async () => {
    const { mock, client } = await setup();
    await call(client, "dd_order_preview", { cart_uuid: C });
    await call(client, "dd_cart_remove_item", { cart_uuid: C, cart_item_id: "line_42" });
    const res = await call(client, "dd_order_submit", { cart_uuid: C, approved_total_cents: 2137, tip_cents: 300, confirm_live_charge: true });
    expect(res.isError).toBe(true);
    expect(mock.calls().filter((c) => c.cmd === "order submit")).toHaveLength(0);
  });

  it("submits once with exact argv (--yes, tip) and refuses a second submit of the same cart", async () => {
    const { mock, client } = await setup();
    await call(client, "dd_order_preview", { cart_uuid: C });
    const ok = await call(client, "dd_order_submit", { cart_uuid: C, approved_total_cents: 2137, tip_cents: 300, confirm_live_charge: true });
    expect(ok.isError).toBeFalsy();
    expect(json(ok).order_uuid).toBe("99999999-2222-4333-8444-555555555555");
    const submits = mock.calls().filter((c) => c.cmd === "order submit");
    expect(submits.map((c) => c.argv)).toEqual([
      ["--json-output", "order", "submit", `--cart-uuid=${C}`, "--tip-cents=300", "--yes", "--intent=MCP tool: place order"],
    ]);
    await call(client, "dd_order_preview", { cart_uuid: C });
    const again = await call(client, "dd_order_submit", { cart_uuid: C, approved_total_cents: 2137, tip_cents: 300, confirm_live_charge: true });
    expect(again.isError).toBe(true);
    expect(text(again)).toMatch(/already submitted/);
    expect(mock.calls().filter((c) => c.cmd === "order submit")).toHaveLength(1);
  });

  it("never retries a failed submit and reports UNKNOWN_OUTCOME on timeout", async () => {
    const mock = createMockCli({ responses: { "order submit": { delayMs: 3_000 } } });
    const client = await connect(makeRuntime(mock, { ...SUBMIT_ON, DOORDASH_MCP_SUBMIT_TIMEOUT_MS: "1" }));
    // submit timeout is clamped to >= 35 s, so use a client-side abort instead to keep the test fast
    await call(client, "dd_order_preview", { cart_uuid: C });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    await expect(
      client.callTool({ name: "dd_order_submit", arguments: { cart_uuid: C, approved_total_cents: 2137, tip_cents: 0, confirm_live_charge: true } }, undefined, { signal: ac.signal }),
    ).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 300));
    expect(mock.calls().filter((c) => c.cmd === "order submit")).toHaveLength(1);
    // The cart is spent (write-ahead ledger) even though the outcome is unknown.
    await call(client, "dd_order_preview", { cart_uuid: C });
    const again = await call(client, "dd_order_submit", { cart_uuid: C, approved_total_cents: 2137, tip_cents: 0, confirm_live_charge: true });
    expect(text(again)).toMatch(/already submitted|unknown outcome/);
    expect(mock.calls().filter((c) => c.cmd === "order submit")).toHaveLength(1);
  });

  it("a failing submit is not retried", async () => {
    const mock = createMockCli({ responses: { "order submit": { exitCode: 1, stderr: "Error: CART_SUBMIT_REJECTED\n", rawStdout: "" } } });
    const client = await connect(makeRuntime(mock, SUBMIT_ON));
    await call(client, "dd_order_preview", { cart_uuid: C });
    const res = await call(client, "dd_order_submit", { cart_uuid: C, approved_total_cents: 2137, tip_cents: 0, confirm_live_charge: true });
    expect(res.isError).toBe(true);
    expect(mock.calls().filter((c) => c.cmd === "order submit")).toHaveLength(1);
  });
});

describe("checkout-url hand-off", () => {
  it("requires a fresh successful preview first", async () => {
    const mock = createMockCli();
    const client = await connect(makeRuntime(mock));
    const res = await call(client, "dd_order_checkout_url", { cart_uuid: C });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/PREVIEW_REQUIRED/);
    expect(mock.calls()).toHaveLength(0);
  });

  it("a failed preview (success:false) does not count", async () => {
    const mock = createMockCli({ responses: { "order preview": { body: { success: false, message: "Store closed" } } } });
    const client = await connect(makeRuntime(mock));
    await call(client, "dd_order_preview", { cart_uuid: C });
    expect(text(await call(client, "dd_order_checkout_url", { cart_uuid: C }))).toMatch(/PREVIEW_REQUIRED/);
  });

  it("returns a validated https DoorDash URL with guidance", async () => {
    const mock = createMockCli();
    const client = await connect(makeRuntime(mock));
    await call(client, "dd_order_preview", { cart_uuid: C });
    const res = await call(client, "dd_order_checkout_url", { cart_uuid: C });
    expect(res.isError).toBeFalsy();
    const body = json<{ checkout_url: string; guidance: string[] }>(res);
    expect(body.checkout_url).toBe(`https://www.doordash.com/consumer/checkout/?cart_uuid=${C}`);
    expect(body.guidance.join(" ")).toMatch(/Place Order/);
    expect(body.guidance.join(" ")).toMatch(/payment method/);
  });

  it.each([
    "http://www.doordash.com/checkout",
    "javascript:alert(document.cookie)",
    "https://doordash.com.attacker.example/checkout",
    "https://attacker.example/?r=https://www.doordash.com",
    "https://www.doordash.com@attacker.example/",
  ])("withholds %s", async (url) => {
    const mock = createMockCli({ responses: { "order checkout-url": { body: { success: true, checkout_url: url } } } });
    const client = await connect(makeRuntime(mock));
    await call(client, "dd_order_preview", { cart_uuid: C });
    const res = await call(client, "dd_order_checkout_url", { cart_uuid: C });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/REJECTED_CHECKOUT_URL/);
    expect(allText(res)).not.toContain(url);
  });

  it("can be relaxed with DOORDASH_MCP_REQUIRE_PREVIEW_BEFORE_CHECKOUT=false", async () => {
    const mock = createMockCli();
    const client = await connect(makeRuntime(mock, { DOORDASH_MCP_REQUIRE_PREVIEW_BEFORE_CHECKOUT: "false" }));
    expect((await call(client, "dd_order_checkout_url", { cart_uuid: C })).isError).toBeFalsy();
  });
});

describe("output sanitization", () => {
  it("strips assistant_instructions and widget_* from tool results", async () => {
    const mock = createMockCli();
    const client = await connect(makeRuntime(mock));
    const res = await call(client, "dd_search_restaurants", { query: "sushi", address_id: "addr-1" });
    const out = allText(res);
    expect(out).toContain("Mock Sushi");
    expect(out).not.toMatch(/assistant_instructions|widget_type|Do NOT output additional text/);
  });

  it("handles the v0.2.6 direct-object shape", async () => {
    const mock = createMockCli({ envelope: false });
    const client = await connect(makeRuntime(mock));
    const res = await call(client, "dd_get_menu", { store_id: 1 });
    expect(json(res).menu_id).toBe("1657275");
    expect(allText(res)).not.toContain("widget_menu");
  });

  it("drops provider payment ids from card listings", async () => {
    const client = await connect(makeRuntime(createMockCli()));
    const out = allText(await call(client, "dd_payment_method_list"));
    expect(out).toContain("4242");
    expect(out).not.toContain("provider_payment_method_id");
  });

  it("redacts JWTs and bearer tokens from errors", async () => {
    const mock = createMockCli({
      responses: { "cart list": { exitCode: 1, rawStdout: "", stderr: `Traceback: auth failed for token ${JWT}\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz\n` } },
    });
    const client = await connect(makeRuntime(mock));
    const res = await call(client, "dd_cart_list");
    expect(res.isError).toBe(true);
    const out = allText(res);
    expect(out).not.toContain(JWT);
    expect(out).not.toContain("abcdefghijklmnopqrstuvwxyz");
    expect(out).toContain("[REDACTED_JWT]");
    expect(out).toMatch(/dd-cli login/);
  });

  it("redacts JWTs inside successful payloads", async () => {
    const mock = createMockCli({ responses: { "order status": { body: { status: "placed", debug: `jwt=${JWT}` } } } });
    const client = await connect(makeRuntime(mock));
    expect(allText(await call(client, "dd_order_status", { order_uuid: "o-1" }))).not.toContain(JWT);
  });

  it("surfaces v0.2.6 stderr error codes", async () => {
    const mock = createMockCli({ responses: { "address list": { exitCode: 3, rawStdout: "", stderr: '{"error":{"code":"auth_expired","message":"Session expired"}}\n' } } });
    const client = await connect(makeRuntime(mock));
    const out = allText(await call(client, "dd_address_list"));
    expect(out).toMatch(/code=auth_expired/);
    expect(out).toMatch(/Session expired/);
  });

  it("the child never receives proxies, tokens or stray secrets", async () => {
    const mock = createMockCli();
    const client = await connect(makeRuntime(mock));
    await call(client, "dd_address_list");
    const env = mock.calls()[0]?.env ?? {};
    expect(env.BROWSER).toBe("/bin/false");
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "DD_CLI_ACCESS_TOKEN", "DD_CLI_CA_BUNDLE", "DD_LAT", "DD_LNG", "AWS_SECRET_ACCESS_KEY", "NODE_OPTIONS"]) {
      expect(env, k).not.toHaveProperty(k);
    }
    expect(env.HOME).toBeDefined();
    expect(env.USER).toBe("tester");
  });
});

describe("mutation serialization and zero retries", () => {
  it("concurrent cart mutations never overlap", async () => {
    const mock = createMockCli({ defaultDelayMs: 150 });
    const client = await connect(makeRuntime(mock));
    const items = [{ item_id: "1", item_name: "x", quantity: 1 }];
    await Promise.all([
      call(client, "dd_cart_add_items", { store_id: 1, menu_id: 2, items, cart_uuid: C }),
      call(client, "dd_cart_remove_item", { cart_uuid: C, cart_item_id: "line_1" }),
      call(client, "dd_promo_apply", { cart_uuid: C, promo_code: "SAVE5" }),
      call(client, "dd_cart_delete", { cart_uuid: C }),
    ]);
    const starts = mock.calls();
    const ends = mock.ends();
    expect(starts).toHaveLength(4);
    const spans = starts.map((s) => ({ start: s.at, end: ends.find((e) => e.pid === s.pid)?.at ?? Infinity })).sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i++) {
      expect(spans[i]!.start).toBeGreaterThanOrEqual(spans[i - 1]!.end);
    }
  });

  it("read-only calls are not serialized behind the lock", async () => {
    const mock = createMockCli({ defaultDelayMs: 300 });
    const client = await connect(makeRuntime(mock));
    const t0 = Date.now();
    await Promise.all([call(client, "dd_address_list"), call(client, "dd_cart_list"), call(client, "dd_order_history")]);
    expect(Date.now() - t0).toBeLessThan(900);
  });

  it.each([
    ["dd_cart_add_items", { store_id: 1, menu_id: 2, items: [{ item_id: "1", item_name: "x", quantity: 1 }] }, "cart add-items"],
    ["dd_cart_remove_item", { cart_uuid: C, cart_item_id: "line_1" }, "cart remove-item"],
    ["dd_cart_delete", { cart_uuid: C }, "cart delete"],
    ["dd_promo_apply", { cart_uuid: C, promo_code: "SAVE5" }, "promo apply"],
    ["dd_order_reorder", { order_uuid: "o-1" }, "order reorder"],
    ["dd_build_grocery_list", { items: [{ name: "milk" }] }, "build-grocery-list"],
  ])("%s runs exactly once on failure (no retry)", async (tool, args, cmd) => {
    const mock = createMockCli({ responses: { [cmd]: { exitCode: 1, rawStdout: "", stderr: "Error: upstream exploded\n" } } });
    const client = await connect(makeRuntime(mock));
    const res = await call(client, tool, args);
    expect(res.isError).toBe(true);
    expect(mock.calls()).toHaveLength(1);
  });

  it("a mutation timing out is reported as UNKNOWN_OUTCOME and not retried", async () => {
    const mock = createMockCli({ responses: { "cart add-items": { delayMs: 3_000 } } });
    const client = await connect(makeRuntime(mock, { DOORDASH_MCP_TIMEOUT_MS: "1000" }));
    const res = await call(client, "dd_cart_add_items", { store_id: 1, menu_id: 2, items: [{ item_id: "1", item_name: "x", quantity: 1 }], cart_uuid: C });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/^UNKNOWN_OUTCOME/);
    expect(text(res)).toMatch(/Do NOT retry/);
    expect(mock.calls()).toHaveLength(1);
  });

  it("transport-level mutation failures are flagged UNKNOWN_OUTCOME", async () => {
    const mock = createMockCli({ responses: { "promo apply": { exitCode: 5, rawStdout: "", stderr: '{"error":{"code":"timeout","message":"upstream timed out"}}' } } });
    const client = await connect(makeRuntime(mock));
    const res = await call(client, "dd_promo_apply", { cart_uuid: C, promo_code: "SAVE5" });
    expect(text(res)).toMatch(/^UNKNOWN_OUTCOME/);
    expect(mock.calls()).toHaveLength(1);
  });

  it("dd_cart_update_item reports a partial update without retrying", async () => {
    const mock = createMockCli({ responses: { "cart add-items": { exitCode: 1, rawStdout: "", stderr: "Error: item unavailable\n" } } });
    const client = await connect(makeRuntime(mock));
    const res = await call(client, "dd_cart_update_item", {
      cart_uuid: C,
      cart_item_id: "line_42",
      store_id: 1,
      menu_id: 2,
      item: { item_id: "1", item_name: "x", quantity: 2 },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/PARTIAL_UPDATE/);
    expect(mock.calls().map((c) => c.cmd)).toEqual(["cart remove-item", "cart add-items"]);
  });

  it("dd_cart_update_item does not re-add when the removal fails", async () => {
    const mock = createMockCli({ responses: { "cart remove-item": { exitCode: 1, rawStdout: "", stderr: "Error: no such line\n" } } });
    const client = await connect(makeRuntime(mock));
    const res = await call(client, "dd_cart_update_item", {
      cart_uuid: C,
      cart_item_id: "line_42",
      store_id: 1,
      menu_id: 2,
      item: { item_id: "1", item_name: "x", quantity: 2 },
    });
    expect(res.isError).toBe(true);
    expect(mock.calls().map((c) => c.cmd)).toEqual(["cart remove-item"]);
  });

  it("reports a missing binary clearly", async () => {
    const mock = createMockCli();
    const client = await connect(makeRuntime(mock, { DOORDASH_CLI_PATH: "/nonexistent/dd-cli" }));
    expect(text(await call(client, "dd_address_list"))).toMatch(/not found/);
  });
});
