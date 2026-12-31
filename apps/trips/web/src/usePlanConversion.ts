import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { addToPlan, undoAddToPlan } from "./api";
import type { AddToPlanInput, Failure, Idea, Item, TripView } from "./api";
import { useApi } from "./apiContext";
import { dayCount } from "./dates";
import { isLost } from "./focusLost";
import { ideaHeadingKey } from "./ideaForm";
import {
  addedToPlanNoDayText,
  addedToPlanText,
  clearedMarksText,
  failureText,
  isSessionFailure,
  itemChangedElsewhereRefreshFailedText,
  itemRefreshFailedText,
  MSG_IDEA_CHANGED,
  MSG_IDEA_NOT_REFRESHED,
  MSG_PLAN_ALREADY_REMOVED,
  restoredText,
  stillInPlanText,
  undoInChoiceText,
  undoUnavailableText,
} from "./messages";
import { useMessages } from "./messageStore";
import type { MessageAction } from "./messageStore";
import { useTripAccess } from "./tripAccess";
import type { AccessChanged } from "./tripAccess";
import { convertedView, dayKey, restoredView } from "./viewPatch";

// What the page region's messages from a conversion or an Undo are posted with: a key no dialog has, so they never land in a
// dialog's slot (with another dialog open they wait in the region unannounced).
const NO_DIALOG = -1;

export type AddOutcome =
  | { kind: "ok"; item: Item; cleared: number }
  | { kind: "failed"; failure: Failure; access: AccessChanged | null }
  // The trip screen unmounted while the request was in flight: nothing more happens.
  | { kind: "left" };

// What a refetch parked after a conversion or an Undo says if it fails. The message is empty on purpose: the outcome
// was already posted.
export type QuietPark = { refreshFailed: string; notRefreshed: string };

// What the conversion and Undo flows need from the trip screen. The screen owns the held view, its dialogs and the silent
// refetch; the flows own the rest.
export interface PlanScreen {
  isMounted(): boolean;
  isDialogOpen(): boolean;
  held(): TripView | null;
  openPicker(idea: Idea): void;
  closePicker(): void;
  // Applies a change to the held view in one flush, closing the picker in the same flush when asked.
  commit(update: (view: TripView) => TripView, closePicker: boolean): void;
  // Shows "Adding…" in the status line (on) or clears it (off).
  adding(on: boolean): void;
  // Parks the quiet outcome and runs the silent refetch behind it.
  refetch(park: QuietPark): Promise<void>;
  // The trip is gone (no dialog: the gone screen; a dialog open: the trip is recorded lost).
  gone(): void;
  // The heading a key names: a day (`YYYY-MM-DD`), "outside" or "anytime".
  heading(key: string): HTMLElement | null;
  pageHeading(): HTMLElement | null;
  // True when focus is nothing, or where the page's own refetch step puts it (the h2, Edit trip, Try again).
  focusUnmoved(): boolean;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// True when focus is still where the flow began, or was lost.
function focusUnmoved(startedAt: Element | null): boolean {
  const a = document.activeElement;
  return a === startedAt || isLost(a);
}

function focusEl(el: HTMLElement | null) {
  if (el !== null) {
    el.focus();
    el.scrollIntoView?.({ block: "nearest" });
  }
}

// The newest action message's button.
function newestUndo(): HTMLElement | null {
  const all = document.querySelectorAll<HTMLElement>("section.notices button.primary");
  return all.length === 0 ? null : (all[all.length - 1] ?? null);
}

function stale(title: string): QuietPark {
  return { refreshFailed: itemChangedElsewhereRefreshFailedText(title), notRefreshed: MSG_IDEA_NOT_REFRESHED };
}

export type PlanConversion = {
  // True while a direct conversion is in flight (the buttons read aria-disabled).
  adding: boolean;
  // "+ Add to plan": an Anytime idea opens the picker, any other converts at once. `detail` is the click's detail
  // (0 for a keyboard click).
  onPlan: (idea: Idea, detail: number) => void;
  // The picker's write.
  submitAdd: (idea: Idea, input: AddToPlanInput) => Promise<AddOutcome>;
  pickerAdded: (idea: Idea, item: Item, detail: number, cleared: number) => void;
  pickerStale: (idea: Idea) => void;
  pickerRefetch: (idea: Idea) => void;
  // True while an Undo is in flight (an earlier refetch must not move focus then).
  undoBusy: () => boolean;
};

export function usePlanConversion(screen: PlanScreen, tripId: number): PlanConversion {
  const { run, pageDown, signInExpired } = useApi();
  const tripAccess = useTripAccess();
  const { say } = useMessages();
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);
  const undoingRef = useRef(0);
  // Everything a flow reads after an await comes from here, so the closure stored in a message never holds old values.
  const live = useRef({ screen, run, tripAccess, say, pageDown, signInExpired });
  live.current = { screen, run, tripAccess, say, pageDown, signInExpired };
  const undoRef = useRef<(itemId: number, title: string) => Promise<void>>(() => Promise.resolve());

