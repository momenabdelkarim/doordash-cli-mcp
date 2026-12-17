/**
 * Minimal FIFO async mutex. Mutating dd-cli calls (cart, promo, reorder,
 * submit, address) run one at a time so two concurrent tool calls cannot
 * race into duplicate carts or interleaved cart edits.
 */
export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  /** Number of callers currently holding or waiting for the lock. */
  get queueDepth(): number {
    return this.pending;
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    this.pending += 1;
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => next);
    try {
      await previous;
      return await fn();
    } finally {
      this.pending -= 1;
      release();
    }
  }
}
