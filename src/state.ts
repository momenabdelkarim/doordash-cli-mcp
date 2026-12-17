/**
 * In-memory, per-process safety state. Nothing here is persisted: the
 * DoorDash CLI terms forbid retaining CLI-accessed data beyond the
 * transaction, and none of it is needed after a restart.
 */

export interface PreviewOptions {
  readonly scheduledTime?: string | undefined;
  readonly fulfillment?: "delivery" | "pickup" | undefined;
  readonly priority: boolean;
  readonly noApplyCredits: boolean;
}

interface PreviewRecord {
  readonly at: number;
  readonly options: PreviewOptions;
}

export class PreviewTracker {
  private readonly previews = new Map<string, PreviewRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  record(cartUuid: string, options: PreviewOptions): void {
    this.previews.set(cartUuid, { at: this.now(), options });
  }

  /** Forget the preview for one cart, or for every cart when the target is unknown. */
  invalidate(cartUuid?: string): void {
    if (cartUuid === undefined) this.previews.clear();
    else this.previews.delete(cartUuid);
  }

  fresh(cartUuid: string, ttlMs: number): PreviewRecord | undefined {
    const rec = this.previews.get(cartUuid);
    if (!rec) return undefined;
    if (this.now() - rec.at > ttlMs) {
      this.previews.delete(cartUuid);
      return undefined;
    }
    return rec;
  }
}

/**
 * Write-ahead ledger of carts that have been dispatched to `order submit`.
 * A cart is marked *before* the subprocess starts, so a timeout, crash or
 * client retry can never submit the same cart twice from this process.
 */
export class ConsumedCarts {
  private readonly carts = new Set<string>();

  has(cartUuid: string): boolean {
    return this.carts.has(cartUuid);
  }

  mark(cartUuid: string): void {
    this.carts.add(cartUuid);
  }
}
