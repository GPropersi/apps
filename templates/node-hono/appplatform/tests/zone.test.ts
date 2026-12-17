import { afterEach, describe, expect, it, vi } from "vitest";
import { SCHEDULE_ZONE, assertZone } from "../zone.js";

function offsetMinutes(iso: string): number {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: SCHEDULE_ZONE,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(d);
  const get = (t: string): number => Number(parts.find((p) => p.type === t)?.value);
  const local = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return (local - d.getTime()) / 60000;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("zone", () => {
  it("scheduleZoneIsPacificWithDst", () => {
    expect(SCHEDULE_ZONE).toBe("America/Los_Angeles");
    expect(offsetMinutes("2026-07-01T12:00:00Z")).toBe(-7 * 60);
    expect(offsetMinutes("2026-01-01T12:00:00Z")).toBe(-8 * 60);
    // 05:00 UTC on Nov 17 is still Nov 16 in Los Angeles: the day a daily job must pick.
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: SCHEDULE_ZONE }).format(new Date("2026-11-17T05:00:00Z"));
    expect(day).toBe("2026-11-16");
  });

  it("assertZonePassesWithFullIcu", () => {
    expect(() => assertZone()).not.toThrow();
  });

  it("assertZoneFailsLoudlyWhenTheZoneDoesNotResolve", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function () {
      throw new RangeError("Invalid time zone specified");
    });
    expect(() => assertZone()).toThrow(/not available/);
  });
});
