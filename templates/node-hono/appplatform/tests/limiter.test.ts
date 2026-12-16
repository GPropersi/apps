import { describe, expect, it } from "vitest";
import { MAX_KEYS, WindowLimiter, retryAfterSeconds } from "../limiter.js";

class Clock {
  t = 1000;
  readonly now = (): number => this.t;
}

describe("limiter", () => {
  it("windowLimiterAllowsLimitThenRefuses", () => {
    const c = new Clock();
    const lim = new WindowLimiter(3, 60, { clock: c.now });
    for (let i = 0; i < 3; i++) {
      expect(lim.allow("a").ok, `call ${i}`).toBe(true);
      c.t += 10;
    }
    const r = lim.allow("a");
    expect(r.ok).toBe(false);
    expect(r.retryAfterS).toBe(30);
  });

  it("windowLimiterRecoversAfterWindow", () => {
    const c = new Clock();
    const lim = new WindowLimiter(1, 60, { clock: c.now });
    lim.allow("a");
    c.t += 59.5;
    const r = lim.allow("a");
    expect(r.ok).toBe(false);
    expect(r.retryAfterS).toBeCloseTo(0.5, 6);
    c.t += 0.5;
    expect(lim.allow("a").ok).toBe(true);
  });

  it("retryAfterSeconds", () => {
    for (const [d, want] of [[1.5, 2], [3, 3], [1, 1], [1e-9, 1], [0, 1], [-1, 1]] as const) {
      expect(retryAfterSeconds(d), String(d)).toBe(want);
    }
  });

  it("windowLimiterKeysIndependent", () => {
    const lim = new WindowLimiter(1, 60, { clock: new Clock().now });
    lim.allow("a");
    expect(lim.allow("b").ok).toBe(true);
  });

  it("windowLimiterPrunes", () => {
    const c = new Clock();
    const lim = new WindowLimiter(2, 60, { clock: c.now });
    lim.allow("a");
    lim.allow("b");
    c.t += 61;
    lim.allow("c");
    expect(lim.trackedKeys()).toBe(1);
  });

  it("windowLimiterKeyCap", () => {
    expect(MAX_KEYS).toBe(10000);
    const cap = 50;
    const c = new Clock();
    const lim = new WindowLimiter(1, 60, { clock: c.now, maxKeys: cap });
    for (let i = 0; i < cap; i++) expect(lim.allow(`k${i}`).ok, `key ${i}`).toBe(true);
    const r = lim.allow("unseen");
    expect(r.ok).toBe(false);
    expect(r.retryAfterS).toBe(60);
    // A tracked key is still evaluated normally (refused by its own limit); nothing was evicted.
    expect(lim.allow("k0").ok).toBe(false);
    expect(lim.trackedKeys()).toBe(cap);
    c.t += 60;
    expect(lim.allow("unseen").ok).toBe(true);
  });

  it("windowLimiterZeroConfigRefuses", () => {
    const c = new Clock();
    for (const lim of [
      new WindowLimiter(0, 60, { clock: c.now }),
      new WindowLimiter(-1, 60, { clock: c.now }),
      new WindowLimiter(5, 0, { clock: c.now }),
      new WindowLimiter(5, -1, { clock: c.now }),
      new WindowLimiter(5, Number.NaN, { clock: c.now }),
    ]) {
      const r = lim.allow("a");
      expect(r.ok).toBe(false);
      expect(r.retryAfterS > 0).toBe(true);
    }
  });

  it("windowLimiterSameKeyBurstAllowsExactlyTheLimit", () => {
    const lim = new WindowLimiter(5, 60, { clock: new Clock().now });
    let wins = 0;
    for (let i = 0; i < 40; i++) if (lim.allow("same").ok) wins += 1;
    expect(wins).toBe(5);
  });
});
