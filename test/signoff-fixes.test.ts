import { afterAll, describe, expect, it } from "vitest";
import { redactSecrets, sanitizePayload } from "../src/cli.js";
import { describeFailure, isAmbiguousPayload } from "../src/runtime.js";
import { GroupCarts, canonicalStoreId } from "../src/state.js";
import { mentionsBudget, quoteCartIds, scanGroupCarts, validatePreviewQuote } from "../src/validate.js";
import { allText, call, cleanupMocks, connect, createMockCli, json, makeRuntime, text, type MockCli } from "./helpers.js";

/**
 * Regression tests for the sign-off check: an outer `isError: true` never
 * hides the inner error, transport codes and empty results on mutations are
 * UNKNOWN_OUTCOME, nested work-budget values, escaped-JSON redaction,
 * object-valued `errors` codes, and group-cart store / quote cart identity.
 */

afterAll(cleanupMocks);

const C = "0a1b2c3d-0000-4000-8000-000000000001";
const OTHER = "0a1b2c3d-0000-4000-8000-0000000000bb";
const SUBMIT_ON = { DOORDASH_MCP_ALLOW_ORDER_SUBMIT: "true" };
const TOTAL = 2137;
const ITEM = { item_id: "1", item_name: "x", quantity: 1 };
const ADD = { store_id: 928163, menu_id: 2, items: [ITEM], cart_uuid: C };
const UPDATE = { cart_uuid: C, cart_item_id: "line_42", store_id: 928163, menu_id: 2, item: { ...ITEM, quantity: 2 } };

const cmds = (mock: MockCli, cmd: string) => mock.calls().filter((c) => c.cmd === cmd);

function quoteBody(extraQuote: Record<string, unknown> = {}, extraTop: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    success: true,
    quote: {
      net_total_before_tip: { display_string: "$21.37", unit_amount: TOTAL },
      store_order_cart: { fulfillment_type: "DELIVERY", is_consumer_pickup: false },
      ...extraQuote,
    },
    ...extraTop,
  };
}

/** v0.2.5 envelope: outer `isError: true`, real error only inside structuredContent. */
function erroredEnvelope(structured: Record<string, unknown>): string {
  return JSON.stringify({ content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured, isError: true });
}

// ---------------------------------------------------------------------------
// Blocking A: outer isError never hides the inner error; UNKNOWN_OUTCOME
// ---------------------------------------------------------------------------

