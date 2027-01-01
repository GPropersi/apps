import { describe, expect, it } from "vitest";
import { maxEmojiBytes } from "./caps";
import { CURATED_EMOJI, emojiBytes, graphemeCount } from "./emoji";

describe("CURATED_EMOJI", () => {
  it("holds exactly 30 entries in the agreed order, with distinct names and emoji", () => {
    expect(CURATED_EMOJI.length).toBe(30);
    expect(CURATED_EMOJI.map((c) => c.name).join(",")).toBe(
      "Weightlifting,Running,Walking,Yoga,Cycling,Swimming,Water,Salad,Apple,Medicine,Tooth,Sleep,Book,Writing,Guitar,Art,Computer,Speaking,Broom,Laundry,Cooking,Plant,Dog,Cat,Moon,Heart,Phone call,Money,Outdoors,Star",
    );
    expect(new Set(CURATED_EMOJI.map((c) => c.emoji)).size).toBe(30);
    expect(new Set(CURATED_EMOJI.map((c) => c.name)).size).toBe(30);
  });

  it("uses the variation-selector forms", () => {
    expect(CURATED_EMOJI[0]?.emoji).toBe("\u{1F3CB}\u{FE0F}");
    expect(CURATED_EMOJI[13]?.emoji).toBe("\u{270D}\u{FE0F}");
    expect(CURATED_EMOJI[17]?.emoji).toBe("\u{1F5E3}\u{FE0F}");
    expect(CURATED_EMOJI[25]?.emoji).toBe("\u{2764}\u{FE0F}");
  });

  it.each(CURATED_EMOJI.map((c) => [c.name, c.emoji] as const))("%s is one grapheme within the byte cap", (_name, emoji) => {
    expect(graphemeCount(emoji)).toBe(1);
    expect(emojiBytes(emoji) <= maxEmojiBytes).toBe(true);
  });
});

describe("graphemeCount and emojiBytes", () => {
  it("counts a family, a flag and a skin-tone sequence as one grapheme", () => {
    expect(graphemeCount("\u{1F468}\u200D\u{1F469}\u200D\u{1F467}")).toBe(1);
    expect(graphemeCount("\u{1F1FA}\u{1F1F8}")).toBe(1);
    expect(graphemeCount("\u{1F44D}\u{1F3FD}")).toBe(1);
  });

  it("counts two letters or two emoji as two", () => {
    expect(graphemeCount("ab")).toBe(2);
    expect(graphemeCount("\u{1F600}\u{1F600}")).toBe(2);
  });

  it("measures UTF-8 bytes", () => {
    expect(emojiBytes("a")).toBe(1);
    expect(emojiBytes("\u{1F600}")).toBe(4);
    expect(emojiBytes("")).toBe(0);
  });
});
