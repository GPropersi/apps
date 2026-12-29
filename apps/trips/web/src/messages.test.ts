import { describe, expect, it } from "vitest";

import type { Failure } from "./api";
import { failureText, MSG_GENERIC, MSG_TRIP_REFRESHED, strandText, typeInUseText } from "./messages";

// Every notify code the server can answer; each must have its own message, not the generic fallback.
const SPECIFIC_KINDS: Array<Failure["kind"]> = [
  "unavailable",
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
  "invalid_text",
  "invalid_name",
  "invalid_date",
  "invalid_dates",
  "invalid_zone",
  "invalid_setting",
  "too_many_trips",
  "version_conflict",
  "dates_strand_items",
  "trip_not_found",
  "item_gone",
  "type_in_use",
  "invalid_type",
  "invalid_title",
  "invalid_time",
  "invalid_slot",
  "invalid_range",
  "invalid_link",
  "invalid_detail",
  "invalid_icon",
  "invalid_tint",
  "outside_trip_dates",
  "too_many_items",
  "too_many_types",
  "duplicate_type",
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

  it("strandText counts the plans", () => {
    const tail = "Move or delete them first, or keep the old dates.";
    expect(strandText(1)).toBe(`1 plan falls outside the new dates. ${tail}`);
    expect(strandText(3)).toBe(`3 plans fall outside the new dates. ${tail}`);
    expect(failureText("dates_strand_items").endsWith(tail)).toBe(true);
  });

  it("typeInUseText counts the plans", () => {
    expect(typeInUseText(1)).toBe("1 plan uses this type. Change its type or delete it first.");
    expect(typeInUseText(4)).toBe("4 plans use this type. Change its type or delete it first.");
  });

  it("uses record-neutral conflict and gone wording", () => {
    expect(failureText("version_conflict")).toBe("This was changed by someone else.");
    expect(failureText("item_gone")).toBe("This was already deleted.");
  });

  it("has a distinct trip-refreshed notice", () => {
    expect(MSG_TRIP_REFRESHED.length > 0).toBe(true);
    expect(MSG_TRIP_REFRESHED).not.toBe(MSG_GENERIC);
  });

  it("maps generic and an unknown kind to the generic message", () => {
    expect(failureText("generic")).toBe(MSG_GENERIC);
    expect(failureText("not_a_kind" as Failure["kind"])).toBe(MSG_GENERIC);
  });
});
