import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { setMark } from "./api";
import type { Failure, MarkKind, TripView } from "./api";
import { useApi } from "./apiContext";
import { isLost } from "./focusLost";
import { ideaHeadingKey } from "./ideaForm";
import { failureText, isSessionFailure } from "./messages";
import { useMessages } from "./messageStore";
import { useTripAccess } from "./tripAccess";
import type { PlanScreen, QuietPark } from "./usePlanConversion";
import { applyMarkResult, dayKey } from "./viewPatch";

// The key no dialog has, so a toggle's message lands in the page region.
const NO_DIALOG = -1;

export function markKey(kind: MarkKind, id: number): string {
  return `${kind}:${id}`;
}

export type MarkToggle = {
  // True while this target's write is in flight (the button reads aria-disabled).
  isBusy: (kind: MarkKind, id: number) => boolean;
  // Sends one write per press; a press while one is in flight is dropped.
  toggle: (kind: MarkKind, id: number, nextIn: boolean) => void;
};

// The heading a vanished toggle's focus goes to: the day of an option, the heading an idea sat under.
function headingKeyFor(view: TripView | null, kind: MarkKind, id: number): string | null {
  if (view === null) {
    return null;
  }
  if (kind === "option") {
    const item = view.items.find((i) => i.id === id);
    return item === undefined ? null : dayKey(item, view.trip);
  }
  const idea = view.ideas.find((i) => i.id === id);
  return idea === undefined ? null : ideaHeadingKey(idea, view.items, view.trip);
}

const QUIET: QuietPark = { refreshFailed: "", notRefreshed: "" };

export function useMarkToggle(screen: PlanScreen, tripId: number): MarkToggle {
  const { run, pageDown } = useApi();
  const tripAccess = useTripAccess();
  const { say } = useMessages();
  const flight = useRef(new Set<string>());
  const [busy, setBusy] = useState<string[]>([]);
  const live = useRef({ screen, run, tripAccess, say, pageDown });
  live.current = { screen, run, tripAccess, say, pageDown };

  function post(text: string) {
    flushSync(() => live.current.say(text, undefined, NO_DIALOG));
  }

  // After a refetch: a toggle that is gone with focus lost sends focus to the heading it belonged under.
  function refocus(kind: MarkKind, id: number, headingKey: string | null) {
    const s = live.current.screen;
    if (!s.isMounted() || s.isDialogOpen()) {
      return;
    }
    const still = document.querySelector(`[data-mark="${markKey(kind, id)}"]`);
    if (still !== null || !(isLost(document.activeElement) || s.focusUnmoved())) {
      return;
    }
    const target = (headingKey === null ? null : s.heading(headingKey)) ?? s.heading("anytime") ?? s.pageHeading();
    if (target !== null) {
      target.focus();
      target.scrollIntoView?.({ block: "nearest" });
    }
  }

  async function fail(f: Failure, kind: MarkKind, id: number, headingKey: string | null) {
    const s = live.current.screen;
    if (f.kind === "trip_not_found") {
      s.gone();
      return;
    }
    if (isSessionFailure(f)) {
      return;
    }
    if (f.kind === "role_denied") {
      const acc = await live.current.tripAccess.handle(f, tripId, "mark", { surface: "page", write: "edit" });
      if (!live.current.screen.isMounted()) {
        return;
      }
      if (acc.kind === "access_changed") {
        if (acc.state === "lost") {
          live.current.screen.gone();
          return;
        }
        if (acc.state === "ok") {
          post(acc.message);
        }
      } else {
        post(failureText(f.kind));
      }
      await live.current.screen.refetch(QUIET);
      refocus(kind, id, headingKey);
      return;
    }
    post(failureText(f.kind));
    if (f.kind === "item_gone" || f.kind === "not_markable" || f.kind === "generic") {
      await s.refetch(QUIET);
      refocus(kind, id, headingKey);
    }
  }

  async function send(kind: MarkKind, id: number, nextIn: boolean) {
    const key = markKey(kind, id);
    if (flight.current.has(key) || live.current.pageDown) {
      return;
    }
    flight.current.add(key);
    setBusy([...flight.current]);
    const headingKey = headingKeyFor(live.current.screen.held(), kind, id);
    try {
      const res = await live.current.run(() => setMark(tripId, kind, id, nextIn));
      if (!live.current.screen.isMounted()) {
        return;
      }
      if (res.kind === "ok") {
        live.current.screen.commit((v) => applyMarkResult(v, res.data), false);
        return;
      }
      await fail(res, kind, id, headingKey);
    } catch {
      if (live.current.screen.isMounted()) {
        await fail({ kind: "generic" }, kind, id, headingKey);
      }
    } finally {
      flight.current.delete(key);
      if (live.current.screen.isMounted()) {
        setBusy([...flight.current]);
      }
    }
  }

  return {
    isBusy: (kind, id) => busy.includes(markKey(kind, id)),
    toggle: (kind, id, nextIn) => void send(kind, id, nextIn),
  };
}
