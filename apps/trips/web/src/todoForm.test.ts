import { describe, expect, it } from "vitest";
import type { TripMember } from "./api";
import { dirtyTodoValues, effectivePlan, emptyTodoForm, firstTodoError, formFromTodo, planOptions, todoCompareRows, todoInputFromForm, validateTodoForm } from "./todoForm";
import { planItem, todoFx } from "./tripsTestKit";

const OPTIONS = planOptions([planItem({ id: 2, title: "Castle", start_date: "2027-06-06" }), planItem({ id: 1, title: "Beach · day", start_date: "2027-06-05" })]);
const MEMBERS: TripMember[] = [
  { email: "alex@example.com", name: "alex", role: "owner" },
  { email: "ana@example.com", name: "Ana", role: "editor" },
];

describe("todoForm", () => {
  it("starts a new to-do today with only the creator ticked, in lowercase", () => {
    expect(emptyTodoForm("2026-12-27", "Alex@Example.com")).toEqual({ title: "", start: "2026-12-27", due: "", plan: "", assignees: ["alex@example.com"] });
    expect(emptyTodoForm("2026-12-27", null).assignees).toEqual([]);
  });

  it("lists plans by date then title, and a plan that is gone falls back to no plan", () => {
    expect(OPTIONS.map((o) => o.label)).toEqual(["Beach · day · Sat, Jun 5", "Castle · Sun, Jun 6"]);
    expect(effectivePlan("2", OPTIONS)).toBe("2");
    expect(effectivePlan("9", OPTIONS)).toBe("");
  });

  it("builds the request from the form with a trimmed title, null for an empty due date and no cadence", () => {
    const form = { title: "  Tickets ", start: "2026-12-27", due: "", plan: "2", assignees: ["ana@example.com"] };
    const input = todoInputFromForm(form, OPTIONS);
    expect(input).toEqual({ title: "Tickets", start_date: "2026-12-27", due_date: null, item_id: 2, assignees: ["ana@example.com"] });
    expect("cadence" in input).toBe(false);
    expect(todoInputFromForm({ ...form, plan: "9" }, OPTIONS).item_id).toBe(null);
  });

  it("compares the dirty vector position by position with the assignees sorted", () => {
    const a = { title: "T", start: "2026-12-27", due: "", plan: "", assignees: ["b@x.com", "a@x.com"] };
    const b = { ...a, assignees: ["a@x.com", "b@x.com"] };
    expect(dirtyTodoValues(a, OPTIONS)).toEqual(dirtyTodoValues(b, OPTIONS));
    expect(dirtyTodoValues({ ...a, title: "U" }, OPTIONS)).not.toEqual(dirtyTodoValues(a, OPTIONS));
    expect(dirtyTodoValues({ ...a, assignees: ["a@x.com"] }, OPTIONS)).not.toEqual(dirtyTodoValues(a, OPTIONS));
  });

  it("validates the title, the start date and the due date in field order", () => {
    const ok = { title: "T", start: "2026-12-27", due: "", plan: "", assignees: [] };
    expect(validateTodoForm(ok)).toEqual({});
    expect(validateTodoForm({ ...ok, title: "  " }).title !== undefined).toBe(true);
    expect(validateTodoForm({ ...ok, title: "x".repeat(121) }).title !== undefined).toBe(true);
    expect(validateTodoForm({ ...ok, title: "x".repeat(120) })).toEqual({});
    expect(validateTodoForm({ ...ok, start: "" }).start).toBe("Enter a start date.");
    expect(validateTodoForm({ ...ok, due: "2026-12-26" }).due !== undefined).toBe(true);
    expect(validateTodoForm({ ...ok, due: "2026-12-27" })).toEqual({});
    expect(firstTodoError({ ...validateTodoForm({ ...ok, title: "", start: "" }) })).toBe("title");
    expect(firstTodoError({ due: "x", start: "y" })).toBe("start");
    expect(firstTodoError({})).toBe(null);
  });

  it("does not report a due date before a cleared start date, only the missing start", () => {
    const errs = validateTodoForm({ title: "T", start: "", due: "2026-12-01", plan: "", assignees: [] });
    expect(errs.start).toBe("Enter a start date.");
    expect(errs.due).toBe(undefined);
  });

  it("writes the conflict rows with none, nobody assigned and You", () => {
    const theirs = todoFx({ id: 1, title: "Tickets", start_date: "2026-12-20", due_date: "2026-12-28", item_id: 2, assignees: [] });
    const mine = { ...formFromTodo(todoFx({ id: 1, title: "Tickets", start_date: "2026-12-20" })), assignees: ["alex@example.com", "ana@example.com"] };
    const rows = todoCompareRows(mine, theirs, OPTIONS, MEMBERS, "alex@example.com", []);
    expect(rows.map((r) => `${r.label}:${r.yours}|${r.theirs}`)).toEqual([
      "What:Tickets|Tickets",
      "Start:Dec 20|Dec 20",
      "Due:none|Dec 28",
      "Plan:none|none",
      "Who:Ana, You|nobody assigned",
    ]);
  });
});
