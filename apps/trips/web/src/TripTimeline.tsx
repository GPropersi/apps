import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { getTrip } from "./api";
import type { CustomType, Failure, Item, Trip, TripMember, TripRole, TripView } from "./api";
import { useApi } from "./apiContext";
import { dayCount, dayLabel, dayShortLabel, formatRange, localISO, plural } from "./dates";
import {
  announce,
  failureText,
  isSessionFailure,
  itemChangedElsewhereRefreshFailedText,
  itemRefreshFailedText,
  MSG_DRAFT_WHY,
  MSG_ITEM_NOT_REFRESHED,
  MSG_TYPE_NOT_REFRESHED,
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
  MSG_UNSHARED,
} from "./messages";
import { mapsUrl } from "./maps";
import { useMessages } from "./messageStore";
import { Notices } from "./Notices";
import { allows } from "./roles";
import { hrefFor } from "./route";
import { TripAccessProvider, useTripAccess } from "./tripAccess";
import { bandsFor, buildTimeline, travelLine, zoneCity } from "./timeline";
import type { Band, Day, Row } from "./timeline";
import { BUILTIN_ORDER, builtinInfo, customInfo, typeInfo } from "./typeInfo";
import type { TypeInfo } from "./typeInfo";
import { ItemDialog } from "./ItemDialog";
import type { ItemResult } from "./ItemDialog";
import { ShareDialog } from "./ShareDialog";
import { TripDialog } from "./TripDialog";
import { TypeIcon } from "./TypeIcon";
import { TypesDialog } from "./TypesDialog";
import type { TypeChange, TypeNote } from "./TypesDialog";
import { useItemWrites } from "./useItemWrites";
import type { ItemPatch } from "./useItemWrites";
import { useTypeWrites } from "./useTypeWrites";
import type { TypePatch } from "./useTypeWrites";
import { useTripWrites } from "./useTripWrites";
import type { WriteResult } from "./useTripWrites";

// The item dialog that is open: `item` is absent for add; `day` is the heading the item sat under when it opened.
type ItemDlg = { item?: Item; day: string | null; seq: number };

// What the page does with focus after the refetch behind an item dialog settles ok.
type ItemFocus = { day: string | null; itemId: number | null; moved: boolean };

// The unannounced outcome of the last write, parked until its refetch settles (trip writes and item writes alike).
type Parked = { message: string; dialogKey: number | null; refreshFailed: string; notRefreshed: string; focus: ItemFocus | null };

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

// Edit controls for the cards: absent for viewers (`onEdit` undefined).
type CardEdit = { onEdit: ((item: Item) => void) | undefined; disabled: boolean };

function editName(row: Row): string {
  if (row.kind === "checkin") {
    return `Edit ${row.item.title}, check in`;
  }
  return row.kind === "checkout" ? `Edit ${row.item.title}, check out` : `Edit ${row.item.title}`;
}

