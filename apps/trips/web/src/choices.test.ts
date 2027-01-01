import { describe, expect, it } from "vitest";

import type { Choice, Item, TripView } from "./api";
import { groupable, groupCandidates, isLiveChoice, partOfDay } from "./choices";

let nextId = 1;
function item(over: Partial<Item>): Item {
  return {
    id: nextId++,
    type: "activity",
    custom_type_id: null,
    title: "Thing",
    start_date: "2027-06-04",
    start_time: null,
    slot: null,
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
    ...over,
  };
}

function viewOf(items: Item[], choices: Choice[] = []): TripView {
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
    items,
    types: [],
    members: [],
    ideas: [],
    choices,
    marks: [],
    todos: [],
  };
}

const choice = (...ids: number[]): Choice => ({ id: 50, version: 1, item_ids: ids });

// The same table as TestPartOfDayTable in internal/app/choices_service_test.go, case for case.
describe("partOfDay", () => {
  it.each([
    ["11:59", { start_time: "11:59" }, "morning"],
    ["00:00", { start_time: "00:00" }, "morning"],
    ["12:00", { start_time: "12:00" }, "afternoon"],
    ["16:59", { start_time: "16:59" }, "afternoon"],
    ["17:00", { start_time: "17:00" }, "evening"],
    ["23:59", { start_time: "23:59" }, "evening"],
    ["slot wins over time", { slot: "evening", start_time: "09:00" }, "evening"],
    ["slot morning", { slot: "morning" }, "morning"],
    ["neither", {}, "any"],
    ["unknown slot fails closed", { slot: "night" }, "any"],
  ] as const)("%s", (_name, over, want) => {
    expect(partOfDay(item(over as Partial<Item>))).toBe(want);
  });
});

describe("groupable", () => {
  it("is false for stay and travel only", () => {
    expect(groupable(item({ type: "stay" }))).toBe(false);
    expect(groupable(item({ type: "travel" }))).toBe(false);
    expect(groupable(item({ type: "food" }))).toBe(true);
    expect(groupable(item({ type: "custom" }))).toBe(true);
  });
});

describe("isLiveChoice", () => {
  it("is true for two options on one day and part of day", () => {
    const a = item({ slot: "afternoon" });
    const b = item({ start_time: "14:00" });
    expect(isLiveChoice(viewOf([a, b]), choice(a.id, b.id))).toBe(true);
  });

  it("is true for two any-time options", () => {
    const a = item({});
    const b = item({});
    expect(isLiveChoice(viewOf([a, b]), choice(a.id, b.id))).toBe(true);
  });

  it("is false for one option and for none", () => {
    const a = item({});
    expect(isLiveChoice(viewOf([a]), choice(a.id))).toBe(false);
    expect(isLiveChoice(viewOf([a]), choice())).toBe(false);
  });

  it("is false for options on a different day or part of day", () => {
    const a = item({ slot: "afternoon" });
    const otherDay = item({ slot: "afternoon", start_date: "2027-06-05" });
    const otherPart = item({ slot: "evening" });
    expect(isLiveChoice(viewOf([a, otherDay]), choice(a.id, otherDay.id))).toBe(false);
    expect(isLiveChoice(viewOf([a, otherPart]), choice(a.id, otherPart.id))).toBe(false);
  });

  it("is false when an option is a stay or travel item, or is missing from the view", () => {
    const a = item({});
    const stay = item({ type: "stay" });
    const travel = item({ type: "travel" });
    expect(isLiveChoice(viewOf([a, stay]), choice(a.id, stay.id))).toBe(false);
    expect(isLiveChoice(viewOf([a, travel]), choice(travel.id, a.id))).toBe(false);
    expect(isLiveChoice(viewOf([a]), choice(a.id, 999))).toBe(false);
  });
});

describe("groupCandidates", () => {
  it("returns the other groupable plans together with it", () => {
    const me = item({ slot: "afternoon" });
    const same = item({ start_time: "13:00" });
    const view = viewOf([me, same, item({ slot: "evening" }), item({ slot: "afternoon", start_date: "2027-06-05" })]);
    expect(groupCandidates(view, me.id).map((i) => i.id)).toEqual([same.id]);
  });

  it("leaves out plans already in a choice, stays, travel and the plan itself", () => {
    const me = item({ slot: "afternoon" });
    const inChoice = item({ slot: "afternoon" });
    const inChoice2 = item({ slot: "afternoon" });
    const stay = item({ type: "stay", slot: "afternoon" });
    const travel = item({ type: "travel", slot: "afternoon" });
    const free = item({ slot: "afternoon" });
    const view = viewOf([me, inChoice, inChoice2, stay, travel, free], [choice(inChoice.id, inChoice2.id)]);
    expect(groupCandidates(view, me.id).map((i) => i.id)).toEqual([free.id]);
  });

  it("is empty for a stay or travel plan and for an unknown id", () => {
    const stay = item({ type: "stay" });
    const other = item({});
    const view = viewOf([stay, other]);
    expect(groupCandidates(view, stay.id)).toEqual([]);
    expect(groupCandidates(view, 999)).toEqual([]);
  });

  it("groups any-time plans only with each other", () => {
    const me = item({});
    const anyTime = item({});
    const timed = item({ start_time: "10:00" });
    expect(groupCandidates(viewOf([me, anyTime, timed]), me.id).map((i) => i.id)).toEqual([anyTime.id]);
  });
});
