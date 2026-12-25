import { describe, expect, it } from "vitest";
import { addDays, logicalDay, weekStart } from "./days";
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
