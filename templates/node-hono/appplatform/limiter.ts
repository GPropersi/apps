// Rolling-window rate limiter (port of window_limiter.go / limiter.py).
//
// At most `limit` calls per key inside any window. Fails closed: a non-positive limit or window refuses everything, and
// when the key table is full an unseen key is refused (never evicting a tracked one).

export const MAX_KEYS = 10000;

export interface LimiterOptions {
  maxKeys?: number;
  /** Seconds, monotonic. */
  clock?: () => number;
}

export interface AllowResult {
  ok: boolean;
  retryAfterS: number;
}

/** Whole seconds for a Retry-After header: rounded up, minimum 1. */
export function retryAfterSeconds(seconds: number): number {
  return Math.max(1, Math.ceil(seconds));
}

export class WindowLimiter {
  private readonly limit: number;
  private readonly windowS: number;
  private readonly maxKeys: number;
  private readonly clock: () => number;
  private readonly hits = new Map<string, number[]>();

  constructor(limit: number, windowS: number, opts: LimiterOptions = {}) {
    this.limit = limit;
    this.windowS = windowS;
    this.maxKeys = opts.maxKeys ?? MAX_KEYS;
    this.clock = opts.clock ?? ((): number => performance.now() / 1000);
  }

  /** Record a call for `key`. `retryAfterS` is 0 when allowed, else the time until the oldest call in the window
   *  expires (the whole window when the key cap refuses an unseen key). */
  allow(key: string): AllowResult {
    if (!(this.windowS > 0)) return { ok: false, retryAfterS: 1 }; // also refuses NaN; still a positive retry-after
    if (!(this.limit > 0)) return { ok: false, retryAfterS: this.windowS };
    const now = this.clock();
    const cutoff = now - this.windowS;
    for (const [k, stamps] of [...this.hits]) {
      const live = stamps.filter((t) => t > cutoff);
      if (live.length > 0) this.hits.set(k, live);
      else this.hits.delete(k);
    }
    const stamps = this.hits.get(key);
    if (stamps === undefined && this.hits.size >= this.maxKeys) return { ok: false, retryAfterS: this.windowS };
    if (stamps !== undefined && stamps.length >= this.limit) {
      return { ok: false, retryAfterS: (stamps[0] ?? now) + this.windowS - now };
    }
    if (stamps === undefined) this.hits.set(key, [now]);
    else stamps.push(now);
    return { ok: true, retryAfterS: 0 };
  }

  trackedKeys(): number {
    return this.hits.size;
  }
}
