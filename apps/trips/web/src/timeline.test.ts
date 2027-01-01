import { describe, expect, it } from "vitest";

import type { Idea, Item, Trip, TripView } from "./api";
import { anytimeIdeas, bandsFor, buildTimeline, travelLine, type Day } from "./timeline";

const TRIP: Trip = {
  id: 1,
  name: "Lisbon",
  start_date: "2027-06-04",
  end_date: "2027-06-06",
  time_zone: "Europe/Lisbon",
  status: "active",
  version: 1,
  role: "owner",
  updated_at: "2026-12-27T10:00:00Z",
};

let nextId = 100;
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

function build(items: Item[], trip: Partial<Trip> = {}): Day[] {
  return buildTimeline({ trip: { ...TRIP, ...trip }, items, types: [], members: [], ideas: [] });
}

const titles = (d: Day) => d.rows.map((r) => `${r.kind}:${r.item.title}`).join(" | ");
const rowOf = (d: Day, title: string) => d.rows.find((r) => r.item.title === title);
const overlapsOf = (d: Day, title: string) => (rowOf(d, title)?.overlaps ?? ["MISSING"]).join(",");

describe("buildTimeline days", () => {
  it("lists every trip day in order, with no rows when nothing is planned", () => {
    const days = build([]);
    expect(days.map((d) => d.date).join(",")).toBe("2027-06-04,2027-06-05,2027-06-06");
    expect(days.map((d) => d.index).join(",")).toBe("1,2,3");
    expect(days.every((d) => d.rows.length === 0 && !d.outside)).toBe(true);
  });

  it("orders timed, slot and untimed rows within a day", () => {
    const days = build([
      item({ title: "any" }),
      item({ title: "evening", slot: "evening" }),
      item({ title: "ten", start_time: "10:00" }),
      item({ title: "morning", slot: "morning" }),
      item({ title: "nine", start_time: "09:00" }),
    ]);
    expect(titles(days[0])).toBe("item:nine | item:morning | item:ten | item:evening | item:any");
    expect(days[0].rows.map((r) => r.label).join(" | ")).toBe("9:00 AM | Morning | 10:00 AM | Evening | Any time");
  });

  it("breaks ties by id", () => {
    const a = item({ title: "a", start_time: "10:00" });
    const b = item({ title: "b", start_time: "10:00" });
    expect(titles(build([b, a])[0])).toBe("item:a | item:b");
  });
});

describe("buildTimeline stays", () => {
  it("yields a check-in on the start date and a check-out on the end date", () => {
    const stay = item({ type: "stay", title: "Hotel", start_date: "2027-06-04", end_date: "2027-06-06", start_time: "15:00", end_time: "11:00" });
    const days = build([stay]);
    expect(titles(days[0])).toBe("checkin:Hotel");
    expect(titles(days[2])).toBe("checkout:Hotel");
    expect(days[0].rows[0].label).toBe("3:00 PM");
    expect(days[2].rows[0].label).toBe("11:00 AM");
    expect(days.map((d) => d.gapAfter).join(",")).toBe("false,false,false");
  });

  it("a check-out with no time sorts first and a check-in with no time sorts as Any time", () => {
    const out = item({ type: "stay", title: "Old", start_date: "2027-06-03", end_date: "2027-06-04" });
    const inn = item({ type: "stay", title: "New", start_date: "2027-06-04", end_date: "2027-06-06" });
    const days = build([inn, item({ title: "walk", start_time: "08:00" }), out]);
    expect(titles(days[0])).toBe("checkout:Old | item:walk | checkin:New");
    expect(days[0].rows[0].label).toBe("Any time");
  });

  it("a stay checking out after the last day puts the check-out row in the outside group", () => {
    const days = build([item({ type: "stay", title: "Long", start_date: "2027-06-05", end_date: "2027-06-09" })]);
    expect(days.length).toBe(4);
    expect(titles(days[1])).toBe("checkin:Long");
    expect(days[3].outside).toBe(true);
    expect(titles(days[3])).toBe("checkout:Long");
  });

  it("overlapping stays mark both check-in rows and never the check-out rows", () => {
    const a = item({ type: "stay", title: "A", start_date: "2027-06-04", end_date: "2027-06-06" });
    const b = item({ type: "stay", title: "B", start_date: "2027-06-05", end_date: "2027-06-07" });
    const days = build([a, b]);
    expect(overlapsOf(days[0], "A")).toBe("B");
    expect(overlapsOf(days[1], "B")).toBe("A");
    expect(overlapsOf(days[2], "A")).toBe("");
  });

  it("a stay never overlaps a plain item", () => {
    const stay = item({ type: "stay", title: "Hotel", end_date: "2027-06-06", start_time: "10:00", end_time: "11:00" });
    const act = item({ title: "Walk", start_time: "10:00", end_time: "11:00" });
    expect(overlapsOf(build([stay, act])[0], "Walk")).toBe("");
  });
});

