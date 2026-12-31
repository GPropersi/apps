import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, RefObject } from "react";
import { flushSync } from "react-dom";
import { AccessReason, reasonFor, writeProps } from "./accessUi";
import { asChoice } from "./api";
import type { Choice, Failure, Item, Trip, TripView } from "./api";
import { listablePlans, optionMarkCount, partOfDay } from "./choices";
import { partName } from "./choiceText";
import { dayCount, dayShortLabel } from "./dates";
import { Dialog } from "./Dialog";
import { CONFLICT_HEADING, CONFLICT_INSTRUCTION, ConflictView, DiscardPrompt, useDiscardGuard } from "./editing";
import type { CompareRow } from "./editing";
import {
  failureMessage,
  failureText,
  isSessionFailure,
  MSG_CHOICE_GONE,
  MSG_CHOICE_MADE,
  MSG_CHOICE_SAVED,
  MSG_KEPT_NEWER_CHOICE,
  sessionText,
} from "./messages";
import { useMessages } from "./messageStore";
import { itemSortKey, itemTimeLabel } from "./timeline";
import { isAccessChanged, useTripAccess } from "./tripAccess";
import type { AccessChanged } from "./tripAccess";
import type { ChoiceAction, ChoiceOutcome } from "./useChoiceWrites";

// How the dialog closed: the page message to post, whether the timeline must be refetched, what happened (the page picks
// the focus from it) and the choice that was written, when one was.
export type ChoiceResult = { message: string; refresh: boolean; how: "made" | "saved" | "theirs"; choiceId: number | null };

type View = "form" | "conflict" | "deleted";

const DELETED_HEADING = "Ungrouped by someone else";
const DELETED_INSTRUCTION = "Your ticks are kept. Choose Keep mine to make the choice again, or Use theirs to leave it ungrouped.";
const GONE_CUE = "This choice was ungrouped. Saving makes a new choice.";
const ONE_LEFT_HINT = "One plan is not a choice. To split this choice up, close this and choose Ungroup.";

// The refusals that mean the list of plans on offer has changed: the dialog asks the page to refresh it.
const STALE_LIST = new Set<Failure["kind"]>(["option_gone", "option_type", "item_in_choice", "options_not_together"]);

function isFailure(r: Exclude<ChoiceOutcome, AccessChanged>): r is Failure {
  return r.kind !== "ok" && r.kind !== "gone";
}

function sorted(items: Item[]): Item[] {
  return [...items].sort((a, b) => itemSortKey(a) - itemSortKey(b) || a.id - b.id);
}

function clearedText(plans: number, marks: number): string {
  return `${plans > 1 ? "Their" : "Its"} ${marks} “I'm in” ${marks === 1 ? "mark" : "marks"} will be cleared.`;
}

function dayWords(trip: Trip, day: string): string {
  return day >= trip.start_date && day <= trip.end_date ? `Day ${dayCount(trip.start_date, day)}` : dayShortLabel(day);
}

