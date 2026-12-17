/**
 * Bounded FIFO semaphore / mutex.
 *
 * - At most `permits` critical sections run at once.
 * - At most `maxQueue` callers may wait; further callers are refused
 *   immediately with `QueueFullError` (nothing is started for them).
 * - A waiter that does not get a permit within `queueTimeoutMs` is removed
 *   from the queue and refused with `QueueTimeoutError` (nothing is started).
 *
 * Both errors are raised *before* the critical section runs, so a caller can
 * always tell the user "nothing was sent".
 */

export class QueueFullError extends Error {
  override readonly name = "QueueFullError";
}

export class QueueTimeoutError extends Error {
  override readonly name = "QueueTimeoutError";
}

export function isQueueRefusal(err: unknown): err is QueueFullError | QueueTimeoutError {
  return err instanceof QueueFullError || err instanceof QueueTimeoutError;
}

interface Waiter {
  grant: () => void;
  timer: NodeJS.Timeout | undefined;
}

export const DEFAULT_MAX_QUEUE = 32;
export const DEFAULT_QUEUE_TIMEOUT_MS = 120_000;

export class Semaphore {
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(
    private readonly permits: number,
    private readonly maxQueue: number = DEFAULT_MAX_QUEUE,
    private readonly queueTimeoutMs: number = DEFAULT_QUEUE_TIMEOUT_MS,
    private readonly label: string = "queue",
  ) {
    if (!Number.isInteger(permits) || permits < 1) throw new Error("permits must be a positive integer");
    if (!Number.isInteger(maxQueue) || maxQueue < 0) throw new Error("maxQueue must be a non-negative integer");
  }

  /** Callers currently holding a permit or waiting for one. */
  get queueDepth(): number {
    return this.active + this.waiters.length;
  }

  /** Callers currently waiting (not running). */
  get waiting(): number {
    return this.waiters.length;
  }

  /** Callers currently running. */
  get running(): number {
    return this.active;
  }

  private acquire(): Promise<void> {
    if (this.active < this.permits && this.waiters.length === 0) {
      this.active += 1;
      return Promise.resolve();
    }
    if (this.waiters.length >= this.maxQueue) {
      return Promise.reject(
        new QueueFullError(`Server busy: the ${this.label} already has ${this.waiters.length} waiting calls. Nothing was sent; try again shortly.`),
      );
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        grant: () => {
          if (waiter.timer) clearTimeout(waiter.timer);
          resolve();
        },
        timer: undefined,
      };
      waiter.timer = setTimeout(() => {
        const i = this.waiters.indexOf(waiter);
        if (i < 0) return; // already granted
        this.waiters.splice(i, 1);
        reject(new QueueTimeoutError(`Server busy: waited ${this.queueTimeoutMs} ms for the ${this.label}. Nothing was sent; try again shortly.`));
      }, this.queueTimeoutMs);
      waiter.timer.unref();
      this.waiters.push(waiter);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next.grant(); // hand the permit straight over; `active` is unchanged
    else this.active -= 1;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

/**
 * FIFO async mutex. Mutating dd-cli calls (cart, promo, reorder, submit,
 * address) and the preview / checkout-url freshness checks run one at a time,
 * so two concurrent tool calls cannot race into duplicate carts, interleaved
 * cart edits, or a stale preview being recorded as fresh.
 */
export class AsyncMutex extends Semaphore {
  constructor(maxQueue: number = DEFAULT_MAX_QUEUE, queueTimeoutMs: number = DEFAULT_QUEUE_TIMEOUT_MS) {
    super(1, maxQueue, queueTimeoutMs, "mutation lock");
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.run(fn);
  }
}