describe("buildTimeline gaps", () => {
  it("marks every night without a stay or travel, but never after the last day", () => {
    expect(build([item({ title: "Walk" })]).map((d) => d.gapAfter).join(",")).toBe("true,true,false");
  });

  it("a night covered only by an overnight flight is not a gap", () => {
    const flight = item({ type: "travel", title: "Red-eye", start_date: "2027-06-04", start_time: "22:00", end_date: "2027-06-05", end_time: "06:00" });
    expect(build([flight]).map((d) => d.gapAfter).join(",")).toBe("false,true,false");
  });

  it("a travel item with no end date, or ending on its start date, covers no night", () => {
    const open = item({ type: "travel", title: "Open", start_date: "2027-06-04" });
    const same = item({ type: "travel", title: "Same", start_date: "2027-06-05", end_date: "2027-06-05", start_time: "08:00", end_time: "09:00" });
    expect(build([open, same]).map((d) => d.gapAfter).join(",")).toBe("true,true,false");
  });
});

describe("buildTimeline overlaps", () => {
  it("finds the castle and tram overlap and lists the other item's title", () => {
    const castle = item({ title: "Castle", start_time: "10:00", end_time: "12:00" });
    const tram = item({ title: "Tram", start_time: "11:00", end_time: "13:00" });
    const days = build([castle, tram]);
    expect(overlapsOf(days[0], "Castle")).toBe("Tram");
    expect(overlapsOf(days[0], "Tram")).toBe("Castle");
  });

  it("a pair touching end to start does not overlap", () => {
    const a = item({ title: "A", start_time: "10:00", end_time: "12:00" });
    const b = item({ title: "B", start_time: "12:00", end_time: "13:00" });
    const days = build([a, b]);
    expect(overlapsOf(days[0], "A")).toBe("");
    expect(overlapsOf(days[0], "B")).toBe("");
  });

  it("compares real instants across zones and keeps the flight label empty", () => {
    const flight = item({
      type: "travel",
      title: "Flight",
      start_date: "2027-06-04",
      start_time: "22:00",
      end_date: "2027-06-05",
      end_time: "17:00",
      end_time_zone: "Asia/Tokyo",
    });
    const early = item({ title: "Early", start_date: "2027-06-05", start_time: "08:00", end_time: "09:00", time_zone: "Asia/Tokyo" });
    const late = item({ title: "Late", start_date: "2027-06-05", start_time: "18:00", end_time: "19:00", time_zone: "Asia/Tokyo" });
    const days = build([flight, early, late]);
    expect(overlapsOf(days[0], "Flight")).toBe("Early");
    expect(overlapsOf(days[1], "Early")).toBe("Flight");
    expect(overlapsOf(days[1], "Late")).toBe("");
    expect(rowOf(days[0], "Flight")?.label).toBe("");
    expect(rowOf(days[1], "Early")?.label).toBe("8:00 – 9:00 AM (Tokyo)");
  });

  it("is right on a DST transition day", () => {
    const ny = { time_zone: "America/New_York", start_date: "2027-03-14" };
    const trip = { time_zone: "America/New_York", start_date: "2027-03-14", end_date: "2027-03-14" };
    const a = item({ ...ny, title: "A", start_time: "01:30", end_time: "03:30" });
    const b = item({ ...ny, title: "B", start_time: "03:00", end_time: "04:00" });
    const c = item({ ...ny, title: "C", start_time: "01:00", end_time: "03:00" });
    const d = item({ ...ny, title: "D", start_time: "03:00", end_time: "03:30" });
    const days = build([a, b], trip);
    expect(overlapsOf(days[0], "A")).toBe("B");
    const touching = build([c, d], trip);
    expect(overlapsOf(touching[0], "C")).toBe("");
  });

  it("uses real instants where wall-clock comparison would disagree", () => {
    // 18:00 Lisbon is 17:00Z, long after the flight lands at 08:00Z.
    const flight = item({ type: "travel", title: "Flight", start_date: "2027-06-04", start_time: "22:00", end_date: "2027-06-05", end_time: "17:00", end_time_zone: "Asia/Tokyo" });
    const dinner = item({ title: "Dinner", start_date: "2027-06-05", start_time: "18:00", end_time: "19:00" });
    expect(overlapsOf(build([flight, dinner])[0], "Flight")).toBe("");
  });

  it("lists overlapping titles in row order", () => {
    const a = item({ title: "A", start_time: "10:00", end_time: "14:00" });
    const c = item({ title: "C", start_time: "11:00", end_time: "12:00" });
    const b = item({ title: "B", start_time: "12:30", end_time: "13:00" });
    expect(overlapsOf(build([a, b, c])[0], "A")).toBe("C,B");
  });

  it("slot-only and untimed items never overlap, even beside a timed range", () => {
    const days = build([
      item({ title: "S1", slot: "morning" }),
      item({ title: "S2", slot: "morning" }),
      item({ title: "U" }),
      item({ title: "Timed", start_time: "08:00", end_time: "12:00" }),
    ]);
    for (const t of ["S1", "S2", "U", "Timed"]) {
      expect(overlapsOf(days[0], t)).toBe("");
    }
  });
});

