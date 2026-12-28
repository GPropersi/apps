import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { flushSync } from "react-dom";
import { tripFieldFor } from "./api";
import type { Failure, ItemRef, Trip, TripField, TripInput } from "./api";
import { useApi } from "./apiContext";
import { formatRange, shortLabel, zoneLabel } from "./dates";
import { Dialog } from "./Dialog";
import { failureText, isSessionFailure, strandText } from "./messages";

// What the dialog asks TripsList to do. TripsList owns every trip write and resolves with the Failure or null (ok).
export type TripAction =
  | { kind: "create"; input: TripInput }
  | { kind: "edit"; trip: Trip; input: TripInput }
  | { kind: "delete"; trip: Trip };

const COMMON_ZONES = [
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "America/Anchorage",
  "Pacific/Honolulu",
  "America/Toronto",
  "America/Mexico_City",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Lisbon",
  "Europe/Paris",
  "Europe/Berlin",
  "Africa/Cairo",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Bangkok",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Pacific/Auckland",
  "UTC",
];

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

// A short common list first, then every zone the browser knows; the given zones (the browser's, an edited trip's) are
// always present.
function zoneOptions(...required: string[]): string[] {
  let all: string[] = [];
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  if (typeof intl.supportedValuesOf === "function") {
    try {
      all = intl.supportedValuesOf("timeZone");
    } catch {
      all = [];
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const z of [...required, ...COMMON_ZONES, ...all]) {
    if (z !== "" && !seen.has(z)) {
      seen.add(z);
      out.push(z);
    }
  }
  return out;
}

const STRAND_ID = "trip-strand";

// "Jun 5" for a one-day plan, "Jun 6 – 8" when it ends on another day (the year only shows across a year boundary).
function strandDate(it: ItemRef): string {
  return it.end_date !== null && it.end_date !== it.start_date ? formatRange(it.start_date, it.end_date, it.start_date) : shortLabel(it.start_date);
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
  onSubmit: (action: TripAction) => Promise<Failure | null>;
  onClose: () => void;
}) {
  const { pageFailure } = useApi();
  const editing = trip !== undefined;
  const [name, setName] = useState(trip?.name ?? "");
  const [start, setStart] = useState(trip?.start_date ?? "");
  const [end, setEnd] = useState(trip?.end_date ?? "");
  const [zone, setZone] = useState(() => trip?.time_zone ?? browserZone());
  const [zones] = useState(() => zoneOptions(trip?.time_zone ?? browserZone()));
  const [view, setView] = useState<"form" | "delete">("form");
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
  const alertText = sessionF !== null ? failureText(sessionF.kind) : alert;
  const blocked = sessionF !== null || busyText !== "";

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

  async function send(action: TripAction, text: string) {
    busyRef.current = true;
    setBusyText(text);
    setFailure(null);
    setAlert("");
    setErrors({});
    setStrand([]);
    let f: Failure | null;
    try {
      f = await onSubmit(action);
    } catch {
      f = { kind: "generic" };
    }
    if (!mountedRef.current) {
      return;
    }
    busyRef.current = false;
    setBusyText("");
    if (f !== null) {
      // The dates the server judged are the ones sent, not what the fields hold now.
      const sent = action.kind === "delete" ? { start_date: start, end_date: end } : action.input;
      takeFailure(f, sent);
    }
  }

  function submitForm(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current || sessionF !== null) {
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
    void send(trip === undefined ? { kind: "create", input } : { kind: "edit", trip, input }, "Saving…");
  }

  function confirmDelete() {
    if (busyRef.current || sessionF !== null || trip === undefined) {
      return;
    }
    void send({ kind: "delete", trip }, "Deleting…");
  }

  function openDelete() {
    if (busyRef.current || sessionF !== null) {
      return;
    }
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
    flushSync(() => {
      setView("form");
      setAlert("");
    });
    openDeleteRef.current?.focus();
  }

  function cancel() {
    if (!busyRef.current) {
      onClose();
    }
  }

  // Dialog closes on Escape unconditionally; on the confirm view Escape is Cancel, and nothing happens while saving.
  function onEscape() {
    if (busyRef.current) {
      return;
    }
    if (view === "delete") {
      cancelDelete();
    } else {
      onClose();
    }
  }

  const alertLine = (
    <>
      {/* The inline field error already shows the text, so the live region stays announced but not repeated on screen. */}
      <p id="trip-alert" className={Object.values(errors).some((m) => m !== undefined) ? "sr-only" : "fielderr"} role="alert">
        {alertText}
      </p>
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
      labelledBy={view === "form" ? "trip-dlg-h" : "trip-del-h"}
      describedBy={view === "delete" ? "trip-del-p" : undefined}
      initialFocus={nameRef}
      onClose={onEscape}
    >
      {view === "form" ? (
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
