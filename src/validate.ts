import type { QuoteSummary } from "./state.js";
import { payloadFailure } from "./runtime.js";

/**
 * Positive validation of dd-cli payloads that gate checkout and submit.
 * Everything here fails CLOSED: an unknown or partial shape is rejected.
 */

const MAX_SCAN_DEPTH = 16;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function normaliseKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[-\s.]+/g, "_");
}

function nonEmpty(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === "" || v === 0) return false;
  if (Array.isArray(v)) return v.length > 0;
  if (isRecord(v)) return Object.keys(v).length > 0;
  return true;
}

// ---------------------------------------------------------------------------
// Group carts
// ---------------------------------------------------------------------------

/** Boolean flags that mark a group cart / group order when `true`. */
const GROUP_FLAG_KEYS = new Set(["is_group_cart", "is_group_order", "is_group", "group_cart_enabled", "is_shared_cart"]);
/** Keys whose non-empty value means the cart is a group cart. */
const GROUP_VALUE_KEYS = new Set([
  "group_cart_url",
  "group_cart_id",
  "group_cart_uuid",
  "group_order_id",
  "group_order_uuid",
  "group_cart",
  "group_order",
  "group_order_url",
  "shared_cart_url",
]);

function isGroupMarker(key: string, value: unknown): boolean {
  const k = normaliseKey(key);
  if (GROUP_FLAG_KEYS.has(k)) return value === true;
  if (GROUP_VALUE_KEYS.has(k)) return nonEmpty(value);
  return false;
}

function recordCartId(r: Record<string, unknown>): string | undefined {
  for (const k of ["cart_uuid", "cart_id", "uuid", "id"]) {
    const v = r[k];
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return undefined;
}

export interface GroupCartScan {
  /** Some part of the payload marks a group cart. */
  readonly found: boolean;
  /** Cart ids of the records that carried the marker (when they had one). */
  readonly cartIds: readonly string[];
}

/** Look for group-cart indicators anywhere in a payload. */
export function scanGroupCarts(value: unknown): GroupCartScan {
  const ids = new Set<string>();
  let found = false;
  const walk = (v: unknown, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH) return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    if (!isRecord(v)) return;
    let marked = false;
    for (const [k, x] of Object.entries(v)) if (isGroupMarker(k, x)) marked = true;
    if (marked) {
      found = true;
      const id = recordCartId(v);
      if (id !== undefined) ids.add(id);
    }
    for (const x of Object.values(v)) walk(x, depth + 1);
  };
  walk(value, 0);
  return { found, cartIds: [...ids] };
}

// ---------------------------------------------------------------------------
// item_errors
// ---------------------------------------------------------------------------

/** Total number of entries in every non-empty `item_errors` array in the payload. */
export function countItemErrors(value: unknown): number {
  let count = 0;
  const walk = (v: unknown, depth: number): void => {
    if (depth > MAX_SCAN_DEPTH) return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    if (!isRecord(v)) return;
    for (const [k, x] of Object.entries(v)) {
      const nk = normaliseKey(k);
      if (nk === "item_errors" || nk === "line_item_errors") {
        if (Array.isArray(x)) count += x.length;
        else if (nonEmpty(x)) count += 1;
      } else {
        walk(x, depth + 1);
      }
    }
  };
  walk(value, 0);
  return count;
}

// ---------------------------------------------------------------------------
// Budgets / work benefits
// ---------------------------------------------------------------------------

const BUDGET_KEY_RE = /budget|expense|work_benefit|corporate|company_paid|employer|dashpass_for_work|ddfb|business_profile/;

/** Does any key in the payload indicate a work budget / expense program with a non-empty value? */
export function mentionsBudget(value: unknown): boolean {
  let found = false;
  const walk = (v: unknown, depth: number): void => {
    if (found || depth > MAX_SCAN_DEPTH) return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    if (!isRecord(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if (BUDGET_KEY_RE.test(normaliseKey(k)) && nonEmpty(x)) {
        found = true;
        return;
      }
      walk(x, depth + 1);
    }
  };
  walk(value, 0);
  return found;
}

// ---------------------------------------------------------------------------
// Preview quotes
// ---------------------------------------------------------------------------

export type QuoteCheck =
  | { readonly ok: true; readonly quote: QuoteSummary }
  | { readonly ok: false; readonly reason: string; readonly groupCart: boolean };

function reject(reason: string, groupCart = false): QuoteCheck {
  return { ok: false, reason, groupCart };
}

function cents(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  if (isRecord(v)) return cents(v.unit_amount);
  return undefined;
}

function fulfillmentOf(cart: Record<string, unknown>): "delivery" | "pickup" | "conflict" | undefined {
  let fromType: "delivery" | "pickup" | "unknown" | undefined;
  if (typeof cart.fulfillment_type === "string") {
    const t = cart.fulfillment_type.trim().toUpperCase();
    fromType = t === "DELIVERY" ? "delivery" : t === "PICKUP" ? "pickup" : "unknown";
  }
  let fromFlag: "delivery" | "pickup" | undefined;
  if (typeof cart.is_consumer_pickup === "boolean") fromFlag = cart.is_consumer_pickup ? "pickup" : "delivery";
  if (fromType === "unknown") return "conflict";
  if (fromType !== undefined && fromFlag !== undefined && fromType !== fromFlag) return "conflict";
  return fromType ?? fromFlag;
}

/**
 * Validate an `order preview` payload. Only a payload that positively
 * reports success AND carries a complete quote (a non-negative integer
 * `net_total_before_tip`, a `store_order_cart`, and an unambiguous
 * fulfillment mode) counts. Empty output, `{}`, `{"error": …}`,
 * `success: false`, text-only output and any other unknown shape fail.
 */
export function validatePreviewQuote(data: unknown, budgetRequested: boolean): QuoteCheck {
  if (!isRecord(data)) return reject("dd-cli returned no JSON object");
  if (Object.keys(data).length === 0) return reject("dd-cli returned an empty object");
  if ("text" in data && Object.keys(data).length === 1) return reject("dd-cli returned text instead of a quote");
  if ("success" in data && data.success !== true) return reject("dd-cli did not report success");
  const failure = payloadFailure(data);
  if (failure !== undefined) return reject(`dd-cli reported an error (${failure})`);
  if (scanGroupCarts(data).found) return reject("this is a GROUP cart, which this server does not support", true);

  const quote = data.quote;
  if (!isRecord(quote)) return reject("the response has no quote");
  const totalCents = cents(quote.net_total_before_tip);
  if (totalCents === undefined) return reject("the quote has no valid net_total_before_tip amount");
  const cart = quote.store_order_cart;
  if (!isRecord(cart)) return reject("the quote has no store_order_cart");
  const fulfillment = fulfillmentOf(cart);
  if (fulfillment === undefined) return reject("the quote does not state delivery or pickup");
  if (fulfillment === "conflict") return reject("the quote's fulfillment mode is unrecognised or contradictory");

  return { ok: true, quote: { fulfillment, totalCents, budgetBacked: budgetRequested || mentionsBudget(data) } };
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const URLISH_RE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S*|\b(?:javascript|data|vbscript|file):\S*/gi;

/** Remove anything URL-like from a message. */
export function stripUrls(text: string): string {
  return text.replace(URLISH_RE, "[link removed]");
}