describe("buildTimeline outside group", () => {
  it("keeps items before the first and after the last day in a trailing group, in date order", () => {
    const days = build([
      item({ title: "after", start_date: "2027-06-09" }),
      item({ title: "before", start_date: "2027-06-02" }),
      item({ title: "in", start_date: "2027-06-05" }),
    ]);
    expect(days.length).toBe(4);
    const last = days[3];
    expect(last.outside).toBe(true);
    expect(last.index).toBe(0);
    expect(last.gapAfter).toBe(false);
    expect(titles(last)).toBe("item:before | item:after");
    expect(days.slice(0, 3).every((d) => !d.outside)).toBe(true);
  });

  it("has no outside group when every row is in range", () => {
    expect(build([item({ title: "in" })]).some((d) => d.outside)).toBe(false);
  });
});

describe("buildTimeline labels and missing types", () => {
  it("adds the zone city only to non-travel rows outside the trip zone", () => {
    const home = item({ title: "Home", start_time: "10:00" });
    const away = item({ title: "Away", start_time: "10:00", time_zone: "America/Los_Angeles" });
    const stay = item({ type: "stay", title: "Inn", end_date: "2027-06-05", time_zone: "Asia/Tokyo", start_time: "15:00", end_time: "11:00" });
    const days = build([home, away, stay]);
    expect(rowOf(days[0], "Home")?.label).toBe("10:00 AM");
    expect(rowOf(days[0], "Away")?.label).toBe("10:00 AM (Los Angeles)");
    expect(rowOf(days[0], "Inn")?.label).toBe("3:00 PM (Tokyo)");
    expect(rowOf(days[1], "Inn")?.label).toBe("11:00 AM (Tokyo)");
  });

  it("still yields a row for an item whose custom type is missing", () => {
    const orphan = item({ type: "custom", title: "Orphan", custom_type_id: 99 });
    expect(titles(build([orphan])[0])).toBe("item:Orphan");
  });
});

describe("travelLine", () => {
  const NY = "America/New_York";
  const flight = (over: Partial<Item>) => item({ type: "travel", time_zone: NY, start_date: "2027-06-04", ...over });

  it.each([
    ["a: zones and dates differ", { start_time: "20:35", end_date: "2027-06-05", end_time: "09:20", end_time_zone: "Europe/Lisbon" }, "Departs 8:35 PM (New York) · lands 9:20 AM Jun 5 (Lisbon)"],
    ["a: same zone, next day", { start_time: "20:35", end_date: "2027-06-05", end_time: "09:20" }, "Departs 8:35 PM · lands 9:20 AM Jun 5"],
    ["b: same zone and day", { start_time: "20:35", end_time: "21:20" }, "8:35 – 9:20 PM"],
    ["c: end time only, zones differ", { start_time: "20:35", end_time: "21:20", end_time_zone: "Europe/Lisbon" }, "Departs 8:35 PM (New York) · lands 9:20 PM (Lisbon)"],
    ["d: end date only", { start_time: "20:35", end_date: "2027-06-05", end_time_zone: "Europe/Lisbon" }, "Departs 8:35 PM (New York) · lands Jun 5 (Lisbon)"],
    ["e: neither", { start_time: "20:35", end_time_zone: "Europe/Lisbon" }, "Departs 8:35 PM"],
    ["f: no start time", { end_date: "2027-06-05", end_time_zone: "Europe/Lisbon" }, "Any time · lands Jun 5 (Lisbon)"],
    ["f: no start time, no end", {}, "Any time"],
  ] as [string, Partial<Item>, string][])("%s", (_name, over, want) => {
    const line = travelLine(flight(over));
    expect(line).toBe(want);
    expect(/undefined|null|\(\)/.test(line)).toBe(false);
  });
});

