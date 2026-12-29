import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { flushSync } from "react-dom";
import { asTrip, tripFieldFor } from "./api";
import type { Failure, ItemRef, Trip, TripField, TripInput } from "./api";
import { useApi } from "./apiContext";
import { formatRange, shortLabel, zoneLabel } from "./dates";
import { Dialog } from "./Dialog";
import {
  CONFLICT_HEADING,
  CONFLICT_INSTRUCTION,
  ConflictView,
  DELETE_CONFLICT_INSTRUCTION,
  DiscardPrompt,
  useDiscardGuard,
} from "./editing";
import type { CompareRow } from "./editing";
import { failureText, isSessionFailure, strandText } from "./messages";
import { useMessages } from "./messageStore";
import { browserZone, zoneOptions } from "./zones";

// What the dialog asks the screen to do. The screen owns every trip write and resolves with the Failure or null (ok);
// `reload` resolves with the fetched Trip. use_theirs and keep are local outcomes: no request, they close the dialog.
export type TripAction =
  | { kind: "create"; input: TripInput }
  | { kind: "edit"; trip: Trip; input: TripInput }
  | { kind: "delete"; trip: Trip }
  | { kind: "use_theirs"; trip: Trip }
  | { kind: "keep"; trip: Trip }
  | { kind: "reload"; trip: Trip };

export type SubmitResult = Failure | Trip | null;

function isFailure(r: SubmitResult): r is Failure {
  return r !== null && "kind" in r;
}

type View = "form" | "delete" | "conflict" | "deleteConflict";

const STRAND_ID = "trip-strand";

// "Jun 5" for a one-day plan, "Jun 6 – 8" when it ends on another day (the year only shows across a year boundary).
export function strandDate(it: ItemRef): string {
  return it.end_date !== null && it.end_date !== it.start_date ? formatRange(it.start_date, it.end_date, it.start_date) : shortLabel(it.start_date);
}

function dateText(start: string, end: string): string {
  return start === "" || end === "" ? "" : formatRange(start, end, start);
}

type Errors = Partial<Record<TripField, string>>;
const FIELD_ORDER: TripField[] = ["name", "start", "end", "zone"];

