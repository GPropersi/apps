import { describe, expect, it } from "vitest";
import type { Item } from "./api";
import { draftFromItem, EMPTY_DRAFT, MSG_DAYS, MSG_EMOJI, MSG_EMOJI_LONG, MSG_EMOJI_MANY, MSG_GENERIC, MSG_GOAL, MSG_NAME, MSG_NAME_LONG, MSG_TOTAL, toInput, validateDraft, validateField } from "./itemRules";
import type { FormDraft } from "./itemRules";

const GOOD: FormDraft = { ...EMPTY_DRAFT, name: "Gym", emoji: "\u{1F3CB}\u{FE0F}" };
const d = (patch: Partial<FormDraft>): FormDraft => ({ ...GOOD, ...patch });

describe("validateDraft: name", () => {
  it("accepts a plain draft", () => {
    expect(validateDraft(GOOD) === null).toBe(true);
  });

  it.each([["empty", ""], ["spaces", "   "], ["only U+200B", "\u200B\u200B"], ["a tab inside", "a\tb"], ["a newline", "a\nb"]])("refuses %s with the name message", (_l, name) => {
    const f = validateDraft(d({ name }));
    expect(f?.field).toBe("name");
    expect(f?.message).toBe(MSG_NAME);
  });

  it("counts code points: 60 pass, 61 fail", () => {
    expect(validateDraft(d({ name: "a".repeat(60) })) === null).toBe(true);
    expect(validateDraft(d({ name: "\u{1F600}".repeat(60) })) === null).toBe(true);
    const f = validateDraft(d({ name: "a".repeat(61) }));
    expect(f?.field).toBe("name");
    expect(f?.message).toBe(MSG_NAME_LONG);
    expect(MSG_NAME_LONG).toBe("Use 60 characters or fewer.");
  });

  it("trims before counting", () => {
    expect(validateDraft(d({ name: `  ${"a".repeat(60)}  ` })) === null).toBe(true);
  });
});

describe("validateDraft: emoji", () => {
  it.each([["empty", ""], ["spaces", "  "], ["only U+200B", "\u200B"], ["a tab", "\t"]])("refuses %s with the pick message", (_l, emoji) => {
    const f = validateDraft(d({ emoji }));
    expect(f?.field).toBe("emoji");
    expect(f?.message).toBe(MSG_EMOJI);
  });

  it("refuses two letters and two emoji with the one-emoji message", () => {
    expect(validateDraft(d({ emoji: "ab" }))?.message).toBe(MSG_EMOJI_MANY);
    expect(validateDraft(d({ emoji: "\u{1F600}\u{1F600}" }))?.message).toBe(MSG_EMOJI_MANY);
  });

  it("accepts one grapheme made of several code points", () => {
    expect(validateDraft(d({ emoji: "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}" })) === null).toBe(true);
  });

  it("refuses one grapheme over 32 bytes", () => {
    const f = validateDraft(d({ emoji: `a${"\u0301".repeat(20)}` }));
    expect(f?.field).toBe("emoji");
    expect(f?.message).toBe(MSG_EMOJI_LONG);
  });
});

