import type { Failure } from "./api";

export const MSG_UNAVAILABLE = "Can't reach the app right now. Try again in a minute.";
export const MSG_GENERIC = "Something went wrong on our side. Try again in a minute.";

// The most custom kinds a person may have; Settings, the Add form's "+ New kind" and the server's too_many_kinds
// message share the limit and its text.
export const MAX_KINDS = 50;
export const KIND_LIMIT_TEXT = `You have ${MAX_KINDS} kinds, the most allowed. Delete one to add another.`;

// One user-facing message per server code (later steps reuse this table). Codes a screen handles inline (a field
// error next to its input) still have copy here for the places that show them as a general message.
const BY_KIND: Record<Failure["kind"], string> = {
  unavailable: MSG_UNAVAILABLE,
  session_expired: "Your sign-in has expired. Reload the page to sign in again.",
  unauthenticated: "We couldn't confirm your sign-in. Reload the page to try again.",
  generic: MSG_GENERIC,
  invalid_name: "Enter a title of up to 100 characters.",
  invalid_date: "That date doesn't exist. Check the month and day.",
  invalid_year: "Enter a year from 1900 to 2200, or leave it empty. A one-off date needs its year.",
  invalid_offsets: "Pick at least one reminder time.",
  invalid_setting: "That setting isn't valid.",
  invalid_email: "Enter a valid email address.",
  invalid_text: "Write something first.",
  invalid_shared: "That sharing choice isn't valid. Reload and try again.",
  invalid_url: "That address doesn't look right. Check it and try again.",
  invalid_label: "Enter a label of up to 50 characters.",
  url_not_public: "That address isn't reachable from the internet.",
  empty: "Nothing to save.",
  not_owner: "Only the person who added this date can change it.",
  not_found: "That date isn't available any more.",
  too_many_birthdays: "You have reached the limit of 500 dates. Remove one to add another.",
  too_many_gifts: "You have reached the limit of 50 gift ideas on this date.",
  too_many_destinations: "You have reached the limit of 10 reminder destinations.",
  ntfy_not_set_up: "Phone notifications aren't set up yet.",
  rate_limited: "Too many tries. Wait a minute and try again.",
  notify_unavailable: "Reminders are unavailable right now. Try again in a minute.",
  destination_stale: "That destination didn't accept the test, so it's marked stale. Check the address, then tap Check again.",
  duplicate_kind: "You already have a kind with that name.",
  too_many_kinds: KIND_LIMIT_TEXT,
  kind_not_found: "That kind isn't available any more.",
  builtin_kind_immutable: "Built-in kinds can't be changed.",
  invalid_kind_target: "Pick one of your kinds for this date.",
  too_many_ids: "Too many dates were selected at once.",
  invalid_rule: "That routing choice wasn't accepted. Reload and try again.",
  destination_not_found: "One of those places was removed. The list has been refreshed.",
  invalid_zone: "That time zone isn't recognised. Pick one from the list.",
  invalid_hour: "Pick an hour from the list.",
  invalid_subscription: "This browser sent incomplete notification details. Turn on notifications again.",
  invalid_endpoint: "This browser's push service is not supported.",
  not_webpush: "That destination is not a browser device.",
  webpush_disabled: "Web push is not turned on for this service yet.",
  webpush_limit: "You have reached the limit of browser devices. Remove one to add another.",
  webpush_unavailable: "Could not reach the notification service. Try again.",
  destination_changed: "That device was just replaced. Reload the page to see the current list.",
  batch_not_found: "That send is no longer available.",
  gone: "This action is no longer available. Refresh the app.",
  date_passed: "This date has passed, so there is no reminder to test.",
  invalid_destination: MSG_GENERIC,
  self_send: "You can't send dates to yourself.",
  not_owned: "Some of these dates aren't yours to send any more. Close this and check your selection.",
  unknown_recipient: "They need to open Dates once first.",
  too_many_pending_pair:
    "They already have too many sends waiting from you. Wait for an answer, or cancel one in Sent, waiting.",
  too_many_pending: "You have too many sends waiting. Wait for answers, or cancel some in Sent, waiting.",
};

// Where a failure is shown, for codes whose wording depends on it.
export type FailureContext = "gift" | "note" | "kind-name" | "delete-kind" | "device-name";

// A device name the web check or the server rejected.
export const DEVICE_NAME_ERROR = "Use up to 32 characters. Some emoji can't be used.";

const BY_CONTEXT: Partial<Record<Failure["kind"], Partial<Record<FailureContext, string>>>> = {
  invalid_text: {
    gift: "Write a gift idea of up to 200 characters.",
    note: "Write a note of up to 1,000 characters.",
  },
  invalid_kind_target: { "delete-kind": "Pick another kind to move its dates to." },
  invalid_name: { "kind-name": "Enter a kind name of up to 50 characters." },
  invalid_label: { "device-name": DEVICE_NAME_ERROR },
};

export function failureText(kind: Failure["kind"], context?: FailureContext): string {
  return (context === undefined ? undefined : BY_CONTEXT[kind]?.[context]) ?? BY_KIND[kind];
}

// A failure's text, with the wait from a rate limit's Retry-After when it has one.
export function retryText(f: Failure): string {
  const n = "retryAfter" in f ? f.retryAfter : undefined;
  if (f.kind !== "rate_limited" || n === undefined || !Number.isInteger(n) || n < 1) {
    return failureText(f.kind);
  }
  if (n >= 60) {
    const m = Math.ceil(n / 60);
    return `Too many sends. Try again in about ${m} ${m === 1 ? "minute" : "minutes"}.`;
  }
  return `Too many sends. Try again in ${n} ${n === 1 ? "second" : "seconds"}.`;
}

// Shown when a reminder destination no longer exists (a destination-specific string, not a server code).
export function goneText(label: string): string {
  return `${label} no longer exists, so it was removed. Add it again below.`;
}

// Shown when a push device was removed while it was being renamed.
export function goneDeviceText(name: string): string {
  return `${name} no longer exists, so it was removed.`;
}

export const RELOAD_WITH_DRAFT = "Reload to sign in again. Your date details are still here.";
export const RELOAD_PLAIN = "Reload to sign in again.";