  // A page-region message, rendered at once so a focus step right after it finds its button.
  function post(text: string, action?: MessageAction) {
    flushSync(() => live.current.say(text, action, NO_DIALOG));
  }

  function undoFor(itemId: number, title: string): MessageAction {
    return { label: "Undo", run: () => void undoRef.current(itemId, title) };
  }

  async function submitAdd(idea: Idea, input: AddToPlanInput): Promise<AddOutcome> {
    const res = await live.current.run(() => addToPlan(tripId, idea.id, idea.version, input));
    if (!live.current.screen.isMounted()) {
      return { kind: "left" };
    }
    if (res.kind === "ok") {
      return { kind: "ok", item: res.data.item, cleared: res.data.cleared_marks };
    }
    const acc = await live.current.tripAccess.handle(res, tripId, "edit_plan", { surface: "page", write: "edit" });
    if (!live.current.screen.isMounted()) {
      return { kind: "left" };
    }
    return { kind: "failed", failure: res, access: acc.kind === "access_changed" ? acc : null };
  }

  // A page-level access result: nothing for view_only (handle already said so), the neutral text for ok, the gone path for lost.
  function announceAccess(acc: AccessChanged | null) {
    if (acc === null) {
      return;
    }
    if (acc.state === "lost") {
      live.current.screen.gone();
    } else if (acc.state === "ok") {
      post(acc.message);
    }
  }

  async function convertDirect(idea: Idea, detail: number) {
    if (addingRef.current || live.current.pageDown) {
      return;
    }
    addingRef.current = true;
    setAdding(true);
    live.current.screen.adding(true);
    let out: AddOutcome;
    try {
      out = await submitAdd(idea, { start_date: null, slot: null });
    } catch {
      out = { kind: "failed", failure: { kind: "generic" }, access: null };
    }
    if (out.kind === "left" || !live.current.screen.isMounted()) {
      return;
    }
    addingRef.current = false;
    setAdding(false);
    live.current.screen.adding(false);
    if (out.kind === "ok") {
      await succeed(idea, out.item, detail, false, out.cleared);
    } else {
      await failDirect(idea, out.failure, out.access);
    }
  }

  async function failDirect(idea: Idea, f: Failure, access: AccessChanged | null) {
    const s = live.current.screen;
    if (f.kind === "trip_not_found") {
      s.gone();
    } else if (isSessionFailure(f)) {
      // The sign-in banner says why; the page is down, so the button stays disabled under it.
      return;
    } else if (f.kind === "role_denied") {
      announceAccess(access);
      await s.refetch(stale(idea.title));
    } else if (f.kind === "version_conflict" || f.kind === "item_gone") {
      post(MSG_IDEA_CHANGED);
      await s.refetch(stale(idea.title));
    } else {
      post(failureText(f.kind));
      if (f.kind === "generic") {
        await s.refetch(stale(idea.title));
      }
    }
  }

  // The one success routine of the direct conversion and the picker.
  async function succeed(idea: Idea, item: Item, detail: number, fromPicker: boolean, cleared: number) {
    let s = live.current.screen;
    const held = s.held();
    if (held === null) {
      return;
    }
    const trip = held.trip;
    s.commit((v) => convertedView(v, idea.id, item), fromPicker);
    const day = dayCount(trip.start_date, item.start_date);
    const inTrip = item.start_date >= trip.start_date && item.start_date <= trip.end_date;
    const added = inTrip ? addedToPlanText(idea.title, day) : addedToPlanNoDayText(idea.title);
    post(cleared > 0 ? `${added} ${clearedMarksText(cleared)}` : added, undoFor(item.id, idea.title));
    const leftAt = document.activeElement;
    if (detail > 0) {
      // Pointer: a lost focus goes to the day heading; from the picker the dialog's own return (the Anytime heading) stands.
      if (!fromPicker && isLost(document.activeElement)) {
        focusEl(s.heading(dayKey(item, trip)) ?? s.heading("anytime") ?? s.pageHeading());
      }
    } else {
      await tick();
      s = live.current.screen;
      if (!s.isMounted()) {
        return;
      }
      const a = document.activeElement;
      // A direct conversion removes the tapped button, so only a lost focus is "unmoved"; after the picker the dialog's own return stands.
      const unmoved = fromPicker ? a === leftAt || isLost(a) : isLost(a);
      if (!s.isDialogOpen() && unmoved) {
        newestUndo()?.focus({ preventScroll: true });
      }
    }
    if (!s.isMounted()) {
      return;
    }
    await s.refetch({ refreshFailed: itemRefreshFailedText(idea.title), notRefreshed: "" });
  }

