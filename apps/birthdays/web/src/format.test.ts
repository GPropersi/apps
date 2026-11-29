import { describe, expect, it } from "vitest";
import type { Birthday } from "./api";
import { chipClass, fromText, metaText, whenText, withDates } from "./format";

function birthday(over: Partial<Birthday> = {}): Birthday {
  return {
    id: 1,
    name: "Zed Young",
    month: 11,
    day: 20,
    year: null,
    is_mine: true,
    owner_email: "me@example.com",
    reminder_offsets: [],
    ...over,
  };
}

describe("fromText", () => {
  it("is null for your own birthday and names the owner for a shared one", () => {
    expect(fromText(birthday())).toBeNull();
    const shared = birthday({ is_mine: false, owner_email: "pat@example.com" });
    expect(fromText(shared)).toBe("from pat");
    const dated = withDates([shared], "2026-11-16")[0];
    expect(dated).toBeDefined();
    expect(metaText(dated!)).not.toContain("from");
  });
});

describe("whenText and chipClass", () => {
  it.each([
    [0, "Today", "chip today"],
    [1, "Tomorrow", "chip soon"],
    [6, "in 6 days", "chip soon"],
    [7, "7 days", "chip soon"],
    [59, "59 days", "chip"],
    [60, "2 months", "chip"],
  ])("%d days is %s with class %s", (days, text, cls) => {
    expect(whenText(days)).toBe(text);
    expect(chipClass(days)).toBe(cls);
  });
});
