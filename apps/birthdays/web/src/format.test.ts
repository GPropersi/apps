import { describe, expect, it } from "vitest";
import type { Birthday, Destination } from "./api";
import {
  chipClass,
  countLabel,
  destLabel,
  fromText,
  heroTitle,
  isPassed,
  kindMatch,
  metaText,
  ordinal,
  rowName,
  sentAtText,
  splitPast,
  whenText,
  withDates,
} from "./format";

function birthday(over: Partial<Birthday> = {}): Birthday {
  return {
    id: 1,
    name: "Zed Young",
    month: 11,
    day: 20,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: "me@example.com",
    reminder_offsets: [],
    kind: { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true },
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
    ...over,
  };
}

describe("destLabel", () => {
  const base: Destination = { id: 1, kind: "discord", label: "Family", hint: "abcd", stale: false };
  it("names each kind", () => {
    expect(destLabel(base, [base])).toBe("Discord: Family");
    expect(destLabel({ ...base, kind: "webhook" }, [base])).toBe("Webhook: Family");
    const push: Destination = { ...base, kind: "webpush" };
    expect(destLabel(push, [push])).toBe("Device: Family");
  });
  it("adds the code to a push device only when another push device has the same name, ignoring case", () => {
    const a: Destination = { ...base, id: 1, kind: "webpush", label: "iPhone", hint: "b631" };
    const b: Destination = { ...base, id: 2, kind: "webpush", label: "iphone", hint: "c742" };
    const c: Destination = { ...base, id: 3, kind: "webpush", label: "Laptop", hint: "d853" };
    expect(destLabel(a, [a, b, c])).toBe("Device: iPhone (b631)");
    expect(destLabel(b, [a, b, c])).toBe("Device: iphone (c742)");
    expect(destLabel(c, [a, b, c])).toBe("Device: Laptop");
    expect(rowName(a, [a, c])).toBe("iPhone");
    const discord: Destination = { ...base, id: 4, label: "iPhone" };
    expect(rowName(a, [a, discord])).toBe("iPhone");
    expect(rowName(discord, [a, discord])).toBe("iPhone");
  });
});

describe("kindMatch", () => {
  const custom = { id: 9, name: "Wedding", built_in: false, tint: 0, gift_ideas: true, notes: true };
  const other = { id: 3, name: "Other kinds", built_in: true, tint: 0, gift_ideas: false, notes: false };
  const shared = (over: Partial<Birthday>) =>
    birthday({ is_mine: false, kind_source: "default", owner_kind_name: "Wedding", ...over });

  it("is none for an owner", () => {
    expect(kindMatch(birthday({ kind: custom, owner_kind_name: "Wedding", kind_source: "default" }))).toBe("none");
  });
  it("is name for a same-named custom kind", () => {
    expect(kindMatch(shared({ kind: custom }))).toBe("name");
  });
  it("is other for the Other kinds fallback", () => {
    expect(kindMatch(shared({ kind: other }))).toBe("other");
  });
  it("is none for a date the owner filed under Other kinds", () => {
    expect(kindMatch(shared({ kind: other, owner_kind_name: "Other kinds" }))).toBe("none");
  });
  it("is none for a re-filed date", () => {
    expect(kindMatch(shared({ kind: custom, kind_source: "refiled" }))).toBe("none");
  });
  it("is none for a built-in owner kind", () => {
    expect(kindMatch(shared({ owner_kind_name: "Birthday" }))).toBe("none");
  });
  it("is none with no owner kind name", () => {
    expect(kindMatch(shared({ kind: custom, owner_kind_name: "" }))).toBe("none");
  });
});

