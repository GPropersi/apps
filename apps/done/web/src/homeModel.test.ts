import { describe, expect, it } from "vitest";
import type { HomeItem } from "./api";
import { applyOp, applyResponse, displayed, rollDay, tileView } from "./homeModel";
import type { LogOp, LogResponse } from "./writeClient";

const ME = "me@example.test";
const SAM = "sam@example.test";
const KIM = "kim@example.test";
const DAY = "2027-01-05";

function item(over: Partial<HomeItem> = {}): HomeItem {
  return {
    id: 1,
    name: "Run",
    emoji: "x",
    color: 1,
    mode: "once",
    target_kind: "none",
    target_value: null,
    daily_goal: null,
    sharing_mode: "each",
    archived: false,
    has_logs: false,
    members: [],
    today: { done: false, count: 0, day_total: 0, by: [] },
    week: null,
    ...over,
  };
}

function op(kind: LogOp["kind"], extra: Partial<LogOp> = {}): LogOp {
  return { v: 1, op_id: "o", item_id: 1, kind, day: DAY, tapped_at: "2027-01-05T10:00:00Z", ...extra };
}

function res(over: Partial<LogResponse> = {}): LogResponse {
  return {
    v: 1,
    op_id: "o",
    day: DAY,
    done: true,
    count: 1,
    applied_delta: 1,
    day_total: 1,
    note: null,
    week: null,
    goal_reached: false,
    target_reached: false,
    milestone_reached: null,
    replayed: false,
    ...over,
  };
}

const together = (over: Partial<HomeItem> = {}): HomeItem => item({ sharing_mode: "together", ...over });
const byOf = (i: HomeItem): string => i.today.by.map((b) => `${b.email}:${b.count}`).join(",");

describe("applyOp once items", () => {
  it("add marks the viewer done", () => {
    const s = applyOp(item(), op("add"), ME, DAY);
    expect(s.today.done).toBe(true);
    expect(s.today.count).toBe(1);
    expect(s.today.day_total).toBe(1);
    expect(byOf(s)).toBe(`${ME}:1`);
  });
  it("remove clears the viewer", () => {
    const s = applyOp(applyOp(item(), op("add"), ME, DAY), op("remove"), ME, DAY);
    expect(s.today.done).toBe(false);
    expect(s.today.day_total).toBe(0);
    expect(byOf(s)).toBe("");
  });
  it("an Each item remove keeps other members' by entries", () => {
    const base = item({ today: { done: true, count: 1, day_total: 1, by: [{ email: ME, count: 1 }, { email: SAM, count: 1 }] } });
    const s = applyOp(base, op("remove"), ME, DAY);
    expect(byOf(s)).toBe(`${SAM}:1`);
    expect(s.today.day_total).toBe(0);
  });
  it("Together add when another member logged keeps day_total 1", () => {
    const base = together({ today: { done: false, count: 0, day_total: 1, by: [{ email: SAM, count: 1 }] } });
    const s = applyOp(base, op("add"), ME, DAY);
    expect(s.today.day_total).toBe(1);
    expect(byOf(s)).toBe(`${SAM}:1,${ME}:1`);
  });
  it("Together remove clears everyone, with or without the viewer's own log", () => {
    const other = together({ today: { done: false, count: 0, day_total: 1, by: [{ email: SAM, count: 1 }] } });
    const a = applyOp(other, op("remove"), ME, DAY);
    expect(a.today.day_total).toBe(0);
    expect(a.today.by.length).toBe(0);
    const both = together({ today: { done: true, count: 1, day_total: 1, by: [{ email: SAM, count: 1 }, { email: ME, count: 1 }] } });
    const b = applyOp(both, op("remove"), ME, DAY);
    expect(b.today.day_total).toBe(0);
    expect(b.today.by.length).toBe(0);
    expect(b.today.done).toBe(false);
  });
  it("an op for another day leaves the tile unchanged", () => {
    const base = item();
    expect(applyOp(base, op("add", { day: "2027-01-04" }), ME, DAY) === base).toBe(true);
  });
  it("note changes nothing", () => {
    const base = item();
    expect(applyOp(base, op("note", { note: "hi" }), ME, DAY) === base).toBe(true);
  });
});

