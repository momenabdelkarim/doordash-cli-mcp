import type { Config } from "./config.js";
import {
  KILL_GRACE_MS,
  buildChildEnv,
  parseDdOutput,
  parseStderrError,
  redactedHead,
  redactedTail,
  runProcess,
  safeErrorCode,
  sanitizePayload,
  stripDirectiveLines,
  type RunResult,
} from "./cli.js";
import { sanitizeIntent } from "./intent.js";
import { AsyncMutex, Semaphore, isQueueRefusal } from "./mutex.js";
import { ConsumedCarts, GroupCarts, PreviewTracker } from "./state.js";

const FLAG_NAME_RE = /^[a-z][a-z0-9-]*$/;
const COMMAND_RE = /^[a-z][a-z-]*$/;

/** `--name=value` as ONE argv element, so a value can never be parsed as a flag. */
export function opt(name: string, value: string | number): string {
  if (!FLAG_NAME_RE.test(name)) throw new Error(`invalid flag name: ${name}`);
  const v = typeof value === "number" ? numberArg(value) : value;
  if (v.includes("\0")) throw new Error(`NUL byte in --${name} value`);
  return `--${name}=${v}`;
}

/** Bare boolean switch, e.g. `--dashpass-only`. */
export function flag(name: string): string {
  if (!FLAG_NAME_RE.test(name)) throw new Error(`invalid flag name: ${name}`);
  return `--${name}`;
}

function numberArg(n: number): string {
  if (!Number.isFinite(n)) throw new Error("non-finite number argument");
  return String(n);
}

export interface DdCommand {
  /** Subcommand path, e.g. `["order", "preview"]`. Fixed per tool. */
  readonly command: readonly string[];
  /** Options, already built with `opt()` / `flag()`. */
  readonly args: readonly string[];
  /** Fixed, neutral action label for `--intent` (never user text). */
  readonly intentAction: string;
  /** Cart/order/account mutation: serialized, never retried. */
  readonly mutating: boolean;
  readonly timeoutMs?: number;
  /** Extra response keys to drop (e.g. provider payment ids). */
  readonly dropKeys?: ReadonlySet<string>;
}

export type DdOutcome =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly message: string; readonly unknownOutcome: boolean; readonly data?: unknown };

const AUTH_HINT_RE = /login|log in|sign[- ]?in|expired|keychain|unauthori[sz]ed|forbidden|\bauth(?:_|\b|entication)/i;
const TRANSPORT_FAILURE_RE =
  /timeout|timed[ _-]?out|unreachable|rate_limited|bad_response|server|network|connection (?:reset|refused|error|closed)|econn|etimedout|enotfound|eai_again|ehostunreach|enetunreach|epipe|socket hang up|gateway|service unavailable|http 5\d\d|status 5\d\d/i;

/** Placeholder `payloadFailure` returns when a failure carries no message at all. */
export const NO_FAILURE_DETAILS = "no details were given";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function present(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === "") return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isRecord(v)) return Object.keys(v).length > 0;
  return true;
}

/** Own (never inherited) property of an untrusted record. */
function own(v: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(v, key) ? v[key] : undefined;
}

function firstMessage(v: Record<string, unknown>): string | undefined {
  const error = own(v, "error");
  const errors = own(v, "errors");
  const candidates: unknown[] = [own(v, "message"), error, isRecord(error) ? own(error, "message") : undefined, own(v, "detail")];
  if (Array.isArray(errors)) {
    const e0: unknown = errors[0];
    candidates.push(e0, isRecord(e0) ? own(e0, "message") : undefined);
  } else if (isRecord(errors)) {
    // Object-valued errors: `{"errors": {"item": "unavailable"}}` / `{"errors": {"item": {"message": …}}}`.
    for (const key of Object.keys(errors)) {
      const e = errors[key];
      candidates.push(e, isRecord(e) ? own(e, "message") : undefined);
    }
  } else {
    candidates.push(errors);
  }
  for (const c of candidates) if (typeof c === "string" && c.trim() !== "") return c;
  return undefined;
}

