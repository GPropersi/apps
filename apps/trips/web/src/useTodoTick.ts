import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { setTodoDone } from "./api";
import type { ApiResult, Failure, TickAnswer } from "./api";
import { useApi } from "./apiContext";
import { isLost } from "./focusLost";
import { failureText, isSessionFailure } from "./messages";
import { useMessages } from "./messageStore";
import { tickMessage } from "./todoList";
import { useTripAccess } from "./tripAccess";
import type { PlanScreen, QuietPark } from "./usePlanConversion";
import { applyTickResult } from "./viewPatch";

// The key no dialog has, so a tick's message lands in the page region and never in a dialog's slot.
const NO_DIALOG = -1;
const QUIET: QuietPark = { refreshFailed: "", notRefreshed: "" };

export type TodoTick = {
  // True while this to-do's write is in flight (its checkbox reads aria-disabled).
  isBusy: (id: number) => boolean;
  // Sends one write per press with the wanted state; a press while one is in flight is dropped.
  tick: (id: number, want: boolean, box: HTMLInputElement) => void;
};

// What a press remembers for the focus step: the box that was pressed and the ids of the open to-dos after it.
type Press = { id: number; box: HTMLElement; after: number[] };

function boxOf(id: number): HTMLElement | null {
  return document.querySelector<HTMLElement>(`input[data-todo="${id}"]`);
}

// A box inside the closed Done fold is not visible (jsdom lets closed content take focus, a browser does not).
function visible(el: HTMLElement): boolean {
  return el.closest("details:not([open])") === null;
}

function afterIds(box: HTMLElement): number[] {
  const list = box.closest("ul[data-open-list]");
  if (list === null) {
    return [];
  }
  const ids = Array.from(list.querySelectorAll<HTMLElement>("input[data-todo]")).map((e) => Number(e.dataset.todo));
  const at = ids.indexOf(Number(box.dataset.todo));
  return at < 0 ? [] : ids.slice(at + 1);
}

export function useTodoTick(screen: PlanScreen, tripId: number): TodoTick {
  const { run, pageDown } = useApi();
  const tripAccess = useTripAccess();
  const { say, flushRegionScroll } = useMessages();
  const flight = useRef(new Set<number>());
  const [busy, setBusy] = useState<number[]>([]);
  const live = useRef({ screen, run, tripAccess, say, pageDown, flushRegionScroll });
  live.current = { screen, run, tripAccess, say, pageDown, flushRegionScroll };

  function post(text: string) {
    flushSync(() => live.current.say(text, undefined, NO_DIALOG));
  }

  // The shared guard: the screen is mounted, no dialog is open, and focus is lost, still on the pressed box (when given) or unmoved.
  function mayMoveFocus(pressed: HTMLElement | null): boolean {
    const s = live.current.screen;
    if (!s.isMounted() || s.isDialogOpen()) {
      return false;
    }
    const a = document.activeElement;
    return isLost(a) || (pressed !== null && a === pressed) || s.focusUnmoved();
  }

  // The shared tail: focus and scroll to the target when there is one, then flush the region scroll.
  function land(target: HTMLElement | null) {
    if (target !== null) {
      target.focus();
      target.scrollIntoView?.({ block: "nearest" });
    }
    live.current.flushRegionScroll();
  }

  // Moves focus only while it is lost or still where the press left it, and no dialog is open.
  function refocus(p: Press) {
    if (!mayMoveFocus(p.box)) {
      return;
    }
    const same = boxOf(p.id);
    let target: HTMLElement | null = same !== null && visible(same) ? same : null;
    for (const id of p.after) {
      if (target !== null) {
        break;
      }
      const next = document.querySelector<HTMLElement>(`ul[data-open-list] input[data-todo="${id}"]`);
      target = next !== null && visible(next) ? next : null;
    }
    target = target ?? document.querySelector<HTMLElement>("[data-done-summary]") ?? document.querySelector<HTMLElement>("[data-todos-heading]");
    land(target);
  }

  // A vanished to-do: focus goes to the To-dos heading, only while focus is lost or unmoved.
  function refocusHeading(p: Press) {
    if (!live.current.screen.isMounted() || live.current.screen.isDialogOpen()) {
      return;
    }
    if (boxOf(p.id) !== null) {
      refocus(p);
      return;
    }
    if (!mayMoveFocus(null)) {
      return;
    }
    land(document.querySelector<HTMLElement>("[data-todos-heading]"));
  }

  async function fail(f: Failure, p: Press) {
    const s = live.current.screen;
    if (f.kind === "trip_not_found") {
      s.gone();
      return;
    }
    if (isSessionFailure(f)) {
      return;
    }
    if (f.kind === "role_denied") {
      const acc = await live.current.tripAccess.handle(f, tripId, "tick", { surface: "page", write: "edit" });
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
      refocus(p);
      return;
    }
    post(failureText(f.kind));
    if (f.kind === "item_gone") {
      await s.refetch(QUIET);
      refocusHeading(p);
    } else if (f.kind === "generic" || f.kind === "unavailable") {
      await s.refetch(QUIET);
      refocus(p);
    }
  }

  async function send(id: number, want: boolean, box: HTMLInputElement) {
    if (flight.current.has(id) || live.current.pageDown) {
      return;
    }
    flight.current.add(id);
    setBusy([...flight.current]);
    const press: Press = { id, box, after: afterIds(box) };
    const title = live.current.screen.held()?.todos.find((t) => t.id === id)?.title ?? "This to-do";
    const opId = crypto.randomUUID();
    try {
      let res: ApiResult<TickAnswer>;
      try {
        res = await live.current.run(() => setTodoDone(tripId, id, want, opId));
      } catch {
        res = { kind: "generic" };
      }
      if (!live.current.screen.isMounted()) {
        return;
      }
      if (res.kind === "ok") {
        const answer = res.data;
        live.current.screen.commit((v) => applyTickResult(v, answer), false);
        post(tickMessage(title, want, answer));
        refocus(press);
        return;
      }
      await fail(res, press);
    } finally {
      flight.current.delete(id);
      if (live.current.screen.isMounted()) {
        setBusy([...flight.current]);
      }
    }
  }

  return {
    isBusy: (id) => busy.includes(id),
    tick: (id, want, box) => void send(id, want, box),
  };
}
