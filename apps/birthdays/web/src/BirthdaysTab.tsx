import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { BIRTHDAY_KIND_ID, KIND_PILL_MAX, OTHER_KINDS_ID } from "./api";
import type { ApiResult, Birthday, CalendarZoom, KindWithCount, KindsInfo, ListView, Settings } from "./api";
import { CalendarView } from "./CalendarView";
import { MONTHS, parseDate } from "./dates";
import {
  compareNames,
  countLabel,
  heroTitle,
  noDestination,
  plural,
  sortUpcoming,
  splitPast,
  whenText,
  withDates,
} from "./format";
import type { Dated } from "./format";
import { useFailedKindsUi } from "./KindsFailed";
import { failureText, MSG_GENERIC, MSG_UNAVAILABLE } from "./messages";
import { Avatar, BirthdayRow, Chevron, DestinationNotice, Phrases } from "./parts";
import type { OpenDetail } from "./parts";
import type { Calendar } from "./useCalendar";

const ZOOMS: { value: CalendarZoom; label: string }[] = [
  { value: "year", label: "Year" },
  { value: "month", label: "Month" },
  { value: "week", label: "Week" },
];

const VIEWS: { value: ListView; label: string }[] = [
  { value: "upcoming", label: "Upcoming" },
  { value: "month", label: "By month" },
  { value: "name", label: "A–Z" },
  { value: "calendar", label: "Calendar" },
];

// The A-Z bucket for a name: its first letter ignoring case and accents ("Elodie" and "Élodie" both file under E);
// digits, emoji and other non-letters go in "#".
export function letterOf(name: string): string {
  const first = Array.from(name.trim().normalize("NFD"))[0] ?? "";
  return /\p{L}/u.test(first) ? first.toLocaleUpperCase() : "#";
}

export function groupByLetter(list: Dated[]): { letter: string; items: Dated[] }[] {
  const sorted = list.slice().sort((a, b) => compareNames(a.b.name, b.b.name));
  const groups = new Map<string, Dated[]>();
  for (const d of sorted) {
    const letter = letterOf(d.b.name);
    groups.set(letter, [...(groups.get(letter) ?? []), d]);
  }
  return Array.from(groups, ([letter, items]) => ({ letter, items })).sort((a, b) =>
    a.letter === "#" ? 1 : b.letter === "#" ? -1 : compareNames(a.letter, b.letter),
  );
}

export function groupByMonth(list: Dated[]): { month: number; items: Dated[] }[] {
  const out: { month: number; items: Dated[] }[] = [];
  for (let m = 1; m <= 12; m++) {
    const items = list
      .filter((d) => d.b.month === m)
      .sort((a, b) => a.b.day - b.b.day || compareNames(a.b.name, b.b.name));
    if (items.length > 0) {
      out.push({ month: m, items });
    }
  }
  return out;
}

function Hero({ hero, week, open }: { hero: Dated; week: number; open: OpenDetail }) {
  const line = heroTitle(hero.b, parseDate(hero.occ).y);
  // Only the Birthday title omits the count ("X's birthday"), so only it repeats the count in the meta line.
  const count = hero.b.kind.id === BIRTHDAY_KIND_ID ? countLabel(hero.b, parseDate(hero.occ).y) : null;
  return (
    <div className="hero">
      <Avatar name={hero.b.name} big />
      <div>
        <div className="eyebrow">
          <Phrases text={hero.days === 0 ? "Today" : `Next up · ${whenText(hero.days)}`} />
        </div>
        <div className="big">
          <a className="link" href={`#/b/${hero.b.id}`} data-bid={hero.b.id} onClick={(e) => open(e, hero.b.id, "birthdays")}>
            {line}
          </a>
          {hero.days === 0 && <span aria-hidden="true"> {"\u{1F389}"}</span>}
        </div>
        {count !== null && (
          <div className="meta">
            <Phrases text={count} />
          </div>
        )}
        {week > 0 && <div className="meta">{plural(week, "date")} in the next 7 days</div>}
      </div>
      <Chevron />
    </div>
  );
}

// The server rejects more than this many ids in one bulk call (`maxBulkIDs`).
const MAX_SELECT = 500;

type SelectCtl = { selected: ReadonlySet<number>; toggle: (id: number) => void };