describe("sentAtText", () => {
  const at = (send_hour: number, time_zone: string) =>
    sentAtText({
      auto_remind: false,
      default_offsets: [],
      start_tab: "auto",
      list_view: "upcoming",
      calendar_zoom: "month",
      color_scheme: "confetti",
      send_hour,
      time_zone,
      default_ntfy: "main",
      ntfy: false,
      destinations: 0,
      stale_destinations: 0,
    });

  it.each([
    [0, "America/Los_Angeles", "Sent at 12am Pacific"],
    [7, "America/Los_Angeles", "Sent at 7am Pacific"],
    [12, "America/Los_Angeles", "Sent at 12pm Pacific"],
    [23, "America/Los_Angeles", "Sent at 11pm Pacific"],
    [21, "Asia/Tokyo", "Sent at 9pm Asia/Tokyo time"],
    [9, "America/Argentina/Buenos_Aires", "Sent at 9am America/Argentina/Buenos Aires time"],
    [9, "America/Port_of_Spain_x_y", "Sent at 9am America/Port of Spain x y time"],
  ])("hour %i in %s", (h, z, want) => {
    expect(at(h, z)).toBe(want);
  });

  it("reads the defaults for null settings", () => {
    expect(sentAtText(null)).toBe("Sent at 7am Pacific");
  });

  it("lets a non-null hour replace the settings hour", () => {
    expect(sentAtText(null, 21)).toBe("Sent at 9pm Pacific");
    expect(at(7, "Asia/Tokyo")).toBe("Sent at 7am Asia/Tokyo time");
    expect(sentAtText(null, null)).toBe("Sent at 7am Pacific");
    expect(sentAtText(null, 0)).toBe("Sent at 12am Pacific");
  });
});

describe("fromText", () => {
  it("is null for your own birthday and names the owner for a shared one", () => {
    expect(fromText(birthday())).toBeNull();
    const shared = birthday({ is_mine: false, owner_email: "pat@example.com" });
    expect(fromText(shared)).toBe("from pat");
    const dated = withDates([shared], "2026-11-16")[0];
    expect(dated).toBeDefined();
    expect(metaText(dated!)).not.toContain("from");
  });
});

const ANNIV = { id: 2, name: "Anniversary", built_in: true, tint: 1, gift_ideas: true, notes: true };
const OTHER = { id: 3, name: "Other kinds", built_in: true, tint: 2, gift_ideas: false, notes: true };
const CUSTOM = { id: 9, name: "Graduation", built_in: false, tint: 3, gift_ideas: true, notes: true };

describe("ordinal", () => {
  it.each([
    [1, "1st"],
    [2, "2nd"],
    [3, "3rd"],
    [4, "4th"],
    [11, "11th"],
    [12, "12th"],
    [13, "13th"],
    [21, "21st"],
    [22, "22nd"],
    [23, "23rd"],
    [101, "101st"],
    [111, "111th"],
    [112, "112th"],
  ])("%d is %s", (n, want) => {
    expect(ordinal(n)).toBe(want);
  });
});

describe("countLabel and heroTitle", () => {
  it("is kind-aware", () => {
    const y = { year: 1990 };
    expect(countLabel(birthday(y), 2026)).toBe("turns 36");
    expect(countLabel(birthday({ ...y, kind: ANNIV }), 2026)).toBe("36th anniversary");
    expect(countLabel(birthday({ ...y, kind: CUSTOM }), 2023)).toBe("33rd Graduation");
  });

  it("is null with no count to show", () => {
    expect(countLabel(birthday({ year: 1990, kind: OTHER }), 2026)).toBeNull();
    expect(countLabel(birthday({ year: 1990, yearly: false }), 1990)).toBeNull();
    expect(countLabel(birthday({ year: null }), 2026)).toBeNull();
    expect(countLabel(birthday({ year: 2026 }), 2026)).toBeNull();
    expect(countLabel(birthday({ year: 2030 }), 2026)).toBeNull();
  });

  it("titles the hero for each form", () => {
    expect(heroTitle(birthday({ year: 1990 }), 2026)).toBe("Zed Young's birthday");
    expect(heroTitle(birthday({ year: null }), 2026)).toBe("Zed Young's birthday");
    expect(heroTitle(birthday({ year: 1991, kind: ANNIV }), 2026)).toBe("Zed Young's 35th anniversary");
    expect(heroTitle(birthday({ year: 2023, kind: CUSTOM }), 2026)).toBe("Zed Young's 3rd Graduation");
    expect(heroTitle(birthday({ year: 1990, kind: OTHER }), 2026)).toBe("Zed Young");
    expect(heroTitle(birthday({ year: 2026, yearly: false }), 2026)).toBe("Zed Young");
    expect(heroTitle(birthday({ year: null, kind: ANNIV }), 2026)).toBe("Zed Young");
  });
});

