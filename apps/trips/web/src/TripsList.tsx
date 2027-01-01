import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { listTrips } from "./api";
import type { Failure, Trip, TripRole } from "./api";
import { useApi } from "./apiContext";
import { dayCount, dayLabel, formatRange, localISO, relativeChip, tripCount, tripPhase } from "./dates";
import { zoneLabel } from "./zones";
import {
  announce,
  failureText,
  isSessionFailure,
  MSG_TRIP_CONFLICT_NOT_REFRESHED,
  MSG_TRIP_CONFLICT_REFRESH_FAILED,
  MSG_UNSHARED,
} from "./messages";
import { useMessages } from "./messageStore";
import { Notices } from "./Notices";
import { allows } from "./roles";
import { hrefFor } from "./route";
import { TripAccessProvider, useTripAccess } from "./tripAccess";
import { TripDialog } from "./TripDialog";
import { useTripWrites } from "./useTripWrites";
import type { WriteResult } from "./useTripWrites";

type Load = { s: "loading" } | { s: "ok"; trips: Trip[] } | { s: "error"; failure: Failure };
type DialogState = null | { mode: "create" } | { mode: "edit"; trip: Trip };
// How a list fetch ended: dropped means a newer fetch or local change superseded it (or TripsList unmounted).
type Settle = "ok" | "failed" | "session" | "dropped";

const PLACEHOLDER = "Your trips are unavailable until you reload.";

function sortTrips(trips: Trip[]): Trip[] {
  return [...trips].sort((a, b) => (a.start_date < b.start_date ? -1 : a.start_date > b.start_date ? 1 : a.id - b.id));
}

function TripIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="3" y="7" width="18" height="13" rx="3" />
      <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M3 13h18" />
    </svg>
  );
}

// The trips list: it mounts its own access provider, so its role and `lost` entries live and die with the screen.
export function TripsList(props: { onDialogOpenChange: (open: boolean) => void }) {
  return (
    <TripAccessProvider>
      <TripsScreen {...props} />
    </TripAccessProvider>
  );
}

