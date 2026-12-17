import { describe, expect, it } from "vitest";
import { extractCheckoutUrl, validateCheckoutUrl } from "../src/checkout.js";
import { LIMITS, loadConfig, strictTrue } from "../src/config.js";
import { assertUsableToken, bearerMatches, parsePort } from "../src/http.js";
import { AsyncMutex } from "../src/mutex.js";
import { flag, opt } from "../src/runtime.js";
import { PreviewTracker } from "../src/state.js";

describe("validateCheckoutUrl", () => {
  it.each([
    "https://www.doordash.com/consumer/checkout/?cart_uuid=abc",
    "https://doordash.com/checkout",
    "https://order.doordash.com/x",
    "https://www.doordash.com:443/x",
  ])("accepts %s", (u) => {
    expect(validateCheckoutUrl(u).ok).toBe(true);
  });

  it.each([
    ["http://www.doordash.com/checkout", "https"],
    ["javascript:alert(1)", "https"],
    ["data:text/html,hi", "https"],
    ["https://doordash.com.evil.example/x", "DoorDash domain"],
    ["https://evildoordash.com/x", "DoorDash domain"],
    ["https://doordash.co/x", "DoorDash domain"],
    ["https://www.doordash.com@evil.example/x", "credentials"],
    ["https://user:pw@www.doordash.com/x", "credentials"],
    ["https://www.doordash.com:8443/x", "port"],
    ["https://127.0.0.1/x", "DoorDash domain"],
    ["//www.doordash.com/x", "valid absolute"],
    ["https://www.doordash.com/x\nSet-Cookie: a", "whitespace"],
    [42, "not a string"],
    [undefined, "not a string"],
  ])("rejects %s", (u, reason) => {
    const r = validateCheckoutUrl(u);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain(reason);
  });

  it("extracts nested checkout_url", () => {
    expect(extractCheckoutUrl({ data: { checkout_url: "https://doordash.com/x" } })).toBe("https://doordash.com/x");
    expect(extractCheckoutUrl({ url: "https://doordash.com/x" })).toBeUndefined();
  });
});

describe("argv helpers", () => {
  it("attaches values with = so they can never become flags", () => {
    expect(opt("query", "--yes")).toBe("--query=--yes");
    expect(opt("lng", -122.03)).toBe("--lng=-122.03");
    expect(flag("priority")).toBe("--priority");
  });

  it("rejects malformed flag names, NUL bytes and non-finite numbers", () => {
    expect(() => opt("Bad Name", "x")).toThrow();
    expect(() => opt("query", "a\0b")).toThrow();
    expect(() => opt("limit", Number.NaN)).toThrow();
    expect(() => flag("--yes")).toThrow();
  });
});

describe("AsyncMutex", () => {
  it("runs critical sections one at a time, in order", async () => {
    const m = new AsyncMutex();
    const log: string[] = [];
    const task = (id: string, ms: number) =>
      m.runExclusive(async () => {
        log.push(`start ${id}`);
        await new Promise((r) => setTimeout(r, ms));
        log.push(`end ${id}`);
      });
    await Promise.all([task("a", 30), task("b", 5), task("c", 1)]);
    expect(log).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
  });

  it("releases the lock after a failure", async () => {
    const m = new AsyncMutex();
    await expect(m.runExclusive(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(m.runExclusive(async () => "ok")).resolves.toBe("ok");
    expect(m.queueDepth).toBe(0);
  });
});

const OPTS = { priority: false, noApplyCredits: false, budgetRequested: false } as const;
const QUOTE = { fulfillment: "delivery", totalCents: 2137, budgetBacked: false } as const;

describe("PreviewTracker", () => {
  it("expires and invalidates previews", () => {
    let now = 0;
    const t = new PreviewTracker(() => now);
    t.record("c1", OPTS, QUOTE);
    expect(t.fresh("c1", 1000)).toBeDefined();
    now = 1001;
    expect(t.fresh("c1", 1000)).toBeUndefined();
    t.record("c1", OPTS, QUOTE);
    t.record("c2", OPTS, QUOTE);
    t.invalidate("c1");
    expect(t.fresh("c1", 1000)).toBeUndefined();
    expect(t.fresh("c2", 1000)).toBeDefined();
    t.invalidate();
    expect(t.fresh("c2", 1000)).toBeUndefined();
  });
});

describe("loadConfig", () => {
  it("defaults to ~/.local/bin/dd-cli with submit and address changes off", () => {
    const c = loadConfig({ HOME: "/Users/someone" });
    expect(c.cliPath).toBe("/Users/someone/.local/bin/dd-cli");
    expect(c.allowOrderSubmit).toBe(false);
    expect(c.allowAddressChanges).toBe(false);
    expect(c.timeoutMs).toBe(30_000);
    expect(c.maxTipCents).toBe(2_000);
    expect(c.requirePreviewBeforeCheckout).toBe(true);
  });

  it("only the exact string 'true' enables opt-ins", () => {
    for (const v of ["1", "TRUE", "yes", " true", "true ", ""]) expect(strictTrue(v)).toBe(false);
    expect(strictTrue("true")).toBe(true);
    expect(loadConfig({ HOME: "/h", DOORDASH_MCP_ALLOW_ORDER_SUBMIT: "1" }).allowOrderSubmit).toBe(false);
  });

  it("clamps limits", () => {
    const c = loadConfig({ HOME: "/h", DOORDASH_MCP_TIMEOUT_MS: "999999999", DOORDASH_MCP_MAX_TIP_CENTS: "500000", DOORDASH_MCP_MAX_BUFFER_BYTES: "1" });
    expect(c.timeoutMs).toBe(LIMITS.timeoutMs.max);
    expect(c.maxTipCents).toBe(LIMITS.maxTipCents.max);
    expect(c.maxBufferBytes).toBe(LIMITS.maxBufferBytes.min);
    expect(loadConfig({ HOME: "/h", DOORDASH_MCP_TIMEOUT_MS: "abc" }).timeoutMs).toBe(30_000);
  });

  it("expands ~ and rejects relative binary paths", () => {
    expect(loadConfig({ HOME: "/h", DOORDASH_CLI_PATH: "~/bin/dd-cli" }).cliPath).toBe("/h/bin/dd-cli");
    expect(() => loadConfig({ HOME: "/h", DOORDASH_CLI_PATH: "dd-cli" })).toThrow(/absolute/);
  });
});

describe("HTTP helpers", () => {
  it("fails closed on missing or weak tokens", () => {
    expect(() => assertUsableToken(undefined)).toThrow(/fail-closed/);
    expect(() => assertUsableToken("")).toThrow(/fail-closed/);
    expect(() => assertUsableToken("short")).toThrow(/at least 32/);
    expect(assertUsableToken("x".repeat(32))).toBe("x".repeat(32));
  });

  it("matches bearer tokens exactly", () => {
    const t = "t".repeat(40);
    expect(bearerMatches(`Bearer ${t}`, t)).toBe(true);
    expect(bearerMatches(`Bearer ${t}x`, t)).toBe(false);
    expect(bearerMatches(`Basic ${t}`, t)).toBe(false);
    expect(bearerMatches(undefined, t)).toBe(false);
  });

  it("parses ports strictly", () => {
    expect(parsePort("8848")).toBe(8848);
    expect(parsePort(undefined)).toBeUndefined();
    expect(() => parsePort("80; rm")).toThrow();
    expect(() => parsePort("70000")).toThrow();
  });
});