describe("outer isError envelope falls through to the inner error", () => {
  it("describeFailure prefers a substantive inner error over the outer placeholder", () => {
    const f = describeFailure({ isError: true }, { success: false, error: "Request timed out" });
    expect(f.message).toBe("Request timed out");
    expect(f.diagnostics).toMatch(/Request timed out/);
    expect(f.empty).toBe(false);
  });

  it("describeFailure reads text blocks and error codes", () => {
    expect(describeFailure({ isError: true }, { text: "socket hang up while sending" }).message).toBe("socket hang up while sending");
    const coded = describeFailure({ isError: true }, { success: false, error: { code: "NETWORK_ERROR" } });
    expect(coded.codes).toEqual(["NETWORK_ERROR"]);
    expect(coded.empty).toBe(false);
    expect(describeFailure({ isError: true }, {}).empty).toBe(true);
    // A substantive OUTER message still wins.
    expect(describeFailure({ isError: true, error: "outer says no" }, { error: "inner" }).message).toBe("outer says no");
  });

  it.each([
    ["exit 0", 0],
    ["exit 1", 1],
  ])("cart add-items: {isError:true, structuredContent:{success:false, error:'Request timed out'}} (%s) is UNKNOWN_OUTCOME", async (_n, exitCode) => {
    const mock = createMockCli({
      responses: { "cart add-items": { rawStdout: erroredEnvelope({ success: false, error: "Request timed out" }), exitCode } },
    });
    const r = await call(await connect(makeRuntime(mock)), "dd_cart_add_items", ADD);
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/^UNKNOWN_OUTCOME/);
    expect(text(r)).toMatch(/Request timed out/);
    expect(text(r)).not.toMatch(/no details were given/);
  });

  it.each([
    ["error.code NETWORK_ERROR (exit 0, plain body)", { body: { success: false, error: { code: "NETWORK_ERROR", message: "Something went wrong" } }, envelope: false }],
    ["error.code ETIMEDOUT (envelope isError, exit 1)", { rawStdout: erroredEnvelope({ success: false, error: { code: "ETIMEDOUT" } }), exitCode: 1 }],
    ["errors[].code TIMEOUT (exit 0, plain body)", { body: { errors: [{ code: "TIMEOUT", message: "Please try again" }] }, envelope: false }],
    ["object errors code NETWORK_ERROR (exit 1)", { body: { success: false, errors: { cart: { code: "NETWORK_ERROR" } } }, envelope: false, exitCode: 1 }],
  ])("cart add-items with %s is UNKNOWN_OUTCOME", async (_n, response) => {
    const mock = createMockCli({ responses: { "cart add-items": response } });
    const r = await call(await connect(makeRuntime(mock)), "dd_cart_add_items", ADD);
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/^UNKNOWN_OUTCOME/);
    expect(text(r)).toMatch(/NETWORK_ERROR|ETIMEDOUT|TIMEOUT/);
  });

  it.each([
    ['{"content": []}', JSON.stringify({ content: [] })],
    ['{"content": [], "isError": false}', JSON.stringify({ content: [], isError: false })],
    ['{"content": [], "isError": true}', JSON.stringify({ content: [], isError: true })],
    ['{"isError": true} with an empty text block', JSON.stringify({ content: [{ type: "text", text: "" }], isError: true })],
    ['{"isError": true, "structuredContent": {}}', JSON.stringify({ content: [{ type: "text", text: "{}" }], structuredContent: {}, isError: true })],
    ['{"success": false}', JSON.stringify({ success: false })],
  ])("cart add-items returning %s (exit 0) is UNKNOWN_OUTCOME, never success", async (_n, rawStdout) => {
    const mock = createMockCli({ responses: { "cart add-items": { rawStdout } } });
    const r = await call(await connect(makeRuntime(mock)), "dd_cart_add_items", ADD);
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/^UNKNOWN_OUTCOME/);
  });

  it("an empty isError result with a non-zero exit on a mutation is UNKNOWN_OUTCOME", async () => {
    const mock = createMockCli({ responses: { "cart add-items": { rawStdout: JSON.stringify({ content: [], isError: true }), exitCode: 1 } } });
    const r = await call(await connect(makeRuntime(mock)), "dd_cart_add_items", ADD);
    expect(text(r)).toMatch(/^UNKNOWN_OUTCOME/);
  });

  it("isAmbiguousPayload covers empty envelope shapes but not real data", () => {
    expect(isAmbiguousPayload({ content: [] })).toBe(true);
    expect(isAmbiguousPayload({ content: [], isError: false, _meta: {} })).toBe(true);
    expect(isAmbiguousPayload({ structuredContent: {} })).toBe(true);
    expect(isAmbiguousPayload({ content: [], isError: true })).toBe(false); // reported as a failure instead
    expect(isAmbiguousPayload({ content: [], cart: { id: C } })).toBe(false);
    expect(isAmbiguousPayload({ success: true })).toBe(false);
  });

  it("a read-only command shows the inner error but is not UNKNOWN_OUTCOME", async () => {
    const mock = createMockCli({ responses: { "cart show": { rawStdout: erroredEnvelope({ success: false, error: "Request timed out" }), exitCode: 1 } } });
    const r = await call(await connect(makeRuntime(mock)), "dd_cart_show", { cart_uuid: C });
    expect(r.isError).toBe(true);
    expect(text(r)).not.toMatch(/UNKNOWN_OUTCOME/);
    expect(text(r)).toMatch(/Request timed out/);
  });

  it("an ordinary, non-transport mutation failure is still a plain failure", async () => {
    const mock = createMockCli({ responses: { "cart add-items": { body: { success: false, error: "Item is unavailable" }, envelope: false } } });
    const r = await call(await connect(makeRuntime(mock)), "dd_cart_add_items", ADD);
    expect(r.isError).toBe(true);
    expect(text(r)).not.toMatch(/UNKNOWN_OUTCOME/);
    expect(text(r)).toMatch(/Item is unavailable/);
  });
});

