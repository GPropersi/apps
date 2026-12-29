import type { Dispatch, SetStateAction } from "react";
import { flushSync } from "react-dom";
import type { Failure } from "./api";

export const MSG_UNAVAILABLE = "Can't reach the app right now. Try again in a minute.";
export const MSG_GENERIC = "Something went wrong on our side. Try again in a minute.";

// Clear, then set, so a repeated identical message is announced again by a screen reader.
export function announce(set: Dispatch<SetStateAction<string>>, message: string): void {
  flushSync(() => set(""));
  set(message);
}

export const MSG_TRIP_GONE = "This trip isn't available. It may have been deleted, or it isn't shared with you.";

// The strand refusal's headline once the named plans are known. Item editing restores "Move or delete them first,
// or keep the old dates." when editing exists.
export function strandText(n: number): string {
  const tail = "Keep the old dates, or delete/move these plans once editing is available.";
  return n === 1 ? `1 plan falls outside the new dates. ${tail}` : `${n} plans fall outside the new dates. ${tail}`;
}

// The type-in-use refusal's headline once the named plans are known.
export function typeInUseText(n: number): string {
  const head = n === 1 ? "1 plan uses this type." : `${n} plans use this type.`;
  return `${head} Change its type or delete it first.`;
}

// One user-facing message per server code. The code itself is never shown.
const BY_KIND: Record<Failure["kind"], string> = {
  unavailable: MSG_UNAVAILABLE,
  generic: MSG_GENERIC,
  invalid_text: "That text isn't allowed. Check it and try again.",
  invalid_name: "Enter a name of 1 to 100 characters.",
  invalid_date: "Dates must be between the years 1900 and 2200.",
  invalid_dates: "The end date can't be before the start date, and a trip can be at most a year long.",
  invalid_zone: "Choose a time zone from the list.",
  invalid_setting: "That setting isn't available.",
  too_many_trips: "You've reached the limit of 200 trips. Delete an old one to make room.",
  version_conflict: "This trip was changed somewhere else. It has been refreshed; try again.",
  item_gone: "This was already deleted.",
  type_in_use: "Plans still use this type. Change their type or delete them first.",
  invalid_type: "Choose a type from the list.",
  invalid_title: "Enter a title of 1 to 120 characters.",
  invalid_time: "Enter a time like 14:30, or leave it blank.",
  invalid_slot: "Choose morning, afternoon or evening.",
  invalid_range: "The end can't be before the start.",
  invalid_link: "Enter a web link that starts with http or https.",
  invalid_detail: "One of the details is too long. Shorten it and try again.",
  invalid_icon: "Choose an icon from the list.",
  invalid_tint: "Choose a color from the list.",
  outside_trip_dates: "Choose dates within the trip's dates.",
  too_many_items: "This trip has reached its limit of plans. Delete one to make room.",
  too_many_types: "This trip has reached its limit of custom types. Delete one to make room.",
  duplicate_type: "This trip already has a type with that name.",
  dates_strand_items:
    "Some plans on this trip fall outside the new dates. Keep the old dates, or delete/move these plans once editing is available.",
  trip_not_found: MSG_TRIP_GONE,
  session_expired: "Your sign-in has expired. Reload the page to sign in again.",
  unauthenticated: "We couldn't confirm your sign-in. Reload the page to try again.",
  rate_limited: "Too many tries. Wait a minute and try again.",
  notify_unavailable: "Notifications are unavailable right now. Try again in a minute.",
  ntfy_not_set_up: "Phone notifications aren't set up yet.",
  destination_stale:
    "That destination didn't accept the test, so it's marked stale. Check the address, then tap Check again.",
  invalid_url: "That address doesn't look right. Check it and try again.",
  invalid_label: "Enter a label of up to 50 characters.",
  url_not_public: "That address isn't reachable from the internet.",
  too_many_destinations: "You have reached the limit of 10 notification destinations.",
  not_found: "That destination isn't available any more.",
};

// A failure that means the page's sign-in is gone (App raises its banner for these).
export function isSessionFailure(f: { kind: string }): boolean {
  return f.kind === "session_expired" || f.kind === "unauthenticated";
}

export function failureText(kind: Failure["kind"]): string {
  return BY_KIND[kind] ?? MSG_GENERIC;
}

// The page message after "Use theirs" and after "Keep it" on a trip conflict.
export const keptTheirsText = (name: string) => `Kept the newer version of ${name}.`;
export const keptText = (name: string) => `Kept ${name}.`;

