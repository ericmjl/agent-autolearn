// In-process token bucket. Deliberately dependency-free: the server is a
// single-process deployment, so a per-process Map is the whole limiter. See
// README "Limits" for the documented single-process assumption.

export interface BucketOpts {
  /** Maximum tokens (burst size). */
  capacity: number;
  /** Time in ms over which `capacity` tokens refill. */
  windowMs: number;
}

export interface RateLimiter {
  /** Consume one token for `key`; true = allowed, false = rate limited. */
  take(key: string): boolean;
  /** Drop all bucket state (test hook). */
  reset(): void;
}

interface Bucket {
  tokens: number;
  ts: number;
}

const PRUNE_EVERY = 1000;

export function createLimiter(opts: BucketOpts): RateLimiter {
  const capacity = Math.max(1, Math.floor(opts.capacity));
  const windowMs = Math.max(1, Math.floor(opts.windowMs));
  const buckets = new Map<string, Bucket>();
  let calls = 0;

  return {
    take(key: string): boolean {
      const now = Date.now();
      calls += 1;

      // Lazy prune: no timers. Entries idle for two windows can never have
      // meaningful refill credit left, so forgetting them is safe.
      if (calls % PRUNE_EVERY === 0) {
        const cutoff = now - 2 * windowMs;
        for (const [k, b] of buckets) {
          if (b.ts < cutoff) buckets.delete(k);
        }
      }

      const bucket = buckets.get(key);
      if (!bucket) {
        buckets.set(key, { tokens: capacity - 1, ts: now });
        return true;
      }

      const refill = (capacity * (now - bucket.ts)) / windowMs;
      const tokens = Math.min(capacity, bucket.tokens + refill);
      bucket.ts = now;
      if (tokens < 1) {
        bucket.tokens = tokens;
        return false;
      }
      bucket.tokens = tokens - 1;
      return true;
    },

    reset(): void {
      buckets.clear();
      calls = 0;
    },
  };
}

/** Read a positive-integer env override, falling back to `fallback`. */
export function limiterCapacityFromEnv(
  name: string,
  fallback: number,
): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
