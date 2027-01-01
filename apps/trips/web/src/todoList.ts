import type { Item, TickAnswer, Todo, TodoPerson } from "./api";
import { localISO, shortLabel } from "./dates";

// Open to-dos in list order: overdue first (the end date is before today), then by end date, then id.
export function openTodos(todos: Todo[], today: string): Todo[] {
  return todos
    .filter((t) => !t.done)
    .sort((a, b) => Number(isOverdue(b, today)) - Number(isOverdue(a, today)) || cmp(a.end_date, b.end_date) || a.id - b.id);
}

// Finished to-dos, most recently done first (done_at descending), then id.
export function doneTodos(todos: Todo[]): Todo[] {
  return todos.filter((t) => t.done).sort((a, b) => doneMs(b) - doneMs(a) || a.id - b.id);
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function doneMs(t: Todo): number {
  const ms = t.done_at === null ? Number.NaN : Date.parse(t.done_at);
  return Number.isNaN(ms) ? 0 : ms;
}

// Due today is not overdue; only an open to-do can be overdue.
export function isOverdue(t: Todo, today: string): boolean {
  return !t.done && t.end_date < today;
}

function joinNames(names: string[]): string {
  if (names.length <= 1) {
    return names.join("");
  }
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

// "for you and Ana" (the viewer first), or "nobody assigned".
export function assigneeLine(t: Todo): string {
  if (t.assignees.length === 0) {
    return "nobody assigned";
  }
  const mine = t.assignees.filter((a) => a.mine).map(() => "you");
  const others = t.assignees.filter((a) => !a.mine).map((a) => a.name);
  return `for ${joinNames([...mine, ...others])}`;
}

function who(p: TodoPerson | null): string | null {
  if (p === null) {
    return null;
  }
  return p.mine ? "you" : p.name;
}

// "Done by Ana, Apr 2": the date is the viewer's local date of the tick.
export function doneLine(t: Todo): string {
  const by = who(t.done_by);
  const at = t.done_at === null || Number.isNaN(Date.parse(t.done_at)) ? null : shortLabel(localISO(new Date(t.done_at)));
  return `Done${by === null ? "" : ` by ${by}`}${at === null ? "" : `, ${at}`}`;
}

export function planTitle(t: Todo, items: Item[]): string | null {
  return t.item_id === null ? null : (items.find((i) => i.id === t.item_id)?.title ?? null);
}

// The outcome text of a tick answer, from the state the press asked for.
export function tickMessage(title: string, want: boolean, a: TickAnswer): string {
  if (a.applied) {
    return `Marked ${title} ${want ? "done" : "not done"}`;
  }
  if (a.done === want) {
    if (!want) {
      return "Already not done";
    }
    const by = who(a.done_by);
    return by === null ? "Already done" : `Already done by ${by}`;
  }
  return `Not changed: ${title} is still ${a.done ? "done" : "not done"}`;
}
