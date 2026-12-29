import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { getTrip } from "./api";
import type { CustomType, Failure, Trip, TripView } from "./api";
import { useApi } from "./apiContext";
import { dayCount, dayLabel, dayShortLabel, formatRange, localISO, plural } from "./dates";
import {
  announce,
  failureText,
  isSessionFailure,
  MSG_TRIP_CONFLICT_NOT_REFRESHED,
  MSG_TRIP_CONFLICT_REFRESH_FAILED,
  MSG_TRIP_DELETE_FAILED,
  MSG_TRIP_DELETE_FAILED_NOT_REFRESHED,
  MSG_TRIP_DELETE_FAILED_REFRESH_FAILED,
  MSG_TRIP_GONE,
  MSG_TRIP_SAVE_FAILED,
  MSG_TRIP_SAVE_FAILED_NOT_REFRESHED,
  MSG_TRIP_SAVE_FAILED_REFRESH_FAILED,
  MSG_TRIP_SAVED_REFRESH_FAILED,
} from "./messages";
import { mapsUrl } from "./maps";
import { useMessages } from "./messageStore";
import { Notices } from "./Notices";
import { hrefFor } from "./route";
import { bandsFor, buildTimeline, travelLine, zoneCity } from "./timeline";
import type { Band, Day, Row } from "./timeline";
import { BUILTIN_ORDER, builtinInfo, customInfo, typeInfo } from "./typeInfo";
import type { TypeInfo } from "./typeInfo";
import { TripDialog } from "./TripDialog";
import { TypeIcon } from "./TypeIcon";
import { useTripWrites } from "./useTripWrites";
import type { WriteResult } from "./useTripWrites";

type Load = { s: "loading" } | { s: "ok"; view: TripView } | { s: "gone" } | { s: "error"; failure: Failure };
// How a fetch ended: dropped means a newer fetch superseded it (or the screen unmounted).
type Settle = "ok" | "failed" | "session" | "gone" | "dropped";

const PLACEHOLDER = "This trip is unavailable until you reload.";
const LOADING = "Loading trip…";
const RETRYING = "Retrying…";

function bandClass(b: Band): string {
  if (b.state === "none") {
    return "band";
  }
  return b.state === "on" ? "band on" : `band on ${b.state}`;
}

function Legend({ types }: { types: CustomType[] }) {
  const entries: TypeInfo[] = [...BUILTIN_ORDER.map(builtinInfo), ...types.map(customInfo)];
  return (
    <ul className="legend" aria-label="Types on this trip">
      {entries.map((e) => (
        <li key={`${e.icon}-${e.name}`} className={`pill tint${e.tint}`}>
          <TypeIcon name={e.icon} />
          {e.name}
        </li>
      ))}
    </ul>
  );
}

function rowDate(row: Row): string {
  return row.kind === "checkout" ? (row.item.end_date ?? row.item.start_date) : row.item.start_date;
}

function PlanCard({ row, types, outside }: { row: Row; types: CustomType[]; outside: boolean }) {
  const { item } = row;
  const info = typeInfo(item, types);
  const timeText = item.type === "travel" ? travelLine(item) : row.label;
  const title = row.kind === "checkin" ? `Check in: ${item.title}` : row.kind === "checkout" ? `Check out: ${item.title}` : item.title;
  const metaParts: string[] = [];
  if (outside) {
    metaParts.push(dayShortLabel(rowDate(row)));
  }
  if (row.kind === "checkin") {
    const nights = dayCount(item.start_date, item.end_date ?? item.start_date) - 1;
    if (nights >= 1) {
      metaParts.push(plural(nights, "night", "nights"));
    }
  }
  if (row.kind !== "checkout" && item.notes.trim() !== "") {
    metaParts.push(item.notes);
  }
  return (
    <div className="card">
      {timeText !== "" && <span className="time">{timeText}</span>}
      <h4>
        <span className="sr-only">{row.kind === "checkout" ? "Stay, check out" : info.name}: </span>
        {title}
      </h4>
      {metaParts.length > 0 && <p className="meta">{metaParts.join(" · ")}</p>}
      {row.overlaps.length > 0 && (
        <p className="overlap">
          <TypeIcon name="overlap" />
          Overlaps with {row.overlaps.join(", ")}
        </p>
      )}
      {row.kind !== "checkout" && item.address.trim() !== "" && (
        <a className="maps" href={mapsUrl(item.address)} target="_blank" rel="noopener noreferrer">
          <TypeIcon name="pin" />
          Open in maps
          <span className="sr-only">: {item.title} (opens in a new tab)</span>
        </a>
      )}
    </div>
  );
}

