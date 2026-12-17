import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

/**
 * Runtime configuration, read once from the environment at start-up.
 *
 * Every limit is clamped to a safe range so a typo in a client config
 * cannot remove the guard rails (e.g. an unbounded timeout or buffer).
 */
export interface Config {
  /** Absolute path of the dd-cli binary. */
  readonly cliPath: string;
  /** Per-call subprocess timeout for ordinary commands (ms). */
  readonly timeoutMs: number;
  /** Subprocess timeout for `order submit` (ms). Longer than dd-cli's own 30 s submit timeout. */
  readonly submitTimeoutMs: number;
  /** Max bytes captured from each of stdout / stderr before the child is killed. */
  readonly maxBufferBytes: number;
  /** Register `dd_order_submit` (real-money). Default false. */
  readonly allowOrderSubmit: boolean;
  /** Hard cap on the Dasher tip accepted by `dd_order_submit`, in cents. */
  readonly maxTipCents: number;
  /** Register account-wide address mutations (`address find/add/set`). Default false. */
  readonly allowAddressChanges: boolean;
  /** Require a fresh, successful `order preview` before `checkout-url`. Default true. */
  readonly requirePreviewBeforeCheckout: boolean;
  /** How long a successful preview stays "fresh" (ms). */
  readonly previewTtlMs: number;
  /** Operator-chosen purpose category for `--intent`; only predefined categories are ever sent. */
  readonly intentPurpose: string | undefined;
  /** Forward DD_CLI_ACCESS_TOKEN to the child (headless hosts only). Default false. */
  readonly forwardAccessToken: boolean;
  /** Keep `assistant_instructions` / `widget_*` fields instead of stripping them. Default false. */
  readonly keepVendorDirectives: boolean;
  /** Max concurrent read-only dd-cli processes. */
  readonly maxConcurrentReads: number;
  /** Max callers waiting for the mutation lock (and, separately, for the read pool). */
  readonly maxQueue: number;
  /** How long a caller may wait for the mutation lock / read pool before it is refused (ms). */
  readonly queueTimeoutMs: number;
}

export const LIMITS = {
  timeoutMs: { min: 1_000, max: 120_000, default: 30_000 },
  submitTimeoutMs: { min: 35_000, max: 120_000, default: 45_000 },
  maxBufferBytes: { min: 64 * 1024, max: 32 * 1024 * 1024, default: 8 * 1024 * 1024 },
  maxTipCents: { min: 0, max: 10_000, default: 2_000 },
  previewTtlMs: { min: 60_000, max: 60 * 60_000, default: 15 * 60_000 },
  maxConcurrentReads: { min: 1, max: 16, default: 4 },
  maxQueue: { min: 1, max: 128, default: 16 },
  queueTimeoutMs: { min: 1_000, max: 600_000, default: 120_000 },
} as const;

type Env = Readonly<Record<string, string | undefined>>;

function clampInt(raw: string | undefined, limit: { min: number; max: number; default: number }): number {
  if (raw === undefined || raw.trim() === "") return limit.default;
  if (!/^\d+$/.test(raw.trim())) return limit.default;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(n)) return limit.default;
  return Math.min(limit.max, Math.max(limit.min, n));
}

/** Only the exact string "true" enables an opt-in flag. Anything else is false. */
export function strictTrue(raw: string | undefined): boolean {
  return raw === "true";
}

function defaultTrue(raw: string | undefined): boolean {
  return raw !== "false";
}

export function expandHome(p: string, home: string = homedir()): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

export function loadConfig(env: Env = process.env): Config {
  const home = env.HOME && isAbsolute(env.HOME) ? env.HOME : homedir();
  const rawPath = env.DOORDASH_CLI_PATH?.trim() || join(home, ".local", "bin", "dd-cli");
  const cliPath = expandHome(rawPath, home);
  if (!isAbsolute(cliPath)) {
    throw new Error("DOORDASH_CLI_PATH must be an absolute path (or start with ~/).");
  }
  const purpose = env.DOORDASH_MCP_INTENT_PURPOSE?.trim();
  return {
    cliPath,
    timeoutMs: clampInt(env.DOORDASH_MCP_TIMEOUT_MS, LIMITS.timeoutMs),
    submitTimeoutMs: clampInt(env.DOORDASH_MCP_SUBMIT_TIMEOUT_MS, LIMITS.submitTimeoutMs),
    maxBufferBytes: clampInt(env.DOORDASH_MCP_MAX_BUFFER_BYTES, LIMITS.maxBufferBytes),
    allowOrderSubmit: strictTrue(env.DOORDASH_MCP_ALLOW_ORDER_SUBMIT),
    maxTipCents: clampInt(env.DOORDASH_MCP_MAX_TIP_CENTS, LIMITS.maxTipCents),
    allowAddressChanges: strictTrue(env.DOORDASH_MCP_ALLOW_ADDRESS_CHANGES),
    requirePreviewBeforeCheckout: defaultTrue(env.DOORDASH_MCP_REQUIRE_PREVIEW_BEFORE_CHECKOUT),
    previewTtlMs: clampInt(env.DOORDASH_MCP_PREVIEW_TTL_MS, LIMITS.previewTtlMs),
    intentPurpose: purpose ? purpose : undefined,
    forwardAccessToken: strictTrue(env.DOORDASH_MCP_FORWARD_ACCESS_TOKEN),
    keepVendorDirectives: strictTrue(env.DOORDASH_MCP_KEEP_VENDOR_DIRECTIVES),
    maxConcurrentReads: clampInt(env.DOORDASH_MCP_MAX_CONCURRENT_READS, LIMITS.maxConcurrentReads),
    maxQueue: clampInt(env.DOORDASH_MCP_MAX_QUEUE, LIMITS.maxQueue),
    queueTimeoutMs: clampInt(env.DOORDASH_MCP_QUEUE_TIMEOUT_MS, LIMITS.queueTimeoutMs),
  };
}
