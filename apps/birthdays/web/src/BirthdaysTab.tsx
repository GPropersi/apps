import { useEffect, useRef, useState } from "react";
import { BIRTHDAY_KIND_ID, KIND_PILL_MAX, OTHER_KINDS_ID } from "./api";
import type { ApiResult, Birthday, CalendarZoom, Failure, KindWithCount, KindsInfo, ListView, Settings } from "./api";
import { CalendarView } from "./CalendarView";
import { CutoverNotice } from "./CutoverNotice";
import type { CutoverState } from "./CutoverNotice";
import { MONTHS, parseDate } from "./dates";
import {
  compareNames,
  countLabel,
  heroTitle,
  plural,
  sortUpcoming,
  splitPast,
  whenText,
  withDates,
} from "./format";
import type { Dated } from "./format";
import { IncomingSection } from "./IncomingCard";
import { MSG_GENERIC, MSG_UNAVAILABLE } from "./messages";
import { Avatar, BirthdayRow, Chevron, Phrases } from "./parts";
import type { OpenDetail } from "./parts";
import { ReminderBanners } from "./ReminderBanners";
import { SelectBar } from "./SelectBar";
import { SendDialog } from "./SendDialog";
import { SentWaiting } from "./SentWaiting";
import type { Calendar } from "./useCalendar";
import type { RoutingInfo } from "./useRouting";
import { useSelectMode } from "./useSelectMode";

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
  onSessionFailure,
  onListStale,
  routingInfo,
  onDatesAdded,
  cutover,
  onCutoverDismissed,
}: {
  cutover: CutoverState | null;
  onCutoverDismissed: () => void;
  routingInfo: RoutingInfo;
  onSessionFailure: (f: Failure) => void;
  onListStale: () => void;
  onDatesAdded?: () => void;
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
  const [reviewOpen, setReviewOpen] = useState(false);

  const pastIds = past.map((d) => d.b.id);
  const shown = shownIds(view, upcoming, past, pastOpen);
  const {
    selecting,
    selected,
    tick,
    toggleSelect,
    leaveSelect,
    toggleRef,
    statusRef,
    selectMsg,
    selectMsgTone,
    selectNonce,
    sendOpen,
    sentTick,
    cancelSend,
    endSendForSession,
    onSendResult,
    bar,
  } = useSelectMode({
    list,
    view,
    pastOpen,
    pastIds,
    shown,
    kinds,
    filter,
    headingRef,
    onBulkKind,
    onNotice,
    onListStale,
  });

  // Closes the dialog first (no focus move: App focuses the banner's Reload button), then reports once.
  function sendSessionFailure(f: Failure) {
    if (endSendForSession()) {
      onSessionFailure(f);
    }
  }
  const selectCtl: SelectCtl | undefined = selecting ? { selected, toggle: tick } : undefined;

  function beforeReview() {
    if (selecting) {
      leaveSelect();
    }
  }

  function datesAdded() {
    onDatesAdded?.();
    void kinds.refetch();
  }

  const selDescribedBy = [view === "calendar" ? "sel-hint" : null, reviewOpen ? "review-sel-hint" : null]
    .filter((id) => id !== null)
    .join(" ");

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
            aria-disabled={view === "calendar" || reviewOpen ? "true" : undefined}
            aria-describedby={selDescribedBy === "" ? undefined : selDescribedBy}
            onClick={reviewOpen ? undefined : toggleSelect}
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
      {list !== null && list.length > 0 && reviewOpen && (
        <p className="hint" id="review-sel-hint">
          Close the review to select dates.
        </p>
      )}
      <ReminderBanners list={list} settings={settings} routingInfo={routingInfo} today={today} />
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
      {cutover !== null && (
        <CutoverNotice
          state={cutover}
          headingRef={headingRef}
          onDismissed={onCutoverDismissed}
          onNotice={onNotice}
          onSessionFailure={onSessionFailure}
        />
      )}
      <IncomingSection
        headingRef={headingRef}
        onDatesAdded={datesAdded}
        onBeforeReview={beforeReview}
        onReviewOpenChange={setReviewOpen}
        onNotice={onNotice}
      />
      <div className="viewout" aria-busy={loading ? "true" : undefined}>
        {body()}
      </div>
      <SentWaiting onNotice={onNotice} refreshKey={sentTick} />
      {selecting && view !== "calendar" && <SelectBar {...bar} />}
      {sendOpen !== null && (
        <SendDialog
          ids={sendOpen.ids}
          sharedCount={sendOpen.sharedCount}
          onClose={cancelSend}
          onResult={onSendResult}
          onSessionFailure={sendSessionFailure}
          onLate={onNotice}
          onLateNotFound={onListStale}
        />
      )}
    </section>
  );
}
