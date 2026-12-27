import { describe, expect, it } from "vitest";
import { dayCount, dayLabel, formatRange, localISO, relativeChip, tripCount, tripPhase, zoneLabel } from "./dates";

const TODAY = "2026-12-27";

describe("formatRange", () => {
  it("same month in the current year", () => {
    expect(formatRange("2026-12-24", "2026-12-30", TODAY)).toBe("Dec 24 – 30");
  });
  it("shows the year when it is not the current one", () => {
    expect(formatRange("2027-01-03", "2027-01-05", TODAY)).toBe("Jan 3 – 5, 2027");
  });
  it("crosses a month", () => {
    expect(formatRange("2026-11-28", "2026-12-03", TODAY)).toBe("Nov 28 – Dec 3");
  });
  it("crosses a year with both years", () => {
    expect(formatRange("2026-12-28", "2027-01-03", TODAY)).toBe("Dec 28, 2026 – Jan 3, 2027");
  });
  it("a one-day trip is one date", () => {
    expect(formatRange("2026-12-24", "2026-12-24", TODAY)).toBe("Dec 24");
  });
  it("falls back to the raw values for a malformed date", () => {
    expect(formatRange("x", "y", TODAY)).toBe("x – y");
  });
});

describe("counts", () => {
  it("counts days inclusively, singular and plural", () => {
    expect(dayCount("2026-12-24", "2026-12-30")).toBe(7);
    expect(dayCount("2026-12-24", "2026-12-24")).toBe(1);
    expect(dayLabel(1)).toBe("1 day");
    expect(dayLabel(7)).toBe("7 days");
  });
  it("counts across a leap day", () => {
    expect(dayCount("2028-02-28", "2028-03-01")).toBe(3);
  });
  it("trip counts", () => {
    expect(tripCount(1)).toBe("1 trip");
    expect(tripCount(4)).toBe("4 trips");
  });
});

describe("tripPhase", () => {
  it("is past, now or upcoming by the end and start dates", () => {
    expect(tripPhase("2026-12-01", "2026-12-26", TODAY)).toBe("past");
    expect(tripPhase("2026-12-24", "2026-12-27", TODAY)).toBe("now");
    expect(tripPhase("2026-12-27", "2026-12-28", TODAY)).toBe("now");
    expect(tripPhase("2026-12-28", "2026-12-29", TODAY)).toBe("upcoming");
  });
});

describe("relativeChip", () => {
  const chip = (start: string) => {
    const c = relativeChip(start, TODAY);
    return c === null ? "none" : `${c.text}|${c.soon}`;
  };
  it("is none when the trip has started", () => {
    expect(chip("2026-12-27")).toBe("none");
    expect(chip("2026-12-01")).toBe("none");
  });
  it("singular and plural days, soon under 30 days", () => {
    expect(chip("2026-12-28")).toBe("in 1 day|true");
    expect(chip("2027-01-04")).toBe("in 8 days|true");
    expect(chip("2027-01-25")).toBe("in 29 days|true");
  });
  it("30 days is 1 month, not soon", () => {
    expect(chip("2027-01-26")).toBe("in 1 month|false");
  });
  it("rounds months to the nearest 30 days: 44 days is 1 month, 45 days is 2 months", () => {
    expect(chip("2027-02-09")).toBe("in 1 month|false");
    expect(chip("2027-02-10")).toBe("in 2 months|false");
    expect(chip("2027-02-24")).toBe("in 2 months|false");
  });
  it("months for far trips", () => {
    expect(chip("2027-06-05")).toBe("in 5 months|false");
  });
});

describe("localISO and zoneLabel", () => {
  it("uses the local calendar date", () => {
    expect(localISO(new Date(2026, 11, 7, 23, 59))).toBe("2026-12-07");
  });
  it("replaces underscores", () => {
    expect(zoneLabel("America/Los_Angeles")).toBe("America/Los Angeles");
  });
});
