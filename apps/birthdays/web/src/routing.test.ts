import { describe, expect, it } from "vitest";
import type { Birthday, Destination, Routing, Rule } from "./api";
import {
  affectedKinds,
  dateRule as findDateRule,
  defaultRule,
  deliverable,
  effectiveRule,
  isMute,
  liveIds,
  resolveDate,
  ruleSummary,
} from "./routing";

const TODAY = "2026-11-16";
const EMPTY: Routing = { kind_rules: [], date_rules: [], setup_url: null };

const OK: Destination = { id: 5, kind: "discord", label: "family", hint: "", stale: false };
const OK2: Destination = { id: 7, kind: "webhook", label: "ops", hint: "", stale: false };
const STALE: Destination = { id: 6, kind: "webhook", label: "old", hint: "", stale: true };
const DESTS = [OK, STALE, OK2];

function kind(id: number, name: string) {
  return { id, name, built_in: id <= 3, tint: 0, gift_ideas: true, notes: true };
}
function bd(id: number, over: Partial<Birthday> = {}): Birthday {
  return {
    id,
    name: `Date ${id}`,
    month: 12,
    day: 1,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: "a@example.com",
    reminder_offsets: [1],
    kind: kind(1, "Birthday"),
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
    ...over,
  };
}
function routing(over: Partial<Routing> = {}): Routing {
  return { ...EMPTY, ...over };
}
const rule = (ntfy: Rule["ntfy"], ids: number[]): Rule => ({ ntfy, destination_ids: ids });
const kindRule = (kind_id: number, r: Rule) => ({ kind_id, ...r });
const dateRule = (birthday_id: number, r: Rule) => ({ birthday_id, ...r });

describe("liveIds", () => {
  it("keeps only ids that exist and are not stale", () => {
    expect(liveIds(rule("main", [5, 6, 99, 7]), DESTS)).toEqual([5, 7]);
  });
  it("a stale and a removed id are not live", () => {
    expect(liveIds(rule("off", [6, 99]), DESTS)).toEqual([]);
  });
});

describe("dateRule", () => {
  it("returns a copy of the matching date rule, else null", () => {
    const r = routing({ date_rules: [dateRule(4, rule("own", [5]))] });
    expect(findDateRule(4, r)).toEqual(rule("own", [5]));
    expect(findDateRule(4, r) === r.date_rules[0]).toBe(false);
    expect(findDateRule(5, r)).toBeNull();
  });
});

describe("ruleSummary", () => {
  it("names the main topic, then picked destinations in list order", () => {
    expect(ruleSummary(rule("main", [7, 5]), DESTS, true, "Birthday")).toBe("Main topic, Discord: family, Webhook: ops");
  });
  it("names the own topic after the kind", () => {
    expect(ruleSummary(rule("own", []), DESTS, true, "Anniversary")).toBe("Own topic (Anniversary)");
  });
  it("lists only destinations for ntfy off", () => {
    expect(ruleSummary(rule("off", [5]), DESTS, true, "Birthday")).toBe("Discord: family");
  });
  it("never says a topic without ntfy", () => {
    expect(ruleSummary(rule("main", [5]), DESTS, false, "Birthday")).toBe("Discord: family");
    expect(ruleSummary(rule("own", []), DESTS, false, "Birthday")).toBe("Nowhere yet");
  });
  it("skips stale and removed destinations", () => {
    expect(ruleSummary(rule("main", [6, 99, 5]), DESTS, true, "Birthday")).toBe("Main topic, Discord: family");
  });
  it("says the date is off for a mute and Nowhere yet otherwise", () => {
    expect(ruleSummary(rule("off", []), DESTS, true, "Birthday")).toBe("Nowhere: reminders for this date are off");
    expect(ruleSummary(rule("off", [6, 99]), DESTS, true, "Birthday")).toBe("Nowhere yet");
  });
});

