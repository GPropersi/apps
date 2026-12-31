import { describe, expect, it } from "vitest";
import { MSG_GENERIC, failureText, goneText, retryText } from "./messages";

describe("retryText", () => {
  it.each([
    [undefined, "Too many tries. Wait a minute and try again."],
    [1, "Too many sends. Try again in 1 second."],
    [42, "Too many sends. Try again in 42 seconds."],
    [59, "Too many sends. Try again in 59 seconds."],
    [60, "Too many sends. Try again in about 1 minute."],
    [61, "Too many sends. Try again in about 2 minutes."],
    [0, "Too many tries. Wait a minute and try again."],
  ] as const)("rate_limited with retryAfter %s", (retryAfter, text) => {
    expect(retryText({ kind: "rate_limited", retryAfter })).toBe(text);
  });

  it("ignores retryAfter for other failures", () => {
    expect(retryText({ kind: "not_found", retryAfter: 30 })).toBe(failureText("not_found"));
    expect(retryText({ kind: "generic" })).toBe(MSG_GENERIC);
  });
});

describe("goneText", () => {
  it("names the label, says to add it again, and avoids internal terms", () => {
    const t = goneText("old-server");
    expect(t).toBe("old-server no longer exists, so it was removed. Add it again below.");
    expect(t).not.toMatch(/stale|notif/i);
  });
});

describe("failureText", () => {
  it.each([
    ["too_many_shares", "This date is already shared with 20 people."],
    ["not_owner", "Only the person who added this date can change it."],
    ["invalid_url", "That address doesn't look right. Check it and try again."],
    ["url_not_public", "That address isn't reachable from the internet."],
    ["notify_unavailable", "Reminders are unavailable right now. Try again in a minute."],
    ["rate_limited", "Too many tries. Wait a minute and try again."],
    ["ntfy_not_set_up", "Phone notifications aren't set up yet."],
    [
      "destination_stale",
      "That destination didn't accept the test, so it's marked stale. Check the address, then tap Check again.",
    ],
    ["invalid_offsets", "Pick at least one reminder time."],
    ["duplicate_kind", "You already have a kind with that name."],
    ["too_many_kinds", "You have 50 kinds, the most allowed. Delete one to add another."],
    ["invalid_text", "Write something first."],
    ["invalid_shared", "That sharing choice isn't valid. Reload and try again."],
    ["invalid_name", "Enter a title of up to 100 characters."],
    ["kind_not_found", "That kind isn't available any more."],
    ["builtin_kind_immutable", "Built-in kinds can't be changed."],
    ["invalid_kind_target", "Pick one of your kinds for this date."],
    ["too_many_ids", "Too many dates were selected at once."],
    ["invalid_rule", "That routing choice wasn't accepted. Reload and try again."],
    ["destination_not_found", "One of those places was removed. The list has been refreshed."],
    ["invalid_zone", "That time zone isn't recognised. Pick one from the list."],
    ["invalid_hour", "Pick an hour from the list."],
    ["invalid_year", "Enter a year from 1900 to 2200, or leave it empty. A one-off date needs its year."],
    ["invalid_subscription", "This browser sent incomplete notification details. Turn on notifications again."],
    ["invalid_endpoint", "This browser's push service is not supported."],
    ["not_webpush", "That destination is not a browser device."],
    ["webpush_disabled", "Web push is not turned on for this service yet."],
    ["webpush_limit", "You have reached the limit of browser devices. Remove one to add another."],
    ["webpush_unavailable", "Could not reach the notification service. Try again."],
    ["destination_changed", "That device was just replaced. Reload the page to see the current list."],
    ["batch_not_found", "That send is no longer available."],
    ["gone", "This action is no longer available. Refresh the app."],
    ["date_passed", "This date has passed, so there is no reminder to test."],
    ["invalid_destination", MSG_GENERIC],
    ["self_send", "You can't send dates to yourself."],
    ["not_owned", "Some of these dates aren't yours to send any more. Close this and check your selection."],
    ["unknown_recipient", "They need to open Dates once first."],
    [
      "too_many_pending_pair",
      "They already have too many sends waiting from you. Wait for an answer, or cancel one in Sent, waiting.",
    ],
    ["too_many_pending", "You have too many sends waiting. Wait for answers, or cancel some in Sent, waiting."],
  ] as const)("has the copy for %s", (kind, text) => {
    expect(failureText(kind)).toBe(text);
  });

  it.each([
    "invalid_subscription",
    "invalid_endpoint",
    "not_webpush",
    "webpush_disabled",
    "webpush_limit",
    "webpush_unavailable",
    "destination_changed",
  ] as const)("has non-generic text for %s", (kind) => {
    expect(failureText(kind).length > 0).toBe(true);
    expect(failureText(kind) === MSG_GENERIC).toBe(false);
  });

  it.each([
    ["invalid_text", "gift", "Write a gift idea of up to 200 characters."],
    ["invalid_text", "note", "Write a note of up to 1,000 characters."],
    ["invalid_kind_target", "delete-kind", "Pick another kind to move its dates to."],
    ["invalid_name", "kind-name", "Enter a kind name of up to 50 characters."],
  ] as const)("has the %s copy for the %s context", (kind, context, text) => {
    expect(failureText(kind, context)).toBe(text);
  });

  it.each([
    ["duplicate_kind", "kind-name"],
    ["invalid_text", "kind-name"],
    ["invalid_name", "gift"],
    ["invalid_kind_target", "gift"],
    ["too_many_kinds", "delete-kind"],
  ] as const)("falls back to the default for %s in the %s context", (kind, context) => {
    expect(failureText(kind, context)).toBe(failureText(kind));
  });
});