function PlanCard({ row, types, outside, edit }: { row: Row; types: CustomType[]; outside: boolean; edit: CardEdit }) {
  const { item } = row;
  const onEdit = edit.onEdit;
  const hasMaps = row.kind !== "checkout" && item.address.trim() !== "";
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
      {(hasMaps || onEdit !== undefined) && (
        <div className="cardactions">
          {hasMaps && (
            <a className="maps" href={mapsUrl(item.address)} target="_blank" rel="noopener noreferrer">
              <TypeIcon name="pin" />
              Open in maps
              <span className="sr-only">: {item.title} (opens in a new tab)</span>
            </a>
          )}
          {onEdit !== undefined && (
            <button
              className="secondary cardedit"
              type="button"
              aria-label={editName(row)}
              aria-disabled={edit.disabled ? "true" : undefined}
              data-edit-item={item.id}
              data-edit-row={row.kind}
              onClick={() => onEdit(item)}
            >
              Edit
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function PlanRow({ row, band, types, outside, edit }: { row: Row; band: Band; types: CustomType[]; outside: boolean; edit: CardEdit }) {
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
        <PlanCard row={row} types={types} outside={outside} edit={edit} />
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

function DayItem({ day, bands, types, edit }: { day: Day; bands: { rows: Band[]; tail: Band }; types: CustomType[]; edit: CardEdit }) {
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
          <PlanRow key={`${row.kind}-${row.item.id}`} row={row} band={bands.rows[i] ?? bands.tail} types={types} outside={day.outside} edit={edit} />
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

function Days({ view, edit }: { view: TripView; edit: CardEdit }) {
  const days = buildTimeline(view);
  const bands = bandsFor(days);
  return (
    <ol className="days">
      {days.map((day, i) => {
        const b = bands[i];
        return b === undefined ? null : <DayItem key={day.outside ? "outside" : day.date} day={day} bands={b} types={view.types} edit={edit} />;
      })}
    </ol>
  );
}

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

function parkTrip(r: WriteResult): Parked {
  return { message: r.message, dialogKey: r.dialogKey, refreshFailed: refreshFailedText(r), notRefreshed: notRefreshedText(r), focus: null };
}

// A draft (any status but active) cannot be shared; its button is aria-disabled and opens nothing.
function isDraft(t: Trip): boolean {
  return t.status !== "active";
}

// The day heading an item sits under: its start date, or "outside" when that is not a day of the trip.
function dayKey(item: Item, trip: Trip): string {
  return item.start_date >= trip.start_date && item.start_date <= trip.end_date ? item.start_date : "outside";
}

function applyPatch(view: TripView, patch: ItemPatch): TripView {
  if (patch.kind === "deleted") {
    return { ...view, items: view.items.filter((i) => i.id !== patch.id) };
  }
  const has = view.items.some((i) => i.id === patch.item.id);
  return { ...view, items: has ? view.items.map((i) => (i.id === patch.item.id ? patch.item : i)) : [...view.items, patch.item] };
}

function applyTypePatch(view: TripView, patch: TypePatch): TripView {
  if (patch.kind === "deleted") {
    return { ...view, types: view.types.filter((t) => t.id !== patch.id) };
  }
  const has = view.types.some((t) => t.id === patch.type.id);
  return { ...view, types: has ? view.types.map((t) => (t.id === patch.type.id ? patch.type : t)) : [...view.types, patch.type] };
}

const SHARED_LIST_MAX = 3;

// "Shared with a, b, c and 2 more" for the owner (nobody else on the trip: no line); "Shared by <owner> · [role]" for
// everyone else. The role is the provider's, so a downgraded person never sees an Editor chip.
function sharedWithLine(members: TripMember[], role: TripRole): ReactNode {
  if (role === "owner") {
    const others = members.filter((m) => m.role !== "owner").map((m) => m.email);
    if (others.length === 0) {
      return null;
    }
    const shown = others.slice(0, SHARED_LIST_MAX).join(", ");
    const more = others.length - SHARED_LIST_MAX;
    return <p className="sharedwith">{more > 0 ? `Shared with ${shown} and ${more} more` : `Shared with ${shown}`}</p>;
  }
  const owner = members.find((m) => m.role === "owner");
  if (owner === undefined) {
    return null;
  }
  return (
    <p className="sharedwith">
      {`Shared by ${owner.email} · `}
      <span className="chip">{role === "editor" ? "Editor" : "Viewer"}</span>
    </p>
  );
}

function dayHeading(day: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`h3[data-day="${day}"]`);
}

function moveFocus(el: HTMLElement) {
  el.focus();
  el.scrollIntoView?.({ block: "nearest" });
}

// The trip page: it mounts its own access provider, so its role and `lost` entries live and die with the screen.
export function TripTimeline(props: { id: number; onDialogOpenChange: (open: boolean) => void }) {
  return (
    <TripAccessProvider>
      <TripScreen {...props} />
    </TripAccessProvider>
  );
}

function TripScreen({ id, onDialogOpenChange }: { id: number; onDialogOpenChange: (open: boolean) => void }) {
  const { run, pageDown, setNotice } = useApi();
  const tripAccess = useTripAccess();
  const { currentDialogKey, flushRegionScroll, say, sayAfterRoute } = useMessages();
  const [load, setLoad] = useState<Load>({ s: "loading" });
  const [status, setStatus] = useState("");
  // True while a refresh-failure line (and its Try again button) is up.
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [tripDialogOpen, setTripDialogOpen] = useState(false);
  const [itemDlg, setItemDlg] = useState<ItemDlg | null>(null);
  const [typesOpen, setTypesOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  // A text for the open Types dialog's slot (its refetch failed); a higher seq is newer.
  const [typeNote, setTypeNote] = useState<TypeNote | null>(null);
  const [today] = useState(() => localISO(new Date()));
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const editRef = useRef<HTMLButtonElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const typesRef = useRef<HTMLButtonElement>(null);
  const shareRef = useRef<HTMLButtonElement>(null);
  const typesOpenRef = useRef(false);
  const typeNoteSeqRef = useRef(0);
  const typePatchRef = useRef<TypePatch | null>(null);
  const tryAgainRef = useRef<HTMLButtonElement>(null);
  const fallbackRef = useRef<HTMLElement | null>(null);
  const dialogRef = useRef(false);
  const loadRef = useRef(load);
  const itemDlgRef = useRef(itemDlg);
  const itemSeqRef = useRef(0);
  // The record a successful item write returned (or the id it removed), applied to the held view when the dialog closes.
  const patchRef = useRef<ItemPatch | null>(null);
  // The unannounced outcome of the last write; read only when a refetch settles.
  const slotRef = useRef<Parked | null>(null);
  const retryingRef = useRef(false);
  const onOpenChangeRef = useRef(onDialogOpenChange);
  // One flag for every trip-page dialog (trip, item, types, share): the focus steps and onDialogOpenChange read it.
  const dialogOpen = tripDialogOpen || itemDlg !== null || typesOpen || shareOpen;
  dialogRef.current = dialogOpen;
  typesOpenRef.current = typesOpen;
  loadRef.current = load;
  itemDlgRef.current = itemDlg;
  onOpenChangeRef.current = onDialogOpenChange;
  const closeItemRef = useRef(closeItem);
  closeItemRef.current = closeItem;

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
        // The role is seeded in the same flush, so the first render after a load already reads it.
        flushSync(() => {
          setStatus("");
          setRefreshFailed(false);
          setLoad((prev) => {
            if (prev.s !== "ok" || mode === "initial") {
              return { s: "ok", view: fresh };
            }
            return { s: "ok", view: { ...fresh, trip: fresh.trip.version >= prev.view.trip.version ? fresh.trip : prev.view.trip } };
          });
          tripAccess.seed(id, fresh.trip.role);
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
      tripGone();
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

  // Forgets everything held for a write or fetch in flight: the parked outcome, the parked patches, and (by taking the
  // next sequence number) any fetch still running, so it cannot paint a timeline over a gone block.
  function dropHeldState() {
    slotRef.current = null;
    seqRef.current += 1;
    patchRef.current = null;
    typePatchRef.current = null;
  }

  // No dialog is open: the page shows its gone block and takes focus.
  function showGone() {
    dropHeldState();
    flushSync(() => {
      setStatus("");
      setRefreshFailed(false);
      setLoad({ s: "gone" });
    });
    focusStep(true);
  }

  // Every read that finds the trip gone (the first load, the silent refetch, Try again). With a dialog open the dialog stays
  // with its input and `lost` is recorded (its reason replaces the Save control); the held state is dropped so no outcome
  // message and no stale fetch reaches the person. With none open the gone block shows.
  function tripGone() {
    if (!dialogRef.current) {
      showGone();
      return;
    }
    tripAccess.markLost(id);
    dropHeldState();
  }

  // The way out of a dialog that was open when the trip was lost: back to the trips list, saying why once it shows.
  function leaveLost() {
    flushSync(() => {
      setTripDialogOpen(false);
      setItemDlg(null);
      setTypesOpen(false);
      setShareOpen(false);
    });
    dropHeldState();
    sayAfterRoute(MSG_UNSHARED);
    window.location.hash = hrefFor({ name: "trips" });
  }

  // After an item dialog's refetch settled ok: put focus where the person's work went. Never touches focus while a
  // dialog is open, nor after the person moved it into the page themselves.
  function itemFocusStep(f: ItemFocus) {
    if (!mountedRef.current || dialogRef.current) {
      return;
    }
    const a = document.activeElement;
    const lost = a === null || a === document.body || !a.isConnected;
    if (f.moved && f.itemId !== null) {
      const oldHeading = f.day === null ? null : dayHeading(f.day);
      if (!lost && a !== oldHeading) {
        return;
      }
      const edit = document.querySelector<HTMLElement>(`[data-edit-item="${f.itemId}"]:not([data-edit-row="checkout"])`);
      if (edit !== null) {
        moveFocus(edit);
        return;
      }
    }
    if (!lost) {
      return;
    }
    const target =
      (f.day === null ? null : dayHeading(f.day)) ??
      document.querySelector<HTMLElement>("h3[data-day]") ??
      document.querySelector<HTMLElement>("[data-empty-add]") ??
      headingRef.current;
    if (target !== null) {
      moveFocus(target);
    }
  }

  // The one place a silent refetch's result is acted on. `fromRetry` skips the focus step after a repeat failure
  // (focus stays on the Try again button).
  function afterSilent(settled: Settle, fromRetry: boolean) {
    if (settled === "dropped" || !mountedRef.current) {
      return;
    }
    const slot = slotRef.current;
    if (settled === "gone") {
      tripGone();
      return;
    }
    if (settled === "ok") {
      slotRef.current = null;
      if (slot !== null) {
        say(slot.message, undefined, slot.dialogKey ?? undefined);
        if (slot.focus !== null) {
          itemFocusStep(slot.focus);
        }
      }
      focusStep(false);
      flushRegionScroll();
      return;
    }
    if (settled === "session") {
      slotRef.current = null;
      setStatus("");
      setRefreshFailed(false);
      if (slot !== null && typesOpenRef.current) {
        showTypeNote(slot.notRefreshed);
      } else if (slot !== null) {
        announce(setNotice, slot.notRefreshed);
      }
      return;
    }
    if (slot !== null) {
      setStatus(slot.refreshFailed);
      setRefreshFailed(true);
      if (typesOpenRef.current) {
        showTypeNote(slot.refreshFailed);
      }
    }
    if (!fromRetry) {
      focusStep(false);
    }
  }

  function showTypeNote(text: string) {
    typeNoteSeqRef.current += 1;
    setTypeNote({ text, seq: typeNoteSeqRef.current });
  }

  // A Types dialog outcome that returned to its list: the held view takes the write's result, the outcome message is
  // parked and a silent refetch follows; afterSilent posts the message into the dialog's slot (or the region once closed).
  async function onTypesChanged(change: TypeChange) {
    const held = loadRef.current;
    if (tripAccess.isLost(id)) {
      leaveLost();
      return;
    }
    if (held.s !== "ok") {
      return;
    }
    const dialogKey = currentDialogKey();
    const patch = typePatchRef.current;
    typePatchRef.current = null;
    if (patch !== null) {
      flushSync(() => setLoad((prev) => (prev.s === "ok" ? { s: "ok", view: applyTypePatch(prev.view, patch) } : prev)));
    }
    slotRef.current = {
      message: change.message,
      dialogKey,
      // A write that succeeded keeps its own text; an outcome that wrote nothing never claims a server state it did not see.
      refreshFailed: patch === null ? itemChangedElsewhereRefreshFailedText(change.name) : itemRefreshFailedText(change.name),
      notRefreshed: patch === null ? MSG_TYPE_NOT_REFRESHED : change.message,
      focus: null,
    };
    afterSilent(await fetchView("silent"), false);
  }

  async function onChanged(result: WriteResult) {
    if (tripAccess.isLost(id)) {
      leaveLost();
      return;
    }
    if (result.action === "delete" && result.outcome === "saved") {
      flushSync(() => setTripDialogOpen(false));
      announce(setNotice, result.message);
      window.location.hash = hrefFor({ name: "trips" });
      return;
    }
    if (result.outcome === "saved" && result.trip !== null) {
      const saved = result.trip;
      flushSync(() => {
        setLoad((prev) => (prev.s === "ok" ? { s: "ok", view: { ...prev.view, trip: saved } } : prev));
        tripAccess.seed(saved.id, saved.role);
        setTripDialogOpen(false);
      });
    } else {
      flushSync(() => setTripDialogOpen(false));
    }
    slotRef.current = parkTrip(result);
    afterSilent(await fetchView("silent"), false);
  }

  // The item dialog closed. Undefined (Cancel, Discard, Escape) just closes it. Otherwise the outcome message is parked, the
  // held view takes the write's result and a silent refetch follows; afterSilent posts the message and moves focus.
  async function closeItem(result?: ItemResult) {
    const dlg = itemDlgRef.current;
    const held = loadRef.current;
    if (tripAccess.isLost(id)) {
      leaveLost();
      return;
    }
    if (result === undefined || !result.refresh || dlg === null || held.s !== "ok") {
      flushSync(() => setItemDlg(null));
      return;
    }
    // Read before the dialog unmounts: the key of the dialog that started the write.
    const dialogKey = currentDialogKey();
    const patch = patchRef.current;
    patchRef.current = null;
    const itemId = patch?.kind === "saved" ? patch.item.id : (dlg.item?.id ?? null);
    const title = patch?.kind === "saved" ? patch.item.title : (dlg.item?.title ?? "This plan");
    const moved = dlg.item !== undefined && patch?.kind === "saved" && dayKey(patch.item, held.view.trip) !== dlg.day;
    flushSync(() => {
      if (patch !== null) {
        setLoad((prev) => (prev.s === "ok" ? { s: "ok", view: applyPatch(prev.view, patch) } : prev));
      }
      setItemDlg(null);
    });
    slotRef.current = {
      message: result.message,
      dialogKey,
      // A write that succeeded keeps its own text; an outcome that wrote nothing never claims a server state it did not see.
      refreshFailed: patch === null ? itemChangedElsewhereRefreshFailedText(title) : itemRefreshFailedText(title),
      notRefreshed: patch === null ? MSG_ITEM_NOT_REFRESHED : result.message,
      focus: { day: dlg.day, itemId, moved },
    };
    afterSilent(await fetchView("silent"), false);
  }

  const { submit } = useTripWrites({
    surface: "page",
    onChanged,
    refreshedMessage: { edit: MSG_TRIP_SAVE_FAILED, delete: MSG_TRIP_DELETE_FAILED },
  });

  const { submit: submitItem } = useItemWrites({
    tripId: id,
    onWritten: (patch) => {
      patchRef.current = patch;
    },
  });

  const { submit: submitType } = useTypeWrites({
    tripId: id,
    onWritten: (patch) => {
      typePatchRef.current = patch;
    },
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
      tripGone();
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
    setTripDialogOpen(true);
  }

  function openAdd() {
    if (pageDown) {
      return;
    }
    patchRef.current = null;
    fallbackRef.current = addRef.current;
    itemSeqRef.current += 1;
    setItemDlg({ day: null, seq: itemSeqRef.current });
  }

  function openTypes() {
    if (pageDown) {
      return;
    }
    typePatchRef.current = null;
    setTypeNote(null);
    setTypesOpen(true);
  }

  function openShare() {
    const held = loadRef.current;
    if (pageDown || held.s !== "ok" || isDraft(held.view.trip)) {
      return;
    }
    setShareOpen(true);
  }

  // A share write answered with the full people list: the held view takes it in place (no refetch).
  function patchMembers(members: TripMember[]) {
    setLoad((prev) => (prev.s === "ok" ? { s: "ok", view: { ...prev.view, members } } : prev));
  }

  function openItemEdit(item: Item) {
    const held = loadRef.current;
    if (pageDown || held.s !== "ok") {
      return;
    }
    const day = dayKey(item, held.view.trip);
    patchRef.current = null;
    fallbackRef.current = dayHeading(day);
    itemSeqRef.current += 1;
    setItemDlg({ item, day, seq: itemSeqRef.current });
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
          {allows(tripAccess.roleFor(load.view.trip.id, load.view.trip.role), "edit_plan") && (
            <p>
              <button
                className="primary"
                type="button"
                data-empty-add
                aria-label="Add item (first plan)"
                aria-disabled={pageDown ? "true" : undefined}
                onClick={openAdd}
              >
                <TypeIcon name="plus" />
                Add item
              </button>
            </p>
          )}
        </div>
      );
    }
    const edit: CardEdit = { onEdit: allows(tripAccess.roleFor(load.view.trip.id, load.view.trip.role), "edit_plan") ? openItemEdit : undefined, disabled: pageDown };
    return (
      <>
        <Legend types={load.view.types} />
        <Days view={load.view} edit={edit} />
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
          {trip !== null && load.s === "ok" && sharedWithLine(load.view.members, tripAccess.roleFor(trip.id, trip.role))}
          {trip !== null && isDraft(trip) && allows(tripAccess.roleFor(trip.id, trip.role), "manage_members") && (
            <p className="hint" id="draft-why">
              {MSG_DRAFT_WHY}
            </p>
          )}
        </div>
        {trip !== null && allows(tripAccess.roleFor(trip.id, trip.role), "edit_plan") && (
          <div className="tripactions">
            <button className="primary" type="button" ref={addRef} aria-disabled={pageDown ? "true" : undefined} onClick={openAdd}>
              <TypeIcon name="plus" />
              Add item
            </button>
            <button className="secondary" type="button" ref={typesRef} aria-disabled={pageDown ? "true" : undefined} onClick={openTypes}>
              Types
            </button>
            {allows(tripAccess.roleFor(trip.id, trip.role), "manage_members") && (
              <button
                className="secondary"
                type="button"
                ref={shareRef}
                aria-disabled={pageDown || isDraft(trip) ? "true" : undefined}
                aria-describedby={isDraft(trip) ? "draft-why" : undefined}
                onClick={openShare}
              >
                <TypeIcon name="share" />
                Share
              </button>
            )}
            <button
              className="secondary"
              type="button"
              ref={editRef}
              aria-disabled={pageDown ? "true" : undefined}
              onClick={openEdit}
            >
              Edit trip
            </button>
          </div>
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
      {tripDialogOpen && trip !== null && (
        <TripDialog
          key={`edit-${trip.id}`}
          trip={trip}
          fallbackFocus={headingRef}
          accessFocus={headingRef}
          onSubmit={submit}
          onClose={() => (tripAccess.isLost(id) ? leaveLost() : setTripDialogOpen(false))}
        />
      )}
      {typesOpen && load.s === "ok" && (
        <TypesDialog
          tripId={id}
          types={load.view.types}
          items={load.view.items}
          ideas={load.view.ideas}
          note={typeNote}
          fallbackFocus={typesRef}
          accessFocus={headingRef}
          onSubmit={submitType}
          onChanged={(c) => void onTypesChanged(c)}
          onClose={() => (tripAccess.isLost(id) ? leaveLost() : flushSync(() => setTypesOpen(false)))}
        />
      )}
      {shareOpen && load.s === "ok" && (
        <ShareDialog
          trip={load.view.trip}
          members={load.view.members}
          onMembers={patchMembers}
          fallbackFocus={shareRef}
          accessFocus={headingRef}
          onClose={() => (tripAccess.isLost(id) ? leaveLost() : flushSync(() => setShareOpen(false)))}
        />
      )}
      {itemDlg !== null && load.s === "ok" && (
        <ItemDialog
          key={`item-${itemDlg.seq}`}
          trip={load.view.trip}
          types={load.view.types}
          item={itemDlg.item}
          fallbackFocus={fallbackRef}
          accessFocus={headingRef}
          onSubmit={submitItem}
          onClose={(r) => void closeItemRef.current(r)}
        />
      )}
    </>
  );
}
