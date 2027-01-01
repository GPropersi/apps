import { describe, expect, it } from "vitest";

import type { Choice, Idea, Item, Mark, TripView } from "./api";
import { applyChoicePatch, applyIdeaPatch, applyMarkResult, applyPatch, convertedView, restoredView } from "./viewPatch";

function item(id: number): Item {
  return {
    id,
    type: "activity",
    custom_type_id: null,
    title: `Plan ${id}`,
    start_date: "2027-06-04",
    start_time: null,
    slot: "afternoon",
    time_zone: "Europe/Lisbon",
    end_date: null,
    end_time: null,
    end_time_zone: null,
    confirmation_number: "",
    address: "",
    link: "",
    cost: "",
    notes: "",
    version: 1,
    updated_at: "2026-12-27T10:00:00Z",
  };
}

function idea(id: number): Idea {
  return {
    id,
    type: "food",
    custom_type_id: null,
    title: `Idea ${id}`,
    note: "",
    item_id: null,
    day: null,
    author_email: null,
    author_name: null,
    can_edit: true,
    version: 1,
    updated_at: "2026-12-27T10:00:00Z",
  };
}

const opt = (id: number, name = "Ana", mine = false): Mark => ({ kind: "option", id, name, mine });
const ide = (id: number, name = "Ana", mine = false): Mark => ({ kind: "idea", id, name, mine });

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

const del = (id: number) => ({ kind: "deleted" as const, id, title: "" });
const marksOf = (v: TripView) => v.marks.map((m) => `${m.kind}:${m.id}:${m.name}`).join(",");

describe("deleting an item in a choice", () => {
  it("dissolves a two-option choice and drops the remaining option's marks too", () => {
    const v = view({
      items: [item(1), item(2), item(3)],
      choices: [{ id: 9, version: 4, item_ids: [1, 2] }],
      marks: [opt(1, "A"), opt(2, "B"), ide(5, "C")],
    });
    const out = applyPatch(v, del(1));
    expect(out.choices.length).toBe(0);
    expect(marksOf(out)).toBe("idea:5:C");
    expect(out.items.map((i) => i.id).join(",")).toBe("2,3");
  });

  it("bumps the version of a choice that keeps two or more options, and drops only the deleted option's marks", () => {
    const v = view({
      items: [item(1), item(2), item(3)],
      choices: [{ id: 9, version: 4, item_ids: [1, 2, 3] }],
      marks: [opt(1, "A"), opt(2, "B"), opt(3, "C")],
    });
    const out = applyPatch(v, del(2));
    expect(JSON.stringify(out.choices)).toBe(JSON.stringify([{ id: 9, version: 5, item_ids: [1, 3] }]));
    expect(marksOf(out)).toBe("option:1:A,option:3:C");
  });

  it("leaves other choices and marks alone, and a plan in no choice only loses its own marks", () => {
    const other: Choice = { id: 10, version: 1, item_ids: [3, 4] };
    const v = view({ items: [item(1), item(3), item(4)], choices: [other], marks: [opt(1, "A"), opt(3, "B")] });
    const out = applyPatch(v, del(1));
    expect(out.choices.length).toBe(1);
    expect(out.choices[0].version).toBe(1);
    expect(marksOf(out)).toBe("option:3:B");
  });
});

describe("a degenerate one-option choice", () => {
  it("is dissolved when its only option is deleted", () => {
    const v = view({ items: [item(1)], choices: [{ id: 9, version: 1, item_ids: [1] }], marks: [opt(1, "A")] });
    const out = applyPatch(v, del(1));
    expect(out.choices.length).toBe(0);
    expect(out.marks.length).toBe(0);
  });
});

describe("idea marks", () => {
  it("restoredView strips a stale mark on the restored idea's id", () => {
    const v = view({ items: [item(7)], marks: [ide(5, "A"), ide(6, "B")] });
    expect(marksOf(restoredView(v, 7, idea(5)))).toBe("idea:6:B");
  });

  it("a deleted idea loses its marks", () => {
    const v = view({ ideas: [idea(5), idea(6)], marks: [ide(5, "A"), ide(6, "B"), opt(5, "C")] });
    const out = applyIdeaPatch(v, del(5));
    expect(marksOf(out)).toBe("idea:6:B,option:5:C");
  });

  it("a converted idea loses its marks, and Undo brings it back with none", () => {
    const v = view({
      items: [item(1), item(2)],
      choices: [{ id: 9, version: 1, item_ids: [1, 2] }],
      ideas: [idea(5)],
      marks: [ide(5, "A"), opt(1, "B")],
    });
    const converted = convertedView(v, 5, item(7));
    expect(converted.ideas.length).toBe(0);
    expect(marksOf(converted)).toBe("option:1:B");
    const restored = restoredView(converted, 7, idea(5));
    expect(restored.ideas.map((i) => i.id).join(",")).toBe("5");
    expect(marksOf(restored)).toBe("option:1:B");
    expect(restored.choices.length).toBe(1);
  });
});

describe("applyChoicePatch", () => {
  it("adds a created choice and replaces a changed one, dropping the removed options' marks", () => {
    const v = view({ items: [item(1), item(2), item(3)], marks: [opt(1, "A"), opt(2, "B"), opt(3, "C")] });
    const made = applyChoicePatch(v, { kind: "saved", choice: { id: 9, version: 1, item_ids: [1, 2, 3] } });
    expect(made.choices.length).toBe(1);
    expect(marksOf(made)).toBe("option:1:A,option:2:B,option:3:C");
    const changed = applyChoicePatch(made, { kind: "saved", choice: { id: 9, version: 2, item_ids: [1, 3] } });
    expect(JSON.stringify(changed.choices)).toBe(JSON.stringify([{ id: 9, version: 2, item_ids: [1, 3] }]));
    expect(marksOf(changed)).toBe("option:1:A,option:3:C");
  });

  it("an ungroup removes the choice and the marks on every one of its options", () => {
    const v = view({
      choices: [
        { id: 9, version: 1, item_ids: [1, 2] },
        { id: 10, version: 1, item_ids: [3, 4] },
      ],
      marks: [opt(1, "A"), opt(2, "B"), opt(3, "C"), ide(1, "D")],
    });
    const out = applyChoicePatch(v, { kind: "deleted", id: 9 });
    expect(out.choices.map((c) => c.id).join(",")).toBe("10");
    expect(marksOf(out)).toBe("option:3:C,idea:1:D");
  });

  it("an unknown choice deleted changes nothing", () => {
    const v = view({ marks: [opt(1, "A")] });
    expect(marksOf(applyChoicePatch(v, { kind: "deleted", id: 99 }))).toBe("option:1:A");
  });
});

describe("applyMarkResult", () => {
  it("replaces that target's marks and keeps the others", () => {
    const v = view({ marks: [opt(1, "A"), opt(2, "B"), ide(1, "C")] });
    const out = applyMarkResult(v, { kind: "option", id: 1, marks: [{ name: "A", mine: false }, { name: "You", mine: true }] });
    expect(marksOf(out)).toBe("option:2:B,idea:1:C,option:1:A,option:1:You");
    expect(out.marks[out.marks.length - 1].mine).toBe(true);
  });

  it("an empty answer clears the target", () => {
    const v = view({ marks: [opt(1, "A"), ide(1, "C")] });
    expect(marksOf(applyMarkResult(v, { kind: "option", id: 1, marks: [] }))).toBe("idea:1:C");
  });
});
