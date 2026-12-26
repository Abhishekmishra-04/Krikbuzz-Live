export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
}

export interface RateLimiter {
  check(key: string): Promise<RateLimitResult>;
}

/**
 * Sliding-window rate limiter (default: 5 requests per 10,000ms per key).
 * Redis-backed implementation plugs behind the same RateLimiter interface for multi-instance prod.
 */
export class InMemoryRateLimiter implements RateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxRequests = 5,
    private readonly windowMs = 10_000,
    private readonly nowFn: () => number = () => Date.now(),
  ) {}

  async check(key: string): Promise<RateLimitResult> {
    const now = this.nowFn();
    const cutoff = now - this.windowMs;
    const timestamps = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);

    if (timestamps.length >= this.maxRequests) {
      const oldest = timestamps[0]!;
      const retryMs = Math.max(1, oldest + this.windowMs - now);
      this.hits.set(key, timestamps);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec: Math.ceil(retryMs / 1000),
      };
    }

    timestamps.push(now);
    this.hits.set(key, timestamps);

    // Opportunistic lightweight cleanup if map grows large
    if (this.hits.size > 5_000) {
      for (const [k, list] of this.hits.entries()) {
        const fresh = list.filter((ts) => ts > cutoff);
        if (fresh.length === 0) this.hits.delete(k);
        else this.hits.set(k, fresh);
      }
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - timestamps.length),
      retryAfterSec: 0,
    };
  }
}