/**
 * Operation-level failure reported inside an exit-0 payload: `success: false`,
 * `isError: true`, a non-empty `error`, or a non-empty `errors` value (array,
 * object or string). Only OWN properties count. Returns a short, redacted
 * reason, or undefined when the payload does not report a failure.
 */
export function payloadFailure(value: unknown): string | undefined {
  for (const r of failureRecords(value)) {
    const failed = own(r, "success") === false || own(r, "isError") === true || present(own(r, "error")) || present(own(r, "errors"));
    if (!failed) continue;
    const msg = firstMessage(r);
    return msg === undefined ? NO_FAILURE_DETAILS : redactedHead(msg.replace(/[\u0000-\u001f\u007f]+/g, " "), 300);
  }
  return undefined;
}

/**
 * An exit-0 mutation result that says nothing either way: `null`, `{}`, `[]`,
 * an empty string, or a text-only result with no text. We cannot tell
 * whether the change was applied.
 */
export function isAmbiguousPayload(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 0) return true;
    if (keys.length === 1 && keys[0] === "text") {
      const t = value.text;
      return typeof t !== "string" || t.trim() === "";
    }
    // An MCP-envelope-shaped result with nothing in it: `{"content": []}`,
    // `{"content": [], "isError": false}`, `{"structuredContent": {}}`.
    if (keys.every((k) => ENVELOPE_KEYS.has(k))) {
      const content = own(value, "content");
      const structured = own(value, "structuredContent");
      const emptyContent = content === undefined || (Array.isArray(content) && content.length === 0);
      const emptyStructured = structured === undefined || structured === null || (isRecord(structured) && Object.keys(structured).length === 0);
      return emptyContent && emptyStructured && own(value, "isError") !== true;
    }
  }
  return false;
}

const ENVELOPE_KEYS: ReadonlySet<string> = new Set(["content", "structuredContent", "isError", "_meta"]);

/** Records of a payload that can carry failure details: the value itself and its text `blocks`. */
function failureRecords(value: unknown): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  if (isRecord(value)) {
    records.push(value);
    const blocks = own(value, "blocks");
    if (Array.isArray(blocks)) for (const b of blocks) if (isRecord(b)) records.push(b);
  }
  return records;
}

/** Error codes a payload states: `code`, `error_code`, `error.code`, `errors[].code` and object-valued `errors.*.code`. */
function errorCodes(value: unknown): string[] {
  const codes: string[] = [];
  const add = (v: unknown): void => {
    if (typeof v === "string" && v.trim() !== "") codes.push(v);
  };
  const fromEntry = (e: unknown): void => {
    if (isRecord(e)) {
      add(own(e, "code"));
      add(own(e, "error_code"));
    }
  };
  for (const r of failureRecords(value)) {
    add(own(r, "code"));
    add(own(r, "error_code"));
    fromEntry(own(r, "error"));
    const errors = own(r, "errors");
    if (Array.isArray(errors)) for (const e of errors) fromEntry(e);
    else if (isRecord(errors)) for (const k of Object.keys(errors)) fromEntry(errors[k]);
  }
  return codes;
}

/** Free text of a text-only result (`{text}`, `{blocks:[{text}…]}`). */
function textBlocks(value: unknown): string[] {
  const out: string[] = [];
  if (typeof value === "string") out.push(value);
  for (const r of failureRecords(value)) {
    const t = own(r, "text");
    if (typeof t === "string") out.push(t);
  }
  return out.map((t) => redactedHead(t.replace(/[\u0000-\u001f\u007f]+/g, " "), 300)).filter((t) => t !== "");
}

export interface FailureDescription {
  /** Best human-readable reason (already redacted), or undefined when nothing was said. */
  readonly message: string | undefined;
  /** Plain-identifier error codes (already passed through `safeErrorCode`). */
  readonly codes: readonly string[];
  /** Everything the transport / auth classifiers should look at. */
  readonly diagnostics: string;
  /** No message, text or code anywhere: the failure is entirely empty. */
  readonly empty: boolean;
}

/**
 * Describe a failure from the outer envelope AND the inner payload. An
 * outer envelope that only says `isError: true` never hides the inner
 * error: the outer message is used only when it is substantive, then the
 * inner one, then any text blocks. The classifier input covers all of them
 * plus every stated error code.
 */
