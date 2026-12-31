// The idea dialog's form: its values, validation, the "Attach to" choices and the access action of an idea write.
import type { CustomType, Failure, Idea, IdeaInput, IdeaType, Item, Trip, TripView } from "./api";
import { dayShortLabel } from "./dates";
import type { CompareRow } from "./editing";
import { failureText, MSG_IDEA_TYPE_DELETED } from "./messages";
import type { AccessAction } from "./roles";
import { buildTimeline } from "./timeline";
import { typeInfo } from "./typeInfo";

export const MAX_IDEA_TITLE = 120;
export const MAX_IDEA_NOTE = 500;
const ANYTIME_LABEL = "Anytime (no day yet)";
export const MSG_IDEA_NOTE_TOO_LONG = `The note is too long. Use at most ${MAX_IDEA_NOTE} characters.`;

export type IdeaField = "title" | "type" | "note" | "attach";
export type IdeaErrors = Partial<Record<IdeaField, string>>;
export type IdeaForm = {
  title: string;
  // Null while no type is chosen (a custom type was deleted under the dialog).
  type: IdeaType | null;
  customTypeId: number | null;
  note: string;
  // "any", "day:<YYYY-MM-DD>" or "item:<id>".
  attach: string;
};

export type AttachOption = { value: string; label: string };

const runes = (s: string) => Array.from(s).length;

export function attachValueOf(idea: Pick<Idea, "day" | "item_id">): string {
  if (idea.day !== null) {
    return `day:${idea.day}`;
  }
  return idea.item_id !== null ? `item:${idea.item_id}` : "any";
}

type OptionView = Pick<TripView, "trip" | "items" | "ideas" | "types" | "members"> & Partial<Pick<TripView, "choices">>;

// For each day "Day N · <date> (the whole day)", then that day's plans by title (a stay on its check-in day only), then
// Anytime. `keep` adds the idea's own day when it lies outside the trip dates (so an edit does not silently move it).
export function attachOptions(view: OptionView, keep?: Pick<Idea, "day" | "item_id">): AttachOption[] {
  const out: AttachOption[] = [];
  for (const day of buildTimeline(view)) {
    if (day.outside) {
      continue;
    }
    out.push({ value: `day:${day.date}`, label: `Day ${day.index} · ${dayShortLabel(day.date)} (the whole day)` });
    for (const row of day.rows) {
      if (row.fork !== null) {
        for (const o of row.fork.options) {
          out.push({ value: `item:${o.item.id}`, label: `\u00a0\u00a0${o.item.title}` });
        }
      } else if (row.kind !== "checkout") {
        out.push({ value: `item:${row.item.id}`, label: `\u00a0\u00a0${row.item.title}` });
      }
    }
  }
  if (keep?.day != null && keep.day !== "" && !out.some((o) => o.value === `day:${keep.day}`)) {
    out.push({ value: `day:${keep.day}`, label: `${dayShortLabel(keep.day)} (outside the trip dates)` });
  }
  const keptItem = keep?.item_id == null ? undefined : view.items.find((i) => i.id === keep.item_id);
  if (keptItem !== undefined && !out.some((o) => o.value === `item:${keptItem.id}`)) {
    out.push({ value: `item:${keptItem.id}`, label: `${keptItem.title} (outside the trip dates)` });
  }
  out.push({ value: "any", label: ANYTIME_LABEL });
  return out;
}

// The selection when it is still offered, else Anytime.
export function effectiveAttach(attach: string, options: AttachOption[]): string {
  return options.some((o) => o.value === attach) ? attach : "any";
}

export function attachLabel(value: string, options: AttachOption[]): string {
  return (options.find((o) => o.value === value)?.label ?? ANYTIME_LABEL).trim();
}

export function emptyIdeaForm(attach: string): IdeaForm {
  return { title: "", type: "explore", customTypeId: null, note: "", attach };
}

export function formFromIdea(idea: Idea): IdeaForm {
  return { title: idea.title, type: idea.type, customTypeId: idea.custom_type_id, note: idea.note, attach: attachValueOf(idea) };
}

