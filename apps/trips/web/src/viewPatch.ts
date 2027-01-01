// Pure changes to the held trip view: a write's result applied before the silent refetch confirms it.
import type { Choice, Idea, Item, Mark, MarkResult, TickAnswer, Todo, Trip, TripView } from "./api";
import type { IdeaPatch } from "./useIdeaWrites";
import type { ItemPatch } from "./useItemWrites";
import type { TypePatch } from "./useTypeWrites";

// The day heading an item sits under: its start date, or "outside" when that is not a day of the trip.
export function dayKey(item: Item, trip: Trip): string {
  return item.start_date >= trip.start_date && item.start_date <= trip.end_date ? item.start_date : "outside";
}

// The view without the marks of these options (items in a choice).
function withoutOptionMarks(marks: Mark[], itemIds: number[]): Mark[] {
  return marks.filter((m) => !(m.kind === "option" && itemIds.includes(m.id)));
}

// A deleted item leaves its choice. The server dissolves a choice that would keep fewer than two options (the choice
// goes, and so do the remaining option's marks); otherwise the choice keeps the rest and its version moves on by one.
function leaveChoice(view: TripView, itemId: number): { choices: Choice[]; marks: Mark[] } {
  const marks = withoutOptionMarks(view.marks, [itemId]);
  const choice = view.choices.find((c) => c.item_ids.includes(itemId));
  if (choice === undefined) {
    return { choices: view.choices, marks };
  }
  const rest = choice.item_ids.filter((id) => id !== itemId);
  if (rest.length < 2) {
    return { choices: view.choices.filter((c) => c.id !== choice.id), marks: withoutOptionMarks(marks, rest) };
  }
  return { choices: view.choices.map((c) => (c.id === choice.id ? { ...c, version: c.version + 1, item_ids: rest } : c)), marks };
}

export function applyPatch(view: TripView, patch: ItemPatch): TripView {
  if (patch.kind === "deleted") {
    // The server re-attaches a deleted item's ideas to the item's start day; mirror that so a failed refetch is right.
    const gone = view.items.find((i) => i.id === patch.id);
    const ideas =
      gone === undefined ? view.ideas : view.ideas.map((idea) => (idea.item_id === patch.id ? { ...idea, item_id: null, day: gone.start_date } : idea));
    const { choices, marks } = leaveChoice(view, patch.id);
    // The server unlinks each to-do tied to the item and bumps its version. The end date below copies Go's
    // `todoEndDate` fallback (due date, else the trip's last day) for this patch only; the refetch stays authoritative.
    const todos = view.todos.map((t) =>
      t.item_id === patch.id ? { ...t, item_id: null, version: t.version + 1, end_date: t.due_date ?? view.trip.end_date } : t,
    );
    return { ...view, items: view.items.filter((i) => i.id !== patch.id), ideas, choices, marks, todos };
  }
  const has = view.items.some((i) => i.id === patch.item.id);
  return { ...view, items: has ? view.items.map((i) => (i.id === patch.item.id ? patch.item : i)) : [...view.items, patch.item] };
}

export type ChoicePatch = { kind: "saved"; choice: Choice } | { kind: "deleted"; id: number };

// A choice created, changed or ungrouped. An option dropped by a change, and every option of an ungrouped choice, loses
// its marks, as on the server.
export function applyChoicePatch(view: TripView, patch: ChoicePatch): TripView {
  if (patch.kind === "deleted") {
    const gone = view.choices.find((c) => c.id === patch.id);
    return {
      ...view,
      choices: view.choices.filter((c) => c.id !== patch.id),
      marks: gone === undefined ? view.marks : withoutOptionMarks(view.marks, gone.item_ids),
    };
  }
  const old = view.choices.find((c) => c.id === patch.choice.id);
  const dropped = old === undefined ? [] : old.item_ids.filter((id) => !patch.choice.item_ids.includes(id));
  return {
    ...view,
    choices: old === undefined ? [...view.choices, patch.choice] : view.choices.map((c) => (c.id === patch.choice.id ? patch.choice : c)),
    marks: withoutOptionMarks(view.marks, dropped),
  };
}

// A mark write's answer replaces that target's marks.
export function applyMarkResult(view: TripView, result: MarkResult): TripView {
  const rest = view.marks.filter((m) => !(m.kind === result.kind && m.id === result.id));
  return { ...view, marks: [...rest, ...result.marks.map((m) => ({ kind: result.kind, id: result.id, name: m.name, mine: m.mine }))] };
}

export function applyIdeaPatch(view: TripView, patch: IdeaPatch): TripView {
  if (patch.kind === "deleted") {
    // A deleted or converted idea loses its marks (the server cascades them).
    return {
      ...view,
      ideas: view.ideas.filter((i) => i.id !== patch.id),
      marks: view.marks.filter((m) => !(m.kind === "idea" && m.id === patch.id)),
    };
  }
  const has = view.ideas.some((i) => i.id === patch.idea.id);
  return { ...view, ideas: has ? view.ideas.map((i) => (i.id === patch.idea.id ? patch.idea : i)) : [...view.ideas, patch.idea] };
}

export type TodoPatch = { kind: "saved"; todo: Todo } | { kind: "deleted"; id: number };

// A to-do created, changed or deleted.
export function applyTodoPatch(view: TripView, patch: TodoPatch): TripView {
  if (patch.kind === "deleted") {
    return { ...view, todos: view.todos.filter((t) => t.id !== patch.id) };
  }
  const has = view.todos.some((t) => t.id === patch.todo.id);
  return { ...view, todos: has ? view.todos.map((t) => (t.id === patch.todo.id ? patch.todo : t)) : [...view.todos, patch.todo] };
}

// A tick's answer replaces the done fields of that to-do only (a tick never changes the version).
export function applyTickResult(view: TripView, answer: TickAnswer): TripView {
  return {
    ...view,
    todos: view.todos.map((t) => (t.id === answer.todo_id ? { ...t, done: answer.done, done_by: answer.done_by, done_at: answer.done_at } : t)),
  };
}

export function applyTypePatch(view: TripView, patch: TypePatch): TripView {
  if (patch.kind === "deleted") {
    return { ...view, types: view.types.filter((t) => t.id !== patch.id) };
  }
  const has = view.types.some((t) => t.id === patch.type.id);
  return { ...view, types: has ? view.types.map((t) => (t.id === patch.type.id ? patch.type : t)) : [...view.types, patch.type] };
}

// An idea became a plan: the new item joins the view and the idea leaves it.
export function convertedView(view: TripView, ideaId: number, item: Item): TripView {
  return applyIdeaPatch(applyPatch(view, { kind: "saved", item }), { kind: "deleted", id: ideaId, title: "" });
}

// An Undo: the plan leaves the view (its ideas move to its day) and the restored idea comes back.
export function restoredView(view: TripView, itemId: number, idea: Idea): TripView {
  // The restored idea comes back with no marks, whatever the held view still carries for its id.
  const bare = { ...view, marks: view.marks.filter((m) => !(m.kind === "idea" && m.id === idea.id)) };
  return applyIdeaPatch(applyPatch(bare, { kind: "deleted", id: itemId, title: "" }), { kind: "saved", idea });
}