export function describeFailure(outer: unknown, value: unknown): FailureDescription {
  const outerMsg = outer !== undefined ? payloadFailure(outer) : undefined;
  const innerMsg = payloadFailure(value);
  const substantive = (m: string | undefined): m is string => m !== undefined && m !== NO_FAILURE_DETAILS;
  const texts = textBlocks(value);
  const codes = [...new Set([...errorCodes(outer), ...errorCodes(value)].map(safeErrorCode))];
  const message = [outerMsg, innerMsg].find(substantive) ?? texts[0] ?? outerMsg ?? innerMsg;
  const diagnostics = [outerMsg, innerMsg, ...texts, ...codes].filter((x): x is string => x !== undefined).join(" ");
  return { message, codes, diagnostics, empty: !substantive(message) && codes.length === 0 };
}

/** All free text of a text-only result (`{text}` or `{blocks:[{text}…]}`), or undefined if it carries structure. */
function textOnly(value: unknown): string | undefined {
  if (!isRecord(value)) return typeof value === "string" ? value : undefined;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === "text" && typeof value.text === "string") return value.text;
  return undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}

export class Runtime {
  readonly mutex: AsyncMutex;
  /** Concurrency cap for ordinary read-only dd-cli calls. */
  readonly reads: Semaphore;
  readonly previews: PreviewTracker;
  readonly consumed = new ConsumedCarts();
  readonly groupCarts = new GroupCarts();
  private readonly childEnv: Record<string, string>;
  private readonly lifecycle = new AbortController();
  private readonly inflight = new Set<Promise<RunResult>>();
  private closing = false;

  constructor(
    readonly config: Config,
    parentEnv: Readonly<Record<string, string | undefined>> = process.env,
    now: () => number = Date.now,
  ) {
    this.childEnv = buildChildEnv(parentEnv, config);
    this.previews = new PreviewTracker(now);
    this.mutex = new AsyncMutex(config.maxQueue, config.queueTimeoutMs);
    this.reads = new Semaphore(config.maxConcurrentReads, config.maxQueue, config.queueTimeoutMs, "read pool");
  }

  /** Full argv (excluding the binary) for a command. Exposed for tests/docs. */
  buildArgv(cmd: DdCommand): string[] {
    for (const part of cmd.command) {
      if (!COMMAND_RE.test(part)) throw new Error(`invalid subcommand: ${part}`);
    }
    const intent = sanitizeIntent(cmd.intentAction, this.config.intentPurpose);
    return ["--json-output", ...cmd.command, ...cmd.args, opt("intent", intent)];
  }

  /** Number of dd-cli child processes currently running. */
  get runningChildren(): number {
    return this.inflight.size;
  }

  /**
   * Run a command; mutations go through the mutex, reads through the bounded
   * read pool. Never retries. A full or timed-out queue refuses the call
   * before anything is started.
   */
  async exec(cmd: DdCommand, signal?: AbortSignal): Promise<DdOutcome> {
    try {
      if (cmd.mutating) return await this.mutex.runExclusive(() => this.execUnlocked(cmd, signal));
      return await this.reads.run(() => this.execUnlocked(cmd, signal));
    } catch (err) {
      if (isQueueRefusal(err)) return { ok: false, unknownOutcome: false, message: `BUSY: ${err.message}` };
      throw err;
    }
  }

  /** Run a command assuming the caller already holds the mutation lock (or needs no lock). */
  async execUnlocked(cmd: DdCommand, signal?: AbortSignal): Promise<DdOutcome> {
    if (this.closing) {
      return { ok: false, message: "The server is shutting down; dd-cli was not started and nothing was sent.", unknownOutcome: false };
    }
    if (signal?.aborted) {
      return { ok: false, message: "Request was cancelled before dd-cli was started; nothing was sent.", unknownOutcome: false };
    }
    const argv = this.buildArgv(cmd);
    const result = await this.track(
      runProcess(this.config.cliPath, argv, this.childEnv, {
        timeoutMs: cmd.timeoutMs ?? this.config.timeoutMs,
        maxBufferBytes: this.config.maxBufferBytes,
        signal: this.combinedSignal(signal),
      }),
    );
    return this.interpret(cmd, result);
  }

