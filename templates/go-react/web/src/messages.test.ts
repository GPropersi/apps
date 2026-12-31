import { describe, expect, it } from "vitest";

import type { Failure } from "./api";
import { failureText, MSG_GENERIC } from "./messages";

// Every notify code the server can answer; each must have its own message, not the generic fallback.
const SPECIFIC_KINDS: Array<Failure["kind"]> = [
  "unavailable",
  "busy",
  "session_expired",
  "unauthenticated",
  "rate_limited",
  "ntfy_not_set_up",
  "notify_unavailable",
  "destination_stale",
  "not_found",
  "too_many_destinations",
  "invalid_label",
  "invalid_url",
  "url_not_public",
  "invalid_subscription",
  "not_webpush",
  "webpush_disabled",
  "webpush_limit",
  "webpush_unavailable",
  "invalid_endpoint",
  "destination_changed",
];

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
