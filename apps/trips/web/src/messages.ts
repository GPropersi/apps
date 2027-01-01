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

// A status line with a tone: `ok` for a success, `err` for a failure, "" when empty.
export type Status = { text: string; tone: "ok" | "err" | ""; refusal?: boolean };
export const NO_STATUS: Status = { text: "", tone: "" };

// Like announce, for a toned status.
export function announceStatus(set: Dispatch<SetStateAction<Status>>, status: Status): void {
  flushSync(() => set(NO_STATUS));
  set(status);
}

// The settings zone field's own refusal text (the dialogs keep invalid_zone's "Choose a time zone from the list.").
export const MSG_SETTINGS_ZONE_FIELD = "That time zone isn't recognised. Pick one from the list.";

export const MSG_TRIP_GONE = "This trip isn't available. It may have been deleted, or it isn't shared with you.";

// "2 plans", "1 idea", "1 plan and 2 ideas" (a zero count is left out).
function countsText(plans: number, ideas: number): string {
  const parts: string[] = [];
  if (plans > 0) {
    parts.push(plans === 1 ? "1 plan" : `${plans} plans`);
  }
  if (ideas > 0) {
    parts.push(ideas === 1 ? "1 idea" : `${ideas} ideas`);
  }
  return parts.join(" and ");
}

// The strand refusal's headline once the named plans and ideas are known.
export function strandText(plans: number, ideas = 0): string {
  const tail = "Move or delete them first, or keep the old dates.";
  return `${countsText(plans, ideas)} ${plans + ideas === 1 ? "falls" : "fall"} outside the new dates. ${tail}`;
}

// The type-in-use refusal's headline once the named plans and ideas are known.
export function typeInUseText(plans: number, ideas = 0): string {
  const head = `${countsText(plans, ideas)} ${plans + ideas === 1 ? "uses" : "use"} this type.`;
  return `${head} Change its type or delete it first.`;
}

// Neutral: a role_denied answer whose refetched role still allows the action.
export const MSG_ROLE_UNCHANGED = "You can't do that on this trip.";
const MSG_INVALID_EMAIL = "Enter a full email address, like name@example.com.";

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
  invalid_display_name: "Enter a name of up to 40 characters, with no line breaks or control characters.",
  invalid_hour: "Choose an hour from the list.",
  too_many_trips: "You've reached the limit of 200 trips. Delete an old one to make room.",
  version_conflict: "This was changed by someone else.",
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
  too_many_ideas: "This trip has reached its limit of ideas. Delete one to make room.",
  invalid_attachment: "Pick one place for this idea.",
  anchor_gone: "That plan was removed; pick another place for this idea.",
  undo_unavailable: "That plan was changed since, so it stays in the plan.",
  undo_in_choice: "That plan is part of a choice now, so it stays in the plan.",
  options_not_together: "Those plans aren't at the same time of day any more.",
  too_few_options: "Pick at least two.",
  too_many_options: "A choice can have up to six options.",
  not_markable: "That plan isn't part of a choice any more.",
  invalid_options: MSG_GENERIC,
  invalid_mark: MSG_GENERIC,
  option_gone: "One of those plans was removed.",
  option_type: "Stays and travel can't be part of a choice.",
  // The choice-route text; an item edit's refusal has its own (itemInChoiceText), see failureMessage.
  item_in_choice: "One of those plans is already in another choice.",
  dates_strand_items: "Some plans on this trip fall outside the new dates. Move or delete them first, or keep the old dates.",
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
  role_denied: MSG_ROLE_UNCHANGED,
  invalid_email: MSG_INVALID_EMAIL,
  invalid_role: "Choose Viewer or Editor.",
  self_share: "You already own this trip.",
  member_not_found: "That person isn't on this trip any more.",
  already_member: "That person already has access to this trip.",
  draft_not_shareable: "A draft trip can't be shared yet.",
  too_many_members: "A trip can be shared with at most 30 people, including you.",
  owner_fixed: "The owner's access can't be changed or removed.",
  too_many_todos: "This trip has reached its limit of to-dos. Delete one to make room.",
  due_before_start: "The due date can't be before the start date.",
  invalid_assignees: "Choose people from this trip, each only once.",
  not_member: "Someone you picked is no longer on this trip.",
  // The web never sends these malformed.
  invalid_cadence: MSG_GENERIC,
  invalid_done: MSG_GENERIC,
  invalid_op_id: MSG_GENERIC,
  invalid_version: MSG_GENERIC,
};