describe("effectiveRule", () => {
  it("uses the stored kind rule and marks it custom", () => {
    const r = routing({ kind_rules: [kindRule(2, rule("own", [5]))] });
    expect(effectiveRule(2, r, DESTS, "main")).toEqual({ rule: rule("own", [5]), custom: true });
  });
  it("falls back to the default: ntfy main plus every destination, not custom", () => {
    expect(effectiveRule(2, EMPTY, DESTS, "main")).toEqual({ rule: rule("main", [5, 6, 7]), custom: false });
  });
  it("the default reads default_ntfy: off keeps every destination but drops the ntfy topic", () => {
    expect(effectiveRule(2, EMPTY, DESTS, "off")).toEqual({ rule: rule("off", [5, 6, 7]), custom: false });
    expect(defaultRule(DESTS, "main")).toEqual(rule("main", [5, 6, 7]));
    expect(defaultRule(DESTS, "off")).toEqual(rule("off", [5, 6, 7]));
  });
  it("a stored kind rule ignores default_ntfy", () => {
    const r = routing({ kind_rules: [kindRule(2, rule("own", [5]))] });
    expect(effectiveRule(2, r, DESTS, "off").rule).toEqual(rule("own", [5]));
  });
});

describe("default_ntfy off and deliverable", () => {
  it("is not deliverable with no destination, and is with a live one", () => {
    expect(deliverable(defaultRule([], "off"), [], true)).toBe(false);
    expect(deliverable(defaultRule([OK], "off"), [OK], true)).toBe(true);
  });
  it("a date with the default off and no live destination is affected, even with ntfy set up", () => {
    // Only a stale destination: the default is off plus [stale], so it is not a deliberate mute and nothing can deliver.
    const out = affectedKinds([bd(1)], EMPTY, [STALE], true, TODAY, "off");
    expect(out).toHaveLength(1);
    expect(affectedKinds([bd(1)], EMPTY, [STALE], true, TODAY, "main")).toEqual([]);
  });
  it("resolveDate with default off returns the off default", () => {
    expect(resolveDate(bd(14), EMPTY, DESTS, "off")).toEqual(rule("off", [5, 6, 7]));
  });
});

describe("isMute and deliverable (the server's envelope cases)", () => {
  it("off with nothing picked is a deliberate mute and delivers nothing", () => {
    expect(isMute(rule("off", []))).toBe(true);
    expect(deliverable(rule("off", []), DESTS, true)).toBe(false);
  });
  it("off with live ids is deliverable and not a mute", () => {
    expect(isMute(rule("off", [5]))).toBe(false);
    expect(deliverable(rule("off", [5]), DESTS, false)).toBe(true);
  });
  it("off with only a stale or removed id is not a mute and not deliverable", () => {
    expect(isMute(rule("off", [6, 99]))).toBe(false);
    expect(deliverable(rule("off", [6, 99]), DESTS, true)).toBe(false);
  });
  it("main or own with nothing picked and no ntfy is not deliverable", () => {
    expect(deliverable(rule("main", []), DESTS, false)).toBe(false);
    expect(deliverable(rule("own", []), DESTS, false)).toBe(false);
  });
  it("main or own with nothing picked and ntfy is deliverable", () => {
    expect(deliverable(rule("main", []), DESTS, true)).toBe(true);
    expect(deliverable(rule("own", []), DESTS, true)).toBe(true);
  });
  it("own with live ids and no ntfy is deliverable", () => {
    expect(deliverable(rule("own", [5]), DESTS, false)).toBe(true);
  });
  it("the default rule counts every non-stale destination", () => {
    const def = effectiveRule(1, EMPTY, [STALE], "main").rule;
    expect(deliverable(def, [STALE], false)).toBe(false);
    expect(deliverable(effectiveRule(1, EMPTY, DESTS, "main").rule, DESTS, false)).toBe(true);
  });
});

describe("resolveDate precedence", () => {
  const r = routing({
    kind_rules: [kindRule(1, rule("own", [5])), kindRule(3, rule("off", []))],
    date_rules: [dateRule(10, rule("main", [7]))],
  });
  it("a per-date rule beats the kind rule", () => {
    expect(resolveDate(bd(10), r, DESTS, "main")).toEqual(rule("main", [7]));
  });
  it("the kind rule beats the default", () => {
    expect(resolveDate(bd(11), r, DESTS, "main")).toEqual(rule("own", [5]));
  });
  it("Other kinds' rule applies only to dates whose effective kind is Other kinds", () => {
    expect(resolveDate(bd(12, { kind: kind(3, "Other kinds") }), r, DESTS, "main")).toEqual(rule("off", []));
    expect(resolveDate(bd(13, { kind: kind(1, "Birthday") }), r, DESTS, "main")).toEqual(rule("own", [5]));
  });
  it("a Birthday with no rule uses the default, not the Other kinds rule", () => {
    const only = routing({ kind_rules: [kindRule(3, rule("off", []))] });
    expect(resolveDate(bd(14), only, DESTS, "main")).toEqual(rule("main", [5, 6, 7]));
  });
});