describe("dd_cart_update_item never claims the cart is unchanged after an unknown removal", () => {
  it.each([
    ["envelope isError with inner 'Request timed out' (exit 0)", { rawStdout: erroredEnvelope({ success: false, error: "Request timed out" }) }],
    ["envelope isError with inner 'Request timed out' (exit 1)", { rawStdout: erroredEnvelope({ success: false, error: "Request timed out" }), exitCode: 1 }],
    ["error.code NETWORK_ERROR", { body: { success: false, error: { code: "NETWORK_ERROR" } }, envelope: false }],
    ['{"content": []}', { rawStdout: JSON.stringify({ content: [] }) }],
  ])("removal %s: UNKNOWN_OUTCOME, nothing re-added", async (_n, response) => {
    const mock = createMockCli({ responses: { "cart remove-item": response } });
    const r = await call(await connect(makeRuntime(mock)), "dd_cart_update_item", UPDATE);
    expect(r.isError).toBe(true);
    expect(text(r)).toMatch(/^UNKNOWN_OUTCOME/);
    expect(text(r)).toMatch(/MAY have been removed|MAY have been applied/);
    expect(allText(r)).not.toMatch(/should be unchanged/);
    expect(cmds(mock, "cart remove-item")).toHaveLength(1);
    expect(cmds(mock, "cart add-items")).toHaveLength(0);
  });

  it("a removal timeout (process killed) is UNKNOWN_OUTCOME", async () => {
    const mock = createMockCli({ responses: { "cart remove-item": { delayMs: 3_000 } } });
    const r = await call(await connect(makeRuntime(mock, { DOORDASH_MCP_TIMEOUT_MS: "1000" })), "dd_cart_update_item", UPDATE);
    expect(text(r)).toMatch(/^UNKNOWN_OUTCOME/);
    expect(allText(r)).not.toMatch(/should be unchanged/);
    expect(cmds(mock, "cart add-items")).toHaveLength(0);
  });

  it("a clean refusal (non-transport, non-zero exit) aborts without claiming the cart is unchanged", async () => {
    const mock = createMockCli({
      responses: { "cart remove-item": { exitCode: 1, rawStdout: "", stderr: '{"error":{"code":"NOT_FOUND","message":"cart item not found"}}\n' } },
    });
    const r = await call(await connect(makeRuntime(mock)), "dd_cart_update_item", UPDATE);
    expect(text(r)).toMatch(/^Update aborted/);
    expect(text(r)).toMatch(/dd_cart_show/);
    expect(allText(r)).not.toMatch(/should be unchanged/);
    expect(cmds(mock, "cart add-items")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Blocking B: nested work-budget values
// ---------------------------------------------------------------------------

describe("nested work-budget values are detected", () => {
  const cases: [string, Record<string, unknown>][] = [
    ['payment_method: {type: "WORK_BUDGET"}', { payment_method: { type: "WORK_BUDGET" } }],
    ['payment_method_types: ["WORK_BUDGET"]', { payment_method_types: ["WORK_BUDGET"] }],
    ['payment_methods: [{type: "WORK_BUDGET"}]', { payment_methods: [{ type: "WORK_BUDGET" }] }],
    ['paymentInfo: {selected: {kind: "company_budget"}}', { paymentInfo: { selected: { kind: "company_budget" } } }],
  ];

  it.each(cases)("%s marks the quote budget-backed; submit refuses, checkout-url still works", async (_n, extra) => {
    const body = quoteBody(extra);
    expect(mentionsBudget(body)).toBe(true);
    expect(mentionsBudget({ quote: { nested: [extra] } })).toBe(true);
    const check = validatePreviewQuote(body, false, C);
    expect(check.ok && check.quote.budgetBacked).toBe(true);

    const mock = createMockCli({ responses: { "order preview": { body } } });
    const client = await connect(makeRuntime(mock, SUBMIT_ON));
    const preview = await call(client, "dd_order_preview", { cart_uuid: C });
    expect(preview.isError).toBeFalsy();
    expect(allText(preview)).toMatch(/work budget/);
    const submit = await call(client, "dd_order_submit", { cart_uuid: C, tip_cents: 0, approved_total_cents: TOTAL, confirm_live_charge: true });
    expect(submit.isError).toBe(true);
    expect(text(submit)).toMatch(/work budget/);
    expect(cmds(mock, "order submit")).toHaveLength(0);

    const checkout = await call(client, "dd_order_checkout_url", { cart_uuid: C });
    expect(checkout.isError).toBeFalsy();
    expect(json(checkout).checkout_url).toMatch(/^https:\/\/www\.doordash\.com\//);
  });

  it("ordinary nested payment values and non-payment strings are not budget-backed", () => {
    expect(mentionsBudget(quoteBody({ payment_method: { type: "CARD", brand: "Visa", last4: "4242" } }))).toBe(false);
    expect(mentionsBudget(quoteBody({ payment_method_types: ["CARD", "APPLE_PAY"] }))).toBe(false);
    expect(mentionsBudget(quoteBody({ store: { name: "Work Cafe", tags: ["company picnic"] } }))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Minor: escaped JSON in raw stderr; object-valued errors codes
// ---------------------------------------------------------------------------

describe("redaction of escaped JSON in raw stderr", () => {
  it("redacts secrets inside backslash-escaped JSON", () => {
    const raw = String.raw`"{\"access_token\": \"abcSECRET123\"}"`;
    const out = redactSecrets(raw);
    expect(out).not.toMatch(/abcSECRET123/);
    expect(out).toBe(String.raw`"{\"access_token\": \"[REDACTED]\"}"`);
    expect(redactSecrets(String.raw`{\"client_secret\":\"s3cr3t value\",\"n\":1}`)).toBe(String.raw`{\"client_secret\":\"[REDACTED]\",\"n\":1}`);
    // Already-redacted values are left alone; ordinary forms still work.
    expect(redactSecrets(String.raw`{\"token\": \"[REDACTED]\"}`)).toBe(String.raw`{\"token\": \"[REDACTED]\"}`);
    expect(redactSecrets('"password": "a b c"')).toBe('"password": "[REDACTED]"');
  });

  it("a mutation failure with escaped JSON in raw stderr never echoes the secret", async () => {
    const mock = createMockCli({
      responses: { "cart add-items": { exitCode: 1, rawStdout: "", stderr: String.raw`Error: upstream said "{\"access_token\": \"abcSECRET123\"}"` + "\n" } },
    });
    const r = await call(await connect(makeRuntime(mock)), "dd_cart_add_items", ADD);
    expect(r.isError).toBe(true);
    expect(allText(r)).not.toMatch(/abcSECRET123/);
  });
});

describe("object-valued errors keep only plain-identifier codes", () => {
  it("errors.<name>.code goes through the allowlist", () => {
    const out = sanitizePayload(
      { errors: { item: { code: "has space", message: "m" }, other: { code: "ITEM_UNAVAILABLE" }, deep: { nested: { code: "a b" } } }, error: { code: "E_1" } },
      { keepVendorDirectives: false },
    );
    expect(out).toEqual({
      errors: { item: { code: "[REDACTED]", message: "m" }, other: { code: "ITEM_UNAVAILABLE" }, deep: { nested: { code: "[REDACTED]" } } },
      error: { code: "E_1" },
    });
    // Outside an error container, `code` is ordinary data.
    expect(sanitizePayload({ promo: { code: "SAVE 5" } }, { keepVendorDirectives: false })).toEqual({ promo: { code: "SAVE 5" } });
  });
});

// ---------------------------------------------------------------------------
// Minor: group-cart store tracking and quote cart identity
// ---------------------------------------------------------------------------

describe("group-cart store tracking", () => {
  it("numeric store ids are canonical (leading zeros stripped)", () => {
    expect(canonicalStoreId("077")).toBe("77");
    expect(canonicalStoreId(" 077 ")).toBe("77");
    expect(canonicalStoreId("0")).toBe("0");
    expect(canonicalStoreId("000")).toBe("0");
    expect(canonicalStoreId("abc-01")).toBe("abc-01");
    const g = new GroupCarts();
    g.markStore("077");
    expect(g.hasStore(77)).toBe(true);
    expect(g.hasStore("0077")).toBe(true);
    expect(g.hasStore(770)).toBe(false);
  });

  it("scanGroupCarts uses the parent / sibling store id when the marked record has none", () => {
    expect(scanGroupCarts({ store_id: "077", cart: { id: OTHER, group_cart_url: "x" } }).storeIds).toEqual(["77"]);
    expect(scanGroupCarts({ store: { id: 9 }, cart: { id: OTHER, is_group_cart: true } }).storeIds).toEqual(["9"]);
    expect(scanGroupCarts({ store_id: 5, carts: [{ cart_uuid: OTHER, is_group_cart: true }] }).storeIds).toEqual(["5"]);
    // The record's own store wins over the parent's.
    expect(scanGroupCarts({ store_id: 5, carts: [{ cart_uuid: OTHER, store_id: 6, is_group_cart: true }] }).storeIds).toEqual(["6"]);
  });

  it("a store-filtered dd_cart_list marks the filter store even when records omit store_id", async () => {
    const mock = createMockCli({ responses: { "cart list": { body: { carts: [{ cart_uuid: OTHER, is_group_cart: true }] } } } });
    const runtime = makeRuntime(mock);
    const client = await connect(runtime);
    await call(client, "dd_cart_list", { store_id: 4242 });
    expect(runtime.groupCarts.hasStore(4242)).toBe(true);
    const refused = await call(client, "dd_cart_add_items", { store_id: 4242, menu_id: 2, items: [ITEM] });
    expect(text(refused)).toMatch(/^REFUSED_GROUP_CART_STORE/);
    expect(cmds(mock, "cart add-items")).toHaveLength(0);
  });

  it("cart show with a zero-padded store id refuses a later store-only add for the same store", async () => {
    const mock = createMockCli({ responses: { "cart show": { body: { cart: { id: OTHER, store_id: "077", group_cart_url: "https://x" } } } } });
    const runtime = makeRuntime(mock);
    const client = await connect(runtime);
    await call(client, "dd_cart_show", { cart_uuid: OTHER });
    const refused = await call(client, "dd_cart_add_items", { store_id: 77, menu_id: 2, items: [ITEM] });
    expect(text(refused)).toMatch(/^REFUSED_GROUP_CART_STORE/);
    expect(cmds(mock, "cart add-items")).toHaveLength(0);
  });
});

describe("quote cart identity covers cartUuid and store_order_cart.id", () => {
  it("quoteCartIds collects camelCase keys and store_order_cart ids", () => {
    const ids = quoteCartIds({
      cartUuid: "A",
      quote: { orderCartId: "B", store_order_cart: { id: "C", uuid: "D", cartUuid: "E" }, storeOrderCart: { id: "F" } },
    });
    expect(ids.sort()).toEqual(["A", "B", "C", "D", "E", "F"]);
  });

  it.each([
    ["top-level cartUuid", quoteBody({}, { cartUuid: OTHER })],
    ["quote.cartUuid", quoteBody({ cartUuid: OTHER })],
    ["store_order_cart.id", quoteBody({ store_order_cart: { id: OTHER, fulfillment_type: "DELIVERY", is_consumer_pickup: false } })],
    ["store_order_cart.cartUuid", quoteBody({ store_order_cart: { cartUuid: OTHER, fulfillment_type: "DELIVERY" } })],
  ])("a quote whose %s names another cart is rejected", (_n, body) => {
    const check = validatePreviewQuote(body, false, C);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toMatch(/different cart/);
  });

  it("matching ids (any case) are accepted", () => {
    const body = quoteBody({ cartUuid: C.toUpperCase(), store_order_cart: { id: C, fulfillment_type: "DELIVERY" } }, { cartUuid: C });
    expect(validatePreviewQuote(body, false, C).ok).toBe(true);
  });
});