describe("applyOp counts items", () => {
  const counts = (over: Partial<HomeItem> = {}): HomeItem => item({ mode: "counts", ...over });
  it("delta adds and set_count sets", () => {
    const a = applyOp(counts(), op("delta", { delta: 2 }), ME, DAY);
    expect(a.today.count).toBe(2);
    expect(a.today.day_total).toBe(2);
    expect(a.today.done).toBe(true);
    const b = applyOp(a, op("set_count", { count: 5 }), ME, DAY);
    expect(b.today.count).toBe(5);
    expect(b.today.day_total).toBe(5);
    expect(byOf(b)).toBe(`${ME}:5`);
  });
  it("delta clamps at 0 and 999", () => {
    const low = applyOp(counts(), op("delta", { delta: -3 }), ME, DAY);
    expect(low.today.count).toBe(0);
    expect(low.today.day_total).toBe(0);
    expect(low.today.by.length).toBe(0);
    const base = counts({ today: { done: true, count: 998, day_total: 998, by: [{ email: ME, count: 998 }] } });
    const high = applyOp(base, op("delta", { delta: 5 }), ME, DAY);
    expect(high.today.count).toBe(999);
    expect(high.today.day_total).toBe(999);
  });
  it("Together delta moves day_total by the viewer's change and keeps others", () => {
    const base = counts({
      sharing_mode: "together",
      today: { done: false, count: 0, day_total: 3, by: [{ email: SAM, count: 3 }] },
    });
    const s = applyOp(base, op("delta", { delta: 2 }), ME, DAY);
    expect(s.today.day_total).toBe(5);
    expect(byOf(s)).toBe(`${SAM}:3,${ME}:2`);
  });
  it("set_count to 0 removes the viewer entry", () => {
    const base = counts({ today: { done: true, count: 2, day_total: 2, by: [{ email: ME, count: 2 }] } });
    const s = applyOp(base, op("set_count", { count: 0 }), ME, DAY);
    expect(s.today.done).toBe(false);
    expect(s.today.by.length).toBe(0);
  });
});

describe("week progress", () => {
  it("total targets move by the day_total change", () => {
    const base = item({ mode: "counts", target_kind: "total", target_value: 10, week: { start: "2027-01-04", progress: 4, target: 10 } });
    const s = applyOp(base, op("delta", { delta: 3 }), ME, DAY);
    expect(s.week?.progress).toBe(7);
    const back = applyOp(s, op("delta", { delta: -2 }), ME, DAY);
    expect(back.week?.progress).toBe(5);
  });
  it("days targets move when day_total crosses the goal, both ways", () => {
    const base = item({
      mode: "counts",
      target_kind: "days",
      target_value: 4,
      daily_goal: 3,
      week: { start: "2027-01-04", progress: 1, target: 4 },
    });
    const a = applyOp(base, op("delta", { delta: 2 }), ME, DAY);
    expect(a.week?.progress).toBe(1);
    const b = applyOp(a, op("delta", { delta: 1 }), ME, DAY);
    expect(b.week?.progress).toBe(2);
    const c = applyOp(b, op("delta", { delta: 1 }), ME, DAY);
    expect(c.week?.progress).toBe(2);
    const d = applyOp(c, op("set_count", { count: 1 }), ME, DAY);
    expect(d.week?.progress).toBe(1);
  });
  it("a once days target uses goal 1 and a null week stays null", () => {
    const base = item({ target_kind: "days", target_value: 3, week: { start: "2027-01-04", progress: 0, target: 3 } });
    expect(applyOp(base, op("add"), ME, DAY).week?.progress).toBe(1);
    expect(applyOp(item(), op("add"), ME, DAY).week === null).toBe(true);
  });
});

describe("extra coverage", () => {
  const week = { start: "2027-01-04", progress: 2, target: 4 };
  it("set_count without a count changes nothing", () => {
    const base = item({ mode: "counts" });
    expect(applyOp(base, op("set_count"), ME, DAY) === base).toBe(true);
  });
  it("a once remove moves a days week down and a total week floors at 0", () => {
    const done = item({
      target_kind: "days",
      target_value: 4,
      week,
      today: { done: true, count: 1, day_total: 1, by: [{ email: ME, count: 1 }] },
    });
    expect(applyOp(done, op("remove"), ME, DAY).week?.progress).toBe(1);
    const total = item({ mode: "counts", target_kind: "total", target_value: 4, week: { ...week, progress: 0 } });
    expect(applyOp(total, op("delta", { delta: -2 }), ME, DAY).week?.progress).toBe(0);
  });
  it("a Together partner's add does not move a days week", () => {
    const base = together({
      target_kind: "days",
      target_value: 4,
      week,
      today: { done: false, count: 0, day_total: 1, by: [{ email: SAM, count: 1 }] },
    });
    expect(applyOp(base, op("add"), ME, DAY).week?.progress).toBe(2);
  });
  it("a target_kind none week is left alone", () => {
    const base = item({ week });
    expect(applyOp(base, op("add"), ME, DAY).week?.progress).toBe(2);
  });
  it("a Together response keeps the viewer's own entry when day_total is above 0", () => {
    const base = together({ today: { done: false, count: 0, day_total: 1, by: [{ email: SAM, count: 1 }] } });
    const s = applyResponse(base, res({ day_total: 1, count: 1 }), ME, DAY);
    expect(byOf(s)).toBe(`${SAM}:1,${ME}:1`);
  });
  it("counts names with a goal and no week, and a week and no goal", () => {
    const goal = item({ mode: "counts", daily_goal: 5, today: { done: true, count: 2, day_total: 2, by: [] } });
    expect(tileView(goal, ME).logName).toBe("Run, 2 of 5 today, add 1");
    const wk = item({ mode: "counts", week, today: { done: true, count: 2, day_total: 2, by: [] } });
    expect(tileView(wk, ME).logName).toBe("Run, 2 today, 2 of 4 this week, add 1");
  });
});

