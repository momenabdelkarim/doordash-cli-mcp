import { spawn } from "node:child_process";
import type { Config } from "./config.js";

/**
 * Safe subprocess layer for dd-cli.
 *
 * - `spawn(binary, argv, { shell: false })` only. No shell, no string
 *   interpolation, ever.
 * - stdin is closed, so an interactive `Proceed?` prompt gets EOF instead
 *   of hanging.
 * - Bounded timeout and bounded stdout/stderr capture.
 * - Minimal allowlisted child environment: no proxies, CA overrides, stray
 *   tokens or other secrets are inherited.
 * - Never retries. Callers decide what a failure means.
 */

export interface RunOptions {
  readonly timeoutMs: number;
  readonly maxBufferBytes: number;
  readonly signal?: AbortSignal | undefined;
}

export interface RunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly overflow: boolean;
  readonly spawnError?: string | undefined;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Parent variables the child may inherit. Everything else is dropped. */
export const PRESERVED_ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"] as const;

const FALLBACK_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

export function buildChildEnv(parent: Env, config: Pick<Config, "forwardAccessToken">): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PRESERVED_ENV_KEYS) {
    const value = parent[key];
    if (typeof value === "string" && value !== "" && !value.includes("\0")) {
      env[key] = value;
    }
  }
  env.PATH ??= FALLBACK_PATH;
  // Never let dd-cli open a browser (login flows are not wrapped anyway).
  env.BROWSER = "/bin/false";
  env.NO_COLOR = "1";
  env.TERM = "dumb";
  // DD_CLI_ACCESS_TOKEN silently overrides the Keychain login, so it is only
  // forwarded when the operator explicitly opts in (headless hosts).
  if (config.forwardAccessToken) {
    const token = parent.DD_CLI_ACCESS_TOKEN;
    if (typeof token === "string" && token !== "") env.DD_CLI_ACCESS_TOKEN = token;
  }
  return env;
}

export const KILL_GRACE_MS = 2_000;