describe("bandsFor", () => {
  const states = (days: Day[]) => bandsFor(days).map((b) => b.rows.map((r) => r.state).join(",") + "/" + b.tail.state);

  it("starts at check-in, continues through rows and ends at check-out", () => {
    const stay = item({ type: "stay", title: "Inn", start_date: "2027-06-04", end_date: "2027-06-06", start_time: "15:00", end_time: "10:00" });
    const x = item({ title: "X", start_date: "2027-06-05", start_time: "12:00" });
    expect(states(build([stay, x]))).toEqual(["start/on", "on/on", "end/none"]);
  });

  it("does not nest overlapping stays: the later stay draws the shared range", () => {
    const a = item({ type: "stay", title: "A", start_date: "2027-06-04", end_date: "2027-06-06", start_time: "15:00", end_time: "10:00" });
    const b = item({ type: "stay", title: "B", start_date: "2027-06-05", end_date: "2027-06-06", start_time: "15:00", end_time: "11:00" });
    const bands = bandsFor(build([a, b]));
    expect(bands[1].rows.map((r) => `${r.state}:${r.label}`)).toEqual(["start:B"]);
    expect(bands[2].rows.map((r) => r.state)).toEqual(["on", "end"]);
  });

  it("a nested stay's check-out does not end the band while the outer stay continues", () => {
    const a = item({ type: "stay", title: "A", start_date: "2027-06-04", end_date: "2027-06-06", start_time: "15:00", end_time: "18:00" });
    const b = item({ type: "stay", title: "B", start_date: "2027-06-05", end_date: "2027-06-05", start_time: "15:00", end_time: "20:00" });
    const bands = bandsFor(build([a, b]));
    expect(bands[1].rows.map((r) => r.state)).toEqual(["start", "on"]);
    expect(bands[1].tail.state).toBe("on");
    expect(bands[2].rows.map((r) => r.state)).toEqual(["end"]);
  });

  it("gives each day a head band that carries an active stay", () => {
    const hotel = item({ type: "stay", start_date: "2027-06-04", end_date: "2027-06-06" });
    expect(bandsFor(build([hotel])).map((b) => b.head.state).join(",")).toBe("none,on,on");
  });
});

function idea(over: Partial<Idea> & { id: number }): Idea {
  return {
    type: "explore",
    custom_type_id: null,
    title: `Idea ${over.id}`,
    note: "",
    item_id: null,
    day: null,
    author_email: "ana@example.com",
    author_name: null,
    can_edit: true,
    version: 1,
    updated_at: "2026-12-30T10:00:00Z",
    ...over,
  };
}

function viewWith(items: Item[], ideas: Idea[]): TripView {
  return { trip: TRIP, items, types: [], members: [], ideas, choices: [], marks: [], todos: [] };
}

describe("buildTimeline ideas", () => {
  it("groups ideas by item, by day and Anytime", () => {
    const walk = item({ title: "Walk", start_date: "2027-06-05" });
    const view = viewWith([walk], [idea({ id: 1, item_id: walk.id }), idea({ id: 2, day: "2027-06-06" }), idea({ id: 3 })]);
    const days = buildTimeline(view);
    expect(rowOf(days[1], "Walk")?.ideas.map((i) => i.id).join(",")).toBe("1");
    expect(days.map((d) => d.dayIdeas.map((i) => i.id).join(",")).join("|")).toBe("||2");
    expect(anytimeIdeas(view).map((i) => i.id).join(",")).toBe("3");
  });

  it("puts a stay's ideas on the check-in row only", () => {
    const hotel = item({ title: "Hotel", type: "stay", start_date: "2027-06-04", end_date: "2027-06-06" });
    const days = buildTimeline(viewWith([hotel], [idea({ id: 1, item_id: hotel.id })]));
    expect(days.flatMap((d) => d.rows).map((r) => `${r.kind}:${r.ideas.length}`).join(",")).toBe("checkin:1,checkout:0");
  });

  it("gives a day with ideas and no items its day, and an idea on an unknown item to Anytime", () => {
    const view = viewWith([], [idea({ id: 1, day: "2027-06-05" }), idea({ id: 2, item_id: 999 })]);
    const days = buildTimeline(view);
    expect(days.length).toBe(3);
    expect(days[1].dayIdeas.length).toBe(1);
    expect(anytimeIdeas(view).map((i) => i.id).join(",")).toBe("2");
  });

  it("shows no missing-stay gap on a trip with no plans, and keeps day ideas outside the trip in the outside group", () => {
    expect(build([]).some((d) => d.gapAfter)).toBe(false);
    const days = buildTimeline(viewWith([], [idea({ id: 1, day: "2027-06-10" })]));
    expect(days.length).toBe(4);
    expect(days[3].outside).toBe(true);
    expect(days[3].dayIdeas.length).toBe(1);
  });
});

