import { canonicalCartId, canonicalStoreId, type QuoteSummary } from "./state.js";
import { payloadFailure } from "./runtime.js";

/**
 * Positive validation of dd-cli payloads that gate checkout and submit.
 * Everything here fails CLOSED: an unknown or partial shape is rejected.
 */

const MAX_SCAN_DEPTH = 16;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Own (never inherited) property of an untrusted record. */
function own(v: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(v, key) ? v[key] : undefined;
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

function idString(v: unknown): string | undefined {
  if (typeof v === "string" && v.trim() !== "") return v;
  if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
  return undefined;
}

function recordCartId(r: Record<string, unknown>): string | undefined {
  for (const k of ["cart_uuid", "cart_id", "uuid", "id"]) {
    const v = own(r, k);
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return undefined;
}

/** The store a group-cart record belongs to (`store_id`, or `store.id` / `store.store_id`). */
function recordStoreId(r: Record<string, unknown>): string | undefined {
  const direct = idString(own(r, "store_id"));
  if (direct !== undefined) return direct;
  const store = own(r, "store");
  if (isRecord(store)) return idString(own(store, "store_id")) ?? idString(own(store, "id"));
  return undefined;
}

export interface GroupCartScan {
  /** Some part of the payload marks a group cart. */
  readonly found: boolean;
  /** Cart ids of the records that carried the marker (when they had one). */
  readonly cartIds: readonly string[];
  /** Store ids of the records that carried the marker (when they had one). */
  readonly storeIds: readonly string[];
}

/** Look for group-cart indicators anywhere in a payload. */
export function scanGroupCarts(value: unknown): GroupCartScan {
  const ids = new Set<string>();
  const stores = new Set<string>();
  let found = false;
  // `inheritedStore`: the nearest ancestor's store id, so a marked cart nested
  // under (or beside) a record that names the store is attributed to it.
  const walk = (v: unknown, depth: number, inheritedStore: string | undefined): void => {
    if (depth > MAX_SCAN_DEPTH) return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1, inheritedStore);
      return;
    }
    if (!isRecord(v)) return;
    const ownStore = recordStoreId(v);
    const store = ownStore ?? inheritedStore;
    let marked = false;
    for (const [k, x] of Object.entries(v)) if (isGroupMarker(k, x)) marked = true;
    if (marked) {
      found = true;
      const id = recordCartId(v);
      if (id !== undefined) ids.add(id);
      if (store !== undefined) stores.add(canonicalStoreId(store));
    }
    for (const x of Object.values(v)) walk(x, depth + 1, store);
  };
  walk(value, 0, undefined);
  return { found, cartIds: [...ids], storeIds: [...stores] };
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

/** Keys whose STRING value names how the order is paid / funded. */
const PAYMENT_CONTEXT_KEY_RE = /payment|funding|fund|billing|tender|pay_|_pay|method|source|program|benefit|budget|account_type|profile_type|wallet|instrument/;

/** Values (normalised to snake case) that name a work / corporate / company budget or benefit. */
const BUDGET_VALUE_RE =
  /(?:^|_)(?:work|corporate|corp|company|employer|business|enterprise|expense)(?:_|$)|budget|benefit|ddfb|dashpass_for_work|for_work|expensed/;

function normaliseValue(value: string): string {
  return value
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Does a string value under a payment-related key name a work budget / benefit (`"WORK_BUDGET"`, `"company_budget"`, …)? */
export function isBudgetValue(key: string, value: unknown): boolean {
  if (typeof value !== "string" || value.trim() === "") return false;
  if (!PAYMENT_CONTEXT_KEY_RE.test(normaliseKey(key))) return false;
  return BUDGET_VALUE_RE.test(normaliseValue(value));
}

/**
 * Does the payload indicate a work budget / expense program? Matches a
 * budget-like KEY with a non-empty value, or a payment-related key
 * (`payment_method_type`, `funding_source`, `budget_type`, …) whose STRING
 * value names a work / corporate / company budget or benefit
 * (case-insensitive), at any depth below that key (nested objects and
 * arrays inherit the payment context).
 */
export function mentionsBudget(value: unknown): boolean {
  let found = false;
  // `inPaymentContext`: some ancestor key is payment-related, so a nested
  // string (`payment_method: {type: "WORK_BUDGET"}`, `payment_method_types:
  // ["WORK_BUDGET"]`, `payment_methods: [{type: "WORK_BUDGET"}]`) counts too.
  const walk = (v: unknown, depth: number, inPaymentContext: boolean): void => {
    if (found || depth > MAX_SCAN_DEPTH) return;
    if (typeof v === "string") {
      if (inPaymentContext && v.trim() !== "" && BUDGET_VALUE_RE.test(normaliseValue(v))) found = true;
      return;
    }
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1, inPaymentContext);
      return;
    }
    if (!isRecord(v)) return;
    for (const [k, x] of Object.entries(v)) {
      const nk = normaliseKey(k);
      if (BUDGET_KEY_RE.test(nk) && nonEmpty(x)) {
        found = true;
        return;
      }
      walk(x, depth + 1, inPaymentContext || PAYMENT_CONTEXT_KEY_RE.test(nk));
      if (found) return;
    }
  };
  walk(value, 0, false);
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
  if (isRecord(v)) return cents(own(v, "unit_amount"));
  return undefined;
}

