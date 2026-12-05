import { describe, expect, it } from "vitest";
import { failureText, goneText } from "./messages";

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
    ["too_many_kinds", "You have reached the limit of kinds. Remove one to add another."],
    ["kind_not_found", "That kind isn't available any more."],
    ["builtin_kind_immutable", "Built-in kinds can't be changed."],
    ["invalid_kind_target", "Pick one of your kinds for this date."],
    ["too_many_ids", "Too many dates were selected at once."],
    ["invalid_year", "Enter a year from 1900 to 2200, or leave it empty. A one-off date needs its year."],
  ] as const)("has the copy for %s", (kind, text) => {
    expect(failureText(kind)).toBe(text);
  });
});
