import { describe, expect, it } from "vitest";

import type { Failure } from "./api";
import { announce, failureText, MSG_GENERIC } from "./messages";

// Every code the shell can show; each must have its own message, not the generic fallback.
const SPECIFIC_KINDS: Array<Failure["kind"]> = ["unavailable", "session_expired", "unauthenticated", "rate_limited"];

describe("announce", () => {
  it("clears the live region, then sets the message, so a repeat is re-announced", () => {
    const seen: string[] = [];
    announce((v) => seen.push(v as string), "Saved");
    expect(seen.join("|")).toBe("|Saved");
  });
});

describe("failureText", () => {
  it.each(SPECIFIC_KINDS)("%s has its own non-generic message", (kind) => {
    const text = failureText(kind);
    expect(text.length > 0).toBe(true);
    expect(text === MSG_GENERIC).toBe(false);
  });

  it("gives every specific kind a distinct message", () => {
    const texts = new Set(SPECIFIC_KINDS.map((k) => failureText(k)));
    expect(texts.size).toBe(SPECIFIC_KINDS.length);
  });

  it("maps generic and an unknown kind to the generic message", () => {
    expect(failureText("generic")).toBe(MSG_GENERIC);
    expect(failureText("not_a_kind" as Failure["kind"])).toBe(MSG_GENERIC);
  });
});