export function runProcess(
  file: string,
  argv: readonly string[],
  env: Record<string, string>,
  options: RunOptions,
): Promise<RunResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, aborted: true, overflow: false });
      return;
    }

    let stdoutChunks: Buffer[] = [];
    let stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let overflow = false;
    let spawnError: string | undefined;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const child = spawn(file, [...argv], {
      shell: false,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const kill = (): void => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill("SIGTERM");
      killTimer ??= setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, KILL_GRACE_MS);
      killTimer.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    timer.unref();

    const onAbort = (): void => {
      aborted = true;
      kill();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      if (overflow) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > options.maxBufferBytes) {
        overflow = true;
        stdoutChunks = [];
        kill();
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (overflow) return;
      stderrBytes += chunk.length;
      if (stderrBytes > options.maxBufferBytes) {
        overflow = true;
        stderrChunks = [];
        kill();
        return;
      }
      stderrChunks.push(chunk);
    });

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        aborted,
        overflow,
        spawnError,
      });
    };

    child.on("error", (err: NodeJS.ErrnoException) => {
      spawnError = err.code ?? "SPAWN_FAILED";
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

const JWT_RE = /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/g;
const BEARER_RE = /\b(Bearer)\s+(?!\[REDACTED)[A-Za-z0-9._~+/=-]{8,}/gi;
/** A quoted `"Bearer …"` / `'Bearer …'` value: redact the WHOLE quoted value, even multi-word. */
const QUOTED_BEARER_RE = /(["'])Bearer\s+(?!\[REDACTED)[^"'\r\n]*\1/gi;
/**
 * `name=value` / `name: value` / `"name": "value"` for any secret-looking
 * name: any compound name CONTAINING `token`, `secret`, `password`,
 * `passwd` or `api_key` (`client_secret_value`, `db_password_hash`,
 * `token_value`, …). A quoted value is redacted in full, up to its closing
 * quote (so `"Bearer abc def"` or `'secret value'` cannot leak a word);
 * an unquoted value up to the next separator. JSON that was itself escaped
 * into a string (`{\"access_token\": \"…\"}` in raw stderr) is covered too.
 */
const SECRET_ASSIGN_RE =
  /\b([A-Za-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key)[A-Za-z0-9_-]*|x-api-key)(\\?["']?\s*[:=]\s*)(?!\\?["']?\[REDACTED)(\\"(?:(?!\\")[^\r\n])*(?:\\")?|"(?:[^"\\\r\n]|\\.)*"?|'(?:[^'\\\r\n]|\\.)*'?|[^\s"'\\,;}]+)/gi;
/**
 * Header-style credentials whose value may contain spaces or several
 * `k=v;` pairs (`Cookie`, `Authorization: Basic …`): redact to the end of
 * the line / quoted string.
 */
const HEADER_SECRET_RE = /\b((?:set-)?cookie|(?:proxy-)?authorization)(["']?\s*[:=]\s*["']?)(?!\[REDACTED)[^\r\n"]+/gi;

function redactAssignedValue(_m: string, name: string, sep: string, value: string): string {
  if (value.startsWith('\\"')) return `${name}${sep}\\"[REDACTED]\\"`;
  const q = value[0];
  if (q === '"' || q === "'") return `${name}${sep}${q}[REDACTED]${q}`;
  return `${name}${sep}[REDACTED]`;
}

/**
 * Remove JWTs, bearer tokens, cookies and `token=...`-style assignments from
 * text. Always call this on the FULL text, before any truncation: truncating
 * first can cut away the `Bearer ` / `token=` marker and leave the secret.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(JWT_RE, "[REDACTED_JWT]")
    .replace(QUOTED_BEARER_RE, "$1Bearer [REDACTED]$1")
    .replace(BEARER_RE, "$1 [REDACTED]")
    .replace(HEADER_SECRET_RE, "$1$2[REDACTED]")
    .replace(SECRET_ASSIGN_RE, redactAssignedValue);
}

/** Redact first, then keep at most `max` characters from the end. */
export function redactedTail(text: string, max: number): string {
  return tail(redactSecrets(text), max);
}

/** Redact first, then keep at most `max` characters from the start. */
export function redactedHead(text: string, max: number): string {
  const t = redactSecrets(text).trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

/** Normalise a JSON key (`sessionToken`, `Session-Token`) to snake case for matching. */
function normaliseKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[-\s.]+/g, "_");
}

const EXACT_SECRET_KEYS = new Set(["token", "authorization", "cookie", "set_cookie", "api_key", "x_api_key", "apikey", "bearer", "jwt"]);

/** Does this JSON key carry a credential? (`session_token`, `client_secret`, `access_token`, `cookie`, …) */
export function isSecretKey(key: string): boolean {
  const k = normaliseKey(key);
  return (
    EXACT_SECRET_KEYS.has(k) ||
    k.endsWith("_token") ||
    k.endsWith("token") ||
    k.split("_").includes("token") ||
    k.includes("secret") ||
    k.includes("password") ||
    k.includes("passwd") ||
    k.endsWith("_jwt") ||
    k.endsWith("_cookie") ||
    k.endsWith("api_key")
  );
}

// ---------------------------------------------------------------------------
// Output parsing and sanitization
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isMcpEnvelope(v: Record<string, unknown>): boolean {
  if (Object.hasOwn(v, "structuredContent") && isRecord(v.structuredContent)) return true;
  const content = Object.hasOwn(v, "content") ? v.content : undefined;
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((c) => isRecord(c) && Object.hasOwn(c, "type") && typeof c.type === "string") &&
    Object.keys(v).every((k) => k === "content" || k === "structuredContent" || k === "isError" || k === "_meta")
  );
}

/** Own (never inherited) property of an untrusted record. */
function own(v: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(v, key) ? v[key] : undefined;
}

function presentValue(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isRecord(v)) return Object.keys(v).length > 0;
  return true;
}

/** Keys of an MCP envelope that report an operation-level failure. */
const ENVELOPE_FAILURE_KEYS = ["success", "isError", "error", "errors", "message", "detail"] as const;

export interface ParsedDdOutput {
  readonly value: unknown;
  /** The envelope or the payload reports a failure. */
  readonly isError: boolean;
  /**
   * Failure-related fields of the OUTER envelope (`error`, `errors`,
   * `success`, `isError`, …), kept when the value was unwrapped from
   * `structuredContent` so an outer error can never be discarded.
   */
  readonly outer?: Record<string, unknown> | undefined;
}

/** Does the outer envelope itself report a failure? */
function envelopeFailed(env: Record<string, unknown>): boolean {
  return own(env, "isError") === true || own(env, "success") === false || presentValue(own(env, "error")) || presentValue(own(env, "errors"));
}

/**
 * Parse dd-cli `--json-output` stdout.
 *
 * v0.2.4–v0.2.5 double-wrap results in an MCP envelope
 * (`{content:[{type:"text",text:"<json>"}], structuredContent, isError}`);
 * v0.2.6 prints the object directly (text-only results become `{content:[…]}`).
 * Both shapes are normalised to a plain value here. Failure indicators on
 * the OUTER envelope (`isError`, `success: false`, `error`, `errors`) are
 * preserved in `isError` / `outer` even when `structuredContent` is used.
 */
export function parseDdOutput(stdout: string): ParsedDdOutput | undefined {
  const trimmed = stdout.trim();
  if (trimmed === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isMcpEnvelope(parsed)) return { value: parsed, isError: false };

  const isError = envelopeFailed(parsed);
  const outer: Record<string, unknown> = {};
  for (const k of ENVELOPE_FAILURE_KEYS) if (Object.hasOwn(parsed, k)) outer[k] = parsed[k];
  const outerOpt = isError ? { outer } : {};
  const structured = own(parsed, "structuredContent");
  if (isRecord(structured)) return { value: structured, isError, ...outerOpt };

  const texts = (own(parsed, "content") as Record<string, unknown>[])
    .filter((c) => own(c, "type") === "text" && typeof own(c, "text") === "string")
    .map((c) => own(c, "text") as string);
  // Each block is parsed on its own, so a JSON block carrying
  // `assistant_instructions` / `widget_*` stays structured and is stripped by
  // sanitizePayload instead of surviving inside a joined string.
  const blocks = texts.map(parseTextBlock);
  if (blocks.length === 1) {
    const only = blocks[0];
    return { value: typeof only === "string" ? { text: only } : only, isError, ...outerOpt };
  }
  if (blocks.every((b) => typeof b === "string")) return { value: { text: blocks.join("\n") }, isError, ...outerOpt };
  return { value: { blocks: blocks.map((b) => (typeof b === "string" ? { text: b } : b)) }, isError, ...outerOpt };
}

/** A text block: structured JSON (object/array) if it parses as such, otherwise plain text. */
function parseTextBlock(text: string): unknown {
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      const inner: unknown = JSON.parse(t);
      if (typeof inner === "object" && inner !== null) return inner;
    } catch {
      /* plain text */
    }
  }
  return text;
}

/** Keys that carry vendor directives aimed at the model rather than data. */
export function isVendorDirectiveKey(key: string): boolean {
  const k = normaliseKey(key);
  return k === "assistant_instructions" || k === "widget_type" || k.startsWith("widget_") || k === "widget";
}

/** Lines of free text that carry a vendor directive (e.g. an `assistant_instructions:` line in a text block). */
const DIRECTIVE_LINE_RE = /^.*\b(?:assistant[_-]?instructions|widget_[a-z0-9_-]+)\b.*$/gim;

/** Remove vendor-directive lines from free text. */
export function stripDirectiveLines(text: string): string {
  return text.replace(DIRECTIVE_LINE_RE, "[vendor directive removed]");
}

const MAX_DEPTH = 64;

export interface SanitizeOptions {
  readonly keepVendorDirectives: boolean;
  /** Extra keys to drop entirely (e.g. provider payment ids). */
  readonly dropKeys?: ReadonlySet<string>;
}

/** Keys that could shadow or pollute a prototype. Never copied from untrusted data. */
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function isDangerousKey(key: string): boolean {
  return DANGEROUS_KEYS.has(key) || DANGEROUS_KEYS.has(key.trim());
}

/** Define an own, enumerable data property (never triggers a `__proto__` setter). */
function defineOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Keys whose values are error identifiers (subject to the plain-identifier allowlist). */
function isErrorContainerKey(key: string | undefined): boolean {
  if (key === undefined) return false;
  const k = normaliseKey(key);
  return k === "error" || k === "errors" || k.endsWith("_error") || k.endsWith("_errors");
}

/**
 * Recursively strip prompt-injection carriers (`assistant_instructions`,
 * `widget_*`), redact secret-bearing keys and scrub JWT/bearer strings.
 * Prototype-sensitive keys (`__proto__`, `constructor`, `prototype`) are
 * dropped and every output property is defined as an own data property, so
 * untrusted JSON cannot shadow or pollute a prototype. Error codes
 * (`error.code`, `errors[].code`, `errors.<name>.code`, `error_code`) are
 * kept only when they are plain identifiers after redaction.
 */
export function sanitizePayload(value: unknown, options: SanitizeOptions, depth = 0): unknown {
  return sanitizeInner(value, options, depth, undefined);
}

function sanitizeInner(value: unknown, options: SanitizeOptions, depth: number, parentKey: string | undefined): unknown {
  if (depth > MAX_DEPTH) return "[TRUNCATED_DEPTH]";
  if (typeof value === "string") {
    // A string that is itself serialized JSON is sanitized structurally too.
    const t = value.trim();
    if ((t.startsWith("{") || t.startsWith("[")) && t.length <= 1_000_000) {
      try {
        const inner: unknown = JSON.parse(t);
        if (typeof inner === "object" && inner !== null) return JSON.stringify(sanitizeInner(inner, options, depth + 1, parentKey));
      } catch {
        /* plain text */
      }
    }
    const redacted = redactSecrets(value);
    return options.keepVendorDirectives ? redacted : stripDirectiveLines(redacted);
  }
  // Array elements inherit the parent key, so `errors: [{code}]` is treated like `error: {code}`.
  if (Array.isArray(value)) return value.map((v) => sanitizeInner(v, options, depth + 1, parentKey));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    const inError = isErrorContainerKey(parentKey);
    for (const key of Object.keys(value)) {
      if (isDangerousKey(key)) continue;
      const v = value[key];
      if (!options.keepVendorDirectives && isVendorDirectiveKey(key)) continue;
      if (options.dropKeys?.has(key)) continue;
      const safeKey = redactSecrets(key);
      if (isDangerousKey(safeKey)) continue;
      if (isSecretKey(key)) {
        defineOwn(out, safeKey, v === null || v === undefined || v === "" ? v : "[REDACTED]");
        continue;
      }
      const nk = normaliseKey(key);
      if (typeof v === "string" && ((inError && nk === "code") || nk === "error_code")) {
        defineOwn(out, safeKey, safeErrorCode(v));
        continue;
      }
      // Inside an error container, nested entries stay in error context, so
      // object-valued `errors: {item: {code}}` gets the same code allowlist.
      defineOwn(out, safeKey, sanitizeInner(v, options, depth + 1, inError && !isErrorContainerKey(key) ? parentKey : key));
    }
    return out;
  }
  return value;
}

const SAFE_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** A redacted error code, or `[REDACTED]` if it is not a plain short identifier. */
export function safeErrorCode(code: string): string {
  const redacted = redactSecrets(code.trim());
  return SAFE_CODE_RE.test(redacted) ? redacted : "[REDACTED]";
}

/**
 * Parse the v0.2.6 `--json-output` stderr error object, if present.
 * Returns RAW values: callers must pass them through `safeErrorCode` /
 * `redactedHead` before showing them.
 */
export function parseStderrError(stderr: string): { code?: string; message?: string } | undefined {
  for (const line of stderr.split(/\r?\n/).reverse()) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const obj: unknown = JSON.parse(t);
      const err = isRecord(obj) && Object.hasOwn(obj, "error") ? obj.error : undefined;
      if (isRecord(err)) {
        const code = Object.hasOwn(err, "code") && typeof err.code === "string" ? err.code : undefined;
        const message = Object.hasOwn(err, "message") && typeof err.message === "string" ? err.message : undefined;
        return { ...(code ? { code } : {}), ...(message ? { message } : {}) };
      }
    } catch {
      /* not JSON */
    }
  }
  return undefined;
}

export function tail(text: string, max: number): string {
  const t = text.trim();
  return t.length <= max ? t : `…${t.slice(t.length - max)}`;
}
