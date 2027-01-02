import { describe, expect, it } from "vitest";
import { addDays, logicalDay, nextDayBoundary, weekStart } from "./days";
import { loadVectors } from "./test-vectors";

const vectors = loadVectors();

describe("logicalDay vectors", () => {
  it("has rows", () => {
    expect(vectors.logicalDay.length > 0).toBe(true);
    expect(vectors.weekStart.length > 0).toBe(true);
  });
  it.each(vectors.logicalDay)("$instant $zone $dayEndsAt", (v) => {
    expect(logicalDay(new Date(v.instant), v.zone, v.dayEndsAt)).toBe(v.want);
  });
});

describe("weekStart vectors", () => {
  it.each(vectors.weekStart)("$day $start", (v) => {
    expect(weekStart(v.day, v.start)).toBe(v.want);
  });
});

describe("addDays", () => {
  it("crosses month, year and leap boundaries", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2028-03-01", -1)).toBe("2028-02-29");
    expect(addDays("2026-12-24", 0)).toBe("2026-12-24");
  });
  it("handles years below 1000", () => {
    expect(addDays("0099-12-31", 1)).toBe("0100-01-01");
    expect(addDays("0000-03-01", -1)).toBe("0000-02-29");
    expect(weekStart("0099-12-31", "monday").length).toBe(10);
  });
  it("throws when the offset leaves the date range", () => {
    expect(() => addDays("2026-12-24", 1e12)).toThrow();
    expect(() => addDays("9999-12-31", 1)).toThrow();
  });
});

describe("nextDayBoundary", () => {
  const LA = "America/Los_Angeles";
  it.each([
    ["ordinary day, dayEndsAt 0", "2026-06-10T12:00:00Z", LA, 0, "2026-06-11T07:00:00.000Z"],
    ["ordinary day, dayEndsAt 3", "2026-06-10T12:00:00Z", LA, 3, "2026-06-11T10:00:00.000Z"],
    ["UTC, dayEndsAt 0", "2026-06-10T12:00:00Z", "UTC", 0, "2026-06-11T00:00:00.000Z"],
    ["before spring-forward, dayEndsAt 0", "2026-03-07T20:00:00Z", LA, 0, "2026-03-08T08:00:00.000Z"],
    ["across spring-forward day, dayEndsAt 0", "2026-03-08T12:00:00Z", LA, 0, "2026-03-09T07:00:00.000Z"],
    ["spring-forward skipped hour, dayEndsAt 2", "2026-03-08T08:00:00Z", LA, 2, "2026-03-08T10:00:00.000Z"],
    ["fall-back day, dayEndsAt 0", "2026-11-01T12:00:00Z", LA, 0, "2026-11-02T08:00:00.000Z"],
    ["fall-back repeated hour, dayEndsAt 2", "2026-11-01T08:00:00Z", LA, 2, "2026-11-01T10:00:00.000Z"],
    ["instant exactly on the boundary", "2026-06-11T07:00:00Z", LA, 0, "2026-06-12T07:00:00.000Z"],
  ])("%s", (_name, at, zone, ends, want) => {
    const instant = new Date(at);
    const got = nextDayBoundary(instant, zone, ends);
    expect(got.toISOString()).toBe(want);
    // exactly one logical day later, and the millisecond before is still the old day
    expect(logicalDay(got, zone, ends)).toBe(addDays(logicalDay(instant, zone, ends), 1));
    expect(logicalDay(new Date(got.getTime() - 1), zone, ends)).toBe(logicalDay(instant, zone, ends));
  });
  it("throws where logicalDay throws", () => {
    const at = new Date("2026-06-10T12:00:00Z");
    expect(() => nextDayBoundary(at, "Not/AZone", 0)).toThrow();
    expect(() => nextDayBoundary(at, "UTC", 7)).toThrow();
    expect(() => nextDayBoundary(new Date("nope"), "UTC", 0)).toThrow();
  });
});

describe("out-of-contract inputs throw", () => {
  const at = new Date("2026-12-24T09:30:00Z");
  it.each([-1, 7, 1.5, Number.NaN])("dayEndsAt %s", (n) => {
    expect(() => logicalDay(at, "America/New_York", n)).toThrow();
  });
  it("bad zone and instant", () => {
    expect(() => logicalDay(at, "Not/AZone", 3)).toThrow();
    expect(() => logicalDay(at, "", 3)).toThrow();
    expect(() => logicalDay(at, "Local", 3)).toThrow();
    expect(() => logicalDay(at, "america/new_york", 3)).toThrow();
    expect(() => logicalDay(at, "+05:00", 3)).toThrow();
    expect(() => logicalDay(at, "A".repeat(65), 3)).toThrow();
    expect(() => logicalDay(new Date("nope"), "UTC", 3)).toThrow();
  });
  it.each(["2026-13-01", "2026-02-30", "2026-2-3", "", "20261224", "2026-12-24T00:00"])("day %j", (s) => {
    expect(() => addDays(s, 1)).toThrow();
    expect(() => weekStart(s, "monday")).toThrow();
  });
  it("unknown week start and non-integer offset", () => {
    expect(() => weekStart("2026-12-24", "friday" as "monday")).toThrow();
    expect(() => weekStart("2026-12-24", "Monday" as "monday")).toThrow();
    expect(() => weekStart("2026-12-24", "" as "monday")).toThrow();
    expect(() => addDays("2026-12-24", 0.5)).toThrow();
  });
});
