// The to-do dialog's form: its values, validation, the plan choices and the comparison rows of a conflict.
import type { Failure, Item, Todo, TodoInput, TripMember } from "./api";
import { dayShortLabel, parse, shortLabel } from "./dates";
import type { CompareRow } from "./editing";
import { failureText, MSG_TODO_START_REQUIRED } from "./messages";
import type { AccessAction } from "./roles";

export const MAX_TODO_TITLE = 120;
const NO_PLAN = "No plan";

export type TodoField = "title" | "start" | "due" | "plan" | "who";
export type TodoErrors = Partial<Record<TodoField, string>>;
export type TodoForm = {
  title: string;
  // ISO dates; the empty string while a date input is cleared.
  start: string;
  due: string;
  // "" for no plan, else the plan's item id.
  plan: string;
  // Lowercase emails of the ticked people.
  assignees: string[];
};

export type PlanOption = { value: string; title: string; label: string; date: string };

const runes = (s: string) => Array.from(s).length;

// Every todo write is an owner or editor action.
export const TODO_ACCESS: AccessAction = "edit_plan";

export function emptyTodoForm(today: string, creator: string | null): TodoForm {
  return { title: "", start: today, due: "", plan: "", assignees: creator === null ? [] : [creator.toLowerCase()] };
}

export function formFromTodo(todo: Todo): TodoForm {
  return {
    title: todo.title,
    start: todo.start_date,
    due: todo.due_date ?? "",
    plan: todo.item_id === null ? "" : String(todo.item_id),
    assignees: todo.assignees.map((a) => a.email.toLowerCase()),
  };
}

// The plans a to-do can be tied to, by date then title: "<title> · <Day, Mon D>".
export function planOptions(items: Item[]): PlanOption[] {
  return [...items]
    .sort((a, b) => (a.start_date < b.start_date ? -1 : a.start_date > b.start_date ? 1 : a.title.localeCompare(b.title) || a.id - b.id))
    .map((i) => ({ value: String(i.id), title: i.title, label: `${i.title} · ${dayShortLabel(i.start_date)}`, date: i.start_date }));
}

// The selection when it is still offered, else no plan (the plan was deleted while the dialog was open).
export function effectivePlan(plan: string, options: PlanOption[]): string {
  return options.some((o) => o.value === plan) ? plan : "";
}

export function planLabel(plan: string, options: PlanOption[]): string {
  return options.find((o) => o.value === plan)?.title ?? NO_PLAN;
}

function sortedAssignees(assignees: string[]): string {
  return [...assignees].sort().join(",");
}

export function dirtyTodoValues(form: TodoForm, options: PlanOption[]): string[] {
  return [form.title, form.start, form.due, effectivePlan(form.plan, options), sortedAssignees(form.assignees)];
}

export function todoInputFromForm(form: TodoForm, options: PlanOption[]): TodoInput {
  const plan = effectivePlan(form.plan, options);
  return {
    title: form.title.trim(),
    start_date: form.start,
    due_date: form.due === "" ? null : form.due,
    item_id: plan === "" ? null : Number(plan),
    assignees: [...form.assignees],
  };
}

export function validateTodoForm(form: TodoForm): TodoErrors {
  const errs: TodoErrors = {};
  const title = form.title.trim();
  if (title === "" || runes(title) > MAX_TODO_TITLE) {
    errs.title = failureText("invalid_title");
  }
  if (form.start === "" || parse(form.start) === null) {
    errs.start = MSG_TODO_START_REQUIRED;
  }
  if (form.due !== "" && parse(form.due) === null) {
    errs.due = failureText("invalid_date");
  } else if (form.due !== "" && errs.start === undefined && form.due < form.start) {
    errs.due = failureText("due_before_start");
  }
  return errs;
}

const FIELD_ORDER: TodoField[] = ["title", "start", "due", "plan", "who"];

export function firstTodoError(errs: TodoErrors): TodoField | null {
  return FIELD_ORDER.find((f) => errs[f] !== undefined) ?? null;
}

// The field a server failure belongs to, or null when it has none of its own.
export function todoFieldFor(kind: Failure["kind"]): TodoField | null {
  switch (kind) {
    case "invalid_title":
      return "title";
    case "invalid_date":
      return "start";
    case "due_before_start":
      return "due";
    case "invalid_assignees":
      return "who";
    default:
      return null;
  }
}

// A person's display text: the member's name, else the email's local part.
export function personName(email: string, members: TripMember[]): string {
  const found = members.find((m) => m.email.toLowerCase() === email.toLowerCase());
  return found?.name ?? email.split("@")[0] ?? email;
}

function whoText(emails: string[], members: TripMember[], me: string | null): string {
  if (emails.length === 0) {
    return "nobody assigned";
  }
  const mine = me === null ? "" : me.toLowerCase();
  return joinSorted(emails.map((e) => (e === mine ? "You" : personName(e, members))));
}

function joinSorted(names: string[]): string {
  return [...names].sort((a, b) => a.localeCompare(b)).join(", ");
}

// The rows of the conflict view: the person's form against the newer saved to-do.
export function todoCompareRows(
  mine: TodoForm,
  theirs: Todo,
  options: PlanOption[],
  members: TripMember[],
  me: string | null,
  items: Item[],
): CompareRow[] {
  const theirPlan = theirs.item_id === null ? undefined : items.find((i) => i.id === theirs.item_id);
  const plan = effectivePlan(mine.plan, options);
  return [
    { label: "What", yours: mine.title.trim(), theirs: theirs.title },
    { label: "Start", yours: shortOrNone(mine.start, "none"), theirs: shortOrNone(theirs.start_date, "none") },
    { label: "Due", yours: shortOrNone(mine.due, "none"), theirs: shortOrNone(theirs.due_date ?? "", "none") },
    { label: "Plan", yours: plan === "" ? "none" : planLabel(plan, options), theirs: theirPlan === undefined ? "none" : theirPlan.title },
    {
      label: "Who",
      yours: whoText(mine.assignees, members, me),
      theirs: theirs.assignees.length === 0 ? "nobody assigned" : joinSorted(theirs.assignees.map((a) => (a.mine ? "You" : a.name))),
    },
  ];
}

function shortOrNone(iso: string, none: string): string {
  return iso === "" ? none : shortLabel(iso);
}