export function TripDialog({
  trip,
  onSubmit,
  onClose,
}: {
  // Absent for create.
  trip?: Trip;
  onSubmit: (action: TripAction) => Promise<SubmitResult>;
  onClose: () => void;
}) {
  const { pageFailure } = useApi();
  const { setAlert: setSlotAlert, clearSay } = useMessages();
  const editing = trip !== undefined;
  const [name, setName] = useState(trip?.name ?? "");
  const [start, setStart] = useState(trip?.start_date ?? "");
  const [end, setEnd] = useState(trip?.end_date ?? "");
  const [zone, setZone] = useState(() => trip?.time_zone ?? browserZone());
  const [zones] = useState(() => zoneOptions(trip?.time_zone ?? browserZone()));
  const [initial] = useState(() => [trip?.name ?? "", trip?.start_date ?? "", trip?.end_date ?? "", trip?.time_zone ?? browserZone()]);
  const guard = useDiscardGuard(initial, [name, start, end, zone], onClose);
  const [view, setView] = useState<View>("form");
  // The newest server record this dialog has seen (from a conflict's `current` or a reload); a Save, Keep mine or
  // Delete anyway sends its version. `shown` is the current of the conflict on screen (null when unreadable).
  const newerRef = useRef<Trip | null>(null);
  const [shown, setShown] = useState<Trip | null>(null);
  // Bumped whenever a conflict view appears, so a repeat conflict remounts the view and its heading takes focus again.
  const [conflictSeq, setConflictSeq] = useState(0);
  const [errors, setErrors] = useState<Errors>({});
  const [alert, setAlert] = useState("");
  const [failure, setFailure] = useState<Failure | null>(null);
  const [busyText, setBusyText] = useState("");
  // The plans the server named in a date-change refusal; empty means no list. Held apart from `errors` so the alert
  // line stays visible while the date inputs carry aria-invalid.
  const [strand, setStrand] = useState<ItemRef[]>([]);

  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const focusReloadRef = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const startRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLInputElement>(null);
  const zoneRef = useRef<HTMLSelectElement>(null);
  const reloadRef = useRef<HTMLButtonElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const openDeleteRef = useRef<HTMLButtonElement>(null);
  const fieldRefs: Record<TripField, { current: HTMLElement | null }> = {
    name: nameRef,
    start: startRef,
    end: endRef,
    zone: zoneRef,
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // The session state: the last returned failure when it was a session failure, else the context's page failure.
  const sessionF = failure !== null && isSessionFailure(failure) ? failure : pageFailure;
  const viewInstruction = view === "conflict" ? CONFLICT_INSTRUCTION : view === "deleteConflict" ? DELETE_CONFLICT_INSTRUCTION : "";
  const alertText = sessionF !== null ? failureText(sessionF.kind) : alert !== "" ? alert : viewInstruction;
  const blocked = sessionF !== null || busyText !== "";

  // The one writer of the slot's failure text: alertText is the session failure, else the local failure.
  // A layout effect, so the slot text lands in the same paint as the state that caused it.
  useLayoutEffect(() => {
    setSlotAlert(alertText);
  }, [alertText, setSlotAlert]);

  // A session failure returned by a write the user just submitted moves focus to the in-dialog Reload.
  useEffect(() => {
    if (focusReloadRef.current && failure !== null && isSessionFailure(failure)) {
      focusReloadRef.current = false;
      reloadRef.current?.focus();
    }
  }, [failure]);

  function takeFailure(f: Failure, input: Pick<TripInput, "start_date" | "end_date">) {
    setFailure(f);
    if (isSessionFailure(f)) {
      focusReloadRef.current = true;
      return;
    }
    if (f.kind === "dates_strand_items" && f.items.length > 0) {
      setStrand(f.items);
      setAlert(strandText(f.items.length));
      return;
    }
    setAlert(failureText(f.kind));
    const field = tripFieldFor(f.kind, input);
    if (field !== null) {
      setErrors({ [field]: failureText(f.kind) });
      fieldRefs[field].current?.focus();
    }
  }

  // A failure that has no field of its own: shown in the slot (session failures also move focus to Reload).
  function showFailure(f: Failure) {
    setFailure(f);
    if (isSessionFailure(f)) {
      focusReloadRef.current = true;
      return;
    }
    setAlert(failureText(f.kind));
  }

  // One request through the screen. Resolves undefined when the dialog went away meanwhile.
  async function call(action: TripAction, text: string): Promise<SubmitResult | undefined> {
    busyRef.current = true;
    clearSay();
    setBusyText(text);
    setFailure(null);
    setAlert("");
    setErrors({});
    setStrand([]);
    let r: SubmitResult;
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
    return r;
  }

  function showConflict(current: Trip | null) {
    if (current !== null) {
      newerRef.current = current;
    }
    setShown(current);
    setConflictSeq((n) => n + 1);
    setView("conflict");
  }

  function showDeleteConflict(current: Trip | null) {
    if (current !== null) {
      newerRef.current = current;
    }
    setShown(current);
    setConflictSeq((n) => n + 1);
    setView("deleteConflict");
  }

  // Create, or an edit against the newest version this dialog has seen.
  async function save(input: TripInput) {
    const base = newerRef.current ?? trip;
    const fromConflict = view === "conflict";
    const r = await call(base === undefined ? { kind: "create", input } : { kind: "edit", trip: base, input }, "Saving…");
    if (r === undefined || r === null || !isFailure(r)) {
      return;
    }
    if (r.kind === "version_conflict") {
      showConflict(asTrip(r.current));
      return;
    }
    if (!isSessionFailure(r)) {
      flushSync(() => setView("form"));
    }
    // The dates the server judged are the ones sent, not what the fields hold now.
    takeFailure(r, input);
    // The focused Keep mine button is gone: a failure with no field of its own leaves focus on the name.
    if (fromConflict && !isSessionFailure(r) && tripFieldFor(r.kind, input) === null && r.kind !== "dates_strand_items") {
      fieldRefs.name.current?.focus();
    }
  }

  // Refetches the trip to learn its version (a conflict whose newer record was unreadable). Undefined on any failure.
  async function reloadNewer(): Promise<Trip | undefined> {
    if (trip === undefined) {
      return undefined;
    }
    const r = await call({ kind: "reload", trip: newerRef.current ?? trip }, "Reloading…");
    if (r === undefined || r === null) {
      return undefined;
    }
    if (isFailure(r)) {
      showFailure(r);
      return undefined;
    }
    newerRef.current = r;
    return r;
  }

  async function removeTrip(base: Trip, afterConflict: boolean) {
    const r = await call({ kind: "delete", trip: base }, "Deleting…");
    if (r === undefined || r === null || !isFailure(r)) {
      return;
    }
    if (r.kind === "version_conflict") {
      showDeleteConflict(asTrip(r.current));
      return;
    }
    if (!afterConflict) {
      takeFailure(r, { start_date: start, end_date: end });
      return;
    }
    // A failed Delete anyway goes back to the confirm with the failure shown there.
    if (!isSessionFailure(r)) {
      flushSync(() => setView("delete"));
      cancelDeleteRef.current?.focus();
    }
    showFailure(r);
  }

  async function keepMine() {
    if (busyRef.current || sessionF !== null || trip === undefined) {
      return;
    }
    if (shown === null) {
      if ((await reloadNewer()) === undefined) {
        return;
      }
    } else {
      newerRef.current = shown;
    }
    await save({ name: name.trim(), start_date: start, end_date: end, time_zone: zone });
  }

  async function deleteAnyway() {
    if (busyRef.current || sessionF !== null || trip === undefined) {
      return;
    }
    const base = shown ?? (await reloadNewer());
    if (base === undefined) {
      return;
    }
    newerRef.current = base;
    await removeTrip(base, true);
  }

  // "Use theirs" and "Keep it": resolved locally by the screen, which closes the dialog and refetches.
  async function resolveLocally(kind: "use_theirs" | "keep") {
    if (busyRef.current || sessionF !== null || trip === undefined) {
      return;
    }
    const r = await call({ kind, trip: shown ?? newerRef.current ?? trip }, "Closing…");
    if (r !== undefined && r !== null && isFailure(r)) {
      showFailure(r);
    }
  }

  function submitForm(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current || sessionF !== null || guard.discarding) {
      return;
    }
    const input: TripInput = { name: name.trim(), start_date: start, end_date: end, time_zone: zone };
    const found: Errors = {};
    if (input.name === "") {
      found.name = failureText("invalid_name");
    }
    if (input.start_date === "") {
      found.start = "Choose a start date.";
    }
    if (input.end_date === "") {
      found.end = "Choose an end date.";
    } else if (input.start_date !== "" && input.end_date < input.start_date) {
      found.end = "The end date can't be before the start date.";
    }
    const first = FIELD_ORDER.find((f) => found[f] !== undefined);
    if (first !== undefined) {
      setErrors(found);
      setAlert(found[first] ?? "");
      fieldRefs[first].current?.focus();
      return;
    }
    void save(input);
  }

  function confirmDelete() {
    if (busyRef.current || sessionF !== null || trip === undefined) {
      return;
    }
    void removeTrip(newerRef.current ?? trip, false);
  }

  function openDelete() {
    if (busyRef.current || sessionF !== null || guard.discarding) {
      return;
    }
    clearSay();
    flushSync(() => {
      setView("delete");
      setAlert("");
      setErrors({});
    });
    cancelDeleteRef.current?.focus();
  }

  function cancelDelete() {
    if (busyRef.current) {
      return;
    }
    clearSay();
    flushSync(() => {
      setView("form");
      setAlert("");
    });
    openDeleteRef.current?.focus();
  }

  function cancel() {
    if (!busyRef.current) {
      guard.requestClose();
    }
  }

  // Dialog calls this on Escape unconditionally. Nothing happens while a request is in flight or in the conflict views
  // (both choices stay visible); on the delete confirm Escape is Cancel; in the discard view it is Keep editing; on the
  // form it asks to close (a dirty form asks "Discard changes?").
  function onEscape() {
    if (busyRef.current || view === "conflict" || view === "deleteConflict") {
      return;
    }
    if (view === "delete") {
      cancelDelete();
    } else if (guard.discarding) {
      guard.keepEditing();
    } else {
      guard.requestClose();
    }
  }

  const compareRows: CompareRow[] | null =
    shown === null
      ? null
      : [
          { label: "Name", yours: name.trim(), theirs: shown.name },
          { label: "Dates", yours: dateText(start, end), theirs: dateText(shown.start_date, shown.end_date) },
          { label: "Time zone", yours: zoneLabel(zone), theirs: zoneLabel(shown.time_zone) },
        ];

  const alertLine = (
    <>
      {sessionF !== null && (
        <button className="primary" type="button" ref={reloadRef} onClick={() => window.location.reload()}>
          Reload
        </button>
      )}
      <p className="hint" role="status">
        {busyText}
      </p>
    </>
  );

  function errProps(field: TripField, id: string) {
    const msg = errors[field];
    const stranded = (field === "start" || field === "end") && strand.length > 0;
    const describedBy = [msg === undefined ? "" : id, stranded ? STRAND_ID : ""].filter((s) => s !== "").join(" ");
    return {
      "aria-invalid": msg === undefined && !stranded ? undefined : (true as const),
      "aria-describedby": describedBy === "" ? undefined : describedBy,
    };
  }

  function clear(field: TripField) {
    if (errors[field] !== undefined) {
      setErrors((e) => ({ ...e, [field]: undefined }));
    }
  }

  return (
    <Dialog
      labelledBy={view === "form" || view === "conflict" ? "trip-dlg-h" : "trip-del-h"}
      describedBy={view === "delete" ? "trip-del-p" : undefined}
      initialFocus={nameRef}
      onClose={onEscape}
      alertId="trip-alert"
      // The inline field error already shows the text, so the live region stays announced but not repeated on screen.
      alertHidden={Object.values(errors).some((m) => m !== undefined)}
      alertUnderHeading={view === "conflict" || view === "deleteConflict"}
      wide={view === "conflict" && compareRows !== null}
    >
      {view === "conflict" ? (
        <>
          <h2 id="trip-dlg-h">{editing ? "Edit trip" : "New trip"}</h2>
          <ConflictView
            key={`conflict-${conflictSeq}`}
            heading={CONFLICT_HEADING}
            rows={compareRows}
            primaryLabel="Keep mine"
            primaryClass="primary"
            secondaryLabel="Use theirs"
            blocked={blocked}
            onPrimary={() => void keepMine()}
            onSecondary={() => void resolveLocally("use_theirs")}
            status={alertLine}
          />
        </>
      ) : view === "deleteConflict" ? (
        <>
          <h2 id="trip-del-h">{`Delete ${trip?.name ?? "this trip"}?`}</h2>
          <ConflictView
            key={`deleteConflict-${conflictSeq}`}
            heading={CONFLICT_HEADING}
            rows={null}
            note={shown === null ? undefined : `The newer version is "${shown.name}", ${dateText(shown.start_date, shown.end_date)}.`}
            primaryLabel="Delete anyway"
            primaryClass="danger"
            secondaryLabel="Keep it"
            blocked={blocked}
            onPrimary={() => void deleteAnyway()}
            onSecondary={() => void resolveLocally("keep")}
            status={alertLine}
          />
        </>
      ) : view === "form" ? (
        <form noValidate onSubmit={submitForm}>
          <h2 id="trip-dlg-h">{editing ? "Edit trip" : "New trip"}</h2>
          <div className="field">
            <label htmlFor="trip-name">Name</label>
            <input
              type="text"
              id="trip-name"
              ref={nameRef}
              maxLength={100}
              required
              value={name}
              {...errProps("name", "trip-name-err")}
              onChange={(e) => {
                setName(e.target.value);
                clear("name");
              }}
            />
            <p className="fielderr" id="trip-name-err">
              {errors.name ?? ""}
            </p>
          </div>
          <div className="daterow">
            <div className="field">
              <label htmlFor="trip-start">Start date</label>
              <input
                type="date"
                id="trip-start"
                ref={startRef}
                value={start}
                {...errProps("start", "trip-start-err")}
                onChange={(e) => {
                  setStart(e.target.value);
                  setStrand([]);
                  clear("start");
                }}
              />
              <p className="fielderr" id="trip-start-err">
                {errors.start ?? ""}
              </p>
            </div>
            <div className="field">
              <label htmlFor="trip-end">End date</label>
              <input
                type="date"
                id="trip-end"
                ref={endRef}
                value={end}
                {...errProps("end", "trip-end-err")}
                onChange={(e) => {
                  setEnd(e.target.value);
                  setStrand([]);
                  clear("end");
                }}
              />
              <p className="fielderr" id="trip-end-err">
                {errors.end ?? ""}
              </p>
            </div>
          </div>
          {strand.length > 0 && (
            <ul className="strand" id={STRAND_ID} aria-labelledby="trip-alert" tabIndex={0}>
              {strand.map((it) => (
                <li key={it.id}>{`${it.title} · ${strandDate(it)}`}</li>
              ))}
            </ul>
          )}
          <div className="field">
            <label htmlFor="trip-zone">Time zone</label>
            <select
              id="trip-zone"
              ref={zoneRef}
              value={zone}
              aria-describedby={errors.zone === undefined ? "trip-zone-hint" : "trip-zone-hint trip-zone-err"}
              aria-invalid={errors.zone === undefined ? undefined : true}
              onChange={(e) => {
                setZone(e.target.value);
                clear("zone");
              }}
            >
              {zones.map((z) => (
                <option key={z} value={z}>
                  {zoneLabel(z)}
                </option>
              ))}
            </select>
            <p className="hint" id="trip-zone-hint">
              Times on this trip are local to this zone.
            </p>
            <p className="fielderr" id="trip-zone-err">
              {errors.zone ?? ""}
            </p>
          </div>
          {alertLine}
          <div className="btns">
            <button className="primary" type="submit" aria-disabled={blocked ? "true" : undefined}>
              {editing ? "Save" : "Create trip"}
            </button>
            <button className="secondary" type="button" aria-disabled={busyText !== "" ? "true" : undefined} onClick={cancel}>
              Cancel
            </button>
          </div>
          {trip !== undefined && trip.role === "owner" && (
            <div className="kdanger">
              <button
                className="danger"
                type="button"
                ref={openDeleteRef}
                aria-disabled={blocked ? "true" : undefined}
                onClick={openDelete}
              >
                Delete trip…
              </button>
            </div>
          )}
          {guard.discarding && <DiscardPrompt onKeepEditing={guard.keepEditing} onDiscard={guard.discard} />}
        </form>
      ) : (
        <>
          <h2 id="trip-del-h">{`Delete ${trip?.name ?? "this trip"}?`}</h2>
          <p id="trip-del-p">
            This removes the trip and everything on it for everyone it's shared with. It can't be undone.
          </p>
          {alertLine}
          <div className="btns">
            <button className="danger" type="button" aria-disabled={blocked ? "true" : undefined} onClick={confirmDelete}>
              Delete trip
            </button>
            <button
              className="secondary"
              type="button"
              ref={cancelDeleteRef}
              aria-disabled={busyText !== "" ? "true" : undefined}
              onClick={cancelDelete}
            >
              Cancel
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