// The ids of the rows the user can see, in display order, for the non-calendar views. `upcomingRows` is the filtered
// upcoming list in sortUpcoming order (the would-be hero first); Past ids count only while Past is open.
export function shownIds(view: ListView, upcomingRows: Dated[], pastRows: Dated[], pastOpen: boolean): number[] {
  if (view === "calendar") {
    return [];
  }
  const ordered =
    view === "upcoming"
      ? upcomingRows
      : view === "month"
        ? groupByMonth(upcomingRows).flatMap((g) => g.items)
        : groupByLetter(upcomingRows).flatMap((g) => g.items);
  return [...ordered, ...(pastOpen ? pastRows : [])].map((d) => d.b.id);
}

function Rows({ items, open, select }: { items: Dated[]; open: OpenDetail; select?: SelectCtl }) {
  return (
    <ul className={select === undefined ? "items" : "items selecting"}>
      {items.map((d) => (
        <BirthdayRow
          key={d.b.id}
          d={d}
          origin="birthdays"
          open={open}
          select={
            select === undefined
              ? undefined
              : { selected: select.selected.has(d.b.id), onToggle: () => select.toggle(d.b.id) }
          }
        />
      ))}
    </ul>
  );
}

type FilterChip = { id: number; name: string; tint: number };

// One filter chip per kind in the loaded list, plus every selected id (a pressed chip stays even with no dates). Order
// follows the GET /api/kinds order with Other kinds last; kinds the list does not know sort by name.
export function filterChips(list: Birthday[], filter: ReadonlySet<number>, kinds: KindWithCount[]): FilterChip[] {
  const found = new Map<number, FilterChip>();
  for (const b of list) {
    found.set(b.kind.id, { id: b.kind.id, name: b.kind.name, tint: b.kind.tint });
  }
  for (const id of filter) {
    if (!found.has(id)) {
      const k = kinds.find((x) => x.id === id);
      found.set(id, { id, name: k?.name ?? "Selected kind", tint: k?.tint ?? 0 });
    }
  }
  // With no kinds list (the fetch failed or is loading) every chip, Other kinds included, orders by name.
  const rank = (c: FilterChip): number =>
    kinds.length === 0 ? 1 : c.id === OTHER_KINDS_ID ? 2 : kinds.some((k) => k.id === c.id) ? 0 : 1;
  const at = (c: FilterChip): number => kinds.findIndex((k) => k.id === c.id);
  return Array.from(found.values()).sort(
    (a, b) => rank(a) - rank(b) || (rank(a) === 0 ? at(a) - at(b) : 0) || compareNames(a.name, b.name),
  );
}

function Past({
  items,
  open,
  pastOpen,
  setPastOpen,
  select,
}: {
  items: Dated[];
  open: OpenDetail;
  pastOpen: boolean;
  setPastOpen: (v: boolean) => void;
  select?: SelectCtl;
}) {
  if (items.length === 0) {
    return null;
  }
  return (
    <details className="past" open={pastOpen} onToggle={(e) => setPastOpen(e.currentTarget.open)}>
      <summary>Past {"·"} {items.length}</summary>
      <Rows items={items} open={open} select={select} />
    </details>
  );
}

function Skeleton() {
  return (
    <>
      <p className="loading">Loading dates&hellip;</p>
      <ul className="items skeletons" aria-hidden="true">
        {[1, 2, 3].map((n) => (
          <li key={n}>
            <div className={`skeleton w${n}`} />
          </li>
        ))}
      </ul>
    </>
  );
}