// Access changes (a role refetch or a lost trip while a dialog was open).
export const MSG_UNSHARED = "This trip is no longer shared with you.";
export const MSG_VIEW_ONLY = "You can now only view this trip, add ideas, say you're in and tick to-dos.";
const CANT_SAVE = "so this change can't be saved. Your text is still here to copy.";
export const MSG_VIEW_ONLY_REASON = `${MSG_VIEW_ONLY.slice(0, -1)}, ${CANT_SAVE}`;
export const MSG_LOST_REASON = `${MSG_UNSHARED.slice(0, -1)}, ${CANT_SAVE} Closing goes back to your trips.`;
export const MSG_SIGN_IN_AGAIN = "Your sign-in has expired. Sign in again in another tab, then try again.";

// The slot text for a session failure that leaves the dialog usable: the sign-in-again text for an expired session, the
// failure's own text for an unconfirmed one, null for anything else.
export function sessionText(f: Failure): string | null {
  if (f.kind === "session_expired") {
    return MSG_SIGN_IN_AGAIN;
  }
  return f.kind === "unauthenticated" ? BY_KIND.unauthenticated : null;
}

// A failure that means the page's sign-in is gone (App raises its banner for these).
export function isSessionFailure(f: { kind: string }): boolean {
  return f.kind === "session_expired" || f.kind === "unauthenticated";
}

// The Share dialog: outcome texts and the add form's field errors.
export const MSG_SAVING = "Saving…";
export const MSG_DRAFT_WHY = "A draft can't be shared. Share it once it's a trip.";

export function sharedText(email: string): string {
  return `Shared with ${email}.`;
}

export function roleChangedText(email: string, role: string): string {
  return role === "editor" ? `${email} can now edit this trip.` : `${email} can now only view this trip, add ideas, say they're in and tick to-dos.`;
}

export function removedText(email: string): string {
  return `Removed ${email}.`;
}

export function memberGoneText(email: string): string {
  return `${email} is no longer on this trip.`;
}

// A failed role change: the select went back to the stored role, and the text says which one that is.
export function roleFailedText(email: string, role: string, failure: string): string {
  return `${failure} ${email} can still ${role === "editor" ? "edit this trip" : "only view this trip, add ideas, say they're in and tick to-dos"}.`;
}

export function removeFailedText(email: string, failure: string): string {
  return `${failure} ${email} is still on this trip.`;
}

// The add form's field error for a failure kind, or null when the kind has no field of its own.
export function shareFieldText(kind: Failure["kind"], email: string): string | null {
  switch (kind) {
    case "invalid_email":
      return MSG_INVALID_EMAIL;
    case "self_share":
      return "That's you. You already have this trip.";
    case "already_member":
      return `${email} already has this trip. Change their role in the list above.`;
    case "too_many_members":
      return "This trip already has the most people it can (30).";
    case "draft_not_shareable":
      return "A draft can't be shared.";
    default:
      return null;
  }
}

export function failureText(kind: Failure["kind"]): string {
  return BY_KIND[kind] ?? MSG_GENERIC;
}

// Choice texts (Contracts, Web texts). Titles sit inside curly quotes where they name one plan.
export const MSG_CHOICE_GONE = "That choice was ungrouped.";
export const MSG_CHOICE_MADE = "Choice made.";
export const MSG_CHOICE_SAVED = "Choice saved.";
export const MSG_UNGROUPED = "Ungrouped.";
export const MSG_KEPT_NEWER_CHOICE = "Kept the newer version of the choice.";
export const MSG_CHOICE_NOT_REFRESHED = "This choice was changed somewhere else. Reload the page, then try again.";
export function clearedMarksText(n: number): string {
  return n === 1 ? "Its 1 “I'm in” mark was cleared." : `Its ${n} “I'm in” marks were cleared.`;
}
export function inChoiceHintText(titles: string[]): string {
  const ungroup = "To move it to another day or part of the day, ungroup the choice first.";
  return titles.length === 0 ? `In a choice. ${ungroup}` : `In a choice with ${titles.join(", ")}. ${ungroup}`;
}
export function deleteDissolvesText(otherTitle: string, marks: number): string {
  let cleared = `its ${marks} “I'm in” marks are cleared`;
  if (marks === 0) {
    cleared = "its “I'm in” marks are cleared";
  } else if (marks === 1) {
    cleared = "its 1 “I'm in” mark is cleared";
  }
  return `This also ungroups “${otherTitle}”, and ${cleared}.`;
}
export function undoInChoiceText(title: string): string {
  return `“${title}” is part of a choice now, so it stays in the plan.`;
}