function PlanRow({ row, band, types, outside }: { row: Row; band: Band; types: CustomType[]; outside: boolean }) {
  const info = typeInfo(row.item, types);
  return (
    <li className={row.item.type === "travel" ? "r travel" : "r"}>
      <div className={bandClass(band)} aria-hidden="true">
        {band.label !== "" && <span>{band.label}</span>}
      </div>
      <div className="rail" aria-hidden="true">
        <div className={`node tint${info.tint}`}>
          <TypeIcon name={info.icon} />
        </div>
      </div>
      <div className="main">
        <PlanCard row={row} types={types} outside={outside} />
      </div>
    </li>
  );
}

function AuxRow({ kind, band, children }: { kind: "gap" | "clear"; band: Band; children: ReactNode }) {
  return (
    <li className={`r ${kind}`}>
      <div className={bandClass(band)} aria-hidden="true" />
      <div className="rail" aria-hidden="true" />
      <div className="main">{children}</div>
    </li>
  );
}

function DayItem({ day, bands, types }: { day: Day; bands: { rows: Band[]; tail: Band }; types: CustomType[] }) {
  return (
    <li className="day">
      <div className="dayhead">
        <h3 tabIndex={-1} data-day={day.outside ? "outside" : day.date}>
          {day.outside ? (
            "Outside the trip dates"
          ) : (
            <>
              Day {day.index} <span>{dayShortLabel(day.date)}</span>
            </>
          )}
        </h3>
      </div>
      <ol className="plan" role="list">
        {day.rows.length === 0 && (
          <AuxRow kind="clear" band={bands.tail}>
            Nothing planned.
          </AuxRow>
        )}
        {day.rows.map((row, i) => (
          <PlanRow key={`${row.kind}-${row.item.id}`} row={row} band={bands.rows[i] ?? bands.tail} types={types} outside={day.outside} />
        ))}
        {day.gapAfter && (
          <AuxRow kind="gap" band={bands.tail}>
            <p className="gapnote">
              <TypeIcon name="gap" />
              No stay for the night of {dayShortLabel(day.date)}
            </p>
          </AuxRow>
        )}
      </ol>
    </li>
  );
}

function Days({ view }: { view: TripView }) {
  const days = buildTimeline(view);
  const bands = bandsFor(days);
  return (
    <ol className="days">
      {days.map((day, i) => {
        const b = bands[i];
        return b === undefined ? null : <DayItem key={day.outside ? "outside" : day.date} day={day} bands={b} types={view.types} />;
      })}
    </ol>
  );
}

const canEdit = (t: Trip) => t.role === "owner" || t.role === "editor";

// The status-line text for a write whose silent refetch failed, and the text announced when the refetch hit a session
// failure instead (never claims a refresh). A saved edit announces its own message in both cases.
function refreshFailedText(r: WriteResult): string {
  if (r.outcome === "saved") {
    return MSG_TRIP_SAVED_REFRESH_FAILED;
  }
  if (r.outcome === "kept_theirs" || r.outcome === "kept") {
    return MSG_TRIP_CONFLICT_REFRESH_FAILED;
  }
  return r.action === "delete" ? MSG_TRIP_DELETE_FAILED_REFRESH_FAILED : MSG_TRIP_SAVE_FAILED_REFRESH_FAILED;
}

function notRefreshedText(r: WriteResult): string {
  if (r.outcome === "saved") {
    return r.message;
  }
  if (r.outcome === "kept_theirs" || r.outcome === "kept") {
    return MSG_TRIP_CONFLICT_NOT_REFRESHED;
  }
  return r.action === "delete" ? MSG_TRIP_DELETE_FAILED_NOT_REFRESHED : MSG_TRIP_SAVE_FAILED_NOT_REFRESHED;
}