describe("affectedKinds", () => {
  const NO_ROUTE_DESTS: Destination[] = [];
  it("counts a date with nowhere to go (default rule, no ntfy, no destinations)", () => {
    const out = affectedKinds([bd(1)], EMPTY, NO_ROUTE_DESTS, false, TODAY, "main");
    expect(out).toEqual([{ kindId: 1, name: "Birthday", count: 1, next: "2026-12-01", stale: false }]);
  });
  it("counts nothing when a destination or ntfy can deliver", () => {
    expect(affectedKinds([bd(1)], EMPTY, [OK], false, TODAY, "main")).toEqual([]);
    expect(affectedKinds([bd(1)], EMPTY, [], true, TODAY, "main")).toEqual([]);
  });
  it("never counts a date with reminders off", () => {
    expect(affectedKinds([bd(1, { reminder_offsets: [] })], EMPTY, [], false, TODAY, "main")).toEqual([]);
  });
  it("never counts a passed one-off, but counts a future one-off", () => {
    const passed = bd(1, { year: 2026, month: 3, day: 1, yearly: false });
    const future = bd(2, { year: 2027, month: 3, day: 1, yearly: false });
    expect(affectedKinds([passed], EMPTY, [], false, TODAY, "main")).toEqual([]);
    expect(affectedKinds([future], EMPTY, [], false, TODAY, "main").map((a) => a.next)).toEqual(["2027-03-01"]);
  });
  it("a deliberate mute (per date or per kind) is never affected", () => {
    const perDate = routing({ date_rules: [dateRule(1, rule("off", []))] });
    const perKind = routing({ kind_rules: [kindRule(1, rule("off", []))] });
    expect(affectedKinds([bd(1)], perDate, [], false, TODAY, "main")).toEqual([]);
    expect(affectedKinds([bd(1)], perKind, [], false, TODAY, "main")).toEqual([]);
  });
  it("a per-date mute excludes only that date", () => {
    const r = routing({ date_rules: [dateRule(1, rule("off", []))] });
    const out = affectedKinds([bd(1), bd(2)], r, [], false, TODAY, "main");
    expect(out.map((a) => a.count)).toEqual([1]);
  });
  it("a rule whose only picks are removed ids is affected without ntfy", () => {
    const r = routing({ kind_rules: [kindRule(1, rule("off", [99]))] });
    expect(affectedKinds([bd(1)], r, [OK], true, TODAY, "main")).toHaveLength(1);
  });
  it("groups by kind with count, earliest next and sorted by next then name", () => {
    const list = [
      bd(1, { month: 12, day: 25 }),
      bd(2, { month: 12, day: 5 }),
      bd(3, { month: 12, day: 5, kind: kind(2, "Anniversary") }),
      bd(4, { month: 12, day: 5, kind: kind(10, "Zebra day") }),
      bd(5, { month: 1, day: 10, kind: kind(11, "Alpha") }),
    ];
    const out = affectedKinds(list, EMPTY, [], false, TODAY, "main");
    expect(out.map((a) => [a.name, a.count, a.next])).toEqual([
      ["Anniversary", 1, "2026-12-05"],
      ["Birthday", 2, "2026-12-05"],
      ["Zebra day", 1, "2026-12-05"],
      ["Alpha", 1, "2027-01-10"],
    ]);
  });
  it("stale is true when a counted date's rule picks a stale destination", () => {
    const r = routing({ kind_rules: [kindRule(1, rule("off", [6]))] });
    expect(affectedKinds([bd(1)], r, DESTS, false, TODAY, "main")[0]?.stale).toBe(true);
  });
  it("stale is true for the default rule when a stale destination exists and nothing is deliverable", () => {
    expect(affectedKinds([bd(1)], EMPTY, [STALE], false, TODAY, "main")[0]?.stale).toBe(true);
  });
  it("stale is false when the picks are only removed ids or empty", () => {
    const removed = routing({ kind_rules: [kindRule(1, rule("off", [99]))] });
    const empty = routing({ kind_rules: [kindRule(1, rule("main", []))] });
    expect(affectedKinds([bd(1)], removed, [STALE], false, TODAY, "main")[0]?.stale).toBe(false);
    expect(affectedKinds([bd(1)], empty, [STALE], false, TODAY, "main")[0]?.stale).toBe(false);
  });
});