// An item edit refused because the plan is in a choice: the other options' titles when known.
export function itemInChoiceText(titles: string[]): string {
  return titles.length === 0
    ? "This plan is in a choice. Ungroup the choice first to change that."
    : `This plan is in a choice with ${titles.join(", ")}. Ungroup the choice first to change that.`;
}

// The text for a failure, using the item-edit wording for an item_in_choice that names its choice.
export function failureMessage(f: Failure): string {
  // A choice-route refusal lists ids; an item edit's names the choice, or (malformed body) lists nothing.
  if (f.kind === "item_in_choice" && (f.choice !== null || f.ids.length === 0)) {
    return itemInChoiceText(f.choice?.titles ?? []);
  }
  return failureText(f.kind);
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

// Idea dialog texts. A converted idea leaves the Ideas the same way a deleted one does, so the texts say both.
export const ideaGoneText = (title: string) => `${title} was already removed or added to the plan.`;
export const MSG_IDEA_GONE_CUE = "This idea was removed or added to the plan. Saving adds it again as a new idea.";
export const MSG_IDEA_TYPE_DELETED = "This idea's type was deleted. Pick another type.";
export const MSG_IDEA_DATES_CHANGED = "The trip's dates changed while this was open. Check where the idea is attached, then save again.";
export const MSG_IDEA_NOT_REFRESHED = "This idea was changed somewhere else. Reload the page, then try again.";
export const IDEA_DELETED_HEADING = "Removed or added to the plan";
export const IDEA_DELETED_INSTRUCTION =
  "Your changes are kept. Choose Keep mine to add it again as a new idea, or Use theirs to leave it out.";

// To-do dialog texts.
export const MSG_TODO_ANCHOR_GONE = "That plan was removed; this to-do now has no plan.";
export const MSG_TODO_START_REQUIRED = "Enter a start date.";
export const MSG_TODO_NOT_REFRESHED = "This to-do was changed somewhere else. Reload the page, then try again.";
export const MSG_TODO_GONE_CUE = "This to-do was deleted. Saving adds it again as a new to-do.";
export const TODO_DELETED_HEADING = "Deleted by someone else";
export const TODO_DELETED_INSTRUCTION =
  "Your changes are kept. Choose Keep mine to add it again as a new to-do, or Use theirs to leave it deleted.";
export const noLongerMemberText = (names: string[]) =>
  names.length === 0
    ? "Someone is no longer on this trip."
    : `${names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`} ${names.length === 1 ? "is" : "are"} no longer on this trip.`;

// Add to plan and Undo (the page message region). Titles sit inside curly quotes.
export const addedToPlanText = (title: string, day: number) => `Added “${title}” to Day ${day}.`;
export const addedToPlanNoDayText = (title: string) => `Added “${title}” to the plan.`;
export const restoredText = (title: string) => `Restored “${title}”.`;
export const MSG_IDEA_CHANGED = "That idea changed or was removed; try again.";
export const MSG_PLAN_ALREADY_REMOVED = "That plan was already removed.";
export const undoUnavailableText = (title: string) => `“${title}” was changed since, so it stays in the plan.`;
// A failed Undo that can be tried again: the failure text (empty when the failure is a sign-in one) and what is still true.
export const stillInPlanText = (failure: string, title: string) =>
  failure === "" ? `“${title}” is still in the plan.` : `${failure} “${title}” is still in the plan.`;
export const MSG_ADDING = "Adding…";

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