describe("applyResponse", () => {
  it("applies the response to the tile and week", () => {
    const week = { start: "2027-01-04", progress: 2, target: 4 };
    const s = applyResponse(item(), res({ week }), ME, DAY);
    expect(s.today.done).toBe(true);
    expect(s.today.day_total).toBe(1);
    expect(s.week?.progress).toBe(2);
    expect(byOf(s)).toBe(`${ME}:1`);
  });
  it("ignores a replayed response and a response for another day", () => {
    const base = item();
    expect(applyResponse(base, res({ replayed: true }), ME, DAY) === base).toBe(true);
    expect(applyResponse(base, res({ day: "2027-01-04" }), ME, DAY) === base).toBe(true);
  });
  it("keeps other members' by entries", () => {
    const base = item({ mode: "counts", today: { done: false, count: 0, day_total: 2, by: [{ email: SAM, count: 2 }] } });
    const s = applyResponse(base, res({ count: 3, day_total: 5 }), ME, DAY);
    expect(byOf(s)).toBe(`${SAM}:2,${ME}:3`);
  });
  it("a Together response with day_total 0 empties by", () => {
    const base = together({ today: { done: false, count: 0, day_total: 1, by: [{ email: SAM, count: 1 }] } });
    const s = applyResponse(base, res({ done: false, count: 0, day_total: 0, applied_delta: -1 }), ME, DAY);
    expect(s.today.by.length).toBe(0);
    expect(s.today.day_total).toBe(0);
  });
  it("an Each response with count 0 removes only the viewer", () => {
    const base = item({ today: { done: true, count: 1, day_total: 1, by: [{ email: ME, count: 1 }, { email: SAM, count: 1 }] } });
    const s = applyResponse(base, res({ done: false, count: 0, day_total: 0 }), ME, DAY);
    expect(byOf(s)).toBe(`${SAM}:1`);
  });
});

describe("displayed", () => {
  it("folds pending ops in order", () => {
    const base = item({ mode: "counts" });
    const s = displayed(base, [op("delta", { delta: 2 }), op("delta", { delta: 3 }), op("delta", { delta: -1 })], ME, DAY);
    expect(s.today.count).toBe(4);
  });
  it("returns the confirmed state with nothing pending", () => {
    const base = item();
    expect(displayed(base, [], ME, DAY) === base).toBe(true);
  });
});

describe("rollDay", () => {
  const week = { start: "2027-01-04", progress: 2, target: 4 };
  const base = item({
    mode: "counts",
    week,
    today: { done: true, count: 2, day_total: 2, by: [{ email: ME, count: 2 }] },
  });
  it("resets today and keeps the week within it", () => {
    const s = rollDay(base, "2027-01-06", "monday");
    expect(s.today.day_total).toBe(0);
    expect(s.today.by.length).toBe(0);
    expect(s.today.done).toBe(false);
    expect(s.week?.progress).toBe(2);
  });
  it("drops the week across a week start", () => {
    expect(rollDay(base, "2027-01-11", "monday").week === null).toBe(true);
    expect(rollDay(base, "2027-01-10", "sunday").week === null).toBe(true);
  });
  it("keeps the week on a sunday start until the next sunday", () => {
    const sun = item({ week: { start: "2027-01-03", progress: 1, target: 3 } });
    expect(rollDay(sun, "2027-01-09", "sunday").week?.progress).toBe(1);
  });
});

describe("tileView done rule", () => {
  it("counts without a goal is done after any count", () => {
    const i = item({ mode: "counts", today: { done: true, count: 1, day_total: 1, by: [] } });
    expect(tileView(i, ME).done).toBe(true);
    expect(tileView(item({ mode: "counts" }), ME).done).toBe(false);
  });
  it("counts with a goal is done only at or above it", () => {
    const mk = (n: number): HomeItem => item({ mode: "counts", daily_goal: 3, today: { done: n > 0, count: n, day_total: n, by: [] } });
    expect(tileView(mk(2), ME).done).toBe(false);
    expect(tileView(mk(3), ME).done).toBe(true);
    expect(tileView(mk(4), ME).done).toBe(true);
  });
  it("a once item is done at day_total 1", () => {
    expect(tileView(item({ today: { done: true, count: 1, day_total: 1, by: [] } }), ME).done).toBe(true);
    expect(tileView(item(), ME).done).toBe(false);
  });
});

