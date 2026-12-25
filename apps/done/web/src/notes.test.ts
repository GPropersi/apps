import { describe, expect, it } from "vitest";
import { maxItemNameChars, nameChars } from "./caps";
import { validNote } from "./notes";
import { loadVectors } from "./test-vectors";

const vectors = loadVectors();
const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("noteBytes vectors", () => {
  it("has rows", () => {
    expect(vectors.noteBytes.length > 0).toBe(true);
  });
  it.each(vectors.noteBytes)("$name", (v) => {
    expect(bytes(v.text)).toBe(v.bytes);
    expect(validNote(v.text)).toBe(v.valid);
  });
});

describe("validNote outside the fixture", () => {
  it("rejects lone surrogates", () => {
    expect(validNote("\ud800")).toBe(false);
    expect(validNote("a\udc00b")).toBe(false);
    expect(validNote("\ud83d")).toBe(false);
  });
  it("accepts a paired surrogate", () => {
    expect(validNote("😀")).toBe(true);
  });
});

describe("nameChars", () => {
  it("counts code points, not UTF-16 units", () => {
    const n60 = "\u{1F600}".repeat(60);
    expect(n60.length).toBe(120);
    expect(nameChars(n60)).toBe(60);
    expect(nameChars(n60) <= maxItemNameChars).toBe(true);
    expect(nameChars(n60 + "\u{1F600}")).toBe(61);
    expect(nameChars(n60 + "\u{1F600}") > maxItemNameChars).toBe(true);
  });
});