export function TripTimeline({ id, onDialogOpenChange }: { id: number; onDialogOpenChange: (open: boolean) => void }) {
  const { run, pageDown, setNotice } = useApi();
  const { flushRegionScroll, say } = useMessages();
  const [load, setLoad] = useState<Load>({ s: "loading" });
  const [status, setStatus] = useState("");
  // True while a refresh-failure line (and its Try again button) is up.
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [today] = useState(() => localISO(new Date()));
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const tryAgainRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef(false);
  // The unannounced outcome of the last write; read only when a refetch settles.
  const slotRef = useRef<WriteResult | null>(null);
  const retryingRef = useRef(false);
  const onOpenChangeRef = useRef(onDialogOpenChange);
  dialogRef.current = dialogOpen;
  onOpenChangeRef.current = onDialogOpenChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      slotRef.current = null;
      onOpenChangeRef.current(false);
    };
  }, []);

  useEffect(() => {
    onOpenChangeRef.current(dialogOpen);
  }, [dialogOpen]);

  // Every read takes the next sequence number, so a stale response never overwrites a newer one. A silent read keeps
  // the held view whatever happens; the initial read owns the loading, gone and error states.
  async function fetchView(mode: "initial" | "silent"): Promise<Settle> {
    seqRef.current += 1;
    const mine = seqRef.current;
    const res = await run(() => getTrip(id));
    const live = mountedRef.current && mine === seqRef.current;
    if (res.kind === "ok") {
      if (live) {
        const fresh = res.data;
        // Synchronous, so the Edit trip button a post-refetch focus step looks for is already rendered. The refetch
        // never replaces a trip with an older version than the one held (a patched save).
        flushSync(() => {
          setStatus("");
          setRefreshFailed(false);
          setLoad((prev) => {
            if (prev.s !== "ok" || mode === "initial") {
              return { s: "ok", view: fresh };
            }
            return { s: "ok", view: { ...fresh, trip: fresh.trip.version >= prev.view.trip.version ? fresh.trip : prev.view.trip } };
          });
        });
      }
      return live ? "ok" : "dropped";
    }
    if (live && mode === "initial") {
      setStatus("");
      setLoad(res.kind === "trip_not_found" ? { s: "gone" } : { s: "error", failure: res });
    }
    if (isSessionFailure(res)) {
      return live || mode === "initial" ? "session" : "dropped";
    }
    if (res.kind === "trip_not_found") {
      return live ? "gone" : "dropped";
    }
    return live ? "failed" : "dropped";
  }

  useEffect(() => {
    setStatus(LOADING);
    void settleInitial();
    // One load on mount (a different trip id remounts the screen); fetchView reads only refs, `id` and `run`.
  }, []);

  async function settleInitial() {
    const settled = await fetchView("initial");
    if (settled === "gone") {
      goneNow();
    }
  }

  // Focus still where the user left it: nothing focused, the h2, Edit trip or Try again.
  function focusUnmoved(): boolean {
    const a = document.activeElement;
    return a === null || a === document.body || a === headingRef.current || a === editRef.current || a === tryAgainRef.current;
  }

  // After a settled refetch, a failed one and gone: Edit trip when rendered, else the h2 (always the h2 when gone).
  function focusStep(headingOnly: boolean) {
    if (!mountedRef.current || dialogRef.current || !focusUnmoved()) {
      return;
    }
    (headingOnly ? headingRef.current : (editRef.current ?? headingRef.current))?.focus();
  }

  function goneNow() {
    slotRef.current = null;
    // Invalidate any fetch still in flight so it cannot paint a timeline over the gone block.
    seqRef.current += 1;
    flushSync(() => {
      setDialogOpen(false);
      setStatus("");
      setRefreshFailed(false);
      setLoad({ s: "gone" });
    });
    focusStep(true);
  }

  // The one place a silent refetch's result is acted on. `fromRetry` skips the focus step after a repeat failure
  // (focus stays on the Try again button).
  function afterSilent(settled: Settle, fromRetry: boolean) {
    if (settled === "dropped" || !mountedRef.current) {
      return;
    }
    const slot = slotRef.current;
    if (settled === "gone") {
      goneNow();
      return;
    }
    if (settled === "ok") {
      slotRef.current = null;
      if (slot !== null) {
        say(slot.message, undefined, slot.dialogKey ?? undefined);
      }
      focusStep(false);
      flushRegionScroll();
      return;
    }
    if (settled === "session") {
      slotRef.current = null;
      setStatus("");
      setRefreshFailed(false);
      if (slot !== null) {
        announce(setNotice, notRefreshedText(slot));
      }
      return;
    }
    if (slot !== null) {
      setStatus(refreshFailedText(slot));
      setRefreshFailed(true);
    }
    if (!fromRetry) {
      focusStep(false);
    }
  }

  async function onChanged(result: WriteResult) {
    if (result.action === "delete" && result.outcome === "saved") {
      flushSync(() => setDialogOpen(false));
      announce(setNotice, result.message);
      window.location.hash = hrefFor({ name: "trips" });
      return;
    }
    if (result.outcome === "saved" && result.trip !== null) {
      const saved = result.trip;
      flushSync(() => {
        setLoad((prev) => (prev.s === "ok" ? { s: "ok", view: { ...prev.view, trip: saved } } : prev));
        setDialogOpen(false);
      });
    } else {
      flushSync(() => setDialogOpen(false));
    }
    slotRef.current = result;
    afterSilent(await fetchView("silent"), false);
  }

  const { submit } = useTripWrites({
    onChanged,
    onGone: goneNow,
    refreshedMessage: { edit: MSG_TRIP_SAVE_FAILED, delete: MSG_TRIP_DELETE_FAILED },
  });

  async function refreshAgain() {
    if (retryingRef.current) {
      return;
    }
    retryingRef.current = true;
    setStatus(RETRYING);
    try {
      afterSilent(await fetchView("silent"), true);
    } finally {
      retryingRef.current = false;
    }
  }

  async function retry() {
    setLoad({ s: "loading" });
    setStatus(LOADING);
    const settled = await fetchView("initial");
    if (settled === "gone") {
      goneNow();
      return;
    }
    if (settled === "ok" && mountedRef.current && document.activeElement === document.body) {
      headingRef.current?.focus();
    }
  }

  function openEdit() {
    if (pageDown) {
      return;
    }
    setDialogOpen(true);
  }

  function renderBody() {
    if (load.s !== "ok" && pageDown) {
      return <p className="status">{PLACEHOLDER}</p>;
    }
    if (load.s === "loading") {
      return (
        <div aria-hidden="true">
          <div className="skeleton" />
          <div className="skeleton" />
          <div className="skeleton" />
        </div>
      );
    }
    if (load.s === "gone") {
      return (
        <div className="emptystate" role="alert">
          <p>{MSG_TRIP_GONE}</p>
          <p>
            <a className="button secondary" href={hrefFor({ name: "trips" })}>
              Back to your trips
            </a>
          </p>
        </div>
      );
    }
    if (load.s === "error") {
      return (
        <div className="alert" role="alert">
          <p>
            <strong>Couldn't load this trip.</strong> {failureText(load.failure.kind)}
          </p>
          <button className="secondary" type="button" onClick={() => void retry()}>
            Try again
          </button>
        </div>
      );
    }
    if (load.view.items.length === 0) {
      return (
        <div className="emptystate">
          <p>
            <b>Nothing planned yet.</b>
          </p>
          <p className="hint">Plans added to this trip will show here, day by day.</p>
        </div>
      );
    }
    return (
      <>
        <Legend types={load.view.types} />
        <Days view={load.view} />
      </>
    );
  }

  const trip = load.s === "ok" ? load.view.trip : null;
  return (
    <>
      <a className="back" href={hrefFor({ name: "trips" })}>
        ‹ All trips
      </a>
      <div className="triphead">
        <div>
          <h2 data-screen-h tabIndex={-1} ref={headingRef}>
            {trip === null ? "Trip" : trip.name}
          </h2>
          {trip !== null && (
            <p className="meta">
              {formatRange(trip.start_date, trip.end_date, today)} · {dayLabel(dayCount(trip.start_date, trip.end_date))} ·{" "}
              {zoneCity(trip.time_zone)} time
            </p>
          )}
        </div>
        {trip !== null && canEdit(trip) && (
          <button
            className="secondary"
            type="button"
            ref={editRef}
            aria-disabled={pageDown ? "true" : undefined}
            onClick={openEdit}
          >
            Edit trip
          </button>
        )}
      </div>
      <Notices />
      <p className="loading" role="status">
        {status}
      </p>
      {refreshFailed && (
        <button
          className="secondary"
          type="button"
          ref={tryAgainRef}
          aria-busy={status === RETRYING ? "true" : undefined}
          onClick={() => void refreshAgain()}
        >
          Try again
        </button>
      )}
      {renderBody()}
      {dialogOpen && trip !== null && <TripDialog key={`edit-${trip.id}`} trip={trip} onSubmit={submit} onClose={() => setDialogOpen(false)} />}
    </>
  );
}