// "Make a choice" (no `choice`) or "Change choice". `opener` is the plan that fixes the day and part of day: the plan
// Make a choice was pressed on, or the choice's first option.
export function ChoiceDialog({
  trip,
  view,
  opener,
  choice,
  onSubmit,
  onRefetch,
  onClose,
  fallbackFocus,
  accessFocus,
}: {
  trip: Trip;
  // The held view: the list of plans on offer is derived from it, so a refresh reaches the open dialog.
  view: TripView;
  opener: Item;
  choice?: Choice;
  fallbackFocus?: RefObject<HTMLElement | null>;
  accessFocus?: RefObject<HTMLElement | null>;
  onSubmit: (action: ChoiceAction) => Promise<ChoiceOutcome>;
  onRefetch: () => void;
  onClose: (result?: ChoiceResult) => void;
}) {
  const { setAlert: setSlotAlert, clearSay } = useMessages();
  const [day] = useState(opener.start_date);
  const [part] = useState(() => partOfDay(opener));
  const changing = choice !== undefined;
  const [initialTicks] = useState<number[]>(() => {
    const plans = listablePlans(view, day, part, choice?.id ?? null);
    const ids = new Set(plans.map((p) => p.id));
    if (choice !== undefined) {
      return choice.item_ids.filter((id) => ids.has(id));
    }
    const others = plans.filter((p) => p.id !== opener.id);
    return others.length === 1 ? [opener.id, others[0].id] : [opener.id];
  });
  const [ticks, setTicks] = useState<number[]>(initialTicks);
  const [formView, setFormView] = useState<View>("form");
  // The newest server record of the choice this dialog has seen; Save and Keep mine send its version.
  const [newer, setNewer] = useState<Choice | null>(null);
  const newerRef = useRef<Choice | null>(null);
  // Written only on an item_gone answer to a change; while set, Save makes a new choice. Reset only by closing.
  const [choiceGone, setChoiceGone] = useState(false);
  const goneRef = useRef(false);
  const [conflictSeq, setConflictSeq] = useState(0);
  const [alert, setAlert] = useState("");
  const [busyText, setBusyText] = useState("");

  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const firstRef = useRef<HTMLInputElement>(null);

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
  const lost = access.state === "lost";
  const blocked = access.state !== "ok" || busyText !== "";

  // The plans on offer now, in timeline order; ticks on plans that left the list are dropped (and never sent).
  const listing = sorted(listablePlans(view, day, part, choice?.id ?? null));
  const listedKey = listing.map((p) => p.id).join(",");
  const ticked = listing.filter((p) => ticks.includes(p.id)).map((p) => p.id);
  useLayoutEffect(() => {
    const listed = new Set(listedKey === "" ? [] : listedKey.split(",").map(Number));
    setTicks((t) => (t.every((id) => listed.has(id)) ? t : t.filter((id) => listed.has(id))));
  }, [listedKey]);

  const vec = (ids: number[]) => [[...ids].sort((a, b) => a - b).join(",")];
  // The baseline loses the plans a refresh took off the list, so a refresh alone never makes the dialog "changed".
  const guard = useDiscardGuard(vec(initialTicks.filter((id) => listedKey.split(",").includes(String(id)))), vec(ticked), () => onClose());

  let viewInstruction = "";
  if (formView === "conflict") {
    viewInstruction = CONFLICT_INSTRUCTION;
  } else if (formView === "deleted") {
    viewInstruction = DELETED_INSTRUCTION;
  }
  const alertText = reason ?? (alert !== "" ? alert : viewInstruction);
  useLayoutEffect(() => {
    setSlotAlert(alertText);
  }, [alertText, setSlotAlert]);

  // The marks that Save would clear: those on current options that are not ticked (against the newer set after a conflict).
  const currentIds = choiceGone ? [] : (newer ?? choice)?.item_ids ?? [];
  const dropped = currentIds.filter((id) => !ticked.includes(id));
  const droppedMarks = optionMarkCount(view, dropped);
  const noteParts: string[] = [];
  if (changing && !choiceGone && ticked.length === 1) {
    noteParts.push(ONE_LEFT_HINT);
  }
  if (droppedMarks > 0) {
    noteParts.push(clearedText(dropped.length, droppedMarks));
  }
  const note = noteParts.join(" ");
  const statusText = busyText !== "" ? busyText : note;

  function toggle(id: number) {
    setTicks((t) => (t.includes(id) ? t.filter((x) => x !== id) : [...t, id]));
    if (alert !== "") {
      setAlert("");
    }
  }

  // Resolves undefined when the dialog went away meanwhile or access changed (the dialog stays as it is, with the
  // handler's message in the slot, and the caller does nothing more).
  async function call(action: ChoiceAction, text: string): Promise<Exclude<ChoiceOutcome, AccessChanged> | undefined> {
    busyRef.current = true;
    clearSay();
    setBusyText(text);
    setAlert("");
    let r: ChoiceOutcome;
    try {
      r = await onSubmit(action);
    } catch {
      r = { kind: "generic" };
    }
    if (!mountedRef.current) {
      return undefined;
    }
    busyRef.current = false;
    setBusyText("");
    if (isAccessChanged(r)) {
      setAlert(r.message);
      return undefined;
    }
    return r;
  }

  function remember(current: Choice | null) {
    if (current !== null) {
      newerRef.current = current;
      setNewer(current);
    }
  }

  function showConflict(current: Choice | null) {
    remember(current);
    setConflictSeq((n) => n + 1);
    clearSay();
    setFormView("conflict");
    onRefetch();
  }

  function markGone() {
    goneRef.current = true;
    setChoiceGone(true);
    setConflictSeq((n) => n + 1);
    clearSay();
    setFormView("deleted");
    onRefetch();
  }

  function showFailure(f: Failure) {
    setAlert(sessionText(f) ?? failureMessage(f));
  }

  function tooFew() {
    flushSync(() => setFormView("form"));
    setAlert(failureText("too_few_options"));
    firstRef.current?.focus();
  }

  // Create, or a change against the newest record this dialog has seen; once the choice is known gone, always a create.
  // Only the ticks on plans still on offer are sent and counted.
  async function save() {
    if (ticked.length < 2) {
      tooFew();
      return;
    }
    const base = newerRef.current ?? choice;
    const create = goneRef.current || base === undefined;
    const r = await call(create ? { kind: "create", ids: ticked } : { kind: "update", choice: base, ids: ticked }, "Saving…");
    if (r === undefined) {
      return;
    }
    if (r.kind === "ok") {
      onClose({ message: create ? MSG_CHOICE_MADE : MSG_CHOICE_SAVED, refresh: true, how: create ? "made" : "saved", choiceId: r.choice?.id ?? null });
      return;
    }
    if (!isFailure(r)) {
      return;
    }
    if (r.kind === "version_conflict" && !create) {
      showConflict(asChoice(r.current));
      return;
    }
    if (r.kind === "item_gone" && !create) {
      markGone();
      return;
    }
    if (!isSessionFailure(r)) {
      const wasView = formView !== "form";
      flushSync(() => setFormView("form"));
      if (wasView) {
        firstRef.current?.focus();
      }
    }
    showFailure(r);
    if (STALE_LIST.has(r.kind)) {
      onRefetch();
    }
  }

  // The newest record of the choice, when the conflict body named none. "gone" when it is no longer there.
  async function reloadNewer(): Promise<Choice | "gone" | undefined> {
    if (choice === undefined) {
      return undefined;
    }
    const r = await call({ kind: "reload", choice: newerRef.current ?? choice }, "Reloading…");
    if (r === undefined) {
      return undefined;
    }
    if (r.kind === "gone") {
      return "gone";
    }
    if (isFailure(r)) {
      showFailure(r);
      return undefined;
    }
    if (r.kind === "ok" && r.choice !== null) {
      remember(r.choice);
      return r.choice;
    }
    return "gone";
  }

  async function keepMine() {
    if (busyRef.current || blocked) {
      return;
    }
    if (ticked.length < 2) {
      tooFew();
      return;
    }
    if (formView === "conflict" && newerRef.current === null) {
      const got = await reloadNewer();
      if (got === undefined) {
        return;
      }
      if (got === "gone") {
        markGone();
        return;
      }
    }
    await save();
  }

  // Use theirs sends no request (it only drops the person's own ticks), so an access change never disables it.
  function takeTheirs() {
    if (busyRef.current) {
      return;
    }
    onClose({ message: formView === "deleted" ? MSG_CHOICE_GONE : MSG_KEPT_NEWER_CHOICE, refresh: true, how: "theirs", choiceId: null });
  }

  function submitForm(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    void save();
  }

  function cancel() {
    if (!busyRef.current) {
      guard.requestClose();
    }
  }

  // Dialog calls this on Escape unconditionally. Nothing happens while a request is in flight or in the choice views; in
  // the discard prompt it is Keep editing; on the form it asks to close.
  function onEscape() {
    if (busyRef.current || formView !== "form") {
      return;
    }
    if (guard.discarding) {
      guard.keepEditing();
    } else {
      guard.requestClose();
    }
  }

  const titleOf = (id: number) => view.items.find((i) => i.id === id)?.title;
  const newerTitles = (newer?.item_ids ?? []).map(titleOf).filter((t): t is string => t !== undefined);
  const yoursTitles = listing.filter((p) => ticked.includes(p.id)).map((p) => p.title);
  const compareRows: CompareRow[] | null =
    formView === "conflict" && newer !== null
      ? [{ label: "Options", yours: yoursTitles.join(", "), theirs: newerTitles.join(", ") }]
      : null;
  const heading = changing ? "Change choice" : "Make a choice";
  const statusLine = (
    <>
      <AccessReason text={reason} />
      <p className="hint" role="status" id="choice-status">
        {statusText}
      </p>
    </>
  );
  const inView = formView !== "form";

  return (
    <Dialog
      labelledBy="choice-dlg-h"
      describedBy={inView ? undefined : "choice-desc"}
      initialFocus={firstRef}
      onClose={onEscape}
      alertId="choice-alert"
      fallbackFocus={access.state === "ok" ? fallbackFocus : (accessFocus ?? fallbackFocus)}
      alertHidden={reason !== null}
      alertUnderHeading={inView}
      wide={compareRows !== null}
    >
      {inView ? (
        <>
          <h2 id="choice-dlg-h">{heading}</h2>
          <ConflictView
            key={`${formView}-${conflictSeq}`}
            heading={formView === "conflict" ? CONFLICT_HEADING : DELETED_HEADING}
            rows={compareRows}
            primaryLabel="Keep mine"
            primaryClass="primary"
            secondaryLabel="Use theirs"
            blocked={blocked}
            secondaryBlocked={busyText !== ""}
            describedBy={reason === null ? undefined : "choice-alert"}
            onPrimary={() => void keepMine()}
            onSecondary={takeTheirs}
            status={statusLine}
          />
        </>
      ) : (
        <form noValidate onSubmit={submitForm}>
          <h2 id="choice-dlg-h">{heading}</h2>
          <p className="hint" id="choice-desc">
            {`${dayWords(trip, day)} · ${partName(part)}. People pick one, or split up and each say which they're in on.`}
          </p>
          {choiceGone && <p className="hint">{GONE_CUE}</p>}
          <fieldset className="choiceopts">
            <legend>Options (pick at least two)</legend>
            {listing.map((p, i) => (
              <label key={p.id} className="choiceopt">
                <input type="checkbox" ref={i === 0 ? firstRef : undefined} checked={ticked.includes(p.id)} onChange={() => toggle(p.id)} />
                <span>
                  <span className="time">{itemTimeLabel(p, trip.time_zone)}</span>
                  {p.title}
                </span>
              </label>
            ))}
          </fieldset>
          {statusLine}
          <div className="btns">
            <button
              className="primary"
              type="submit"
              {...writeProps(blocked, reason, "choice-alert")}
              aria-describedby={blocked && reason !== null ? "choice-alert" : "choice-status"}
            >
              {changing || choiceGone ? "Save" : "Make choice"}
            </button>
            <button className="secondary" type="button" aria-disabled={busyText !== "" ? "true" : undefined} onClick={cancel}>
              {lost ? "Close" : "Cancel"}
            </button>
          </div>
          {guard.discarding && <DiscardPrompt onKeepEditing={guard.keepEditing} onDiscard={guard.discard} />}
        </form>
      )}
    </Dialog>
  );
}
