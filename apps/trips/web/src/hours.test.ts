import { describe, expect, it } from "vitest";
import { HOURS, hourLabel } from "./hours";

describe("hourLabel", () => {
  it("labels midnight, morning, noon, afternoon and the last hour", () => {
    expect(hourLabel(0)).toBe("12 AM");
    expect(hourLabel(11)).toBe("11 AM");
    expect(hourLabel(12)).toBe("12 PM");
    expect(hourLabel(13)).toBe("1 PM");
    expect(hourLabel(23)).toBe("11 PM");
  });

  it("offers 24 hours", () => {
    expect(HOURS.length).toBe(24);
  });
});
