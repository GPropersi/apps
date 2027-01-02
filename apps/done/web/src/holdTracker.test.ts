import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOLD_MS, HoldTracker } from "./holdTracker";
import type { HoldMode } from "./holdTracker";
import { systemTimers } from "./writeQueue";

const down = { button: 0, isPrimary: true, clientX: 10, clientY: 10 };

function setup(mode: HoldMode = "hold") {
  const events: string[] = [];
  const tracker = new HoldTracker(
    {
      timers: systemTimers,
      clock: { now: () => new Date() },
      sink: {
        progress: (started, x, y) => events.push(started ? `start ${x},${y}` : "stop"),
        complete: () => events.push("complete"),
        cancelled: (early) => events.push(early ? "cancel early" : "cancel"),
      },
    },
    mode,
  );
  return { tracker, events };
}

describe("HoldTracker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("completes only on release after the full fill", () => {
    const { tracker, events } = setup();
    tracker.pointerDown(down);
    vi.advanceTimersByTime(HOLD_MS - 1);
    expect(events.join("|")).toBe("start 10,10");
    vi.advanceTimersByTime(1);
    expect(events.join("|")).toBe("start 10,10");
    tracker.pointerUp();
    expect(events.join("|")).toBe("start 10,10|stop|complete");
  });

  it("an early release cancels with early set", () => {
    const { tracker, events } = setup();
    tracker.pointerDown(down);
    vi.advanceTimersByTime(300);
    tracker.pointerUp();
    expect(events.join("|")).toBe("start 10,10|stop|cancel early");
  });

  it("cancels on pointercancel, pointerleave, scroll, dispose and movement beyond 10 px", () => {
    const paths: Record<string, (t: HoldTracker) => void> = {
      pointercancel: (t) => t.pointerCancel(),
      pointerleave: (t) => t.pointerLeave(),
      scroll: (t) => t.scroll(),
      dispose: (t) => t.dispose(),
      move: (t) => t.pointerMove(10, 21),
    };
    for (const [name, end] of Object.entries(paths)) {
      const { tracker, events } = setup();
      tracker.pointerDown(down);
      end(tracker);
      expect(`${name}: ${events.join("|")}`).toBe(`${name}: start 10,10|stop|cancel`);
      vi.advanceTimersByTime(HOLD_MS * 2);
      tracker.pointerUp();
      expect(`${name}: ${events.length}`).toBe(`${name}: 3`);
    }
  });

  it("movement of 10 px or less does not cancel", () => {
    const { tracker, events } = setup();
    tracker.pointerDown(down);
    tracker.pointerMove(10, 20);
    expect(events.length).toBe(1);
  });

  it("a tap mode change cancels", () => {
    const { tracker, events } = setup();
    tracker.pointerDown(down);
    tracker.setMode("tap");
    expect(events.join("|")).toBe("start 10,10|stop|cancel");
  });

  it("never starts on a non-primary button or pointer, or in tap mode", () => {
    const { tracker, events } = setup();
    tracker.pointerDown({ ...down, button: 2 });
    tracker.pointerDown({ ...down, isPrimary: false });
    expect(events.length).toBe(0);
    const tap = setup("tap");
    tap.tracker.pointerDown(down);
    expect(tap.events.length).toBe(0);
  });

  it("click: tap mode always activates; hold mode only for detail 0", () => {
    expect(setup("tap").tracker.click(1)).toBe(true);
    const { tracker } = setup();
    expect(tracker.click(1)).toBe(false);
    expect(tracker.click(0)).toBe(true);
  });

  it("swallows the click after a completed hold, then a detail 0 click after a new keydown logs", () => {
    const { tracker } = setup();
    tracker.pointerDown(down);
    vi.advanceTimersByTime(HOLD_MS);
    tracker.pointerUp();
    expect(tracker.click(1)).toBe(false);
    expect(tracker.click(0)).toBe(false);
    tracker.keyDown();
    expect(tracker.click(0)).toBe(true);
  });

  it("a detail 0 click after any cancelled sequence still logs", () => {
    const { tracker } = setup();
    tracker.pointerDown(down);
    tracker.scroll();
    expect(tracker.click(1)).toBe(false);
    expect(tracker.click(0)).toBe(true);
    tracker.pointerDown(down);
    vi.advanceTimersByTime(100);
    tracker.pointerUp();
    expect(tracker.click(0)).toBe(true);
  });

  it("can start again after dispose", () => {
    const { tracker, events } = setup();
    tracker.pointerDown(down);
    tracker.dispose();
    tracker.pointerDown(down);
    vi.advanceTimersByTime(HOLD_MS);
    tracker.pointerUp();
    expect(events.at(-1)).toBe("complete");
  });
});
