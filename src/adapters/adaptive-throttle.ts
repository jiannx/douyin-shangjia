export class AdaptiveConcurrencyController {
  readonly limit: number;
  private effective: number;
  private successes = 0;
  private active = 0;
  private retryAt = 0;
  private failure?: Error;
  private readonly waiters = new Set<() => void>();

  constructor(configured = Number(process.env.SOURCING_1688_DETAIL_CONCURRENCY ?? 1)) {
    this.limit = Number.isInteger(configured) && configured >= 1 && configured <= 4 ? configured : 1;
    this.effective = this.limit;
  }

  get concurrency(): number { return this.effective; }

  throttle(error: Error, backoffMs: number): boolean {
    const first = !this.failure;
    this.failure ??= error;
    this.retryAt = Math.max(this.retryAt, Date.now() + backoffMs);
    this.effective = 1;
    this.successes = 0;
    this.wake();
    return first;
  }

  resume(): boolean {
    if (!this.active && Date.now() >= this.retryAt) this.failure = undefined;
    return !this.failure;
  }

  check(): void {
    if (this.failure) throw this.failure;
  }

  checkBackoff(): void {
    if (Date.now() < this.retryAt) this.check();
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    while (this.active >= this.effective) {
      this.check();
      await new Promise<void>(resolve => this.waiters.add(resolve));
    }
    this.check();
    this.active += 1;
    try {
      const result = await work();
      if (!this.failure && this.effective < this.limit && ++this.successes >= 4) {
        this.effective += 1;
        this.successes = 0;
      }
      return result;
    } finally {
      this.active -= 1;
      this.wake();
    }
  }

  private wake(): void {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }
}
