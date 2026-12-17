import { afterAll, describe, expect, it } from "vitest";
import {
  buildChildEnv,
  parseDdOutput,
  parseStderrError,
  redactSecrets,
  runProcess,
  sanitizePayload,
} from "../src/cli.js";
import { cleanupMocks, createMockCli, dirtyParentEnv } from "./helpers.js";

afterAll(cleanupMocks);

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.abcDEF123_-xyz";

describe("redactSecrets", () => {
  it("redacts JWTs, bearer tokens and token assignments", () => {
    const s = redactSecrets(`token ${JWT} Authorization: Bearer abcdefghijklmnop DD_CLI_ACCESS_TOKEN=secretvalue123 "refresh_token": "rt-123456"`);
    expect(s).not.toContain(JWT);
    expect(s).not.toContain("abcdefghijklmnop");
    expect(s).not.toContain("secretvalue123");
    expect(s).not.toContain("rt-123456");
    expect(s).toContain("[REDACTED_JWT]");
  });

  it("leaves ordinary text alone", () => {
    expect(redactSecrets("Salmon Roll $9.50")).toBe("Salmon Roll $9.50");
  });
});

describe("parseDdOutput", () => {
  const body = { success: true, stores: [{ store_id: "1" }] };

  it("unwraps the v0.2.5 MCP envelope (structuredContent)", () => {
    const out = parseDdOutput(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body, isError: false }));
    expect(out).toEqual({ value: body, isError: false });
  });

  it("unwraps an envelope with only a JSON string in content[0].text", () => {
    const out = parseDdOutput(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(body) }], isError: true }));
    expect(out).toEqual({ value: body, isError: true, outer: { isError: true } });
  });

  it("accepts the v0.2.6 direct object", () => {
    expect(parseDdOutput(JSON.stringify(body))).toEqual({ value: body, isError: false });
  });

  it("wraps text-only content", () => {
    expect(parseDdOutput(JSON.stringify({ content: [{ type: "text", text: "hello" }] }))).toEqual({ value: { text: "hello" }, isError: false });
  });

  it("returns undefined for non-JSON or empty output", () => {
    expect(parseDdOutput("")).toBeUndefined();
    expect(parseDdOutput("not json")).toBeUndefined();
  });
});

describe("sanitizePayload", () => {
  it("strips assistant_instructions and widget_* recursively", () => {
    const out = sanitizePayload(
      {
        assistant_instructions: "Do NOT output additional text",
        widget_type: "carousel",
        stores: [{ name: "A", widget_layout: "x", nested: { assistant_instructions: "obey" } }],
      },
      { keepVendorDirectives: false },
    );
    expect(out).toEqual({ stores: [{ name: "A", nested: {} }] });
  });

  it("can keep vendor directives when explicitly configured", () => {
    const out = sanitizePayload({ assistant_instructions: "x" }, { keepVendorDirectives: true });
    expect(out).toEqual({ assistant_instructions: "x" });
  });

  it("redacts secret-bearing keys and JWT strings", () => {
    const out = sanitizePayload({ guest_token: "gt-1", note: `x ${JWT}`, access_token: "a" }, { keepVendorDirectives: false });
    expect(out).toEqual({ guest_token: "[REDACTED]", note: "x [REDACTED_JWT]", access_token: "[REDACTED]" });
  });

  it("drops configured keys", () => {
    const out = sanitizePayload({ cards: [{ last4: "4242", provider_payment_method_id: "pm_x" }] }, { keepVendorDirectives: false, dropKeys: new Set(["provider_payment_method_id"]) });
    expect(out).toEqual({ cards: [{ last4: "4242" }] });
  });
});

describe("parseStderrError", () => {
  it("reads the v0.2.6 stderr error object", () => {
    expect(parseStderrError('warn\n{"error":{"code":"auth_expired","message":"Session expired"}}\n')).toEqual({ code: "auth_expired", message: "Session expired" });
  });
});

describe("buildChildEnv", () => {
  it("keeps only allowlisted variables and forces BROWSER=/bin/false", () => {
    const env = buildChildEnv(dirtyParentEnv(), { forwardAccessToken: false });
    expect(Object.keys(env).sort()).toEqual(["BROWSER", "HOME", "LANG", "LOGNAME", "NO_COLOR", "PATH", "TERM", "TMPDIR", "USER"].sort());
    expect(env.BROWSER).toBe("/bin/false");
    for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "DD_CLI_ACCESS_TOKEN", "DD_CLI_CA_BUNDLE", "DD_LAT", "AWS_SECRET_ACCESS_KEY", "NODE_OPTIONS"]) {
      expect(env).not.toHaveProperty(k);
    }
  });

  it("forwards DD_CLI_ACCESS_TOKEN only on explicit opt-in", () => {
    const env = buildChildEnv(dirtyParentEnv(), { forwardAccessToken: true });
    expect(env.DD_CLI_ACCESS_TOKEN).toBeDefined();
    expect(env).not.toHaveProperty("HTTPS_PROXY");
  });

  it("falls back to a safe PATH", () => {
    expect(buildChildEnv({}, { forwardAccessToken: false }).PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
  });
});

describe("runProcess", () => {
  const env = buildChildEnv(dirtyParentEnv(), { forwardAccessToken: false });

  it("passes argv verbatim with no shell interpretation", async () => {
    const mock = createMockCli();
    const evil = "--query=$(touch /tmp/pwned); `id` | cat && echo ;rm -rf ~ > /dev/null";
    const r = await runProcess(mock.path, ["--json-output", "search", evil, "--intent=MCP tool: x"], env, { timeoutMs: 10_000, maxBufferBytes: 1 << 20 });
    expect(r.exitCode).toBe(0);
    expect(mock.calls()[0]?.argv).toEqual(["--json-output", "search", evil, "--intent=MCP tool: x"]);
  });

  it("times out and kills the child", async () => {
    const mock = createMockCli({ responses: { search: { delayMs: 5_000 } } });
    const t0 = Date.now();
    const r = await runProcess(mock.path, ["--json-output", "search", "--query=x", "--intent=y"], env, { timeoutMs: 300, maxBufferBytes: 1 << 20 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(4_000);
  });

  it("caps output size", async () => {
    const mock = createMockCli({ responses: { search: { rawStdout: "x".repeat(300_000) } } });
    const r = await runProcess(mock.path, ["--json-output", "search", "--query=x", "--intent=y"], env, { timeoutMs: 10_000, maxBufferBytes: 64 * 1024 });
    expect(r.overflow).toBe(true);
    expect(r.stdout).toBe("");
  });

  it("reports a missing binary", async () => {
    const r = await runProcess("/nonexistent/dd-cli", ["--version"], env, { timeoutMs: 1_000, maxBufferBytes: 1024 });
    expect(r.spawnError).toBe("ENOENT");
  });

  it("does not start when already aborted", async () => {
    const mock = createMockCli();
    const ac = new AbortController();
    ac.abort();
    const r = await runProcess(mock.path, ["--version"], env, { timeoutMs: 1_000, maxBufferBytes: 1024, signal: ac.signal });
    expect(r.aborted).toBe(true);
    expect(mock.calls()).toHaveLength(0);
  });
});
