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
  version_conflict: "This trip was changed somewhere else. The list has been refreshed; try again.",
  dates_strand_items: "Some plans on this trip fall outside the new dates. Move them first.",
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

// Not a Failure kind: a trip write failed generically and the list was refetched.
export const MSG_TRIP_REFRESHED = "This trip changed or is no longer available. The list has been refreshed.";

export const MSG_NTFY_SETUP_HINT = " Tap Show setup again to finish phone setup.";
export const MSG_PHONE_UNKNOWN = "Phone status is unavailable right now. Try again in a minute.";
export const MSG_TEST_SENT_PHONE = "Test sent to your phone. It can take a few seconds to arrive.";
export const MSG_SENDING = "Sending test…";
export const testSentTo = (label: string) => `Test sent to ${label}. It can take a few seconds to arrive.`;
export const added = (label: string) => `Added ${label}`;
export const removed = (label: string) => `Removed ${label}`;
export const deliverable = (label: string) => `${label} is deliverable again`;
export const stillStale = (label: string) => `${label} still can't be reached`;
