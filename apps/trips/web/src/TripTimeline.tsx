import { useEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import { flushSync } from "react-dom";
import { getTrip } from "./api";
import type { Choice, CustomType, Failure, Idea, Item, Mark, MarkKind, Todo, Trip, TripMember, TripRole, TripView } from "./api";
import { choiceOfItem, groupable, groupCandidates, optionMarkCount } from "./choices";
import { forkLabel, joinTitles, whoLine } from "./choiceText";
import { useApi } from "./apiContext";
import { dayCount, dayLabel, dayShortLabel, formatRange, localISO, plural } from "./dates";
import { isLost } from "./focusLost";
import {
  announce,
  failureMessage,
  failureText,
  isSessionFailure,
  itemChangedElsewhereRefreshFailedText,
  itemRefreshFailedText,
  MSG_ADDING,
  MSG_CHOICE_GONE,
  MSG_CHOICE_NOT_REFRESHED,
  MSG_DRAFT_WHY,
  MSG_IDEA_NOT_REFRESHED,
  MSG_TODO_NOT_REFRESHED,
  MSG_ITEM_NOT_REFRESHED,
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
  MSG_TYPE_NOT_REFRESHED,
  MSG_UNGROUPED,
  MSG_UNSHARED,
  sessionText,
} from "./messages";
import { mapsUrl } from "./maps";
import { useMessages } from "./messageStore";
import { Notices } from "./Notices";
import { allows } from "./roles";
import { hrefFor } from "./route";
import { MarkToggle } from "./MarkToggle";
import { isAccessChanged, TripAccessProvider, useTripAccess } from "./tripAccess";
import { anytimeIdeas, bandsFor, buildTimeline, itemSortKey, travelLine, zoneCity } from "./timeline";
import type { Band, Day, DayBands, ForkOption, Row } from "./timeline";
import { BUILTIN_ORDER, builtinInfo, customInfo, typeInfo } from "./typeInfo";
import type { TypeInfo } from "./typeInfo";
import { AddToPlanDialog } from "./AddToPlanDialog";
import { ChoiceDialog } from "./ChoiceDialog";
import type { ChoiceResult } from "./ChoiceDialog";
import { IdeaDialog } from "./IdeaDialog";
import type { IdeaResult } from "./IdeaDialog";
import { ideaHeadingKey } from "./ideaForm";
import { ItemDialog } from "./ItemDialog";
import type { ItemResult } from "./ItemDialog";
import { ShareDialog } from "./ShareDialog";
import { TodoDialog } from "./TodoDialog";
import type { TodoResult } from "./TodoDialog";
import { CardTodoLines, StillToBook, todoJump } from "./TodoLines";
import type { TodoJump } from "./TodoLines";
import { TodoSection } from "./TodoSection";
import type { TodoUi } from "./TodoSection";
import { TripDialog } from "./TripDialog";
import { TypeIcon } from "./TypeIcon";
import { TypesDialog } from "./TypesDialog";
import type { TypeChange, TypeNote } from "./TypesDialog";
import { UngroupConfirm } from "./UngroupConfirm";
import type { UngroupResult } from "./UngroupConfirm";
import { useChoiceWrites } from "./useChoiceWrites";
import type { ChoiceOutcome } from "./useChoiceWrites";
import { useMarkToggle } from "./useMarkToggle";
import { useTodoTick } from "./useTodoTick";
import { useTodoWrites } from "./useTodoWrites";
import { useIdeaWrites } from "./useIdeaWrites";
import type { IdeaPatch } from "./useIdeaWrites";
import { useItemWrites } from "./useItemWrites";
import type { ItemPatch } from "./useItemWrites";
import { useTypeWrites } from "./useTypeWrites";
import type { TypePatch } from "./useTypeWrites";
import { usePlanConversion } from "./usePlanConversion";
import type { PlanScreen, QuietPark } from "./usePlanConversion";
import { applyChoicePatch, applyIdeaPatch, applyPatch, applyTodoPatch, applyTypePatch, dayKey } from "./viewPatch";
import type { ChoicePatch, TodoPatch } from "./viewPatch";
import { useTripWrites } from "./useTripWrites";
import type { WriteResult } from "./useTripWrites";

// The item dialog that is open: `item` is absent for add; `day` is the heading the item sat under when it opened.
type ItemDlg = { item?: Item; day: string | null; seq: number };

// What the page does with focus after the refetch behind an item dialog settles ok.
type ItemFocus = { day: string | null; itemId: number | null; moved: boolean };

// The idea dialog that is open: `idea` is absent for add; `heading` is the heading key the idea sat under when it opened
// (a day, "outside" or "anytime"); `attach` is what an added idea starts attached to.
type IdeaDlg = { idea?: Idea; attach: string; heading: string; seq: number };

// The Anytime idea the "Add to plan" picker is open for.
type PlanDlg = { idea: Idea; seq: number };

// What the page does with focus after the refetch behind an idea dialog settles ok: the heading the idea was under, the
// heading it sits under now and whether "Attach to" moved it.
type IdeaFocus = { heading: string; newHeading: string; ideaId: number | null; moved: boolean };

// The to-do dialog that is open: `todo` is absent for add.
type TodoDlg = { todo?: Todo; seq: number };

// What the page does with focus after the refetch behind a to-do dialog settles ok: the saved to-do's row (its Edit button,
// or the "Done (N)" header when the row sits in the closed fold), else the To-dos heading (after a delete).
type TodoFocus = { todoId: number | null };

// The choice dialog that is open: `choice` is absent for Make a choice; `opener` fixes the day and part of day; `trigger`
// is the selector of the control that opened it.
type ChoiceDlg = { opener: Item; choice?: Choice; day: string; trigger: string; seq: number };

// The Ungroup confirm that is open (asked only when someone has said they are in).
type UngroupDlg = { choice: Choice; titles: string[]; marks: number; day: string; seq: number };

// What the page does with focus after the refetch behind a choice flow settles ok. `change` is the fork's Change button
// (after a save), `edit` a former option's Edit button (after an ungroup), `survive` the control the flow started from,
// else the day's heading when the refresh removed it.
type ChoiceFocus =
  | { kind: "change"; choiceId: number | null; day: string }
  | { kind: "edit"; itemId: number; day: string }
  | { kind: "survive"; selector: string; day: string };

// The unannounced outcome of the last write, parked until its refetch settles (trip, item and idea writes alike).
type Parked = {
  message: string;
  dialogKey: number | null;
  refreshFailed: string;
  notRefreshed: string;
  focus: ItemFocus | null;
  ideaFocus: IdeaFocus | null;
  choiceFocus?: ChoiceFocus;
  todoFocus?: TodoFocus;
};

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

// What the editors' choice controls need; absent for viewers. `busy` is the choice whose Ungroup request is in flight.
type ChoiceEdit = {
  view: TripView;
  busy: number | null;
  onMake: (item: Item) => void;
  onChange: (choice: Choice) => void;
  onUngroup: (choice: Choice) => void;
};

// Edit controls for the cards: absent for viewers (`onEdit` and `choice` undefined).
type CardEdit = { onEdit: ((item: Item) => void) | undefined; choice: ChoiceEdit | undefined; disabled: boolean; todos: TodoJump };

// The subject of a choice's settle text when nothing names it.
const CHOICE_SUBJECT = "This choice";

// The options of a choice the view holds, as Items in timeline order.
function choiceItems(view: TripView, choice: Choice): Item[] {
  return view.items.filter((i) => choice.item_ids.includes(i.id)).sort((a, b) => itemSortKey(a) - itemSortKey(b) || a.id - b.id);
}

function titlesOf(view: TripView, choice: Choice): string[] {
  return choiceItems(view, choice).map((i) => i.title);
}

function UngroupButton({ choice, edit, ch }: { choice: Choice; edit: CardEdit; ch: ChoiceEdit }) {
  return (
    <button
      className="link"
      type="button"
      aria-label={`Ungroup ${joinTitles(titlesOf(ch.view, choice), "or")}`}
      aria-disabled={edit.disabled || ch.busy === choice.id ? "true" : undefined}
      data-ungroup={choice.id}
      onClick={() => ch.onUngroup(choice)}
    >
      Ungroup
    </button>
  );
}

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
  const ch = edit.choice;
  // A plain card is never a live fork option, so a choice that lists it is a degenerate one: editors can ungroup it.
  const inChoice = ch === undefined ? undefined : choiceOfItem(ch.view, item.id);
  const stuck = row.kind === "checkout" ? undefined : inChoice;
  const makeChoice = ch !== undefined && row.kind === "item" && groupable(item) && inChoice === undefined && groupCandidates(ch.view, item.id).length > 0;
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
      {row.kind !== "checkout" && <CardTodoLines itemId={item.id} jump={edit.todos} />}
      {row.overlaps.length > 0 && (
        <p className="overlap">
          <TypeIcon name="overlap" />
          Overlaps with {row.overlaps.join(", ")}
        </p>
      )}
      {(hasMaps || onEdit !== undefined || makeChoice || stuck !== undefined) && (
        <div className="cardactions">
          {hasMaps && (
            <a className="maps" href={mapsUrl(item.address)} target="_blank" rel="noopener noreferrer">
              <TypeIcon name="pin" />
              Open in maps
              <span className="sr-only">: {item.title} (opens in a new tab)</span>
            </a>
          )}
          {makeChoice && (
            <button
              className="link"
              type="button"
              aria-label={`Make a choice with ${item.title}`}
              aria-disabled={edit.disabled ? "true" : undefined}
              data-make-choice={item.id}
              onClick={() => ch.onMake(item)}
            >
              Make a choice
            </button>
          )}
          {stuck !== undefined && ch !== undefined && <UngroupButton choice={stuck} edit={edit} ch={ch} />}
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

// "Added by <name>", else the email, else "former member" (the author left the trip).
function addedBy(idea: Idea): string {
  return `Added by ${idea.author_name ?? idea.author_email ?? "former member"}`;
}

// Idea controls: `onAdd` is absent when the role cannot add ideas. "any" or a day (`YYYY-MM-DD`) names where the new idea goes.
// `onPlan` is absent when the role cannot edit the plan; `adding` is true while a conversion is in flight.
type IdeaUi = {
  onAdd: ((attach: string) => void) | undefined;
  onEdit: (idea: Idea) => void;
  onPlan: ((idea: Idea, detail: number) => void) | undefined;
  adding: boolean;
  disabled: boolean;
  // The marks of the held view; `onMark` is absent when the role cannot say it is in.
  marks: Mark[];
  onMark: ((kind: MarkKind, id: number, nextIn: boolean) => void) | undefined;
  markBusy: (kind: MarkKind, id: number) => boolean;
};

function IdeaCard({ idea, types, ui }: { idea: Idea; types: CustomType[]; ui: IdeaUi }) {
  const info = typeInfo(idea, types);
  const who = ui.marks.filter((m) => m.kind === "idea" && m.id === idea.id);
  const whoId = `who-idea-${idea.id}`;
  return (
    <li className="idea">
      <span className="sr-only">Idea: </span>
      <span className={`pill tint${info.tint}`}>
        <TypeIcon name={info.icon} />
        {info.name}
      </span>
      <span className="t">{idea.title}</span>
      {idea.note !== "" && <span className="note">{idea.note}</span>}
      <span className="by">{addedBy(idea)}</span>
      <span className={who.length > 0 ? "optwho" : "optwho none"} id={whoId}>
        {whoLine(who)}
      </span>
      {(idea.can_edit || ui.onPlan !== undefined || ui.onMark !== undefined) && (
        <div className="ideaactions">
          {ui.onMark !== undefined && (
            <MarkToggle
              kind="idea"
              id={idea.id}
              title={idea.title}
              pressed={who.some((m) => m.mine)}
              busy={ui.markBusy("idea", idea.id)}
              disabled={ui.disabled}
              whoId={whoId}
              onToggle={ui.onMark}
            />
          )}
          {ui.onPlan !== undefined && (
            <button
              className="secondary ideaplan"
              type="button"
              aria-label={`Add to plan: ${idea.title}`}
              aria-disabled={ui.disabled || ui.adding ? "true" : undefined}
              data-plan-idea={idea.id}
              onClick={(e) => ui.onPlan?.(idea, e.detail)}
            >
              + Add to plan
            </button>
          )}
          {idea.can_edit && (
            <button
              className="secondary ideaedit"
              type="button"
              aria-label={`Edit idea ${idea.title}`}
              aria-disabled={ui.disabled ? "true" : undefined}
              data-edit-idea={idea.id}
              onClick={() => ui.onEdit(idea)}
            >
              Edit
            </button>
          )}
        </div>
      )}
    </li>
  );
}

function IdeaList({ label, ideas, types, ui }: { label: string; ideas: Idea[]; types: CustomType[]; ui: IdeaUi }) {
  return (
    <ul className="ideas" role="list" aria-label={label}>
      {ideas.map((idea) => (
        <IdeaCard key={idea.id} idea={idea} types={types} ui={ui} />
      ))}
    </ul>
  );
}

function AddIdeaButton({ attach, label, ui }: { attach: string; label: string; ui: IdeaUi }) {
  const onAdd = ui.onAdd;
  if (onAdd === undefined) {
    return null;
  }
  return (
    <button
      className="secondary ideaadd"
      type="button"
      aria-label={label}
      aria-disabled={ui.disabled ? "true" : undefined}
      data-add-idea={attach}
      onClick={() => onAdd(attach)}
    >
      + Add idea
    </button>
  );
}

function PlanRow({
  row,
  band,
  types,
  outside,
  edit,
  ui,
}: {
  row: Row;
  band: Band;
  types: CustomType[];
  outside: boolean;
  edit: CardEdit;
  ui: IdeaUi;
}) {
  const info = typeInfo(row.item, types);
  const classes = ["r", row.item.type === "travel" ? "travel" : "", row.ideas.length > 0 ? "hasideas" : ""].filter((c) => c !== "");
  return (
    <li className={classes.join(" ")}>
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
      {row.ideas.length > 0 && <IdeaList label={`Ideas for ${row.item.title}`} ideas={row.ideas} types={types} ui={ui} />}
    </li>
  );
}

// One option of a fork: time with its type icon, title, meta, the who line, the maps link, the overlap line (plans outside
// the choice) and the editors' Edit button.
function OptionCard({ option, types, marks, edit, ui }: { option: ForkOption; types: CustomType[]; marks: Mark[]; edit: CardEdit; ui: IdeaUi }) {
  const { item } = option;
  const onEdit = edit.onEdit;
  const info = typeInfo(item, types);
  const hasMaps = item.address.trim() !== "";
  const who = marks.filter((m) => m.kind === "option" && m.id === item.id);
  return (
    <li className="card">
      <div className="optline">
        <span className={`opticon tint${info.tint}`} aria-hidden="true">
          <TypeIcon name={info.icon} />
        </span>
        {option.label !== "" && <span className="time">{option.label}</span>}
      </div>
      <h4>
        <span className="sr-only">{info.name}: </span>
        {item.title}
      </h4>
      {item.notes.trim() !== "" && <p className="meta">{item.notes}</p>}
      <p className={who.length > 0 ? "optwho" : "optwho none"} id={`who-${item.id}`}>
        {whoLine(who)}
      </p>
      <CardTodoLines itemId={item.id} jump={edit.todos} />
      {option.overlaps.length > 0 && (
        <p className="overlap">
          <TypeIcon name="overlap" />
          Overlaps with {option.overlaps.join(", ")}
        </p>
      )}
      {(hasMaps || onEdit !== undefined || ui.onMark !== undefined) && (
        <div className="cardactions">
          {ui.onMark !== undefined && (
            <MarkToggle
              kind="option"
              id={item.id}
              title={item.title}
              pressed={who.some((m) => m.mine)}
              busy={ui.markBusy("option", item.id)}
              disabled={ui.disabled}
              whoId={`who-${item.id}`}
              onToggle={ui.onMark}
            />
          )}
          {onEdit !== undefined && (
            <button
              className="secondary cardedit"
              type="button"
              aria-label={`Edit ${item.title}`}
              aria-disabled={edit.disabled ? "true" : undefined}
              data-edit-item={item.id}
              data-edit-row="item"
              onClick={() => onEdit(item)}
            >
              Edit
            </button>
          )}
          {hasMaps && (
            <a className="maps" href={mapsUrl(item.address)} target="_blank" rel="noopener noreferrer">
              <TypeIcon name="pin" />
              Open in maps
              <span className="sr-only">: {item.title} (opens in a new tab)</span>
            </a>
          )}
        </div>
      )}
    </li>
  );
}

// A live choice as one fork. Each option's ideas sit beside it (desktop) or below it (phones) under the option's name.
function ForkRow({ row, band, types, marks, edit, ui }: { row: Row; band: Band; types: CustomType[]; marks: Mark[]; edit: CardEdit; ui: IdeaUi }) {
  const fork = row.fork;
  if (fork === null) {
    return null;
  }
  const info = typeInfo(row.item, types);
  const labelId = `fork-${fork.choice.id}`;
  const withIdeas = fork.options.filter((o) => o.ideas.length > 0);
  return (
    <li className={withIdeas.length > 0 ? "r hasideas" : "r"}>
      <div className={bandClass(band)} aria-hidden="true">
        {band.label !== "" && <span>{band.label}</span>}
      </div>
      <div className="rail" aria-hidden="true">
        <div className={`node tint${info.tint}`}>
          <TypeIcon name={info.icon} />
        </div>
      </div>
      <div className="main">
        <div className="fork" role="group" aria-labelledby={labelId}>
          <div className="forkhead">
            <p id={labelId}>{forkLabel(fork.part)}</p>
            {edit.choice !== undefined && (
              <>
                <button
                  className="link"
                  type="button"
                  aria-label={`Change choice: ${joinTitles(fork.options.map((o) => o.item.title), "or")}`}
                  aria-disabled={edit.disabled ? "true" : undefined}
                  data-change-choice={fork.choice.id}
                  onClick={() => edit.choice?.onChange(fork.choice)}
                >
                  Change
                </button>
                <UngroupButton choice={fork.choice} edit={edit} ch={edit.choice} />
              </>
            )}
          </div>
          <ul className="opts" role="list" aria-labelledby={labelId}>
            {fork.options.map((o) => (
              <OptionCard key={o.item.id} option={o} types={types} marks={marks} edit={edit} ui={ui} />
            ))}
          </ul>
        </div>
      </div>
      {withIdeas.length > 0 && (
        <div className="ideacol">
          {withIdeas.map((o) => (
            <div key={o.item.id} className="ideagroup">
              <p className="ideahead" aria-hidden="true">
                {o.item.title}
              </p>
              <IdeaList label={`Ideas for ${o.item.title}`} ideas={o.ideas} types={types} ui={ui} />
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

function DayIdeasRow({ day, band, types, ui }: { day: Day; band: Band; types: CustomType[]; ui: IdeaUi }) {
  return (
    <li className="r dayideas hasideas">
      <div className={bandClass(band)} aria-hidden="true" />
      <div className="rail" aria-hidden="true" />
      <div className="main">Ideas for the day</div>
      <IdeaList
        label={day.outside ? "Ideas for the dates outside the trip" : `Ideas for Day ${day.index}`}
        ideas={day.dayIdeas}
        types={types}
        ui={ui}
      />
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

function DayItem({ day, bands, types, marks, edit, ui }: { day: Day; bands: DayBands; types: CustomType[]; marks: Mark[]; edit: CardEdit; ui: IdeaUi }) {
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
        {!day.outside && <AddIdeaButton attach={`day:${day.date}`} label={`Add idea to Day ${day.index}`} ui={ui} />}
      </div>
      <ol className="plan" role="list">
        {day.dayIdeas.length > 0 && <DayIdeasRow day={day} band={bands.head} types={types} ui={ui} />}
        {day.rows.length === 0 && day.dayIdeas.length === 0 && (
          <AuxRow kind="clear" band={bands.tail}>
            Nothing planned.
          </AuxRow>
        )}
        {day.rows.map((row, i) =>
          row.fork !== null ? (
            <ForkRow key={`fork-${row.fork.choice.id}`} row={row} band={bands.rows[i] ?? bands.tail} types={types} marks={marks} edit={edit} ui={ui} />
          ) : (
            <PlanRow key={`${row.kind}-${row.item.id}`} row={row} band={bands.rows[i] ?? bands.tail} types={types} outside={day.outside} edit={edit} ui={ui} />
          ),
        )}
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

function Days({ view, edit, ui }: { view: TripView; edit: CardEdit; ui: IdeaUi }) {
  const days = buildTimeline(view);
  const bands = bandsFor(days);
  return (
    <ol className="days">
      {days.map((day, i) => {
        const b = bands[i];
        return b === undefined ? null : (
          <DayItem key={day.outside ? "outside" : day.date} day={day} bands={b} types={view.types} marks={view.marks} edit={edit} ui={ui} />
        );
      })}
    </ol>
  );
}

// The trip's ideas with no day yet, after the last day. Always drawn; the hint shows while it is empty.
function AnytimeSection({ view, headingRef, ui }: { view: TripView; headingRef: RefObject<HTMLHeadingElement | null>; ui: IdeaUi }) {
  const ideas = anytimeIdeas(view);
  return (
    <section className="anytime" aria-labelledby="anytime-heading">
      <div className="anytimehead">
        <h3 id="anytime-heading" tabIndex={-1} ref={headingRef}>
          Anytime ideas
        </h3>
        <AddIdeaButton attach="any" label="Add idea to Anytime" ui={ui} />
      </div>
      {ideas.length > 0 ? (
        <IdeaList label="Anytime ideas" ideas={ideas} types={view.types} ui={ui} />
      ) : (
        <p className="hint">Ideas with no day yet. Add one and pick a day when you plan it.</p>
      )}
    </section>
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
  return { message: r.message, dialogKey: r.dialogKey, refreshFailed: refreshFailedText(r), notRefreshed: notRefreshedText(r), focus: null, ideaFocus: null };
}

// A draft (any status but active) cannot be shared; its button is aria-disabled and opens nothing.
function isDraft(t: Trip): boolean {
  return t.status !== "active";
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
  const [ideaDlg, setIdeaDlg] = useState<IdeaDlg | null>(null);
  const [planDlg, setPlanDlg] = useState<PlanDlg | null>(null);
  const [todoDlg, setTodoDlg] = useState<TodoDlg | null>(null);
  const todoDlgRef = useRef(todoDlg);
  const todoSeqRef = useRef(0);
  // The record a successful to-do write returned (or the id it removed), applied to the held view when the dialog closes.
  const todoPatchRef = useRef<TodoPatch | null>(null);
  const planSeqRef = useRef(0);
  const [choiceDlg, setChoiceDlg] = useState<ChoiceDlg | null>(null);
  const [ungroupDlg, setUngroupDlg] = useState<UngroupDlg | null>(null);
  // The choice whose direct Ungroup request is in flight (its buttons are aria-disabled), and the same as a ref for the guard.
  const [ungroupBusy, setUngroupBusy] = useState<number | null>(null);
  const ungroupBusyRef = useRef<number | null>(null);
  const choiceSeqRef = useRef(0);
  const choiceDlgRef = useRef(choiceDlg);
  const ungroupDlgRef = useRef(ungroupDlg);
  // The record a successful choice write returned (or the id it removed), applied to the held view when the flow ends.
  const choicePatchRef = useRef<ChoicePatch | null>(null);
  const [typesOpen, setTypesOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  // A text for the open Types dialog's slot (its refetch failed); a higher seq is newer.
  const [typeNote, setTypeNote] = useState<TypeNote | null>(null);
  const [today] = useState(() => localISO(new Date()));
  // Whether the Done fold of the To-dos section is open; held here so a refetch keeps it.
  const [doneOpen, setDoneOpen] = useState(false);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const anytimeRef = useRef<HTMLHeadingElement>(null);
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
  const ideaDlgRef = useRef(ideaDlg);
  const ideaSeqRef = useRef(0);
  // The record a successful idea write returned (or the id it removed), applied to the held view when the dialog closes.
  const ideaPatchRef = useRef<IdeaPatch | null>(null);
  // The record a successful item write returned (or the id it removed), applied to the held view when the dialog closes.
  const patchRef = useRef<ItemPatch | null>(null);
  // The unannounced outcome of the last write; read only when a refetch settles.
  const slotRef = useRef<Parked | null>(null);
  const retryingRef = useRef(false);
  // True while an Undo is in flight: a refetch settling then must not move focus off where the person is.
  const undoBusyRef = useRef<() => boolean>(() => false);
  const onOpenChangeRef = useRef(onDialogOpenChange);
  // One flag for every trip-page dialog (trip, item, types, share): the focus steps and onDialogOpenChange read it.
  const dialogOpen =
    tripDialogOpen ||
    itemDlg !== null ||
    ideaDlg !== null ||
    todoDlg !== null ||
    planDlg !== null ||
    choiceDlg !== null ||
    ungroupDlg !== null ||
    typesOpen ||
    shareOpen;
  dialogRef.current = dialogOpen;
  todoDlgRef.current = todoDlg;
  choiceDlgRef.current = choiceDlg;
  ungroupDlgRef.current = ungroupDlg;
  typesOpenRef.current = typesOpen;
  loadRef.current = load;
  itemDlgRef.current = itemDlg;
  ideaDlgRef.current = ideaDlg;
  onOpenChangeRef.current = onDialogOpenChange;
  const closeItemRef = useRef(closeItem);
  closeItemRef.current = closeItem;
  const closeIdeaRef = useRef(closeIdea);
  closeIdeaRef.current = closeIdea;
  const closeTodoRef = useRef(closeTodo);
  closeTodoRef.current = closeTodo;
  const closeChoiceRef = useRef(closeChoice);
  closeChoiceRef.current = closeChoice;
  const closeUngroupRef = useRef(closeUngroup);
  closeUngroupRef.current = closeUngroup;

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
    return isLost(a) || a === headingRef.current || a === editRef.current || a === tryAgainRef.current;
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
    ideaPatchRef.current = null;
    todoPatchRef.current = null;
    choicePatchRef.current = null;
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
      setIdeaDlg(null);
      setTodoDlg(null);
      setPlanDlg(null);
      setChoiceDlg(null);
      setUngroupDlg(null);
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
    const lost = isLost(a);
    // With no plans left the empty-state button comes first, ahead of the day headings (which now always exist). The
    // dialog's own return lands on the old day heading, so that counts as focus not yet moved by the person.
    const held = loadRef.current;
    if (held.s === "ok" && held.view.items.length === 0) {
      const add = document.querySelector<HTMLElement>("[data-empty-add]");
      if (add !== null && (lost || (f.day !== null && a === dayHeading(f.day)))) {
        moveFocus(add);
        return;
      }
    }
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

  function ideaHeading(key: string): HTMLElement | null {
    return key === "anytime" ? anytimeRef.current : dayHeading(key);
  }

  // After an idea dialog's refetch settled ok: put focus where the person's work went. Never touches focus while a dialog
  // is open. A move goes to the idea's Edit button in its new place (else the new heading), but only while focus is lost or
  // still on the old heading (where the dialog's own return left it).
  function ideaFocusStep(f: IdeaFocus) {
    if (!mountedRef.current || dialogRef.current) {
      return;
    }
    const a = document.activeElement;
    const lost = isLost(a);
    if (f.moved && f.ideaId !== null) {
      if (!lost && a !== ideaHeading(f.heading)) {
        return;
      }
      const edit = document.querySelector<HTMLElement>(`[data-edit-idea="${f.ideaId}"]`);
      const target = edit ?? ideaHeading(f.newHeading);
      if (target !== null) {
        moveFocus(target);
      }
      return;
    }
    if (!lost) {
      return;
    }
    const target = ideaHeading(f.heading) ?? ideaHeading(f.newHeading) ?? headingRef.current;
    if (target !== null) {
      moveFocus(target);
    }
  }

  // After a to-do dialog's refetch settled ok: focus goes to the saved row's Edit button (or the "Done (N)" header when the
  // row sits in the closed fold), else the To-dos heading (after a delete). Only while focus is lost or where the dialog's
  // own return left it (the control it was opened from); never while a dialog is open.
  function todoFocusStep(f: TodoFocus) {
    if (!mountedRef.current || dialogRef.current) {
      return;
    }
    const a = document.activeElement;
    if (!isLost(a) && a !== fallbackRef.current) {
      return;
    }
    const edit = f.todoId === null ? null : document.querySelector<HTMLElement>(`[data-edit-todo="${f.todoId}"]`);
    let target: HTMLElement | null = document.querySelector<HTMLElement>("[data-todos-heading]");
    if (edit !== null) {
      const fold = edit.closest("details");
      target = fold !== null && !fold.open ? fold.querySelector<HTMLElement>("[data-done-summary]") : edit;
    }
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
        // An empty message was already posted by the flow that parked it (a conversion or an Undo).
        if (slot.message !== "") {
          say(slot.message, undefined, slot.dialogKey ?? undefined);
        }
        if (slot.focus !== null) {
          itemFocusStep(slot.focus);
        }
        if (slot.ideaFocus !== null) {
          ideaFocusStep(slot.ideaFocus);
        }
        if (slot.choiceFocus !== undefined) {
          choiceFocusStep(slot.choiceFocus);
        }
        if (slot.todoFocus !== undefined) {
          todoFocusStep(slot.todoFocus);
        }
      }
      if (!undoBusyRef.current()) {
        focusStep(false);
      }
      flushRegionScroll();
      return;
    }
    if (settled === "session") {
      slotRef.current = null;
      setStatus("");
      setRefreshFailed(false);
      if (slot !== null && typesOpenRef.current) {
        showTypeNote(slot.notRefreshed);
      } else if (slot !== null && slot.notRefreshed !== "") {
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
    if (!fromRetry && !undoBusyRef.current()) {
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
      ideaFocus: null,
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
      ideaFocus: null,
    };
    afterSilent(await fetchView("silent"), false);
  }

  // The idea dialog closed; the same flow as closeItem: the held view takes the write's result in the flush that closes the
  // dialog, the outcome is parked, a silent refetch follows and afterSilent posts the message and moves focus.
  async function closeIdea(result?: IdeaResult) {
    const dlg = ideaDlgRef.current;
    const held = loadRef.current;
    if (tripAccess.isLost(id)) {
      leaveLost();
      return;
    }
    if (result === undefined || !result.refresh || dlg === null || held.s !== "ok") {
      flushSync(() => setIdeaDlg(null));
      return;
    }
    const dialogKey = currentDialogKey();
    const patch = ideaPatchRef.current;
    ideaPatchRef.current = null;
    const saved = patch?.kind === "saved" ? patch.idea : null;
    const ideaId = saved?.id ?? dlg.idea?.id ?? null;
    const title = saved?.title ?? dlg.idea?.title ?? "This idea";
    const newHeading = saved === null ? dlg.heading : ideaHeadingKey(saved, held.view.items, held.view.trip);
    const moved = dlg.idea !== undefined && saved !== null && newHeading !== dlg.heading;
    const movedWithin = dlg.idea !== undefined && saved !== null && !moved && saved.item_id !== dlg.idea.item_id;
    flushSync(() => {
      if (patch !== null) {
        setLoad((prev) => (prev.s === "ok" ? { s: "ok", view: applyIdeaPatch(prev.view, patch) } : prev));
      }
      setIdeaDlg(null);
    });
    slotRef.current = {
      message: result.message,
      dialogKey,
      refreshFailed: patch === null ? itemChangedElsewhereRefreshFailedText(title) : itemRefreshFailedText(title),
      notRefreshed: patch === null ? MSG_IDEA_NOT_REFRESHED : result.message,
      focus: null,
      ideaFocus: { heading: dlg.heading, newHeading, ideaId, moved: moved || movedWithin },
    };
    afterSilent(await fetchView("silent"), false);
  }

  // The to-do dialog closed; the same flow as closeIdea: the held view takes the write's result in the flush that closes the
  // dialog, the outcome is parked, a silent refetch follows and afterSilent posts the message and moves focus.
  async function closeTodo(result?: TodoResult) {
    const dlg = todoDlgRef.current;
    const held = loadRef.current;
    if (tripAccess.isLost(id)) {
      leaveLost();
      return;
    }
    if (result === undefined || !result.refresh || dlg === null || held.s !== "ok") {
      flushSync(() => setTodoDlg(null));
      return;
    }
    const dialogKey = currentDialogKey();
    const patch = todoPatchRef.current;
    todoPatchRef.current = null;
    const saved = patch?.kind === "saved" ? patch.todo : null;
    const title = saved?.title ?? dlg.todo?.title ?? "This to-do";
    flushSync(() => {
      if (patch !== null) {
        setLoad((prev) => (prev.s === "ok" ? { s: "ok", view: applyTodoPatch(prev.view, patch) } : prev));
      }
      setTodoDlg(null);
    });
    slotRef.current = {
      message: result.message,
      dialogKey,
      refreshFailed: patch === null ? itemChangedElsewhereRefreshFailedText(title) : itemRefreshFailedText(title),
      notRefreshed: patch === null ? MSG_TODO_NOT_REFRESHED : result.message,
      focus: null,
      ideaFocus: null,
      todoFocus: { todoId: patch?.kind === "deleted" ? null : (saved?.id ?? dlg.todo?.id ?? null) },
    };
    afterSilent(await fetchView("silent"), false);
  }

  // After a choice flow's refetch settled ok: put focus where the person's work went. Never touches focus while a dialog is
  // open, nor after the person moved it elsewhere in the page. Where the dialog's own return left it (the control it was
  // opened from, or the day's heading) or where nothing has focus counts as not moved.
  function choiceFocusStep(f: ChoiceFocus) {
    if (!mountedRef.current || dialogRef.current) {
      return;
    }
    const a = document.activeElement;
    const lost = isLost(a);
    const heading = dayHeading(f.day);
    const onChoiceControl =
      a instanceof HTMLElement && (a.hasAttribute("data-make-choice") || a.hasAttribute("data-change-choice") || a.hasAttribute("data-ungroup"));
    const unmoved = lost || a === heading;
    if (f.kind === "survive") {
      if (document.querySelector(f.selector) !== null || !unmoved) {
        return;
      }
    } else if (!unmoved && !onChoiceControl) {
      return;
    }
    let target: HTMLElement | null = null;
    if (f.kind === "change") {
      target = f.choiceId === null ? null : document.querySelector<HTMLElement>(`[data-change-choice="${f.choiceId}"]`);
    } else if (f.kind === "edit") {
      target = document.querySelector<HTMLElement>(`[data-edit-item="${f.itemId}"]:not([data-edit-row="checkout"])`);
    }
    target = target ?? heading ?? document.querySelector<HTMLElement>("h3[data-day]") ?? headingRef.current;
    if (target !== null) {
      moveFocus(target);
    }
  }

  // A choice flow that wrote (or learned the choice changed) ended: the held view takes the write's result in the flush
  // that closes the dialogs, the outcome is parked and a silent refetch follows; afterSilent posts it and moves focus.
  async function settleChoice(message: string, focus: ChoiceFocus, title: string) {
    const dialogKey = currentDialogKey();
    const patch = choicePatchRef.current;
    choicePatchRef.current = null;
    flushSync(() => {
      if (patch !== null) {
        setLoad((prev) => (prev.s === "ok" ? { s: "ok", view: applyChoicePatch(prev.view, patch) } : prev));
      }
      setChoiceDlg(null);
      setUngroupDlg(null);
    });
    slotRef.current = {
      message,
      dialogKey,
      refreshFailed: patch === null ? itemChangedElsewhereRefreshFailedText(title) : itemRefreshFailedText(title),
      notRefreshed: patch === null ? MSG_CHOICE_NOT_REFRESHED : message,
      focus: null,
      ideaFocus: null,
      choiceFocus: focus,
    };
    afterSilent(await fetchView("silent"), false);
  }

  // The choice dialog closed. Undefined (Cancel, Discard, Escape) just closes it.
  async function closeChoice(result?: ChoiceResult) {
    const dlg = choiceDlgRef.current;
    if (tripAccess.isLost(id)) {
      leaveLost();
      return;
    }
    if (result === undefined || !result.refresh || dlg === null || loadRef.current.s !== "ok") {
      flushSync(() => setChoiceDlg(null));
      return;
    }
    const focus: ChoiceFocus =
      result.how === "theirs" ? { kind: "survive", selector: dlg.trigger, day: dlg.day } : { kind: "change", choiceId: result.choiceId, day: dlg.day };
    await settleChoice(result.message, focus, CHOICE_SUBJECT);
  }

  // The Ungroup confirm closed. Undefined (Keep the choice, Escape) just closes it; after a role change that removed the
  // editor controls focus goes to the day's heading.
  async function closeUngroup(result?: UngroupResult) {
    const dlg = ungroupDlgRef.current;
    const held = loadRef.current;
    if (tripAccess.isLost(id)) {
      leaveLost();
      return;
    }
    if (dlg === null || held.s !== "ok") {
      flushSync(() => setUngroupDlg(null));
      return;
    }
    if (result === undefined) {
      flushSync(() => setUngroupDlg(null));
      if (!allows(tripAccess.roleFor(id, held.view.trip.role), "edit_plan")) {
        const heading = dayHeading(dlg.day);
        if (heading !== null) {
          moveFocus(heading);
        }
      }
      return;
    }
    const focus: ChoiceFocus =
      result.kind === "done"
        ? { kind: "edit", itemId: choiceItems(held.view, dlg.choice)[0]?.id ?? dlg.choice.item_ids[0], day: dlg.day }
        : { kind: "survive", selector: `[data-ungroup="${dlg.choice.id}"]`, day: dlg.day };
    await settleChoice(result.message, focus, CHOICE_SUBJECT);
  }

  // Ungroup with no marks to clear: no question, one request, a second press while it is in flight is ignored.
  async function ungroupDirect(choice: Choice, day: string) {
    if (ungroupBusyRef.current !== null || pageDown || loadRef.current.s !== "ok") {
      return;
    }
    ungroupBusyRef.current = choice.id;
    setUngroupBusy(choice.id);
    choicePatchRef.current = null;
    let r: ChoiceOutcome;
    try {
      r = await submitChoice({ kind: "delete", choice });
    } catch {
      r = { kind: "generic" };
    }
    ungroupBusyRef.current = null;
    if (!mountedRef.current) {
      return;
    }
    setUngroupBusy(null);
    const survive: ChoiceFocus = { kind: "survive", selector: `[data-ungroup="${choice.id}"]`, day };
    const heldNow = loadRef.current;
    if (r.kind === "ok") {
      const firstId = heldNow.s === "ok" ? (choiceItems(heldNow.view, choice)[0]?.id ?? choice.item_ids[0]) : choice.item_ids[0];
      await settleChoice(MSG_UNGROUPED, { kind: "edit", itemId: firstId, day }, CHOICE_SUBJECT);
    } else if (r.kind === "trip_not_found") {
      tripGone();
    } else if (isAccessChanged(r)) {
      if (r.state === "view_only" || r.state === "ok") {
        if (r.state === "ok") {
          say(r.message);
        }
        await settleChoice("", survive, CHOICE_SUBJECT);
      } else {
        say(r.message);
      }
    } else if (r.kind === "item_gone") {
      await settleChoice(MSG_CHOICE_GONE, survive, CHOICE_SUBJECT);
    } else if (r.kind === "version_conflict") {
      await settleChoice(failureMessage(r), survive, CHOICE_SUBJECT);
    } else if (r.kind !== "gone") {
      say(sessionText(r) ?? failureMessage(r));
    }
  }

  function openMake(item: Item) {
    const held = loadRef.current;
    if (pageDown || held.s !== "ok") {
      return;
    }
    openChoiceDialog(held.view, item, undefined, `[data-make-choice="${item.id}"]`);
  }

  // Open the choice dialog on `opener` (a change passes its choice); focus returns to `trigger` or the day's heading.
  function openChoiceDialog(view: TripView, opener: Item, choice: Choice | undefined, trigger: string) {
    const day = dayKey(opener, view.trip);
    choicePatchRef.current = null;
    fallbackRef.current = dayHeading(day);
    choiceSeqRef.current += 1;
    setChoiceDlg({ opener, ...(choice === undefined ? {} : { choice }), day, trigger, seq: choiceSeqRef.current });
  }

  function openChange(choice: Choice) {
    const held = loadRef.current;
    const opener = held.s === "ok" ? choiceItems(held.view, choice)[0] : undefined;
    if (pageDown || held.s !== "ok" || opener === undefined) {
      return;
    }
    openChoiceDialog(held.view, opener, choice, `[data-change-choice="${choice.id}"]`);
  }

  function openUngroup(choice: Choice) {
    const held = loadRef.current;
    const first = held.s === "ok" ? choiceItems(held.view, choice)[0] : undefined;
    if (pageDown || held.s !== "ok" || first === undefined || ungroupBusyRef.current !== null) {
      return;
    }
    const day = dayKey(first, held.view.trip);
    fallbackRef.current = dayHeading(day);
    const marks = optionMarkCount(held.view, choice.item_ids);
    if (marks === 0) {
      void ungroupDirect(choice, day);
      return;
    }
    choicePatchRef.current = null;
    choiceSeqRef.current += 1;
    setUngroupDlg({ choice, titles: titlesOf(held.view, choice), marks, day, seq: choiceSeqRef.current });
  }

  // A silent refetch that keeps the held view fresh while a dialog stays open (nothing is announced or focused).
  async function refetchQuiet() {
    if (!mountedRef.current) {
      return;
    }
    if ((await fetchView("silent")) === "gone") {
      tripGone();
    }
  }

  const { submit: submitIdea } = useIdeaWrites({
    tripId: id,
    onWritten: (patch) => {
      ideaPatchRef.current = patch;
    },
    onRoleDenied: () => void refetchQuiet(),
  });

  const { submit: submitTodo } = useTodoWrites({
    tripId: id,
    onWritten: (patch) => {
      todoPatchRef.current = patch;
    },
    onRoleDenied: () => void refetchQuiet(),
  });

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

  const { submit: submitChoice } = useChoiceWrites({
    tripId: id,
    onWritten: (patch) => {
      choicePatchRef.current = patch;
    },
  });

  const { submit: submitType } = useTypeWrites({
    tripId: id,
    onWritten: (patch) => {
      typePatchRef.current = patch;
    },
  });

  // What the add-to-plan and Undo flows use of this screen (read through a ref in the hook, so it may change every render).
  const planScreen: PlanScreen = {
    isMounted: () => mountedRef.current,
    isDialogOpen: () => dialogRef.current,
    held: () => (loadRef.current.s === "ok" ? loadRef.current.view : null),
    openPicker: openPlanPicker,
    closePicker: () => flushSync(() => setPlanDlg(null)),
    commit: (update, closePicker) => {
      // An earlier fetch still in flight must not overwrite the patched view.
      seqRef.current += 1;
      flushSync(() => {
        setLoad((prev) => (prev.s === "ok" ? { s: "ok", view: update(prev.view) } : prev));
        if (closePicker) {
          setPlanDlg(null);
        }
      });
    },
    adding: (on) => setStatus((prev) => (on ? MSG_ADDING : prev === MSG_ADDING ? "" : prev)),
    refetch: refetchParked,
    gone: tripGone,
    heading: ideaHeading,
    pageHeading: () => headingRef.current,
    focusUnmoved,
  };
  const conversion = usePlanConversion(planScreen, id);
  const marking = useMarkToggle(planScreen, id);
  const todoTicking = useTodoTick(planScreen, id);
  undoBusyRef.current = conversion.undoBusy;

  // A conversion or an Undo posted its outcome already: park only what a failed refetch says, then run the silent refetch.
  async function refetchParked(park: QuietPark) {
    if (!mountedRef.current) {
      return;
    }
    slotRef.current = { message: "", dialogKey: null, refreshFailed: park.refreshFailed, notRefreshed: park.notRefreshed, focus: null, ideaFocus: null };
    afterSilent(await fetchView("silent"), false);
  }

  function openPlanPicker(idea: Idea) {
    if (pageDown || loadRef.current.s !== "ok") {
      return;
    }
    fallbackRef.current = anytimeRef.current;
    planSeqRef.current += 1;
    setPlanDlg({ idea, seq: planSeqRef.current });
  }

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

  function openIdeaAdd(attach: string) {
    if (pageDown) {
      return;
    }
    ideaPatchRef.current = null;
    const heading = attach === "any" ? "anytime" : attach.slice(4);
    fallbackRef.current = ideaHeading(heading);
    ideaSeqRef.current += 1;
    setIdeaDlg({ attach, heading, seq: ideaSeqRef.current });
  }

  function openIdeaEdit(idea: Idea) {
    const held = loadRef.current;
    if (pageDown || held.s !== "ok") {
      return;
    }
    const heading = ideaHeadingKey(idea, held.view.items, held.view.trip);
    ideaPatchRef.current = null;
    fallbackRef.current = ideaHeading(heading);
    ideaSeqRef.current += 1;
    setIdeaDlg({ idea, attach: "any", heading, seq: ideaSeqRef.current });
  }

  function openTodoAdd() {
    if (pageDown || loadRef.current.s !== "ok") {
      return;
    }
    todoPatchRef.current = null;
    fallbackRef.current = document.querySelector<HTMLElement>("[data-add-todo]");
    todoSeqRef.current += 1;
    setTodoDlg({ seq: todoSeqRef.current });
  }

  function openTodoEdit(todo: Todo) {
    if (pageDown || loadRef.current.s !== "ok") {
      return;
    }
    todoPatchRef.current = null;
    fallbackRef.current = document.querySelector<HTMLElement>(`[data-edit-todo="${todo.id}"]`);
    todoSeqRef.current += 1;
    setTodoDlg({ todo, seq: todoSeqRef.current });
  }

  // A strip entry or card line: focus that to-do's checkbox (opening the Done fold first when it sits inside the closed one).
  function jumpToTodo(todoId: number) {
    const sel = `input[data-todo="${todoId}"]`;
    let box = document.querySelector<HTMLElement>(sel);
    const fold = box?.closest("details") ?? null;
    if (fold !== null && !fold.open) {
      flushSync(() => setDoneOpen(true));
      box = document.querySelector<HTMLElement>(sel);
    }
    if (box !== null) {
      moveFocus(box);
    }
  }

  function focusTodosHeading() {
    const heading = document.querySelector<HTMLElement>("[data-todos-heading]");
    if (heading !== null) {
      moveFocus(heading);
    }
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
    const role = tripAccess.roleFor(load.view.trip.id, load.view.trip.role);
    const choiceEdit: ChoiceEdit | undefined = allows(role, "edit_plan")
      ? { view: load.view, busy: ungroupBusy, onMake: openMake, onChange: openChange, onUngroup: openUngroup }
      : undefined;
    const jump = todoJump(load.view.todos, today, pageDown, jumpToTodo, focusTodosHeading);
    const edit: CardEdit = { onEdit: allows(role, "edit_plan") ? openItemEdit : undefined, choice: choiceEdit, disabled: pageDown, todos: jump };
    const ui: IdeaUi = {
      onAdd: allows(role, "add_idea") ? openIdeaAdd : undefined,
      onEdit: openIdeaEdit,
      onPlan: allows(role, "edit_plan") ? conversion.onPlan : undefined,
      adding: conversion.adding,
      disabled: pageDown,
      marks: load.view.marks,
      onMark: allows(role, "mark") ? marking.toggle : undefined,
      markBusy: marking.isBusy,
    };
    const todoUi: TodoUi = {
      today,
      items: load.view.items,
      canEdit: allows(role, "edit_plan"),
      disabled: pageDown,
      onTick: allows(role, "tick") ? todoTicking.tick : undefined,
      isBusy: todoTicking.isBusy,
      onAdd: allows(role, "edit_plan") ? openTodoAdd : undefined,
      onEdit: allows(role, "edit_plan") ? openTodoEdit : undefined,
    };
    if (load.view.items.length === 0) {
      return (
        <>
          <div className="emptystate">
            <p>
              <b>Nothing planned yet.</b>
            </p>
            <p className="hint">Plans added to this trip will show here, day by day.</p>
            {allows(role, "edit_plan") && (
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
          <StillToBook jump={jump} />
          <Days view={load.view} edit={edit} ui={ui} />
          <AnytimeSection view={load.view} headingRef={anytimeRef} ui={ui} />
          <TodoSection todos={load.view.todos} ui={todoUi} doneOpen={doneOpen} onDoneToggle={setDoneOpen} />
        </>
      );
    }
    return (
      <>
        <StillToBook jump={jump} />
        <Legend types={load.view.types} />
        <Days view={load.view} edit={edit} ui={ui} />
        <AnytimeSection view={load.view} headingRef={anytimeRef} ui={ui} />
        <TodoSection todos={load.view.todos} ui={todoUi} doneOpen={doneOpen} onDoneToggle={setDoneOpen} />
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
          onRemoved={() => void refetchQuiet()}
          fallbackFocus={shareRef}
          accessFocus={headingRef}
          onClose={() => (tripAccess.isLost(id) ? leaveLost() : flushSync(() => setShareOpen(false)))}
        />
      )}
      {ideaDlg !== null && load.s === "ok" && (
        <IdeaDialog
          key={`idea-${ideaDlg.seq}`}
          view={load.view}
          idea={ideaDlg.idea}
          defaultAttach={ideaDlg.attach}
          fallbackFocus={fallbackRef}
          accessFocus={headingRef}
          onSubmit={submitIdea}
          onRefetch={() => void refetchQuiet()}
          onClose={(r) => void closeIdeaRef.current(r)}
        />
      )}
      {todoDlg !== null && load.s === "ok" && (
        <TodoDialog
          key={`todo-${todoDlg.seq}`}
          view={load.view}
          todo={todoDlg.todo}
          today={today}
          fallbackFocus={fallbackRef}
          accessFocus={headingRef}
          onSubmit={submitTodo}
          onRefetch={() => void refetchQuiet()}
          onClose={(r) => void closeTodoRef.current(r)}
        />
      )}
      {planDlg !== null && load.s === "ok" && (
        <AddToPlanDialog
          key={`plan-${planDlg.seq}`}
          view={load.view}
          idea={planDlg.idea}
          fallbackFocus={fallbackRef}
          accessFocus={headingRef}
          onSubmit={conversion.submitAdd}
          onAdded={(item, detail, cleared) => conversion.pickerAdded(planDlg.idea, item, detail, cleared)}
          onStale={() => conversion.pickerStale(planDlg.idea)}
          onRefetch={() => conversion.pickerRefetch(planDlg.idea)}
          onClose={() => (tripAccess.isLost(id) ? leaveLost() : flushSync(() => setPlanDlg(null)))}
        />
      )}
      {choiceDlg !== null && load.s === "ok" && (
        <ChoiceDialog
          key={`choice-${choiceDlg.seq}`}
          trip={load.view.trip}
          view={load.view}
          opener={choiceDlg.opener}
          choice={choiceDlg.choice}
          fallbackFocus={fallbackRef}
          accessFocus={headingRef}
          onSubmit={submitChoice}
          onRefetch={() => void refetchQuiet()}
          onClose={(r) => void closeChoiceRef.current(r)}
        />
      )}
      {ungroupDlg !== null && load.s === "ok" && (
        <UngroupConfirm
          key={`ungroup-${ungroupDlg.seq}`}
          trip={load.view.trip}
          choice={ungroupDlg.choice}
          titles={ungroupDlg.titles}
          marks={ungroupDlg.marks}
          fallbackFocus={fallbackRef}
          onSubmit={submitChoice}
          onClose={(r) => void closeUngroupRef.current(r)}
        />
      )}
      {itemDlg !== null && load.s === "ok" && (
        <ItemDialog
          key={`item-${itemDlg.seq}`}
          trip={load.view.trip}
          types={load.view.types}
          item={itemDlg.item}
          heldView={load.view}
          onRefused={() => void refetchQuiet()}
          fallbackFocus={fallbackRef}
          accessFocus={headingRef}
          onSubmit={submitItem}
          onClose={(r) => void closeItemRef.current(r)}
        />
      )}
    </>
  );
}
