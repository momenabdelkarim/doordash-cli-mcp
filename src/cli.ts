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
/**
 * `name=value` / `name: value` / `"name": "value"` for any secret-looking
 * name: anything ending in `token`, containing `secret`, `password` or
 * `api_key`.
 */
const SECRET_ASSIGN_RE =
  /\b([A-Za-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key)|x-api-key)(["']?\s*[:=]\s*["']?)(?!\[REDACTED)[^\s"',;}]+/gi;
/**
 * Header-style credentials whose value may contain spaces or several
 * `k=v;` pairs (`Cookie`, `Authorization: Basic …`): redact to the end of
 * the line / quoted string.
 */
const HEADER_SECRET_RE = /\b((?:set-)?cookie|(?:proxy-)?authorization)(["']?\s*[:=]\s*["']?)(?!\[REDACTED)[^\r\n"]+/gi;

/**
 * Remove JWTs, bearer tokens, cookies and `token=...`-style assignments from
 * text. Always call this on the FULL text, before any truncation: truncating
 * first can cut away the `Bearer ` / `token=` marker and leave the secret.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(JWT_RE, "[REDACTED_JWT]")
    .replace(BEARER_RE, "$1 [REDACTED]")
    .replace(HEADER_SECRET_RE, "$1$2[REDACTED]")
    .replace(SECRET_ASSIGN_RE, "$1$2[REDACTED]");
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
  if (isRecord(v.structuredContent)) return true;
  const content = v.content;
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((c) => isRecord(c) && typeof c.type === "string") &&
    Object.keys(v).every((k) => k === "content" || k === "structuredContent" || k === "isError" || k === "_meta")
  );
}

/**
 * Parse dd-cli `--json-output` stdout.
 *
 * v0.2.4–v0.2.5 double-wrap results in an MCP envelope
 * (`{content:[{type:"text",text:"<json>"}], structuredContent, isError}`);
 * v0.2.6 prints the object directly (text-only results become `{content:[…]}`).
 * Both shapes are normalised to a plain value here.
 */
export function parseDdOutput(stdout: string): { value: unknown; isError: boolean } | undefined {
  const trimmed = stdout.trim();
  if (trimmed === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isMcpEnvelope(parsed)) return { value: parsed, isError: false };

  const isError = parsed.isError === true;
  if (isRecord(parsed.structuredContent)) return { value: parsed.structuredContent, isError };

  const texts = (parsed.content as Record<string, unknown>[])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text as string);
  // Each block is parsed on its own, so a JSON block carrying
  // `assistant_instructions` / `widget_*` stays structured and is stripped by
  // sanitizePayload instead of surviving inside a joined string.
  const blocks = texts.map(parseTextBlock);
  if (blocks.length === 1) {
    const only = blocks[0];
    return { value: typeof only === "string" ? { text: only } : only, isError };
  }
  if (blocks.every((b) => typeof b === "string")) return { value: { text: blocks.join("\n") }, isError };
  return { value: { blocks: blocks.map((b) => (typeof b === "string" ? { text: b } : b)) }, isError };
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
const DIRECTIVE_LINE_RE = /^.*\b(?:assistant_instructions|assistantInstructions|widget_[a-z_]+)\b.*$/gim;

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

/**
 * Recursively strip prompt-injection carriers (`assistant_instructions`,
 * `widget_*`), redact secret-bearing keys and scrub JWT/bearer strings.
 */
export function sanitizePayload(value: unknown, options: SanitizeOptions, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[TRUNCATED_DEPTH]";
  if (typeof value === "string") {
    // A string that is itself serialized JSON is sanitized structurally too.
    const t = value.trim();
    if ((t.startsWith("{") || t.startsWith("[")) && t.length <= 1_000_000) {
      try {
        const inner: unknown = JSON.parse(t);
        if (typeof inner === "object" && inner !== null) return JSON.stringify(sanitizePayload(inner, options, depth + 1));
      } catch {
        /* plain text */
      }
    }
    const redacted = redactSecrets(value);
    return options.keepVendorDirectives ? redacted : stripDirectiveLines(redacted);
  }
  if (Array.isArray(value)) return value.map((v) => sanitizePayload(v, options, depth + 1));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (!options.keepVendorDirectives && isVendorDirectiveKey(key)) continue;
      if (options.dropKeys?.has(key)) continue;
      const safeKey = redactSecrets(key);
      if (isSecretKey(key)) {
        out[safeKey] = v === null || v === undefined || v === "" ? v : "[REDACTED]";
        continue;
      }
      out[safeKey] = sanitizePayload(v, options, depth + 1);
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
      if (isRecord(obj) && isRecord(obj.error)) {
        const code = typeof obj.error.code === "string" ? obj.error.code : undefined;
        const message = typeof obj.error.message === "string" ? obj.error.message : undefined;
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
