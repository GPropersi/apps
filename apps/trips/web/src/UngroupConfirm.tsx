import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { AccessReason, reasonFor, writeProps } from "./accessUi";
import type { Choice, Failure, Trip } from "./api";
import { joinTitles } from "./choiceText";
import { Dialog } from "./Dialog";
import { failureMessage, MSG_CHOICE_GONE, MSG_UNGROUPED, sessionText } from "./messages";
import { useMessages } from "./messageStore";
import { isAccessChanged, useTripAccess } from "./tripAccess";
import type { ChoiceAction, ChoiceOutcome } from "./useChoiceWrites";

// How the confirm closed. "done" ungrouped; "stale" is a conflict or a gone choice (the page refreshes with `message`).
// Undefined means Keep the choice or Escape.
export type UngroupResult = { kind: "done" | "stale"; message: string };

// The confirm's question text: what the plans become and what is cleared. `marks` is at least 1.
export function ungroupNote(titles: string[], marks: number): string {
  const what =
    titles.length === 1
      ? `${titles[0]} becomes an ordinary plan again.`
      : `${joinTitles(titles, "and")} become ordinary plans again.`;
  const on = titles.length === 1 ? "it" : "them";
  const cleared = marks === 1 ? `The “I'm in” mark on ${on} is cleared.` : `The ${marks} “I'm in” marks on ${on} are cleared.`;
  return `${what} ${cleared}`;
}

// The one confirm of Ungroup, asked only when someone has said they are in. An `alertdialog`: it opens on "Keep the choice".
export function UngroupConfirm({
  trip,
  choice,
  titles,
  marks,
  onSubmit,
  onClose,
  fallbackFocus,
}: {
  trip: Trip;
  choice: Choice;
  titles: string[];
  marks: number;
  // Where focus goes on close when the Ungroup button is gone (the day's heading).
  fallbackFocus?: RefObject<HTMLElement | null>;
  onSubmit: (action: ChoiceAction) => Promise<ChoiceOutcome>;
  onClose: (result?: UngroupResult) => void;
}) {
  const { setAlert: setSlotAlert, clearSay } = useMessages();
  const [alert, setAlert] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const keepRef = useRef<HTMLButtonElement>(null);

  const tripAccess = useTripAccess();
  const accessRef = useRef(tripAccess);
  accessRef.current = tripAccess;
  const tripId = trip.id;
  useEffect(() => {
    mountedRef.current = true;
    accessRef.current.dialogOpened(tripId);
    return () => {
      mountedRef.current = false;
      accessRef.current.dialogClosed(tripId);
    };
  }, []);

  const access = tripAccess.access(tripId, "edit_plan", trip.role);
  const reason = reasonFor(access.state);
  const blocked = access.state !== "ok" || busy;
  const alertText = reason ?? alert;
  useLayoutEffect(() => {
    setSlotAlert(alertText);
  }, [alertText, setSlotAlert]);

  function showFailure(f: Failure) {
    setAlert(sessionText(f) ?? failureMessage(f));
  }

  async function confirm() {
    if (busyRef.current || blocked) {
      return;
    }
    busyRef.current = true;
    clearSay();
    setBusy(true);
    setAlert("");
    let r: ChoiceOutcome;
    try {
      r = await onSubmit({ kind: "delete", choice });
    } catch {
      r = { kind: "generic" };
    }
    if (!mountedRef.current) {
      return;
    }
    busyRef.current = false;
    setBusy(false);
    if (isAccessChanged(r)) {
      setAlert(r.message);
      return;
    }
    if (r.kind === "ok") {
      onClose({ kind: "done", message: MSG_UNGROUPED });
    } else if (r.kind === "item_gone") {
      onClose({ kind: "stale", message: MSG_CHOICE_GONE });
    } else if (r.kind === "version_conflict") {
      onClose({ kind: "stale", message: failureMessage(r) });
    } else if (r.kind !== "gone") {
      showFailure(r);
    }
  }

  function keep() {
    if (!busyRef.current) {
      onClose();
    }
  }

  return (
    <Dialog
      role="alertdialog"
      labelledBy="ungroup-h"
      describedBy="ungroup-p"
      initialFocus={keepRef}
      onClose={keep}
      alertId="ungroup-alert"
      alertHidden={reason !== null}
      fallbackFocus={fallbackFocus}
    >
      <h2 id="ungroup-h">Ungroup this choice?</h2>
      <p id="ungroup-p">{ungroupNote(titles, marks)}</p>
      <AccessReason text={reason} />
      <div className="btns">
        <button className="secondary" type="button" ref={keepRef} aria-disabled={busy ? "true" : undefined} onClick={keep}>
          Keep the choice
        </button>
        <button className="danger" type="button" {...writeProps(blocked, reason, "ungroup-alert")} onClick={() => void confirm()}>
          Ungroup
        </button>
      </div>
    </Dialog>
  );
}