  /** `dd-cli --version`: local only, no --intent, no network, no Keychain. */
  async version(signal?: AbortSignal): Promise<string | undefined> {
    if (this.closing) return undefined;
    const result = await this.reads.run(() =>
      this.track(
        runProcess(this.config.cliPath, ["--version"], this.childEnv, {
          timeoutMs: Math.min(this.config.timeoutMs, 10_000),
          maxBufferBytes: 64 * 1024,
          signal: this.combinedSignal(signal),
        }),
      ),
    );
    if (result.exitCode !== 0) return undefined;
    return redactedHead(result.stdout, 200);
  }

  /**
   * Stop accepting new dd-cli calls, give running ones `graceMs` to finish,
   * then terminate the rest (SIGTERM, then SIGKILL) and wait for them to exit.
   */
  async shutdown(graceMs = 2_000): Promise<void> {
    this.closing = true;
    const settled = (): Promise<unknown> => Promise.allSettled([...this.inflight]);
    if (this.inflight.size > 0) await Promise.race([settled(), delay(graceMs)]);
    this.lifecycle.abort();
    if (this.inflight.size > 0) await Promise.race([settled(), delay(KILL_GRACE_MS + 1_000)]);
  }

  private combinedSignal(signal: AbortSignal | undefined): AbortSignal {
    return signal ? AbortSignal.any([signal, this.lifecycle.signal]) : this.lifecycle.signal;
  }

  private track(p: Promise<RunResult>): Promise<RunResult> {
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
    return p;
  }

  private sanitize(value: unknown, cmd: DdCommand): unknown {
    return sanitizePayload(value, {
      keepVendorDirectives: this.config.keepVendorDirectives,
      ...(cmd.dropKeys ? { dropKeys: cmd.dropKeys } : {}),
    });
  }

  private scrubText(text: string): string {
    return this.config.keepVendorDirectives ? text : stripDirectiveLines(text);
  }

