// Pure model of the home grid: what a tile shows and how each write changes it before the server answers.
// No I/O and no clocks; the home store feeds it the last known state, the pending ops and the viewer.

import type { HomeItem, HomeToday, HomeWeek } from "./api";
import { weekStart } from "./days";
import type { WeekStartDay } from "./days";
import type { LogOp, LogResponse } from "./writeClient";

const MAX_COUNT = 999;

type By = HomeToday["by"];

const clamp = (n: number): number => Math.min(MAX_COUNT, Math.max(0, n));

const isTogether = (s: HomeItem): boolean => s.sharing_mode === "together";

// withViewerCount returns `by` with the viewer's entry set to `count` (added if missing, removed at 0); others are kept.
function withViewerCount(by: By, viewer: string, count: number): By {
  const others = by.filter((b) => b.email !== viewer);
  if (count <= 0) {
    return others;
  }
  const own = by.find((b) => b.email === viewer);
  if (own === undefined) {
    return [...by, { email: viewer, count }];
  }
  return by.map((b) => (b.email === viewer ? { email: viewer, count } : b));
}

// moveWeek shifts the week progress for a change of the scope's day total from `before` to `after`.
function moveWeek(state: HomeItem, before: number, after: number): HomeWeek | null {
  const week = state.week;
  if (week === null) {
    return null;
  }
  if (state.target_kind === "total") {
    return { ...week, progress: Math.max(0, week.progress + (after - before)) };
  }
  if (state.target_kind === "days") {
    const goal = state.daily_goal ?? 1;
    const move = Number(after >= goal) - Number(before >= goal);
    return { ...week, progress: Math.max(0, week.progress + move) };
  }
  return week;
}

// withCounts builds the new state for a viewer count change, moving day_total by the same amount.
function withCounts(state: HomeItem, viewer: string, newCount: number, dayTotal: number): HomeItem {
  return {
    ...state,
    today: {
      done: newCount > 0,
      count: newCount,
      day_total: dayTotal,
      by: withViewerCount(state.today.by, viewer, newCount),
    },
    week: moveWeek(state, state.today.day_total, dayTotal),
  };
}

export function applyOp(state: HomeItem, op: LogOp, viewer: string, today: string): HomeItem {
  if (op.day !== today) {
    return state;
  }
  const t = state.today;
  switch (op.kind) {
    case "add":
      return withCounts(state, viewer, 1, 1);
    case "remove": {
      const next = withCounts(state, viewer, 0, 0);
      if (isTogether(state)) {
        return { ...next, today: { ...next.today, by: [] } };
      }
      return next;
    }
    case "delta": {
      const count = clamp(t.count + (op.delta ?? 0));
      return withCounts(state, viewer, count, Math.max(0, t.day_total + (count - t.count)));
    }
    case "set_count": {
      if (op.count === undefined) {
        return state;
      }
      const count = clamp(op.count);
      return withCounts(state, viewer, count, Math.max(0, t.day_total + (count - t.count)));
    }
    default:
      return state;
  }
}

export function applyResponse(state: HomeItem, res: LogResponse, viewer: string, today: string): HomeItem {
  if (res.day !== today || res.replayed) {
    return state;
  }
  const by = isTogether(state) && res.day_total === 0 ? [] : withViewerCount(state.today.by, viewer, res.count);
  return {
    ...state,
    today: { done: res.done, count: res.count, day_total: res.day_total, by },
    week: res.week,
  };
}

export function displayed(confirmed: HomeItem, pending: LogOp[], viewer: string, today: string): HomeItem {
  return pending.reduce((s, op) => applyOp(s, op, viewer, today), confirmed);
}

export function rollDay(state: HomeItem, day: string, weekStartDay: WeekStartDay): HomeItem {
  const keep = state.week !== null && weekStart(day, weekStartDay) === state.week.start;
  return {
    ...state,
    today: { done: false, count: 0, day_total: 0, by: [] },
    week: keep ? state.week : null,
  };
}

export type TileView = {
  done: boolean;
  sub: string;
  count: number | null;
  ring: { progress: number; target: number } | null;
  logName: string;
  detailsName: string;
};

const localPart = (email: string): string => {
  const at = email.indexOf("@");
  return at < 0 ? email : email.slice(0, at);
};

// joinNames: "a", "a and b", "a, b and N others".
function joinNames(names: string[]): string {
  if (names.length <= 2) {
    return names.join(" and ");
  }
  return `${names[0]}, ${names[1]} and ${names.length - 2} others`;
}

export function tileView(item: HomeItem, viewer: string): TileView {
  const t = item.today;
  const counts = item.mode === "counts";
  const done = t.day_total >= (counts ? (item.daily_goal ?? 1) : 1);
  const ownLog = t.count > 0;
  const doneByOthers = t.by.filter((b) => b.email !== viewer && b.count > 0).map((b) => localPart(b.email));
  const onlyOthers = done && !ownLog && doneByOthers.length > 0;
  const week = item.week;
  const count = counts ? t.day_total : null;

  let sub = "";
  if (counts && item.daily_goal !== null) {
    sub = `of ${item.daily_goal} today`;
  } else if (week !== null) {
    sub = `${week.progress} of ${week.target} this week`;
  } else if (counts) {
    sub = "today";
  } else if (done && ownLog) {
    sub = "Done today";
  } else if (onlyOthers) {
    sub = `Done by ${joinNames(doneByOthers)}`;
  }

  const weekPart = week === null ? "" : `, ${week.progress} of ${week.target} this week`;
  let logName: string;
  if (counts) {
    const today = item.daily_goal === null ? `${count} today` : `${count} of ${item.daily_goal} today`;
    logName = `${item.name}, ${today}${weekPart}, add 1`;
  } else if (!done) {
    logName = `${item.name}, not done today${weekPart}, log`;
  } else if (onlyOthers) {
    logName = `${item.name}, done today by ${joinNames(doneByOthers)}${weekPart}`;
  } else {
    logName = `${item.name}, done today${weekPart}`;
  }

  return {
    done,
    sub,
    count,
    ring: week === null ? null : { progress: week.progress, target: week.target },
    logName,
    detailsName: `${item.name}, details`,
  };
}
