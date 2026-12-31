import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, RefObject } from "react";
import { AccessReason, reasonFor, writeProps } from "./accessUi";
import type { Idea, Item, Slot, TripView } from "./api";
import { SLOTS } from "./api";
import { dayCount, dayShortLabel, tripDays } from "./dates";
import { Dialog } from "./Dialog";
import { DiscardPrompt, useDiscardGuard } from "./editing";
import { Pick, SLOT_LABEL } from "./ItemDialog";
import { failureText, isSessionFailure, MSG_ADDING, sessionText } from "./messages";
import { useMessages } from "./messageStore";
import { useTripAccess } from "./tripAccess";
import { typeInfo } from "./typeInfo";
import type { AddOutcome } from "./usePlanConversion";

// "Any time" is the empty choice: the plan has a day and no part of day.
const ANY_TIME = "";

export function AddToPlanDialog({
  view,
  idea,
  onSubmit,
  onAdded,
  onStale,
  onRefetch,
  onClose,
  fallbackFocus,
  accessFocus,
}: {
  // The held view: it changes while the dialog is open (a refetch after a failure), so the days follow it.
  view: TripView;
  idea: Idea;
  onSubmit: (idea: Idea, input: { start_date: string; slot: Slot | null }) => Promise<AddOutcome>;
  // The write succeeded; `detail` is the submit click's detail (0 for a keyboard click).
  onAdded: (item: Item, detail: number, cleared: number) => void;
  // The idea changed or was removed: the page closes the dialog, says so and refetches.
  onStale: () => void;
  // Asks the page for a silent refetch of the view (nothing is announced).
  onRefetch: () => void;
  onClose: () => void;
  fallbackFocus?: RefObject<HTMLElement | null>;
  accessFocus?: RefObject<HTMLElement | null>;
}) {
  const { setAlert: setSlotAlert, clearSay } = useMessages();
  const tripAccess = useTripAccess();
  const accessRef = useRef(tripAccess);
  accessRef.current = tripAccess;
  const trip = view.trip;
  const tripId = trip.id;
  const days = tripDays(trip.start_date, trip.end_date);
  const [chosenDay, setChosenDay] = useState(days[0] ?? "");
  const [slot, setSlot] = useState<string>(ANY_TIME);
  const [alert, setAlert] = useState("");
  const [busyText, setBusyText] = useState("");
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const detailRef = useRef(0);
  const dayRef = useRef<HTMLSelectElement>(null);
  // The day shown is the chosen one while the trip still has it, else the first day (the dates may have changed under it).
  const day = days.includes(chosenDay) ? chosenDay : (days[0] ?? "");
  const [initialVec] = useState<string[]>(() => [days[0] ?? "", ANY_TIME]);
  const guard = useDiscardGuard(initialVec, [chosenDay, slot], onClose);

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
  const lost = access.state === "lost";
  const blocked = access.state !== "ok" || busyText !== "";
  const alertText = reason ?? alert;

  useLayoutEffect(() => {
    setSlotAlert(alertText);
  }, [alertText, setSlotAlert]);

  function takeFailure(f: Exclude<AddOutcome, { kind: "ok" } | { kind: "left" }>) {
    if (f.access !== null) {
      setAlert(f.access.message);
      if (f.failure.kind === "role_denied") {
        onRefetch();
      }
      return;
    }
    const k = f.failure.kind;
    if (k === "version_conflict" || k === "item_gone") {
      onStale();
      return;
    }
    if (isSessionFailure(f.failure)) {
      setAlert(sessionText(f.failure) ?? failureText(k));
      return;
    }
    setAlert(failureText(k));
    if (k === "outside_trip_dates" || k === "generic") {
      onRefetch();
    }
  }

  async function submit() {
    busyRef.current = true;
    clearSay();
    setBusyText(MSG_ADDING);
    setAlert("");
    const detail = detailRef.current;
    let out: AddOutcome;
    try {
      out = await onSubmit(idea, { start_date: day, slot: slot === ANY_TIME ? null : (slot as Slot) });
    } catch {
      out = { kind: "failed", failure: { kind: "generic" }, access: null };
    }
    if (out.kind === "left") {
      return;
    }
    if (out.kind === "ok") {
      // The write happened: the page announces it even if the dialog was unmounted meanwhile.
      onAdded(out.item, detail, out.cleared);
      return;
    }
    if (!mountedRef.current) {
      return;
    }
    busyRef.current = false;
    setBusyText("");
    takeFailure(out);
  }

  function onFormSubmit(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    void submit();
  }

  function cancel() {
    if (!busyRef.current) {
      guard.requestClose();
    }
  }

  function onEscape() {
    if (busyRef.current) {
      return;
    }
    if (guard.discarding) {
      guard.keepEditing();
    } else {
      guard.requestClose();
    }
  }

  const info = typeInfo(idea, view.types);
  return (
    <Dialog
      labelledBy="plan-dlg-h"
      initialFocus={dayRef}
      onClose={onEscape}
      alertId="plan-alert"
      fallbackFocus={access.state === "ok" ? fallbackFocus : (accessFocus ?? fallbackFocus)}
      alertHidden={reason !== null}
    >
      <form noValidate onSubmit={onFormSubmit}>
        <h2 id="plan-dlg-h">{`Add “${idea.title}” to the plan`}</h2>
        <p className="hint">{`It becomes a ${info.name} plan you can edit for times and details.`}</p>
        <div className="field">
          <label htmlFor="plan-day">Day</label>
          <select id="plan-day" ref={dayRef} value={day} onChange={(e) => setChosenDay(e.target.value)}>
            {days.map((d) => (
              <option key={d} value={d}>
                {`Day ${dayCount(trip.start_date, d)} · ${dayShortLabel(d)}`}
              </option>
            ))}
          </select>
        </div>
        <fieldset className="pickgroup" role="radiogroup" aria-labelledby="plan-slot-l">
          <legend id="plan-slot-l">Part of day</legend>
          <div className="picks">
            <Pick name="plan-slot" value="any" checked={slot === ANY_TIME} label="Any time" onChange={() => setSlot(ANY_TIME)} />
            {SLOTS.map((s) => (
              <Pick key={s} name="plan-slot" value={s} checked={slot === s} label={SLOT_LABEL[s]} onChange={() => setSlot(s)} />
            ))}
          </div>
        </fieldset>
        <AccessReason text={reason} />
        <p className="hint" role="status">
          {busyText}
        </p>
        <div className="btns">
          <button
            className="primary"
            type="submit"
            {...writeProps(blocked, reason, "plan-alert")}
            onClick={(e) => {
              detailRef.current = e.detail;
            }}
          >
            Add to plan
          </button>
          <button className="secondary" type="button" aria-disabled={busyText !== "" ? "true" : undefined} onClick={cancel}>
            {lost ? "Close" : "Cancel"}
          </button>
        </div>
        {guard.discarding && <DiscardPrompt onKeepEditing={guard.keepEditing} onDiscard={guard.discard} />}
      </form>
    </Dialog>
  );
}