export function BirthdaysTab({
  list,
  loading,
  alert,
  retry,
  view,
  viewDisabled,
  onView,
  today,
  open,
  settings,
  saveStatus,
  goAdd,
  cal,
  kinds,
  filter,
  setFilter,
  pastOpen,
  setPastOpen,
  onBulkKind,
  onNotice,
}: {
  onBulkKind: (ids: number[], kindId: number) => Promise<ApiResult<undefined>>;
  onNotice: (message: string) => void;
  kinds: KindsInfo;
  filter: ReadonlySet<number>;
  setFilter: (f: Set<number>) => void;
  pastOpen: boolean;
  setPastOpen: (v: boolean) => void;
  list: Birthday[] | null;
  loading: boolean;
  alert: "unavailable" | "generic" | null;
  retry: () => void;
  view: ListView;
  viewDisabled: boolean;
  onView: (v: ListView) => void;
  today: string;
  open: OpenDetail;
  settings: Settings | null;
  saveStatus: string;
  goAdd: () => void;
  cal: Calendar;
}) {
  // The filter is applied once, here, so the hero, groups, Past, calendar and counts all see the same set. It never
  // hides anything before the list has loaded.
  const filtered = list === null || filter.size === 0 ? list : list.filter((b) => filter.has(b.kind.id));
  const { upcoming, past } = splitPast(sortUpcoming(filtered === null ? [] : withDates(filtered, today)));
  const chips = list === null ? [] : filterChips(list, filter, kinds.kinds);
  const showFilter = list !== null && list.length > 0 && !(chips.length <= 1 && filter.size === 0);
  const boxRef = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const allRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [showAllTick, setShowAllTick] = useState(0);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);

  // Select mode. The message trio is written only through setSelectMsg; the nonce remounts the status span so an identical
  // message is announced again (no flushSync, so it is safe from effects). exitSelect is the only way out of select mode.
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [selectMsg, setSelectMsgText] = useState("");
  const [selectMsgTone, setSelectMsgTone] = useState<"" | "err" | "added">("");
  const [selectNonce, setSelectNonce] = useState(0);
  const focusInSelect = useRef(false);
  const [selKind, setSelKind] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(false);
  const selectEpoch = useRef(0);
  const hasDatesRef = useRef(false);
  const filterRef = useRef(filter);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const selKindRef = useRef<HTMLSelectElement>(null);
  const focusKindSelect = useRef(false);
  const failedKindsUi = useFailedKindsUi(kinds.status);
  const prevFailedKindsUi = useRef(failedKindsUi);
  hasDatesRef.current = list !== null && list.length > 0;
  filterRef.current = filter;
  // Render runs before the commit that swaps the kinds-failed row for the select, so the DOM still shows where focus is.
  if (prevFailedKindsUi.current && !failedKindsUi) {
    focusKindSelect.current = retryRef.current !== null && document.activeElement === retryRef.current;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      selectEpoch.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    prevFailedKindsUi.current = failedKindsUi;
    if (!failedKindsUi && focusKindSelect.current) {
      focusKindSelect.current = false;
      selKindRef.current?.focus();
    }
  }, [failedKindsUi]);

  // The kinds a date can be moved to (never Other kinds); the chosen one falls back to the first when it disappears.
  const kindOptions = kinds.kinds.filter((k) => k.id !== OTHER_KINDS_ID);
  const targetKind = kindOptions.find((k) => k.id === selKind) ?? kindOptions[0];

  function setSelectMsg(text: string, tone: "" | "err" | "added") {
    setSelectMsgText(text);
    setSelectMsgTone(tone);
    setSelectNonce((n) => n + 1);
  }

  function exitSelect() {
    selectEpoch.current += 1;
    setSelecting(false);
    setSelected(new Set());
    setSelectMsg("", "");
  }

  const pastIds = past.map((d) => d.b.id);
  const shown = shownIds(view, upcoming, past, pastOpen);
  const listEmpty = list !== null && list.length === 0;
  if (listEmpty && selecting) {
    // Render runs before the commit that removes the controls, so the DOM still shows where focus is.
    const active = document.activeElement;
    focusInSelect.current =
      active !== null && (active === toggleRef.current || (barRef.current?.contains(active) ?? false));
  }

  // A request in flight owns the status text ("Changing N dates..."), so a tick leaves it alone.
  function tick(id: number) {
    if (!busyRef.current) {
      setSelectMsg("", "");
    }
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });
  }

  function selectAll() {
    if (shown.length === 0) {
      return;
    }
    if (shown.length > MAX_SELECT) {
      setSelected(new Set(shown.slice(0, MAX_SELECT)));
      setSelectMsg(`Selected ${MAX_SELECT} of ${shown.length}; select the rest in a second pass.`, "");
      return;
    }
    setSelected(new Set(shown));
    setSelectMsg(`Selected ${plural(shown.length, "date")}.`, "");
  }

  function clearAll() {
    setSelected(new Set());
    setSelectMsg("Selection cleared.", "");
  }

  async function changeKind() {
    if (busyRef.current || selected.size === 0 || kinds.status !== "ok" || targetKind === undefined) {
      return;
    }
    const ids = shown.filter((id) => selected.has(id));
    if (ids.length === 0) {
      return;
    }
    const target = targetKind;
    const epoch = selectEpoch.current;
    busyRef.current = true;
    setBusy(true);
    setSelectMsg(`Changing ${plural(ids.length, "date")}…`, "");
    const res = await onBulkKind(ids, target.id);
    busyRef.current = false;
    const mounted = mountedRef.current;
    if (mounted) {
      setBusy(false);
    }
    const live = mounted && selectEpoch.current === epoch;
    if (res.kind === "session_expired" || res.kind === "unauthenticated") {
      if (live) {
        setSelectMsg("", "");
      }
      return;
    }
    const done = `Changed ${plural(ids.length, "date")} to ${target.name}.`;
    if (res.kind === "ok") {
      if (!live) {
        onNotice(done);
        return;
      }
      const f = filterRef.current;
      const note =
        f.size > 0 && !f.has(target.id)
          ? ` ${ids.length} no longer ${ids.length === 1 ? "matches" : "match"} the filter.`
          : "";
      const sent = new Set(ids);
      setSelected((prev) => new Set(Array.from(prev).filter((id) => !sent.has(id))));
      setSelectMsg(done + note, "added");
      const active = document.activeElement;
      if (active === null || active === document.body || (barRef.current?.contains(active) ?? false)) {
        statusRef.current?.focus();
      }
      return;
    }
    const text = failureText(res.kind);
    if (live || (mounted && hasDatesRef.current)) {
      setSelectMsg(text, "err");
    } else {
      onNotice(text);
    }
  }

  function toggleSelect() {
    if (view === "calendar") {
      return;
    }
    if (selecting) {
      exitSelect();
    } else {
      setSelectMsg("", "");
      setSelecting(true);
    }
  }

  // Clearing rules: a user-driven change empties the message first, then announces what it removed.
  const filterKey = Array.from(filter).sort((a, b) => a - b).join(",");
  const prevFilterKey = useRef(filterKey);
  useEffect(() => {
    if (prevFilterKey.current === filterKey) {
      return;
    }
    prevFilterKey.current = filterKey;
    if (!busyRef.current) {
      setSelectMsg("", "");
    }
    if (selected.size > 0) {
      setSelected(new Set());
      setSelectMsg("Selection cleared.", "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey]);

  const prevView = useRef(view);
  useEffect(() => {
    if (prevView.current === view) {
      return;
    }
    prevView.current = view;
    const had = selected.size > 0;
    if (view === "calendar") {
      exitSelect();
    } else {
      if (!busyRef.current) {
        setSelectMsg("", "");
      }
      setSelected(new Set());
    }
    if (had) {
      setSelectMsg("Selection cleared.", "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  const prevPastOpen = useRef(pastOpen);
  useEffect(() => {
    if (prevPastOpen.current === pastOpen) {
      return;
    }
    prevPastOpen.current = pastOpen;
    if (pastOpen) {
      return;
    }
    if (!busyRef.current) {
      setSelectMsg("", "");
    }
    const gone = new Set(pastIds);
    if (Array.from(selected).some((id) => gone.has(id))) {
      setSelected(new Set(Array.from(selected).filter((id) => !gone.has(id))));
      setSelectMsg("Past dates removed from the selection.", "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pastOpen]);

  // A refetch that drops selected ids drops them from the selection too, silently.
  useEffect(() => {
    if (list === null) {
      return;
    }
    const present = new Set(list.map((b) => b.id));
    setSelected((prev) => {
      const kept = Array.from(prev).filter((id) => present.has(id));
      return kept.length === prev.size ? prev : new Set(kept);
    });
  }, [list]);

  useEffect(() => {
    if (!listEmpty || !selecting) {
      return;
    }
    exitSelect();
    if (focusInSelect.current) {
      focusInSelect.current = false;
      headingRef.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listEmpty, selecting]);
  const selectCtl: SelectCtl | undefined = selecting ? { selected, toggle: tick } : undefined;
  const barErr = selectMsgTone === "err" && selectMsg !== "";
  // The short codes fit two lines; the long ones show a fixed line, and select-status always carries the full text.
  const barErrText = selectMsg.length > 40 ? "Couldn't change kind. Try again." : selectMsg;
  const allSelected = shown.length > 0 && shown.every((id) => selected.has(id));

  // "Show all dates": the filter is already cleared when this runs; focus must land on a focusable control.
  useEffect(() => {
    if (showAllTick === 0) {
      return;
    }
    if (boxRef.current !== null) {
      boxRef.current.open = true;
    }
    for (const el of [allRef.current, summaryRef.current, headingRef.current]) {
      if (el !== null) {
        el.focus();
        if (document.activeElement === el) {
          return;
        }
      }
    }
  }, [showAllTick]);

  function showAll() {
    setFilter(new Set());
    setShowAllTick((n) => n + 1);
  }

  function toggle(id: number) {
    const next = new Set(filter);
    if (!next.delete(id)) {
      next.add(id);
    }
    setFilter(next);
  }

  const dest = noDestination(settings);
  // The banner waits for the list and shows only when a loaded birthday actually has a reminder on.
  const showBanner = dest !== null && list !== null && list.some((b) => b.reminder_offsets.length > 0);
  const todayMonth = parseDate(today).m;

  function body() {
    if (list === null) {
      return alert === null ? <Skeleton /> : null;
    }
    if (list.length === 0) {
      return (
        <div className="emptystate">
          <p className="display">No dates yet.</p>
          <p className="empty">Add the dates you want to remember.</p>
          <button className="primary" type="button" onClick={goAdd}>
            Add a date
          </button>
        </div>
      );
    }
    const zero = upcoming.length === 0 && past.length === 0;
    const zeroMessage = (
      <div className="emptystate">
        <p className="display">No dates of these kinds.</p>
        <button className="secondary" type="button" onClick={showAll}>
          Show all dates
        </button>
      </div>
    );
    if (view === "calendar") {
      // The grid stays rendered; a past one-off sits on its own date, so only an empty match shows the message.
      return (
        <>
          {zero && zeroMessage}
          <CalendarView list={filtered ?? list} today={today} open={open} cal={cal} disabled={viewDisabled} />
        </>
      );
    }
    if (zero) {
      return zeroMessage;
    }
    const pastSection = <Past items={past} open={open} pastOpen={pastOpen} setPastOpen={setPastOpen} select={selectCtl} />;
    const nothing = upcoming.length === 0 && <p className="empty">Nothing coming up.</p>;
    if (view === "upcoming") {
      // The hero and the week count use only upcoming dates, so a negative `days` never reaches them.
      // While selecting there is no hero card: its date is the first ordinary row.
      const hero = selecting ? undefined : upcoming[0];
      const week = upcoming.filter((d) => d.days <= 7).length;
      return (
        <>
          {hero !== undefined && <Hero hero={hero} week={week} open={open} />}
          {nothing}
          <Rows items={upcoming.filter((d) => d !== hero)} open={open} select={selectCtl} />
          {pastSection}
        </>
      );
    }
    if (view === "month") {
      return (
        <>
          {nothing}
          {groupByMonth(upcoming).map((g) => (
            <div key={g.month}>
              <h3 className="group">
                {MONTHS[g.month - 1]}
                {g.month === todayMonth && <span className="meta"> {"·"} this month</span>}
              </h3>
              <Rows items={g.items} open={open} select={selectCtl} />
            </div>
          ))}
          {pastSection}
        </>
      );
    }
    return (
      <>
        {nothing}
        {groupByLetter(upcoming).map((g) => (
          <div key={g.letter}>
            <h3 className="group">{g.letter}</h3>
            <Rows items={g.items} open={open} select={selectCtl} />
          </div>
        ))}
        {pastSection}
      </>
    );
  }

  const filterGroup = (
    <div className="filters" role="group" aria-label="Show kinds">
      <button ref={allRef} type="button" aria-pressed={filter.size === 0} onClick={() => setFilter(new Set())}>
        All
      </button>
      {chips.map((c) => (
        <button key={c.id} type="button" aria-pressed={filter.has(c.id)} onClick={() => toggle(c.id)}>
          <i className={`kdot tint${c.tint}`} aria-hidden="true" />
          {c.name}
        </button>
      ))}
    </div>
  );

  return (
    <section aria-labelledby="bd-h">
      <div className="row heading">
        <h2 id="bd-h" data-screen-h tabIndex={-1} ref={headingRef}>
          Dates
        </h2>
        {list !== null && (
          <span className="meta">
            {filter.size > 0 ? `${filtered?.length ?? 0} of ${plural(list.length, "date")}` : plural(list.length, "date")}
          </span>
        )}
        {list !== null && list.length > 0 && (
          <button
            ref={toggleRef}
            type="button"
            className="secondary seltoggle"
            aria-disabled={view === "calendar" ? "true" : undefined}
            aria-describedby={view === "calendar" ? "sel-hint" : undefined}
            onClick={toggleSelect}
          >
            {selecting ? "Done" : "Select"}
          </button>
        )}
      </div>
      {list !== null && list.length > 0 && view === "calendar" && (
        <p className="hint" id="sel-hint">
          Switch to a list view to select dates.
        </p>
      )}
      {showBanner && dest !== null && (
        <div className="banner">
          <DestinationNotice kind={dest} />
        </div>
      )}
      {list !== null && list.length > 0 && (
        <div className="toolbar">
          <fieldset className="seg">
            <legend className="sr-only">Show dates as</legend>
            {VIEWS.map((v) => (
              <label key={v.value} className={view === v.value ? "on" : undefined}>
                <input
                  type="radio"
                  name="view"
                  value={v.value}
                  checked={view === v.value}
                  disabled={viewDisabled}
                  onChange={() => onView(v.value)}
                />
                <span>{v.label}</span>
              </label>
            ))}
          </fieldset>
          {view === "calendar" && (
            <fieldset className="seg">
              <legend className="sr-only">Calendar zoom</legend>
              {ZOOMS.map((z) => (
                <label key={z.value} className={cal.zoom === z.value ? "on" : undefined}>
                  <input
                    type="radio"
                    name="zoom"
                    value={z.value}
                    checked={cal.zoom === z.value}
                    disabled={viewDisabled}
                    onChange={() => cal.setZoom(z.value)}
                  />
                  <span>{z.label}</span>
                </label>
              ))}
            </fieldset>
          )}
          {showFilter &&
            (chips.length > KIND_PILL_MAX ? (
              <details className="filterbox" ref={boxRef}>
                <summary ref={summaryRef}>{filter.size > 0 ? `Filter (${filter.size})` : "Filter"}</summary>
                {filterGroup}
              </details>
            ) : (
              filterGroup
            ))}
        </div>
      )}
      {list !== null && list.length > 0 && (
        <p className="sr-only" role="status" aria-live="polite" data-testid="filter-status">
          {filter.size > 0
            ? `Showing ${filtered?.length ?? 0} of ${plural(list.length, "date")}`
            : `Showing all ${plural(list.length, "date")}`}
        </p>
      )}
      <p className="status" role="status" aria-live="polite" data-testid="view-status">
        {saveStatus}
      </p>
      {list !== null && list.length > 0 && (
        <p
          className={selectMsgTone === "" ? "status selstatus" : `status selstatus ${selectMsgTone}`}
          role="status"
          aria-live="polite"
          tabIndex={-1}
          data-testid="select-status"
          ref={statusRef}
        >
          {selectMsg ? <span key={selectNonce}>{selectMsg}</span> : null}
        </p>
      )}
      {alert !== null && (
        <div className="alert" role="alert">
          <p>
            <strong>Couldn't load your dates.</strong> {alert === "unavailable" ? MSG_UNAVAILABLE : MSG_GENERIC}
          </p>
          <button className="secondary" type="button" aria-disabled={loading ? "true" : undefined} onClick={retry}>
            Try again
          </button>
        </div>
      )}
      <div className="viewout" aria-busy={loading ? "true" : undefined}>
        {body()}
      </div>
      {selecting && view !== "calendar" && (
        <div className="selbar" role="region" aria-label="Change kind for selected dates" ref={barRef}>
          <div className="selline">
            <span className={barErr ? "count err" : "count"} aria-hidden={barErr ? "true" : undefined}>
              {barErr ? barErrText : selected.size === 0 ? "None selected" : `${selected.size} selected`}
            </span>
            <button
              type="button"
              className="secondary"
              aria-disabled={shown.length === 0 ? "true" : undefined}
              onClick={allSelected ? clearAll : selectAll}
            >
              {allSelected ? "Clear selection" : "Select all shown"}
            </button>
          </div>
          {failedKindsUi ? (
            <div className="selline kindsfail" role="alert">
              <span>Couldn't load kinds.</span>
              <button ref={retryRef} type="button" className="secondary" onClick={kinds.refetch}>
                Try again
              </button>
            </div>
          ) : (
            <div className="selline">
              <select
                id="selkind"
                ref={selKindRef}
                aria-label="New kind"
                disabled={kinds.status === "loading"}
                value={targetKind?.id ?? ""}
                onChange={(e) => setSelKind(Number(e.target.value))}
              >
                {kindOptions.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.name}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="primary"
                aria-disabled={selected.size === 0 || busy || kinds.status !== "ok" ? "true" : undefined}
                onClick={() => void changeKind()}
              >
                Change kind
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
