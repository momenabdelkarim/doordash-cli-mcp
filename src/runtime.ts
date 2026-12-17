import type { Config } from "./config.js";
import {
  buildChildEnv,
  parseDdOutput,
  parseStderrError,
  redactSecrets,
  runProcess,
  sanitizePayload,
  tail,
  type RunResult,
} from "./cli.js";
import { sanitizeIntent } from "./intent.js";
import { AsyncMutex } from "./mutex.js";
import { ConsumedCarts, PreviewTracker } from "./state.js";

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

export class Runtime {
  readonly mutex = new AsyncMutex();
  readonly previews: PreviewTracker;
  readonly consumed = new ConsumedCarts();
  private readonly childEnv: Record<string, string>;

  constructor(
    readonly config: Config,
    parentEnv: Readonly<Record<string, string | undefined>> = process.env,
    now: () => number = Date.now,
  ) {
    this.childEnv = buildChildEnv(parentEnv, config);
    this.previews = new PreviewTracker(now);
  }

  /** Full argv (excluding the binary) for a command. Exposed for tests/docs. */
  buildArgv(cmd: DdCommand): string[] {
    for (const part of cmd.command) {
      if (!COMMAND_RE.test(part)) throw new Error(`invalid subcommand: ${part}`);
    }
    const intent = sanitizeIntent(cmd.intentAction, this.config.intentPurpose);
    return ["--json-output", ...cmd.command, ...cmd.args, opt("intent", intent)];
  }

  /** Run a command; mutations go through the mutex. Never retries. */
  async exec(cmd: DdCommand, signal?: AbortSignal): Promise<DdOutcome> {
    if (cmd.mutating) return this.mutex.runExclusive(() => this.execUnlocked(cmd, signal));
    return this.execUnlocked(cmd, signal);
  }

  /** Run a command assuming the caller already holds the mutation lock. */
  async execUnlocked(cmd: DdCommand, signal?: AbortSignal): Promise<DdOutcome> {
    if (signal?.aborted) {
      return { ok: false, message: "Request was cancelled before dd-cli was started; nothing was sent.", unknownOutcome: false };
    }
    const argv = this.buildArgv(cmd);
    const result = await runProcess(this.config.cliPath, argv, this.childEnv, {
      timeoutMs: cmd.timeoutMs ?? this.config.timeoutMs,
      maxBufferBytes: this.config.maxBufferBytes,
      signal,
    });
    return this.interpret(cmd, result);
  }

  /** `dd-cli --version`: local only, no --intent, no network, no Keychain. */
  async version(signal?: AbortSignal): Promise<string | undefined> {
    const result = await runProcess(this.config.cliPath, ["--version"], this.childEnv, {
      timeoutMs: Math.min(this.config.timeoutMs, 10_000),
      maxBufferBytes: 64 * 1024,
      signal,
    });
    if (result.exitCode !== 0) return undefined;
    return redactSecrets(result.stdout.trim()).slice(0, 200);
  }

  private sanitize(value: unknown, cmd: DdCommand): unknown {
    return sanitizePayload(value, {
      keepVendorDirectives: this.config.keepVendorDirectives,
      ...(cmd.dropKeys ? { dropKeys: cmd.dropKeys } : {}),
    });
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
            : `Could not start dd-cli (${r.spawnError}). Check DOORDASH_CLI_PATH and file permissions.`,
      };
    }
    if (r.aborted) return unknownIfMutating("was cancelled by the client");
    if (r.timedOut) return unknownIfMutating(`timed out after ${cmd.timeoutMs ?? this.config.timeoutMs} ms`);
    if (r.overflow) return unknownIfMutating(`produced more than ${this.config.maxBufferBytes} bytes of output and was stopped`);

    const parsed = parseDdOutput(r.stdout);

    if (r.exitCode === 0 && parsed && !parsed.isError) {
      return { ok: true, data: this.sanitize(parsed.value, cmd) };
    }
    if (r.exitCode === 0 && !parsed) {
      const text = redactSecrets(r.stdout.trim());
      return { ok: true, data: { text: text.length > 20_000 ? `${text.slice(0, 20_000)}…` : text } };
    }

    // Failure: build a short, redacted message. Never echo raw stderr in full.
    const stderrError = parseStderrError(r.stderr);
    const parts: string[] = [`${label} failed (exit ${r.exitCode ?? r.signal ?? "unknown"}).`];
    if (stderrError?.code) parts.push(`code=${stderrError.code}`);
    if (stderrError?.message) parts.push(redactSecrets(stderrError.message).slice(0, 500));
    else if (!parsed && r.stderr.trim()) parts.push(redactSecrets(tail(r.stderr, 500)));
    const combined = parts.join(" ");
    // A mutation that failed with a transport-level error may still have landed server-side.
    const transportFailure = /timeout|timed out|unreachable|rate_limited|bad_response|server/i.test(
      `${stderrError?.code ?? ""} ${stderrError?.message ?? ""} ${parsed ? "" : r.stderr}`,
    );
    const unknownOutcome = cmd.mutating && transportFailure;
    if (unknownOutcome) {
      parts.unshift("UNKNOWN_OUTCOME:");
      parts.push("The change MAY have been applied. Do NOT retry automatically; inspect state first.");
    }
    if (AUTH_HINT_RE.test(combined)) {
      parts.push("Hint: the dd-cli session may need a fresh `dd-cli login` in a terminal (this server never runs login).");
    }
    return {
      ok: false,
      unknownOutcome,
      message: parts.join(" "),
      ...(parsed ? { data: this.sanitize(parsed.value, cmd) } : {}),
    };
  }
}