describe("validateDraft: the tuple", () => {
  it("none needs nothing and sends nulls", () => {
    expect(validateDraft(d({ target_value: "9", daily_goal: "9" })) === null).toBe(true);
    const i = toInput(d({ target_value: "9", daily_goal: "9" }));
    expect(i.target_value === null && i.daily_goal === null).toBe(true);
  });

  it("total needs counts and 1..10000", () => {
    expect(validateDraft(d({ mode: "once", target_kind: "total", target_value: "5" }))?.field).toBe("target_kind");
    expect(validateDraft(d({ mode: "counts", target_kind: "total", target_value: "" }))?.message).toBe(MSG_TOTAL);
    expect(validateDraft(d({ mode: "counts", target_kind: "total", target_value: "0" }))?.message).toBe(MSG_TOTAL);
    expect(validateDraft(d({ mode: "counts", target_kind: "total", target_value: "10001" }))?.message).toBe(MSG_TOTAL);
    expect(validateDraft(d({ mode: "counts", target_kind: "total", target_value: "1.5" }))?.message).toBe(MSG_TOTAL);
    expect(validateDraft(d({ mode: "counts", target_kind: "total", target_value: "10000" })) === null).toBe(true);
    const i = toInput(d({ mode: "counts", target_kind: "total", target_value: " 50 ", daily_goal: "3" }));
    expect(i.target_value).toBe(50);
    expect(i.daily_goal === null).toBe(true);
  });

  it("days needs 1..7, and a daily goal 1..999 only for counts", () => {
    expect(validateDraft(d({ target_kind: "days", target_value: "8" }))?.message).toBe(MSG_DAYS);
    expect(validateDraft(d({ target_kind: "days", target_value: "7" })) === null).toBe(true);
    const once = toInput(d({ target_kind: "days", target_value: "4", daily_goal: "5" }));
    expect(once.target_value).toBe(4);
    expect(once.daily_goal === null).toBe(true);
    expect(validateDraft(d({ mode: "counts", target_kind: "days", target_value: "3", daily_goal: "0" }))?.field).toBe("daily_goal");
    expect(validateDraft(d({ mode: "counts", target_kind: "days", target_value: "3", daily_goal: "1000" }))?.message).toBe(MSG_GOAL);
    expect(validateDraft(d({ mode: "counts", target_kind: "days", target_value: "3", daily_goal: "999" })) === null).toBe(true);
    expect(toInput(d({ mode: "counts", target_kind: "days", target_value: "3", daily_goal: "20" })).daily_goal).toBe(20);
  });

  it("fails closed on an unknown mode, kind or colour", () => {
    expect(validateDraft(d({ mode: "sometimes" }))?.field).toBe("mode");
    expect(validateDraft(d({ target_kind: "weekly" }))?.field).toBe("target_kind");
    expect(validateDraft(d({ color: "6" }))?.message).toBe(MSG_GENERIC);
    expect(validateDraft(d({ color: "-1" }))?.field).toBe("color");
    expect(validateDraft(d({ color: "" }))?.field).toBe("color");
  });
});

describe("order and validateField", () => {
  it("reports the first failure in the server's order", () => {
    const bad = d({ name: "", emoji: "", mode: "counts", target_kind: "total", target_value: "" });
    expect(validateDraft(bad)?.field).toBe("name");
    expect(validateDraft({ ...bad, name: "x" })?.field).toBe("emoji");
    expect(validateDraft({ ...bad, name: "x", emoji: "\u{2B50}" })?.field).toBe("target_value");
  });

  it("validateField reports only that field's own failure", () => {
    const bad = d({ name: "", emoji: "" });
    expect(validateField(bad, "name")).toBe(MSG_NAME);
    expect(validateField(bad, "emoji")).toBe(MSG_EMOJI);
    expect(validateField(bad, "color") === null).toBe(true);
    expect(validateField(d({ target_kind: "days", target_value: "" }), "daily_goal") === null).toBe(true);
  });
});

describe("toInput and draftFromItem", () => {
  it("trims the name and emoji and parses the colour", () => {
    const i = toInput(d({ name: "  Gym  ", emoji: " \u{2B50} ", color: "3" }));
    expect(i.name).toBe("Gym");
    expect(i.emoji).toBe("\u{2B50}");
    expect(i.color).toBe(3);
  });

  it("round-trips a stored item", () => {
    const item: Item = { id: 1, name: "Run", emoji: "\u{1F3C3}", color: 4, mode: "counts", target_kind: "days", target_value: 3, daily_goal: 2, sharing_mode: "private", archived: false, has_logs: false };
    const i = toInput(draftFromItem(item));
    expect(JSON.stringify(i)).toBe(JSON.stringify({ name: "Run", emoji: "\u{1F3C3}", color: 4, mode: "counts", target_kind: "days", target_value: 3, daily_goal: 2 }));
    expect(draftFromItem(null).mode).toBe("once");
  });
});