// Item dialog outcomes (the page message after the dialog closes) and its in-dialog cues.
export const savedText = (title: string) => `Saved ${title}.`;
export const addedText = (title: string) => `Added ${title}.`;
export const addedAgainText = (title: string) => `Added ${title} again.`;
export const deletedText = (title: string) => `Deleted ${title}.`;
export const alreadyDeletedText = (title: string) => `${title} was already deleted.`;
export const deletedBySomeoneText = (title: string) => `${title} was deleted by someone else.`;
export const MSG_GONE_CUE = "This plan was deleted. Saving adds it again as a new plan.";
export const MSG_TYPE_DELETED = "This plan's type was deleted. Pick another type.";

// Types dialog outcomes and cues.
export const addedTypeText = (name: string) => `Added type ${name}.`;
export const savedTypeText = (name: string) => `Saved type ${name}.`;
export const deletedTypeText = (name: string) => `Deleted type ${name}.`;
export const MSG_TYPE_GONE_CUE = "This type was deleted. Saving adds it again as a new type.";
export const MSG_DUPLICATE_TYPE = "A type with this name already exists (the six built-in names count).";
export const MSG_TYPE_NOT_REFRESHED = "This type was changed somewhere else. Reload the page, then try again.";

// Not a Failure kind: a trip write failed generically and the list was refetched.
export const MSG_TRIP_REFRESHED = "This trip changed or is no longer available. The list has been refreshed.";

// Trip page only: a failed (HTTP 500) write whose refetch settled.
export const MSG_TRIP_SAVE_FAILED = "That didn't save. The trip has been refreshed; try again.";
export const MSG_TRIP_DELETE_FAILED = "That didn't delete. The trip has been refreshed; try again.";

// Trip page status line when the silent refetch after a write failed (one per write outcome).
export const MSG_TRIP_SAVED_REFRESH_FAILED =
  "Trip saved, but couldn't refresh it. What you see may be out of date. Try again, or reload the page.";
export const MSG_TRIP_CONFLICT_REFRESH_FAILED =
  "This trip was changed somewhere else, and it couldn't be refreshed. What you see may be out of date. Try again, or reload the page.";
export const MSG_TRIP_SAVE_FAILED_REFRESH_FAILED =
  "That didn't save, and the trip couldn't be refreshed. What you see may be out of date. Try again, or reload the page.";
export const MSG_TRIP_DELETE_FAILED_REFRESH_FAILED =
  "That didn't delete, and the trip couldn't be refreshed. What you see may be out of date. Try again, or reload the page.";

// Trip page status line when the refetch after an item write failed; names the item. It replaces the success text.
export const itemRefreshFailedText = (title: string) =>
  `${title} was changed, but the timeline couldn't be refreshed. What you see may be out of date. Try again, or reload the page.`;

// The same for an outcome that wrote nothing (Use theirs, Keep it, already deleted): someone else changed the plan.
export const itemChangedElsewhereRefreshFailedText = (title: string) =>
  `${title} was changed somewhere else, and the timeline couldn't be refreshed. What you see may be out of date. Try again, or reload the page.`;
export const MSG_ITEM_NOT_REFRESHED = "This plan was changed somewhere else. Reload the page, then try again.";

// Announced when the refetch ends in a session failure (never claim a refresh).
export const MSG_TRIP_CONFLICT_NOT_REFRESHED = "This trip was changed somewhere else. Reload the page, then try again.";
export const MSG_TRIP_SAVE_FAILED_NOT_REFRESHED = "That didn't save. Reload the page, then try again.";
export const MSG_TRIP_DELETE_FAILED_NOT_REFRESHED = "That didn't delete. Reload the page, then try again.";

export const MSG_NTFY_SETUP_HINT = " Tap Show setup again to finish phone setup.";
export const MSG_PHONE_UNKNOWN = "Phone status is unavailable right now. Try again in a minute.";
export const MSG_TEST_SENT_PHONE = "Test sent to your phone. It can take a few seconds to arrive.";
export const MSG_SENDING = "Sending test…";
export const testSentTo = (label: string) => `Test sent to ${label}. It can take a few seconds to arrive.`;
export const added = (label: string) => `Added ${label}`;
export const removed = (label: string) => `Removed ${label}`;
export const deliverable = (label: string) => `${label} is deliverable again`;
export const stillStale = (label: string) => `${label} still can't be reached`;