function TripsScreen({ onDialogOpenChange }: { onDialogOpenChange: (open: boolean) => void }) {
  const { run, pageDown, setNotice } = useApi();
  const tripAccess = useTripAccess();
  const { flushRegionScroll, say } = useMessages();
  const [load, setLoad] = useState<Load>({ s: "loading" });
  const [dialog, setDialog] = useState<DialogState>(null);
  const [pastOpen, setPastOpen] = useState(false);
  const [today, setToday] = useState(() => localISO(new Date()));

  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const sectionRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openerRef = useRef<Element | null>(null);
  const dialogRef = useRef<DialogState>(null);
  const tripsRef = useRef<Trip[]>([]);
  const todayRef = useRef(today);
  const onOpenChangeRef = useRef(onDialogOpenChange);
  dialogRef.current = dialog;
  tripsRef.current = load.s === "ok" ? load.trips : [];
  todayRef.current = today;
  onOpenChangeRef.current = onDialogOpenChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onOpenChangeRef.current(false);
    };
  }, []);

  useEffect(() => {
    onOpenChangeRef.current(dialog !== null);
  }, [dialog]);

  // "Today" is the browser's local date, recomputed when the page comes back so chips update after midnight.
  useEffect(() => {
    const refresh = () => setToday(localISO(new Date()));
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  // Every list read takes the next sequence number, so a stale response never overwrites a newer one or a local
  // write. A silent fetch leaves the rows on screen whatever happens.
  async function fetchList(mode: "initial" | "silent"): Promise<Settle> {
    seqRef.current += 1;
    const mine = seqRef.current;
    const res = await run(() => listTrips());
    const live = mountedRef.current && mine === seqRef.current;
    if (res.kind === "ok") {
      if (live) {
        // Synchronous, so the rows a post-refetch focus step looks for are already rendered.
        flushSync(() => {
          setLoad({ s: "ok", trips: sortTrips(res.data) });
          tripAccess.seedList(res.data);
        });
      }
      return live ? "ok" : "dropped";
    }
    if (live && mode === "initial") {
      setLoad({ s: "error", failure: res });
    }
    if (isSessionFailure(res)) {
      return "session";
    }
    return live ? "failed" : "dropped";
  }

  useEffect(() => {
    void fetchList("initial");
    // One load on mount; fetchList reads only refs and `run`.
  }, []);

  function focusHeading() {
    headingRef.current?.focus();
  }

  // Focus still where the user left it: nothing focused, the heading, or the closed dialog's opener.
  function focusUnmoved(): boolean {
    const a = document.activeElement;
    return a === null || a === document.body || a === headingRef.current || a === openerRef.current;
  }

  // The row's Edit button when it is rendered and has one (opening the closed Past group first), else the heading.
  function focusRowOrHeading(id: number) {
    const trip = tripsRef.current.find((t) => t.id === id);
    // tripsRef holds the load just seeded into the provider, so its role is the current one (this closure may predate it).
    if (trip !== undefined && allows(trip.role, "edit_trip")) {
      if (tripPhase(trip.start_date, trip.end_date, todayRef.current) === "past") {
        flushSync(() => setPastOpen(true));
      }
      const btn = sectionRef.current?.querySelector<HTMLElement>(`button[data-edit="${trip.id}"]`);
      if (btn) {
        btn.focus();
        return;
      }
    }
    focusHeading();
  }

  // Close the dialog, refetch silently, then announce and focus once it settles. A session failure in the refetch
  // leaves the notice and focus to App's banner (a "list has been refreshed" notice would be false).
  async function closeAndRefresh(result: WriteResult) {
    const trip = result.trip;
    const conflict = result.outcome === "kept" || result.outcome === "kept_theirs";
    flushSync(() => setDialog(null));
    const settled = await fetchList("silent");
    if (settled === "session") {
      // A conflict choice never claims a refresh it did not get.
      if (conflict) {
        announce(setNotice, MSG_TRIP_CONFLICT_NOT_REFRESHED);
      }
      return;
    }
    if (conflict && settled === "failed") {
      announce(setNotice, MSG_TRIP_CONFLICT_REFRESH_FAILED);
    } else {
      say(result.message, undefined, result.dialogKey ?? undefined);
    }
    if (!mountedRef.current) {
      return;
    }
    if (dialogRef.current === null && focusUnmoved()) {
      if (settled === "failed" || trip === null) {
        focusHeading();
      } else {
        focusRowOrHeading(trip.id);
      }
    }
    flushRegionScroll();
  }

  // The trip was lost while its dialog was open: the way out closes the dialog, refetches the list (which drops the trip)
  // and says why, with focus on the heading.
  async function closeLost() {
    await closeAndRefresh({ action: "reload", outcome: "failed", trip: null, message: MSG_UNSHARED, dialogKey: null });
  }

  function lostDialog(): boolean {
    return dialogRef.current?.mode === "edit" && tripAccess.isLost(dialogRef.current.trip.id);
  }

  function closeDialog() {
    if (lostDialog()) {
      void closeLost();
      return;
    }
    setDialog(null);
  }

  async function onChanged(result: WriteResult) {
    if (lostDialog()) {
      await closeLost();
      return;
    }
    if (result.outcome !== "saved") {
      await closeAndRefresh(result);
      return;
    }
    // A local write supersedes any fetch still in flight.
    seqRef.current += 1;
    const saved = result.trip;
    flushSync(() => {
      setLoad((prev) => {
        if (prev.s !== "ok") {
          return prev;
        }
        if (result.action === "delete" && saved !== null) {
          return { s: "ok", trips: prev.trips.filter((t) => t.id !== saved.id) };
        }
        if (result.action === "delete" || saved === null) {
          return prev;
        }
        const rest = prev.trips.filter((t) => t.id !== saved.id);
        return { s: "ok", trips: sortTrips([...rest, saved]) };
      });
      setDialog(null);
    });
    say(result.message, undefined, result.dialogKey ?? undefined);
    if (mountedRef.current && dialogRef.current === null) {
      if (result.action === "delete" || saved === null) {
        focusHeading();
      } else {
        focusRowOrHeading(saved.id);
      }
    }
    flushRegionScroll();
  }

  const { submit } = useTripWrites({ surface: "list", onChanged });

  // The trip's current role: the provider's (it follows a refetch after a downgrade), else the list row's.
  function roleNow(t: Trip): TripRole {
    return tripAccess.roleFor(t.id, t.role);
  }

  function openDialog(next: NonNullable<DialogState>) {
    if (pageDown) {
      return;
    }
    openerRef.current = document.activeElement;
    setDialog(next);
  }

  async function retry() {
    setLoad({ s: "loading" });
    const settled = await fetchList("initial");
    if (settled === "session") {
      return;
    }
    if (mountedRef.current && dialogRef.current === null && document.activeElement === document.body) {
      focusHeading();
    }
  }

  function renderRow(t: Trip) {
    const phase = tripPhase(t.start_date, t.end_date, today);
    const rel = phase === "upcoming" ? relativeChip(t.start_date, today) : null;
    return (
      <li key={t.id}>
        <span className={`tile tint${t.id % 6}`} aria-hidden="true">
          <TripIcon />
        </span>
        <div className="pinfo">
          <strong>
            <a className="tripname" href={hrefFor({ name: "trip", id: t.id })}>
              {t.name}
            </a>
          </strong>
          <div className="meta">
            <span>{formatRange(t.start_date, t.end_date, today)}</span> · <span>{dayLabel(dayCount(t.start_date, t.end_date))}</span> ·{" "}
            <span>{zoneLabel(t.time_zone)}</span>
          </div>
        </div>
        <div className="chips">
          {phase === "now" && <span className="chip today">Now</span>}
          {rel !== null && <span className={rel.soon ? "chip soon" : "chip"}>{rel.text}</span>}
          {phase === "past" && <span className="chip">Ended</span>}
          {roleNow(t) === "editor" && <span className="chip">Editor</span>}
          {roleNow(t) === "viewer" && <span className="chip">Viewer</span>}
        </div>
        {allows(roleNow(t), "edit_trip") && (
          <button
            className="secondary rowedit"
            type="button"
            data-edit={t.id}
            aria-label={`Edit ${t.name}`}
            aria-disabled={pageDown ? "true" : undefined}
            onClick={() => openDialog({ mode: "edit", trip: t })}
          >
            Edit
          </button>
        )}
      </li>
    );
  }

  function renderBody() {
    if (load.s !== "ok" && pageDown) {
      return <p className="status">{PLACEHOLDER}</p>;
    }
    if (load.s === "loading") {
      return (
        <>
          <p className="loading" role="status">
            Loading trips…
          </p>
          <ul className="items skeletons" aria-hidden="true">
            <li>
              <div className="skeleton w1" />
            </li>
            <li>
              <div className="skeleton w2" />
            </li>
            <li>
              <div className="skeleton w3" />
            </li>
          </ul>
        </>
      );
    }
    if (load.s === "error") {
      return (
        <div className="alert" role="alert">
          <p>
            <strong>Couldn't load your trips.</strong> {failureText(load.failure.kind)}
          </p>
          <button className="secondary" type="button" onClick={() => void retry()}>
            Try again
          </button>
        </div>
      );
    }
    if (load.trips.length === 0) {
      return (
        <div className="emptystate">
          <p className="display">No trips yet.</p>
          <p className="empty">Plan your first trip and share it with the people coming.</p>
          <button className="primary" type="button" aria-disabled={pageDown ? "true" : undefined} onClick={() => openDialog({ mode: "create" })}>
            Create a trip
          </button>
        </div>
      );
    }
    const upcoming = load.trips.filter((t) => tripPhase(t.start_date, t.end_date, today) !== "past");
    const past = load.trips.filter((t) => tripPhase(t.start_date, t.end_date, today) === "past");
    return (
      <div>
        <p className="meta">{tripCount(load.trips.length)}</p>
        {upcoming.length > 0 ? (
          <>
            <h3 className="group">Now and coming up</h3>
            <ul className="items trips">{upcoming.map(renderRow)}</ul>
          </>
        ) : (
          <p className="empty">No upcoming trips.</p>
        )}
        {past.length > 0 && (
          <details className="past" open={pastOpen} onToggle={(e) => setPastOpen(e.currentTarget.open)}>
            <summary>{`Past · ${past.length}`}</summary>
            <ul className="items trips">{past.map(renderRow)}</ul>
          </details>
        )}
      </div>
    );
  }

  const showNew = load.s === "ok" && load.trips.length > 0;

  return (
    <section aria-labelledby="trips-h" ref={sectionRef}>
      <div className="row heading">
        <h2 id="trips-h" data-screen-h tabIndex={-1} ref={headingRef}>
          Your trips
        </h2>
        {showNew && (
          <button className="primary" type="button" aria-disabled={pageDown ? "true" : undefined} onClick={() => openDialog({ mode: "create" })}>
            New trip
          </button>
        )}
      </div>
      <Notices />
      {renderBody()}
      {dialog !== null && (
        <TripDialog
          key={dialog.mode === "edit" ? `edit-${dialog.trip.id}` : "create"}
          trip={dialog.mode === "edit" ? dialog.trip : undefined}
          accessFocus={headingRef}
          onSubmit={submit}
          onClose={closeDialog}
        />
      )}
    </section>
  );
}