describe("withDates, isPassed and splitPast", () => {
  const today = "2026-11-16";
  const once = (id: number, month: number, day: number, year: number) =>
    birthday({ id, name: `N${id}`, month, day, year, yearly: false });

  it("returns one entry per input; a passed one-off keeps its own date and a negative days", () => {
    const list = [birthday(), once(2, 11, 15, 2026), once(3, 11, 16, 2026), once(4, 3, 1, 2027)];
    const dated = withDates(list, today);
    expect(dated.length).toBe(4);
    expect(dated[1]?.occ).toBe("2026-11-15");
    expect(dated[1]?.days).toBe(-1);
    expect(dated.filter((d) => d.days < 0).length).toBe(1);
    expect(dated[2]?.days).toBe(0);
  });

  it("isPassed is true only for a one-off before today", () => {
    const [yesterday, now] = withDates([once(2, 11, 15, 2026), once(3, 11, 16, 2026)], today);
    expect(isPassed(yesterday!)).toBe(true);
    expect(isPassed(now!)).toBe(false);
    expect(isPassed({ b: birthday(), occ: "2026-11-10", days: -6 })).toBe(false);
  });

  it("a passed Feb 29 one-off keeps its own date", () => {
    const d = withDates([once(5, 2, 29, 2028)], "2028-03-01")[0]!;
    expect(d.occ).toBe("2028-02-29");
    expect(d.days).toBe(-1);
  });

  it("a yearly Dated with negative days stays upcoming in splitPast", () => {
    const { upcoming, past } = splitPast([{ b: birthday(), occ: "2026-11-10", days: -6 }]);
    expect(upcoming.length).toBe(1);
    expect(past.length).toBe(0);
  });

  it("splitPast partitions on isPassed, newest past first", () => {
    const list = [once(1, 11, 14, 2026), once(2, 11, 15, 2026), once(3, 11, 16, 2026), once(4, 3, 1, 2027)];
    const { upcoming, past } = splitPast(withDates(list, today));
    expect(upcoming.map((d) => d.b.id)).toEqual([3, 4]);
    expect(past.map((d) => d.b.id)).toEqual([2, 1]);
  });
});

describe("metaText", () => {
  const meta = (b: Birthday, today = "2026-11-16") => metaText(withDates([b], today)[0]!);

  it("shows the kind-aware count", () => {
    expect(meta(birthday({ year: 1990, month: 11, day: 20 }))).toBe("Fri, Nov 20 · turns 36");
    expect(meta(birthday({ year: 1990, month: 11, day: 20, kind: ANNIV }))).toBe("Fri, Nov 20 · 36th anniversary");
    expect(meta(birthday({ year: 1990, month: 11, day: 20, kind: OTHER }))).toBe("Fri, Nov 20");
    expect(meta(birthday({ year: null, month: 11, day: 20 }))).toBe("Fri, Nov 20");
  });

  it("shows one-off for a one-off", () => {
    expect(meta(birthday({ year: 2027, month: 3, day: 1, yearly: false }))).toBe("Mon, Mar 1 · one-off");
  });

  it("Feb 29 observed on Feb 28: Birthday says born, others say observed", () => {
    const leap = { month: 2, day: 29, year: 2000 };
    expect(meta(birthday(leap), "2027-01-01")).toBe("Sun, Feb 28 · turns 27 · born Feb 29");
    expect(meta(birthday({ ...leap, kind: ANNIV }), "2027-01-01")).toBe("Sun, Feb 28 · 27th anniversary · observed Feb 28");
  });
});

describe("whenText and chipClass", () => {
  it.each([
    [0, "Today", "chip today"],
    [1, "Tomorrow", "chip soon"],
    [6, "in 6 days", "chip soon"],
    [7, "7 days", "chip soon"],
    [59, "59 days", "chip"],
    [60, "2 months", "chip"],
  ])("%d days is %s with class %s", (days, text, cls) => {
    expect(whenText(days)).toBe(text);
    expect(chipClass(days)).toBe(cls);
  });
});
