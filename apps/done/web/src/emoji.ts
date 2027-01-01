// The emoji the item form offers, and the two measures the form needs: graphemes (the person's "one emoji")
// and UTF-8 bytes (the server's cap, maxEmojiBytes). Code points are written as escapes so a variation selector
// cannot be lost by an editor.

export const CURATED_EMOJI: ReadonlyArray<{ emoji: string; name: string }> = [
  { emoji: "\u{1F3CB}\u{FE0F}", name: "Weightlifting" },
  { emoji: "\u{1F3C3}", name: "Running" },
  { emoji: "\u{1F6B6}", name: "Walking" },
  { emoji: "\u{1F9D8}", name: "Yoga" },
  { emoji: "\u{1F6B4}", name: "Cycling" },
  { emoji: "\u{1F3CA}", name: "Swimming" },
  { emoji: "\u{1F4A7}", name: "Water" },
  { emoji: "\u{1F957}", name: "Salad" },
  { emoji: "\u{1F34E}", name: "Apple" },
  { emoji: "\u{1F48A}", name: "Medicine" },
  { emoji: "\u{1F9B7}", name: "Tooth" },
  { emoji: "\u{1F634}", name: "Sleep" },
  { emoji: "\u{1F4D6}", name: "Book" },
  { emoji: "\u{270D}\u{FE0F}", name: "Writing" },
  { emoji: "\u{1F3B8}", name: "Guitar" },
  { emoji: "\u{1F3A8}", name: "Art" },
  { emoji: "\u{1F4BB}", name: "Computer" },
  { emoji: "\u{1F5E3}\u{FE0F}", name: "Speaking" },
  { emoji: "\u{1F9F9}", name: "Broom" },
  { emoji: "\u{1F9FA}", name: "Laundry" },
  { emoji: "\u{1F373}", name: "Cooking" },
  { emoji: "\u{1FAB4}", name: "Plant" },
  { emoji: "\u{1F415}", name: "Dog" },
  { emoji: "\u{1F408}", name: "Cat" },
  { emoji: "\u{1F319}", name: "Moon" },
  { emoji: "\u{2764}\u{FE0F}", name: "Heart" },
  { emoji: "\u{1F4DE}", name: "Phone call" },
  { emoji: "\u{1F4B0}", name: "Money" },
  { emoji: "\u{1F333}", name: "Outdoors" },
  { emoji: "\u{2B50}", name: "Star" },
];

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const encoder = new TextEncoder();

/** Extended grapheme clusters: a family, a flag or a skin-tone sequence is one. */
export function graphemeCount(s: string): number {
  return Array.from(segmenter.segment(s)).length;
}

/** UTF-8 bytes: the unit of maxEmojiBytes. */
export function emojiBytes(s: string): number {
  return encoder.encode(s).length;
}