export function dirtyIdeaValues(form: IdeaForm, options: AttachOption[]): string[] {
  const type = form.type === null ? "" : form.type === "custom" ? `custom-${form.customTypeId ?? ""}` : form.type;
  return [form.title, type, form.note, effectiveAttach(form.attach, options)];
}

export function ideaInputFromForm(form: IdeaForm, options: AttachOption[]): IdeaInput {
  const attach = effectiveAttach(form.attach, options);
  const type: IdeaType = form.type ?? "explore";
  return {
    title: form.title.trim(),
    type,
    custom_type_id: type === "custom" ? form.customTypeId : null,
    note: form.note,
    item_id: attach.startsWith("item:") ? Number(attach.slice(5)) : null,
    day: attach.startsWith("day:") ? attach.slice(4) : null,
  };
}

export function validateIdeaForm(form: IdeaForm, types: CustomType[]): IdeaErrors {
  const errs: IdeaErrors = {};
  const title = form.title.trim();
  if (title === "" || runes(title) > MAX_IDEA_TITLE) {
    errs.title = failureText("invalid_title");
  }
  if (form.type === null) {
    errs.type = failureText("invalid_type");
  } else if (form.type === "custom" && !types.some((t) => t.id === form.customTypeId)) {
    errs.type = MSG_IDEA_TYPE_DELETED;
  }
  if (runes(form.note) > MAX_IDEA_NOTE) {
    errs.note = MSG_IDEA_NOTE_TOO_LONG;
  }
  return errs;
}

const FIELD_ORDER: IdeaField[] = ["title", "type", "note", "attach"];

export function firstIdeaError(errs: IdeaErrors): IdeaField | null {
  return FIELD_ORDER.find((f) => errs[f] !== undefined) ?? null;
}

// The field a server failure belongs to, or null when it has none of its own.
export function ideaFieldFor(kind: Failure["kind"]): IdeaField | null {
  switch (kind) {
    case "invalid_title":
      return "title";
    case "invalid_detail":
      return "note";
    case "invalid_type":
      return "type";
    default:
      return null;
  }
}

// The rows of the conflict view: the person's form against the newer saved idea.
export function ideaCompareRows(
  mine: IdeaInput,
  theirs: Idea,
  types: CustomType[],
  options: AttachOption[],
  mineAttach: string,
): CompareRow[] {
  const name = (i: { type: IdeaType; custom_type_id: number | null }) => typeInfo(i, types).name;
  return [
    { label: "Idea", yours: mine.title, theirs: theirs.title },
    { label: "Type", yours: name(mine), theirs: name(theirs) },
    { label: "Note", yours: mine.note, theirs: theirs.note },
    { label: "Attach to", yours: attachLabel(mineAttach, options), theirs: attachLabel(attachValueOf(theirs), options) },
  ];
}

// The access action of an idea write: a new idea and the author's own idea need only `add_idea`; anyone else's idea needs
// `edit_plan`. With the signed-in email unknown the server's `can_edit` stands in for "mine".
export function ideaAccessAction(idea: Idea | undefined, email: string | null): AccessAction {
  if (idea === undefined) {
    return "add_idea";
  }
  if (email !== null) {
    return idea.author_email !== null && idea.author_email.toLowerCase() === email.toLowerCase() ? "add_idea" : "edit_plan";
  }
  return idea.can_edit && idea.author_email !== null ? "add_idea" : "edit_plan";
}

// Where the idea sits on the page, as a heading key: a day (`YYYY-MM-DD`), "outside" or "anytime".
export function ideaHeadingKey(idea: Pick<Idea, "day" | "item_id">, items: Item[], trip: Pick<Trip, "start_date" | "end_date">): string {
  const inTrip = (d: string) => (d >= trip.start_date && d <= trip.end_date ? d : "outside");
  if (idea.day !== null) {
    return inTrip(idea.day);
  }
  const item = idea.item_id === null ? undefined : items.find((i) => i.id === idea.item_id);
  return item === undefined ? "anytime" : inTrip(item.start_date);
}
