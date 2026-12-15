/**
 * Fixed-window in-memory rate limiter, keyed by an arbitrary string (usually IP + endpoint).
 * Suitable for a single-process deployment (see docs/self-hosting.md). Memory is bounded: expired
 * windows are swept when the table grows.
 */
import { ApiError } from './errors.js';

export class RateLimiter {
  private hits = new Map<string, { n: number; resetAt: number }>();

  constructor(
    readonly max: number,
    readonly windowMs: number,
    private maxKeys = 50_000,
  ) {}

  /** Count a hit; returns false when the key is over its limit. */
  hit(key: string, now = Date.now()): boolean {
    let e = this.hits.get(key);
    if (!e || e.resetAt <= now) {
      e = { n: 0, resetAt: now + this.windowMs };
      this.hits.set(key, e);
      if (this.hits.size > this.maxKeys) this.sweep(now);
    }
    e.n++;
    return e.n <= this.max;
  }

  /** Throw 429 when over the limit. */
  check(key: string, what = 'requests') {
    if (!this.hit(key)) {
      throw new ApiError(429, 'too_many_requests', `Too many ${what}. Please try again later.`);
    }
  }

  private sweep(now: number) {
    for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
  }
}