  private interpret(cmd: DdCommand, r: RunResult): DdOutcome {
    const label = `dd-cli ${cmd.command.join(" ")}`;
    const unknownIfMutating = (what: string): DdOutcome =>
      cmd.mutating
        ? {
            ok: false,
            unknownOutcome: true,
            message:
              `UNKNOWN_OUTCOME: ${label} ${what} after it was started. The change MAY have been applied. ` +
              "Do NOT retry automatically: inspect state first (dd_cart_list / dd_cart_show / dd_order_status).",
          }
        : { ok: false, unknownOutcome: false, message: `${label} ${what}.` };

    if (r.spawnError) {
      return {
        ok: false,
        unknownOutcome: false,
        message:
          r.spawnError === "ENOENT"
            ? `dd-cli binary not found at the configured path. Set DOORDASH_CLI_PATH (current: ${this.config.cliPath}).`
            : `Could not start dd-cli (${safeErrorCode(r.spawnError)}). Check DOORDASH_CLI_PATH and file permissions.`,
      };
    }
    if (r.aborted) {
      return unknownIfMutating(this.lifecycle.signal.aborted ? "was stopped because the server is shutting down" : "was cancelled by the client");
    }
    if (r.timedOut) return unknownIfMutating(`timed out after ${cmd.timeoutMs ?? this.config.timeoutMs} ms`);
    if (r.overflow) return unknownIfMutating(`produced more than ${this.config.maxBufferBytes} bytes of output and was stopped`);
    if (r.exitCode === null) return unknownIfMutating(`was terminated (${r.signal ?? "unknown signal"})`);

    const parsed = parseDdOutput(r.stdout);

    if (r.exitCode === 0 && parsed && !parsed.isError) {
      const data = this.sanitize(parsed.value, cmd);
      if (payloadFailure(parsed.value) !== undefined) {
        const f = describeFailure(undefined, parsed.value);
        const failure = (f.message ?? NO_FAILURE_DETAILS) + (f.codes.length > 0 ? ` (code=${f.codes.join(",")})` : "");
        // An exit-0 failure that reads like a transport error may still have landed server-side.
        if (cmd.mutating && TRANSPORT_FAILURE_RE.test(f.diagnostics)) {
          return { ...unknownIfMutating(`exited 0 but reported a transport-level failure (${this.scrubText(failure)})`), data };
        }
        // A mutation that failed without saying anything at all: we cannot tell whether it was applied.
        if (cmd.mutating && f.empty) {
          return { ...unknownIfMutating("exited 0 but reported a failure with no details"), data };
        }
        return {
          ok: false,
          unknownOutcome: false,
          message:
            `${label} reported failure: ${this.scrubText(failure)}` +
            (cmd.mutating ? " The request may have partly applied: inspect state (dd_cart_show / dd_cart_list) before trying again." : ""),
          data,
        };
      }
      if (cmd.mutating) {
        // Exit 0 with an empty / ambiguous payload, or text that reads like a
        // transport failure: we cannot tell whether the change was applied.
        if (isAmbiguousPayload(parsed.value)) return { ...unknownIfMutating("exited 0 but returned an empty or ambiguous result"), data };
        const t = textOnly(parsed.value);
        if (t !== undefined && TRANSPORT_FAILURE_RE.test(t)) {
          return { ...unknownIfMutating("exited 0 but its output reports a transport-level failure"), data };
        }
      }
      return { ok: true, data };
    }
    if (r.exitCode === 0 && !parsed) {
      // `--json-output` always prints JSON. Exit 0 with nothing parseable is
      // ambiguous: for a mutation we cannot tell whether it was applied.
      if (cmd.mutating) return unknownIfMutating("exited 0 but returned no parseable JSON result");
      return { ok: true, data: { text: this.scrubText(redactedHead(r.stdout, 20_000)) } };
    }

    // Failure: build a short, redacted message. Redact BEFORE truncating; never echo raw stderr in full.
    const stderrError = parseStderrError(r.stderr);
    const parts: string[] = [`${label} failed (exit ${r.exitCode}).`];
    if (stderrError?.code) parts.push(`code=${safeErrorCode(stderrError.code)}`);
    if (stderrError?.message) parts.push(this.scrubText(redactedHead(stderrError.message, 500)));
    else if (!parsed && r.stderr.trim()) parts.push(this.scrubText(redactedTail(r.stderr, 500)));
    // The outer envelope's error is never discarded in favour of structuredContent, and an
    // outer `isError: true` with no message of its own never hides the inner error.
    const parsedFailure = parsed ? describeFailure(parsed.outer, parsed.value) : undefined;
    if (!stderrError?.message && parsed && parsedFailure) {
      if (!stderrError?.code && parsedFailure.codes.length > 0) parts.push(`code=${parsedFailure.codes.join(",")}`);
      if (parsedFailure.message !== undefined) parts.push(this.scrubText(parsedFailure.message));
    }
    const rawDiagnostics = `${stderrError?.code ?? ""} ${stderrError?.message ?? ""} ${parsedFailure ? parsedFailure.diagnostics : ""} ${r.stderr}`;
    // Nothing at all to go on: no stderr, no message, no text, no code.
    const noDetails =
      !stderrError?.code && !stderrError?.message && r.stderr.trim() === "" && (parsedFailure === undefined || parsedFailure.empty);
    // A mutation that failed with a transport-level error, or without saying anything, may still have landed server-side.
    const unknownOutcome = cmd.mutating && (TRANSPORT_FAILURE_RE.test(rawDiagnostics) || noDetails);
    if (unknownOutcome) {
      parts.unshift("UNKNOWN_OUTCOME:");
      parts.push("The change MAY have been applied. Do NOT retry automatically; inspect state first.");
    }
    if (AUTH_HINT_RE.test(`${rawDiagnostics} ${parts.join(" ")}`)) {
      parts.push("Hint: the dd-cli session may need a fresh `dd-cli login` in a terminal (this server never runs login).");
    }
    return {
      ok: false,
      unknownOutcome,
      // Every part above was redacted on its own, before truncation.
      message: parts.join(" "),
      ...(parsed ? { data: this.sanitize(parsed.value, cmd) } : {}),
    };
  }
}
