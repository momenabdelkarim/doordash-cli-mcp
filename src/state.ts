/**
 * In-memory, per-process safety state. Nothing here is persisted: the
 * DoorDash CLI terms forbid retaining CLI-accessed data beyond the
 * transaction, and none of it is needed after a restart.
 *
 * IMPORTANT: every guard here is scoped to ONE server process. Two
 * independent stdio processes (e.g. two MCP clients, or two Hermes
 * profiles) do not share previews or the submitted-cart ledger.
 */

/** Cart UUIDs are compared case-insensitively and without surrounding whitespace. */
export function canonicalCartId(cartUuid: string): string {
  return cartUuid.trim().toLowerCase();
}

/**
 * Store ids are compared as trimmed strings; a purely numeric id loses its
 * leading zeros (`"077"`, `77` and `" 77 "` are the same store).
 */
export function canonicalStoreId(storeId: string | number): string {
  const id = String(storeId).trim();
  return /^\d+$/.test(id) ? id.replace(/^0+(?=\d)/, "") : id;
}

export interface PreviewOptions {
  readonly scheduledTime?: string | undefined;
  readonly fulfillment?: "delivery" | "pickup" | undefined;
  readonly priority: boolean;
  readonly noApplyCredits: boolean;
  /** The preview asked for work benefits or a specific budget. */
  readonly budgetRequested: boolean;
}

/** What the validated `order preview` payload actually quoted. */
export interface QuoteSummary {
  /** Fulfillment mode the quote is for (from the payload, not the request). */
  readonly fulfillment: "delivery" | "pickup";
  /** `net_total_before_tip` in cents. */
  readonly totalCents: number;
  /** The quote is (or may be) paid from a work budget / expense program. */
  readonly budgetBacked: boolean;
}

export interface PreviewRecord {
  readonly at: number;
  readonly options: PreviewOptions;
  readonly quote: QuoteSummary;
}

export class PreviewTracker {
  private readonly previews = new Map<string, PreviewRecord>();
  private rev = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Monotonic revision, bumped by every invalidation. A preview captures it
   * before dd-cli starts and is only recorded if nothing was invalidated in
   * the meantime, so an in-flight preview can never resurrect freshness
   * after a concurrent cart mutation or deletion.
   */
  get revision(): number {
    return this.rev;
  }

  /** Record a successful preview. Returns false (and records nothing) if the revision moved. */
  record(cartUuid: string, options: PreviewOptions, quote: QuoteSummary, startedAtRevision: number = this.rev): boolean {
    if (startedAtRevision !== this.rev) return false;
    this.previews.set(canonicalCartId(cartUuid), { at: this.now(), options, quote });
    return true;
  }

  /** Forget the preview for one cart, or for every cart when the target is unknown. */
  invalidate(cartUuid?: string): void {
    this.rev += 1;
    if (cartUuid === undefined) this.previews.clear();
    else this.previews.delete(canonicalCartId(cartUuid));
  }

  fresh(cartUuid: string, ttlMs: number): PreviewRecord | undefined {
    const key = canonicalCartId(cartUuid);
    const rec = this.previews.get(key);
    if (!rec) return undefined;
    if (this.now() - rec.at > ttlMs) {
      this.previews.delete(key);
      return undefined;
    }
    return rec;
  }
}

/**
 * Write-ahead ledger of carts that have been dispatched to `order submit`.
 * A cart is marked *before* the subprocess starts, so a timeout, crash or
 * client retry can never submit the same cart twice from this process.
 * Per-process only: see the README.
 */
export class ConsumedCarts {
  private readonly carts = new Set<string>();

  has(cartUuid: string): boolean {
    return this.carts.has(canonicalCartId(cartUuid));
  }

  mark(cartUuid: string): void {
    this.carts.add(canonicalCartId(cartUuid));
  }
}

/**
 * Carts (and the stores they belong to) seen to be group carts. Group carts
 * are not supported by this server. A store is never cleared automatically:
 * once a store is known to have an active group cart, a store-only add
 * (no `cart_uuid`) is refused for the rest of the process, because dd-cli
 * could append to that group cart.
 */
export class GroupCarts {
  private readonly carts = new Set<string>();
  private readonly stores = new Set<string>();

  has(cartUuid: string): boolean {
    return this.carts.has(canonicalCartId(cartUuid));
  }

  mark(cartUuid: string): void {
    this.carts.add(canonicalCartId(cartUuid));
  }

  hasStore(storeId: string | number): boolean {
    return this.stores.has(canonicalStoreId(storeId));
  }

  markStore(storeId: string | number): void {
    const id = canonicalStoreId(storeId);
    if (id !== "") this.stores.add(id);
  }
}
