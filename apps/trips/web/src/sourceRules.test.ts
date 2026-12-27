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

  it("names no external URL", () => {
    const hits = all.filter(([, text]) => /https?:\/\//.test(text)).map(([name]) => name);
    expect(hits).toEqual([]);
  });
});
