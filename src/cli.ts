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

const KILL_GRACE_MS = 2_000;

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
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SECRET_ASSIGN_RE =
  /\b(DD_CLI_ACCESS_TOKEN|access_token|refresh_token|id_token|guest_token|client_secret|authorization)(["']?\s*[:=]\s*["']?)(?!\[REDACTED)[^\s"',;}]+/gi;

/** Remove JWTs, bearer tokens and obvious `token=...` assignments from text. */
export function redactSecrets(text: string): string {
  return text
    .replace(JWT_RE, "[REDACTED_JWT]")
    .replace(BEARER_RE, "$1 [REDACTED]")
    .replace(SECRET_ASSIGN_RE, "$1$2[REDACTED]");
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
  if (texts.length === 1) {
    try {
      const inner: unknown = JSON.parse(texts[0] as string);
      if (typeof inner === "object" && inner !== null) return { value: inner, isError };
    } catch {
      /* plain text */
    }
  }
  return { value: { text: texts.join("\n") }, isError };
}

/** Keys that carry vendor directives aimed at the model rather than data. */
export function isVendorDirectiveKey(key: string): boolean {
  return key === "assistant_instructions" || key === "widget_type" || key.startsWith("widget_");
}

const SECRET_KEYS = new Set(["guest_token", "access_token", "refresh_token", "id_token", "token", "authorization"]);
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
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((v) => sanitizePayload(v, options, depth + 1));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      if (!options.keepVendorDirectives && isVendorDirectiveKey(key)) continue;
      if (options.dropKeys?.has(key)) continue;
      if (SECRET_KEYS.has(key.toLowerCase())) {
        out[key] = "[REDACTED]";
        continue;
      }
      out[redactSecrets(key)] = sanitizePayload(v, options, depth + 1);
    }
    return out;
  }
  return value;
}

/** Parse the v0.2.6 `--json-output` stderr error object, if present. */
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