  // A retryable Undo failure: one action message with the same Undo, then its button takes focus if the person has not moved.
  async function retryable(failure: string, itemId: number, title: string, startedAt: Element | null) {
    post(stillInPlanText(failure, title), undoFor(itemId, title));
    await tick();
    if (live.current.screen.isMounted() && !live.current.screen.isDialogOpen() && focusUnmoved(startedAt)) {
      newestUndo()?.focus({ preventScroll: true });
    }
  }

  async function undoFlow(itemId: number, title: string) {
    await tick();
    let s = live.current.screen;
    if (!s.isMounted()) {
      return;
    }
    const startedAt = document.activeElement;
    if (live.current.pageDown && !live.current.signInExpired) {
      // The identity is unconfirmed: nothing is sent.
      await retryable("", itemId, title, startedAt);
      return;
    }
    const res = await live.current.run(() => undoAddToPlan(tripId, itemId));
    s = live.current.screen;
    if (!s.isMounted()) {
      return;
    }
    if (res.kind === "ok") {
      const idea = res.data;
      s.commit((v) => restoredView(v, itemId, idea), false);
      post(restoredText(title));
      const held = s.held();
      if (focusUnmoved(startedAt) && !s.isDialogOpen() && held !== null) {
        focusEl(s.heading(ideaHeadingKey(idea, held.items, held.trip)) ?? s.heading("anytime"));
      }
      if (s.isMounted()) {
        await s.refetch({ refreshFailed: itemRefreshFailedText(title), notRefreshed: "" });
      }
      return;
    }
    await undoFailed(res, itemId, title, startedAt);
  }

  async function undoFailed(f: Failure, itemId: number, title: string, startedAt: Element | null) {
    let s = live.current.screen;
    if (f.kind === "trip_not_found") {
      s.gone();
    } else if (isSessionFailure(f)) {
      await retryable("", itemId, title, startedAt);
    } else if (f.kind === "undo_unavailable") {
      post(undoUnavailableText(title));
      await s.refetch(stale(title));
    } else if (f.kind === "undo_in_choice") {
      post(undoInChoiceText(title));
      await s.refetch(stale(title));
    } else if (f.kind === "item_gone") {
      post(MSG_PLAN_ALREADY_REMOVED);
      await s.refetch(stale(title));
    } else if (f.kind === "role_denied") {
      const acc = await live.current.tripAccess.handle(f, tripId, "edit_plan", { surface: "page", write: "edit" });
      s = live.current.screen;
      if (!s.isMounted()) {
        return;
      }
      announceAccess(acc.kind === "access_changed" ? acc : null);
      await s.refetch(stale(title));
    } else {
      await retryable(failureText(f.kind), itemId, title, startedAt);
    }
  }

  async function undo(itemId: number, title: string) {
    undoingRef.current += 1;
    try {
      await undoFlow(itemId, title);
    } finally {
      undoingRef.current -= 1;
    }
  }
  undoRef.current = undo;

  function onPlan(idea: Idea, detail: number) {
    if (live.current.pageDown || addingRef.current) {
      return;
    }
    if (idea.item_id === null && idea.day === null) {
      live.current.screen.openPicker(idea);
      return;
    }
    void convertDirect(idea, detail);
  }

  return {
    adding,
    onPlan,
    submitAdd,
    pickerAdded: (idea, item, detail, cleared) => void succeed(idea, item, detail, true, cleared),
    pickerStale: (idea) => {
      const s = live.current.screen;
      s.closePicker();
      post(MSG_IDEA_CHANGED);
      void s.refetch(stale(idea.title));
    },
    pickerRefetch: (idea) => void live.current.screen.refetch(stale(idea.title)),
    undoBusy: () => undoingRef.current > 0,
  };
}
