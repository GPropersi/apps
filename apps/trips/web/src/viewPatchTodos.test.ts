import { describe, expect, it } from "vitest";

import type { TickAnswer, TripView } from "./api";
import { planItem, todoFx } from "./tripsTestKit";
import { applyPatch, applyTickResult, applyTodoPatch, restoredView } from "./viewPatch";

function view(over: Partial<TripView>): TripView {
  return {
    trip: {
      id: 1,
      name: "Lisbon",
      start_date: "2027-06-04",
      end_date: "2027-06-06",
      time_zone: "Europe/Lisbon",
      status: "active",
      version: 1,
      role: "owner",
      updated_at: "2026-12-27T10:00:00Z",
    },
    items: [],
    types: [],
    members: [],
    ideas: [],
    choices: [],
    marks: [],
    todos: [],
    ...over,
  };
}

const ids = (v: TripView) => v.todos.map((t) => t.id).join(",");

describe("applyTodoPatch", () => {
  it("adds a new to-do, replaces a known one and removes a deleted one", () => {
    const v = view({ todos: [todoFx({ id: 1 })] });
    expect(ids(applyTodoPatch(v, { kind: "saved", todo: todoFx({ id: 2 }) }))).toBe("1,2");
    const changed = applyTodoPatch(v, { kind: "saved", todo: todoFx({ id: 1, title: "New" }) });
    expect(changed.todos.map((t) => t.title).join(",")).toBe("New");
    expect(ids(applyTodoPatch(v, { kind: "deleted", id: 1 }))).toBe("");
  });
});

describe("applyTickResult", () => {
  const answer: TickAnswer = {
    todo_id: 2,
    done: true,
    done_by: { name: "Ana", mine: false },
    done_at: "2027-01-01T10:00:00Z",
    previous: { done: false, done_by: null, done_at: null },
    applied: true,
  };

  it("replaces the done fields of that to-do only and keeps its version", () => {
    const v = view({ todos: [todoFx({ id: 1 }), todoFx({ id: 2, version: 7, title: "Keep" })] });
    const out = applyTickResult(v, answer);
    expect(out.todos[0].done).toBe(false);
    expect(out.todos[1].done).toBe(true);
    expect(out.todos[1].done_by?.name).toBe("Ana");
    expect(out.todos[1].done_at).toBe("2027-01-01T10:00:00Z");
    expect(out.todos[1].version).toBe(7);
    expect(out.todos[1].title).toBe("Keep");
  });

  it("does nothing for an unknown to-do", () => {
    const v = view({ todos: [todoFx({ id: 1 })] });
    expect(applyTickResult(v, answer).todos[0].done).toBe(false);
  });
});

describe("deleting an item with linked to-dos", () => {
  it("unlinks them, adds one to the version and sets the end date to the due date, else the trip end", () => {
    const v = view({
      items: [planItem({ id: 5 }), planItem({ id: 6 })],
      todos: [
        todoFx({ id: 1, item_id: 5, version: 3, due_date: "2027-05-01", end_date: "2027-06-04" }),
        todoFx({ id: 2, item_id: 5, version: 1, due_date: null, end_date: "2027-06-04" }),
        todoFx({ id: 3, item_id: 6, version: 2, end_date: "2027-06-04" }),
        todoFx({ id: 4, item_id: null, version: 2, end_date: "2027-06-06" }),
      ],
    });
    const out = applyPatch(v, { kind: "deleted", id: 5, title: "" });
    const by = (id: number) => out.todos.find((t) => t.id === id);
    expect(by(1)?.item_id).toBe(null);
    expect(by(1)?.version).toBe(4);
    expect(by(1)?.end_date).toBe("2027-05-01");
    expect(by(2)?.item_id).toBe(null);
    expect(by(2)?.version).toBe(2);
    expect(by(2)?.end_date).toBe("2027-06-06");
    expect(by(3)?.item_id).toBe(6);
    expect(by(3)?.version).toBe(2);
    expect(by(4)?.version).toBe(2);
  });

  it("does the same on an Undo (restoredView)", () => {
    const v = view({ items: [planItem({ id: 5 })], todos: [todoFx({ id: 1, item_id: 5, version: 1 })] });
    const idea = {
      id: 9,
      type: "food" as const,
      custom_type_id: null,
      title: "Idea",
      note: "",
      item_id: null,
      day: null,
      author_email: null,
      author_name: null,
      can_edit: true,
      version: 1,
      updated_at: "2026-12-27T10:00:00Z",
    };
    const out = restoredView(v, 5, idea);
    expect(out.todos[0].item_id).toBe(null);
    expect(out.todos[0].version).toBe(2);
    expect(out.todos[0].end_date).toBe("2027-06-06");
  });
});
