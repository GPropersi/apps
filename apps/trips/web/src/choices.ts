// Pure choice rules: the part of day, which plans can be grouped, and whether a choice still draws as a fork. The
// part-of-day table mirrors partOfDay in internal/app/choices_service.go case for case.

import type { Choice, Item, TripView } from "./api";
import { deleteDissolvesText } from "./messages";

export type PartOfDay = "morning" | "afternoon" | "evening" | "any";

// The slot when set, else the local start time as stored (before 12:00 morning, 12:00 to 16:59 afternoon, 17:00 and
// later evening), else "any". Fail closed: an unknown slot or an unreadable time is "any".
export function partOfDay(item: Pick<Item, "slot" | "start_time">): PartOfDay {
  if (item.slot !== null) {
    return item.slot === "morning" || item.slot === "afternoon" || item.slot === "evening" ? item.slot : "any";
  }
  if (item.start_time !== null) {
    const hour = Number(item.start_time.slice(0, 2));
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
      return "any";
    }
    if (hour < 12) {
      return "morning";
    }
    return hour < 17 ? "afternoon" : "evening";
  }
  return "any";
}

// Stays and travel can never be an option.
export function groupable(item: Pick<Item, "type">): boolean {
  return item.type !== "stay" && item.type !== "travel";
}

// Two plans are together when they start on the same day, in the same part of day.
export function together(a: Item, b: Item): boolean {
  return a.start_date === b.start_date && partOfDay(a) === partOfDay(b);
}

// A choice draws as a fork only when it has two or more options, all together, none a stay or travel item. Options the
// view does not hold count against it (the choice is then plain items).
export function isLiveChoice(view: Pick<TripView, "items">, choice: Choice): boolean {
  if (choice.item_ids.length < 2) {
    return false;
  }
  const options: Item[] = [];
  for (const id of choice.item_ids) {
    const item = view.items.find((i) => i.id === id);
    if (item === undefined) {
      return false;
    }
    options.push(item);
  }
  return options.every((o) => groupable(o) && together(o, options[0]));
}

// The choice a plan is in (live or degenerate), if the held view lists one.
export function choiceOfItem(view: Pick<TripView, "choices">, itemId: number): Choice | undefined {
  return view.choices.find((c) => c.item_ids.includes(itemId));
}

// The titles of a choice's other options the view holds, in the choice's order.
export function otherTitles(view: Pick<TripView, "items">, choice: Choice, itemId: number): string[] {
  const titles: string[] = [];
  for (const id of choice.item_ids) {
    const other = id === itemId ? undefined : view.items.find((i) => i.id === id);
    if (other !== undefined) {
      titles.push(other.title);
    }
  }
  return titles;
}

// The sentence for the delete confirm when deleting this plan would leave exactly one other plan in its choice (the
// choice dissolves); null when the choice survives or the other plan is not in the view.
export function dissolveWarning(view: Pick<TripView, "items" | "marks">, choice: Choice, itemId: number): string | null {
  const rest = choice.item_ids.filter((id) => id !== itemId);
  const other = rest.length === 1 ? view.items.find((i) => i.id === rest[0]) : undefined;
  return other === undefined ? null : deleteDissolvesText(other.title, optionMarkCount(view, [other.id]));
}

// The plans that can still be saved in a choice on this day and part of day: groupable, together, and in no other choice.
// `ownChoiceId` is the choice being changed (null when making one); its options are listed when they still fit.
export function listablePlans(view: Pick<TripView, "items" | "choices">, day: string, part: PartOfDay, ownChoiceId: number | null): Item[] {
  const taken = new Set(view.choices.filter((c) => c.id !== ownChoiceId).flatMap((c) => c.item_ids));
  return view.items.filter((i) => groupable(i) && i.start_date === day && partOfDay(i) === part && !taken.has(i.id));
}

// How many "I'm in" marks sit on these options in the held view.
export function optionMarkCount(view: Pick<TripView, "marks">, ids: number[]): number {
  return view.marks.filter((m) => m.kind === "option" && ids.includes(m.id)).length;
}

// The other plans a "Make a choice" could add to this one: groupable, together with it and in no choice. Empty when
// the plan itself is not groupable.
export function groupCandidates(view: TripView, itemId: number): Item[] {
  const me = view.items.find((i) => i.id === itemId);
  if (me === undefined || !groupable(me)) {
    return [];
  }
  const grouped = new Set(view.choices.flatMap((c) => c.item_ids));
  return view.items.filter((i) => i.id !== itemId && groupable(i) && !grouped.has(i.id) && together(i, me));
}