describe("tileView Together done by others", () => {
  const other = together({ today: { done: false, count: 0, day_total: 1, by: [{ email: SAM, count: 1 }] } });
  it("is done without an own log and names the member", () => {
    const v = tileView(other, ME);
    expect(v.done).toBe(true);
    expect(v.sub).toBe("Done by sam");
    expect(v.logName).toBe("Run, done today by sam");
  });
  it("joins two and three or more names", () => {
    const two = together({ today: { done: false, count: 0, day_total: 1, by: [{ email: SAM, count: 1 }, { email: KIM, count: 1 }] } });
    expect(tileView(two, ME).logName).toBe("Run, done today by sam and kim");
    const three = together({
      today: {
        done: false,
        count: 0,
        day_total: 1,
        by: [SAM, KIM, "ann@example.test", "bo@example.test"].map((email) => ({ email, count: 1 })),
      },
    });
    expect(tileView(three, ME).logName).toBe("Run, done today by sam, kim and 2 others");
    expect(tileView(three, ME).sub).toBe("Done by sam, kim and 2 others");
  });
  it("with the viewer's own log it is a plain done", () => {
    const both = together({ today: { done: true, count: 1, day_total: 1, by: [{ email: SAM, count: 1 }, { email: ME, count: 1 }] } });
    const v = tileView(both, ME);
    expect(v.sub).toBe("Done today");
    expect(v.logName).toBe("Run, done today");
  });
});

describe("tileView sub text and names", () => {
  const week = { start: "2027-01-04", progress: 2, target: 4 };
  it("not done once item has an empty sub", () => {
    const v = tileView(item(), ME);
    expect(v.sub).toBe("");
    expect(v.logName).toBe("Run, not done today, log");
    expect(v.detailsName).toBe("Run, details");
    expect(v.count === null).toBe(true);
    expect(v.ring === null).toBe(true);
  });
  it("a week gives the weekly text, ring and name part", () => {
    const v = tileView(item({ week }), ME);
    expect(v.sub).toBe("2 of 4 this week");
    expect(v.ring?.progress).toBe(2);
    expect(v.ring?.target).toBe(4);
    expect(v.logName).toBe("Run, not done today, 2 of 4 this week, log");
  });
  it("done by others with a week keeps the name and shows weekly text", () => {
    const i = together({ week, today: { done: false, count: 0, day_total: 1, by: [{ email: SAM, count: 1 }] } });
    const v = tileView(i, ME);
    expect(v.sub).toBe("2 of 4 this week");
    expect(v.logName).toBe("Run, done today by sam, 2 of 4 this week");
  });
  it("a once item done by the viewer with a week shows the weekly text", () => {
    const i = item({ week, today: { done: true, count: 1, day_total: 1, by: [{ email: ME, count: 1 }] } });
    expect(tileView(i, ME).logName).toBe("Run, done today, 2 of 4 this week");
  });
  it("counts without goal or week says today", () => {
    const i = item({ mode: "counts", today: { done: true, count: 3, day_total: 3, by: [{ email: ME, count: 3 }] } });
    const v = tileView(i, ME);
    expect(v.sub).toBe("today");
    expect(v.count).toBe(3);
    expect(v.logName).toBe("Run, 3 today, add 1");
  });
  it("counts with a goal and a days week gives the goal text and a ring", () => {
    const i = item({
      mode: "counts",
      daily_goal: 5,
      target_kind: "days",
      target_value: 4,
      week,
      today: { done: false, count: 2, day_total: 2, by: [{ email: ME, count: 2 }] },
    });
    const v = tileView(i, ME);
    expect(v.sub).toBe("of 5 today");
    expect(v.ring?.target).toBe(4);
    expect(v.logName).toBe("Run, 2 of 5 today, 2 of 4 this week, add 1");
  });
  it("counts with a week and no goal shows weekly text", () => {
    const i = item({ mode: "counts", target_kind: "total", target_value: 4, week });
    expect(tileView(i, ME).sub).toBe("2 of 4 this week");
  });
  it("a Together counts item uses day_total, not the viewer's count", () => {
    const i = together({
      mode: "counts",
      today: { done: true, count: 1, day_total: 6, by: [{ email: ME, count: 1 }, { email: SAM, count: 5 }] },
    });
    const v = tileView(i, ME);
    expect(v.count).toBe(6);
    expect(v.logName).toBe("Run, 6 today, add 1");
  });
  it("uses the full item name", () => {
    const long = "A very long item name that a tile would clamp visually";
    expect(tileView(item({ name: long }), ME).logName).toBe(`${long}, not done today, log`);
  });
});