describe("buildTimeline forks", () => {
  const a = item({ title: "Beach", start_time: "13:30", end_time: "18:00" });
  const b = item({ title: "Museum", start_time: "14:00", end_time: "16:00" });
  const c = item({ title: "Nap", slot: "afternoon" });
  const lunch = item({ title: "Lunch", start_time: "13:45", end_time: "15:00" });
  const morning = item({ title: "Walk", start_time: "08:00" });

  function withChoices(items: Item[], choices: { id: number; item_ids: number[] }[]): Day[] {
    return buildTimeline({ trip: TRIP, items, types: [], members: [], ideas: [], choices: choices.map((x) => ({ ...x, version: 1 })) });
  }

  it("draws a live choice once, at its earliest option, with options in timeline order", () => {
    const days = withChoices([morning, c, b, a], [{ id: 1, item_ids: [c.id, b.id, a.id] }]);
    expect(days[0].rows.map((r) => r.kind).join(",")).toBe("item,fork");
    const fork = days[0].rows[1].fork;
    expect(fork?.options.map((o) => o.item.title).join(",")).toBe("Nap,Beach,Museum");
    expect(fork?.part).toBe("afternoon");
    expect(days[0].rows.some((r) => r.kind === "item" && r.item.id === a.id)).toBe(false);
  });

  it("puts the fork where the earliest option sat, ahead of a later plain row", () => {
    const evening = item({ title: "Dinner", start_time: "20:00" });
    const days = withChoices([evening, b, a], [{ id: 1, item_ids: [a.id, b.id] }]);
    expect(days[0].rows.map((r) => r.item.title).join(",")).toBe("Beach,Dinner");
    expect(days[0].rows[0].kind).toBe("fork");
  });

  it("draws a degenerate choice as plain rows", () => {
    const one = withChoices([a], [{ id: 1, item_ids: [a.id] }]);
    expect(one[0].rows.map((r) => r.kind).join(",")).toBe("item");
    const apart = withChoices([a, morning], [{ id: 1, item_ids: [a.id, morning.id] }]);
    expect(apart[0].rows.map((r) => r.kind).join(",")).toBe("item,item");
    const stay = item({ type: "stay", title: "Hotel", start_date: "2027-06-04", end_date: "2027-06-05", slot: "afternoon" });
    const withStay = withChoices([a, stay], [{ id: 1, item_ids: [a.id, stay.id] }]);
    expect(withStay[0].rows.every((r) => r.fork === null)).toBe(true);
  });

  it("suppresses overlap only between options of the same live choice", () => {
    const days = withChoices([a, b, lunch], [{ id: 1, item_ids: [a.id, b.id] }]);
    const fork = days[0].rows.find((r) => r.fork !== null)?.fork;
    expect(fork?.options.map((o) => `${o.item.title}:${o.overlaps.join("+")}`).join(" | ")).toBe("Beach:Lunch | Museum:Lunch");
    const plain = days[0].rows.find((r) => r.item.id === lunch.id);
    expect(plain?.overlaps.join(",")).toBe("Beach,Museum");
  });

  it("keeps overlaps between plain plans of a degenerate choice", () => {
    const days = withChoices([a, b], [{ id: 1, item_ids: [a.id] }]);
    expect(overlapsOf(days[0], "Beach")).toBe("Museum");
  });

  it("gives each option its own ideas", () => {
    const view = viewWith([a, b], [idea({ id: 1, item_id: b.id })]);
    const days = buildTimeline({ ...view, choices: [{ id: 1, version: 1, item_ids: [a.id, b.id] }] });
    const fork = days[0].rows[0].fork;
    expect(fork?.options.map((o) => o.ideas.length).join(",")).toBe("0,1");
  });
});