function fulfillmentOf(cart: Record<string, unknown>): "delivery" | "pickup" | "conflict" | undefined {
  let fromType: "delivery" | "pickup" | "unknown" | undefined;
  const type = own(cart, "fulfillment_type");
  if (typeof type === "string") {
    const t = type.trim().toUpperCase();
    fromType = t === "DELIVERY" ? "delivery" : t === "PICKUP" ? "pickup" : "unknown";
  }
  let fromFlag: "delivery" | "pickup" | undefined;
  const pickup = own(cart, "is_consumer_pickup");
  if (typeof pickup === "boolean") fromFlag = pickup ? "pickup" : "delivery";
  if (fromType === "unknown") return "conflict";
  if (fromType !== undefined && fromFlag !== undefined && fromType !== fromFlag) return "conflict";
  return fromType ?? fromFlag;
}

/** Keys (normalised to snake case, so `cartUuid` counts) that hold the cart's own id directly on a record. */
const CART_ID_KEYS: ReadonlySet<string> = new Set(["cart_uuid", "cart_id", "order_cart_id", "order_cart_uuid"]);
/** Sub-objects (normalised keys) that ARE the cart: their `id` / `uuid` is the cart id. */
const CART_OBJECT_KEYS: ReadonlySet<string> = new Set(["cart", "order_cart", "store_order_cart"]);
/** Keys (normalised) of a cart object that hold its id. */
const CART_OBJECT_ID_KEYS: ReadonlySet<string> = new Set(["id", "uuid", ...CART_ID_KEYS]);

/**
 * Every cart identifier the preview payload states: `cart_uuid` /
 * `cart_id` / `order_cart_id` (any casing, e.g. `cartUuid`) on the payload
 * and its `quote`, plus `id` / `uuid` / `cart_uuid` / `cart_id` of a
 * `cart` / `order_cart` / `store_order_cart` object at either level.
 */
export function quoteCartIds(data: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const add = (v: unknown): void => {
    const id = idString(v);
    if (id !== undefined) ids.push(id);
  };
  const fromRecord = (r: Record<string, unknown>): void => {
    for (const k of Object.keys(r)) {
      const nk = normaliseKey(k);
      const v = r[k];
      if (CART_ID_KEYS.has(nk)) add(v);
      else if (CART_OBJECT_KEYS.has(nk) && isRecord(v)) {
        for (const ck of Object.keys(v)) if (CART_OBJECT_ID_KEYS.has(normaliseKey(ck))) add(v[ck]);
      }
    }
  };
  fromRecord(data);
  const quote = own(data, "quote");
  if (isRecord(quote)) fromRecord(quote);
  return ids;
}

/**
 * Validate an `order preview` payload. Only a payload that positively
 * reports success AND carries a complete quote (a non-negative integer
 * `net_total_before_tip`, a `store_order_cart`, and an unambiguous
 * fulfillment mode) counts. Empty output, `{}`, `{"error": …}`,
 * `success: false`, text-only output and any other unknown shape fail.
 * Only OWN properties are read (an inherited / `__proto__` quote never
 * counts). When `expectedCartUuid` is given, every cart id the payload
 * states must match it (canonically), so a quote for another cart can never
 * authorize checkout or submit on this one.
 */
export function validatePreviewQuote(data: unknown, budgetRequested: boolean, expectedCartUuid?: string): QuoteCheck {
  if (!isRecord(data)) return reject("dd-cli returned no JSON object");
  if (Object.keys(data).length === 0) return reject("dd-cli returned an empty object");
  if (Object.hasOwn(data, "text") && Object.keys(data).length === 1) return reject("dd-cli returned text instead of a quote");
  if (Object.hasOwn(data, "success") && own(data, "success") !== true) return reject("dd-cli did not report success");
  const failure = payloadFailure(data);
  if (failure !== undefined) return reject(`dd-cli reported an error (${failure})`);
  if (scanGroupCarts(data).found) return reject("this is a GROUP cart, which this server does not support", true);

  const quote = own(data, "quote");
  if (!isRecord(quote)) return reject("the response has no quote");
  if (Object.hasOwn(quote, "success") && own(quote, "success") !== true) return reject("the quote does not report success");
  if (payloadFailure(quote) !== undefined) return reject("the quote reports an error");
  const totalCents = cents(own(quote, "net_total_before_tip"));
  if (totalCents === undefined) return reject("the quote has no valid net_total_before_tip amount");
  const cart = own(quote, "store_order_cart");
  if (!isRecord(cart)) return reject("the quote has no store_order_cart");
  const fulfillment = fulfillmentOf(cart);
  if (fulfillment === undefined) return reject("the quote does not state delivery or pickup");
  if (fulfillment === "conflict") return reject("the quote's fulfillment mode is unrecognised or contradictory");
  if (expectedCartUuid !== undefined) {
    const expected = canonicalCartId(expectedCartUuid);
    if (quoteCartIds(data).some((id) => canonicalCartId(id) !== expected)) {
      return reject("the quote is for a different cart than the one requested");
    }
  }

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
