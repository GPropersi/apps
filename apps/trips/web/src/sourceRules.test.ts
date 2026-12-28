import { describe, expect, it } from "vitest";
import indexHtml from "../index.html?raw";

// Every source file except tests (the test files name the forbidden strings in their own patterns).
const sources = import.meta.glob(["./**/*.ts", "./**/*.tsx", "!./**/*.test.ts", "!./**/*.test.tsx"], {
  eager: true,
  query: "?raw",
  import: "default",
}) as Record<string, string>;

const all: [string, string][] = [...Object.entries(sources), ["index.html", indexHtml]];

describe("source rules (CSP default-src 'self')", () => {
  it("scans real source files", () => {
    expect(all.length > 5).toBe(true);
  });

  it("has no inline style attribute", () => {
    const hits = all.filter(([, text]) => /\sstyle\s*=/.test(text)).map(([name]) => name);
    expect(hits).toEqual([]);
  });

  it("never sets a style from script", () => {
    const hits = all.filter(([, text]) => /\.style\./.test(text) || /setAttribute\(\s*["'`]style["'`]/.test(text)).map(([name]) => name);
    expect(hits).toEqual([]);
  });

  // The one allowed URL is the maps search builder, in exactly one file.
  it("names no external URL except the single maps builder literal", () => {
    const found: string[] = [];
    for (const [name, text] of all) {
      for (const m of text.matchAll(/https?:\/\/[^\s"'`)]*/g)) {
        found.push(`${name} ${m[0]}`);
      }
    }
    expect(found).toEqual(["./maps.ts https://www.google.com/maps/search/?api=1&query="]);
  });
});
