import { describe, expect, it } from "vitest";
import type { CustomType, Item, ItemInput, Trip } from "./api";
import {
  dirtyValues,
  emptyForm,
  firstErrorField,
  formFromItem,
  inputFromForm,
  itemFieldFor,
  validateForm,
} from "./itemForm";
import type { ItemForm } from "./itemForm";

const TRIP: Trip = {
  id: 1,
  name: "Ski",
  start_date: "2027-01-03",
  end_date: "2027-01-08",
  time_zone: "America/Los_Angeles",
  status: "active",
  version: 1,
  role: "owner",
  updated_at: "2026-12-01T00:00:00Z",
};
const TYPES: CustomType[] = [{ id: 7, name: "Spa", icon: "star", tint: 2, version: 1, updated_at: "2026-12-01T00:00:00Z" }];

function item(over: Partial<Item> = {}): Item {
  return {
    id: 1,
    type: "activity",
    custom_type_id: null,
    title: "Hike",
    start_date: "2027-01-04",
    start_time: null,
    slot: null,
    time_zone: "America/Los_Angeles",
    end_date: null,
    end_time: null,
    end_time_zone: null,
    confirmation_number: "",
    address: "",
    link: "",
    cost: "",
    notes: "",
    version: 1,
    updated_at: "2026-12-01T00:00:00Z",
    ...over,
  };
}

function form(over: Partial<ItemForm> = {}): ItemForm {
  return { ...emptyForm(TRIP, "2027-01-04"), title: "Hike", ...over };
}

const errs = (f: ItemForm) => validateForm(f, TRIP, TYPES);
const input = (over: Partial<ItemInput> = {}): ItemInput => ({ ...inputFromForm(form()), ...over });

describe("emptyForm", () => {
  it("defaults to an activity on the trip start, the trip zone and any time", () => {
    const f = emptyForm(TRIP);
    expect([f.type, f.startDate, f.timeZone, f.endTimeZone, f.timeMode]).toEqual(["activity", "2027-01-03", "America/Los_Angeles", "America/Los_Angeles", "any"]);
    expect(emptyForm(TRIP, "2027-01-06").startDate).toBe("2027-01-06");
  });
});

describe("round trip", () => {
  const cases: [string, Item][] = [
    ["any time activity", item({ cost: "$5", notes: "n", address: "a", link: "http://x.test/a", confirmation_number: "c" })],
    ["exact times", item({ start_time: "09:00", end_time: "10:30" })],
    ["slot", item({ slot: "evening", type: "food" })],
    ["custom", item({ type: "custom", custom_type_id: 7 })],
    ["activity with a stored end date", item({ end_date: "2027-01-06", start_time: "09:00" })],
    ["stay", item({ type: "stay", end_date: "2027-01-06", start_time: "15:00", end_time: "11:00" })],
    ["travel", item({ type: "travel", start_time: "08:00", end_time: "10:00", end_date: "2027-01-05", end_time_zone: "Europe/Paris" })],
    ["travel same zone no end date", item({ type: "travel", end_time_zone: "America/Los_Angeles" })],
    ["timed activity in another zone", item({ start_time: "09:00", time_zone: "Europe/Paris" })],
  ];
  for (const [name, fx] of cases) {
    it(`reproduces every field: ${name}`, () => {
      const { version: _v, updated_at: _u, id: _i, ...want } = fx;
      const got = inputFromForm(formFromItem(fx, TRIP.time_zone));
      expect(got).toEqual(want);
      expect(Object.keys(got).sort()).toEqual(Object.keys(want).sort());
    });
  }
});

describe("what is sent", () => {
  it("never sends a slot together with times", () => {
    const slot = inputFromForm(form({ timeMode: "slot", slot: "morning", startTime: "09:00", endTime: "10:00" }));
    expect([slot.slot, slot.start_time, slot.end_time]).toEqual(["morning", null, null]);
    const exact = inputFromForm(form({ timeMode: "exact", slot: "morning", startTime: "09:00" }));
    expect([exact.slot, exact.start_time]).toEqual([null, "09:00"]);
    const any = inputFromForm(form({ timeMode: "any", slot: "morning", startTime: "09:00", endTime: "10:00" }));
    expect([any.slot, any.start_time, any.end_time]).toEqual([null, null, null]);
  });
  it("sends no slot for a stay or a travel, even one typed earlier", () => {
    expect(inputFromForm(form({ type: "stay", timeMode: "slot", slot: "morning" })).slot).toBe(null);
    expect(inputFromForm(form({ type: "travel", timeMode: "slot", slot: "morning" })).slot).toBe(null);
  });
  it("only a travel sends end_time_zone, defaulting to its start zone", () => {
    expect(inputFromForm(form({ type: "travel", endTimeZone: "Europe/Paris" })).end_time_zone).toBe("Europe/Paris");
    expect(inputFromForm(form({ type: "travel", endTimeZone: "", timeZone: "Asia/Tokyo" })).end_time_zone).toBe("Asia/Tokyo");
    expect(inputFromForm(form({ type: "stay", endTimeZone: "Europe/Paris" })).end_time_zone).toBe(null);
    expect(inputFromForm(form({ endTimeZone: "Europe/Paris" })).end_time_zone).toBe(null);
  });
  it("sends the custom type id only for a custom type", () => {
    expect(inputFromForm(form({ type: "custom", customTypeId: 7 })).custom_type_id).toBe(7);
    expect(inputFromForm(form({ type: "food", customTypeId: 7 })).custom_type_id).toBe(null);
  });
  it("trims the title only", () => {
    expect(inputFromForm(form({ title: "  Hike  ", notes: " x " }))).toMatchObject({ title: "Hike", notes: " x " });
  });
  it("sends a kept end date back unchanged, null when there was none", () => {
    expect(inputFromForm(formFromItem(item({ end_date: "2027-01-06" }), TRIP.time_zone)).end_date).toBe("2027-01-06");
    expect(inputFromForm(form()).end_date).toBe(null);
    // a stay's check-out never leaks into a non-range type
    expect(inputFromForm(form({ endDate: "2027-01-07" })).end_date).toBe(null);
  });
});

describe("hidden values", () => {
  it("are kept in the state and restored when the type or mode is switched back", () => {
    const f0 = form({ timeMode: "exact", startTime: "09:00", endTime: "10:00", slot: "evening" });
    const f2 = { ...{ ...f0, timeMode: "slot" as const }, timeMode: "exact" as const };
    expect(inputFromForm(f2)).toEqual(inputFromForm(f0));
    expect(dirtyValues(f2)).toEqual(dirtyValues(f0));
    const s0 = form({ type: "stay", endDate: "2027-01-06" });
    const s2 = { ...{ ...s0, type: "activity" as const }, type: "stay" as const };
    expect(inputFromForm(s2)).toEqual(inputFromForm(s0));
    expect(inputFromForm(s2).end_date).toBe("2027-01-06");
    expect(inputFromForm({ ...s0, type: "activity" }).end_date).toBe(null);
  });
  it("a kept end date is excluded from the dirty comparison", () => {
    expect(dirtyValues(form({ keptEndDate: "2027-01-06" }))).toEqual(dirtyValues(form()));
  });
  it("are ignored by validation", () => {
    // garbage in hidden times, an unknown zone and a missing slot never matter in any-time mode
    const f = form({ timeMode: "any", startTime: "99:99", endTime: "x", timeZone: "Nope/Nope", slot: "" });
    expect(errs(f)).toEqual({});
    expect(errs(form({ timeMode: "slot", slot: "morning", startTime: "99:99", timeZone: "Nope/Nope" }))).toEqual({});
    expect(errs(form({ endDate: "2099-01-01", endTimeZone: "Nope/Nope" }))).toEqual({});
  });
  it("never make a clean form dirty, whether switched and back or typed then hidden", () => {
    const base = form();
    const start = dirtyValues(base);
    const typedThenHidden = form({ timeMode: "any", startTime: "09:00", slot: "morning", endDate: "2027-01-06", endTimeZone: "Asia/Tokyo" });
    expect(dirtyValues(typedThenHidden)).toEqual(start);
    const switched = { ...base, timeMode: "exact" as const };
    expect(dirtyValues(switched)).not.toEqual(start);
    expect(dirtyValues({ ...switched, timeMode: "any" })).toEqual(start);
    const asStay = { ...base, type: "stay" as const };
    expect(dirtyValues(asStay)).not.toEqual(start);
    expect(dirtyValues({ ...asStay, type: "activity" })).toEqual(start);
  });
  it("show a visible change as dirty", () => {
    const base = form();
    expect(dirtyValues({ ...base, title: "Other" })).not.toEqual(dirtyValues(base));
    expect(dirtyValues({ ...base, notes: "x" })).not.toEqual(dirtyValues(base));
    expect(dirtyValues({ ...base, timeMode: "exact", startTime: "09:00" })).not.toEqual(dirtyValues({ ...base, timeMode: "exact" }));
  });
});

describe("validateForm", () => {
  it("accepts a valid form of each kind", () => {
    expect(errs(form())).toEqual({});
    expect(errs(form({ timeMode: "exact", startTime: "09:00", endTime: "10:00" }))).toEqual({});
    expect(errs(form({ timeMode: "slot", slot: "evening" }))).toEqual({});
    expect(errs(form({ type: "custom", customTypeId: 7 }))).toEqual({});
    expect(errs(form({ type: "stay", endDate: "2027-01-06" }))).toEqual({});
    expect(errs(form({ type: "travel", startTime: "08:00", endTime: "23:00", endTimeZone: "Europe/Paris" }))).toEqual({});
  });
  it("refuses a title that is blank or longer than 120 characters, and accepts exactly 120", () => {
    expect(errs(form({ title: "   " })).title).toBe("Enter a title of 1 to 120 characters.");
    expect(errs(form({ title: "a".repeat(121) })).title).toBeDefined();
    expect(errs(form({ title: "a".repeat(120) })).title).toBeUndefined();
    expect(errs(form({ title: "é".repeat(120) })).title).toBeUndefined();
  });
  it("refuses a date that is empty, malformed or outside the trip", () => {
    expect(errs(form({ startDate: "" })).start_date).toBe("Choose a date.");
    expect(errs(form({ startDate: "2027-01-02" })).start_date).toBe("Choose a date from Jan 3 to Jan 8.");
    expect(errs(form({ startDate: "2027-01-09" })).start_date).toBeDefined();
    expect(errs(form({ startDate: "2027-01-03" })).start_date).toBeUndefined();
    expect(errs(form({ startDate: "2027-01-08" })).start_date).toBeUndefined();
  });
  it("refuses a custom type that is missing", () => {
    expect(errs(form({ type: "custom", customTypeId: 99 })).type).toBe("Pick a type.");
    expect(errs(form({ type: "custom", customTypeId: null })).type).toBe("Pick a type.");
  });
  it("exact mode needs a start time and the end after the start on the same day", () => {
    expect(errs(form({ timeMode: "exact" })).start_time).toBe("Enter a start time.");
    expect(errs(form({ timeMode: "exact", startTime: "10:00", endTime: "10:00" })).end_time).toBe("The end time must be after the start time.");
    expect(errs(form({ timeMode: "exact", startTime: "10:00", endTime: "09:00" })).end_time).toBeDefined();
    expect(errs(form({ timeMode: "exact", startTime: "10:00", endTime: "10:01" })).end_time).toBeUndefined();
    expect(errs(form({ timeMode: "exact", startTime: "10:00", endTime: "10:01", timeZone: "Nope/Nope" })).time_zone).toBeDefined();
  });
  it("slot mode needs a slot", () => {
    expect(errs(form({ timeMode: "slot" })).slot).toBe("Choose morning, afternoon or evening.");
  });
  it("the same-day end-time rule applies to a kept end date only when it equals the start date", () => {
    const base = { timeMode: "exact" as const, startTime: "10:00", endTime: "09:00" };
    expect(errs(form({ ...base, keptEndDate: "2027-01-04" })).end_time).toBeDefined();
    expect(errs(form({ ...base, keptEndDate: null })).end_time).toBeDefined();
    expect(errs(form({ ...base, keptEndDate: "2027-01-06" })).end_time).toBeUndefined();
  });
  it("refuses a kept end date earlier than the start date, on the start date", () => {
    const e = errs(form({ keptEndDate: "2027-01-03", startDate: "2027-01-05" }));
    expect(e.start_date).toBe("The start date can't be after this plan's end date, Jan 3.");
  });
  it("a stay needs a check-out date after the check-in and inside the trip", () => {
    expect(errs(form({ type: "stay" })).end_date).toBe("Choose a check-out date.");
    expect(errs(form({ type: "stay", endDate: "2027-01-04" })).end_date).toBe("Check-out must be after check-in.");
    expect(errs(form({ type: "stay", endDate: "2027-01-03" })).end_date).toBeDefined();
    expect(errs(form({ type: "stay", endDate: "2027-01-09" })).end_date).toBe("Choose a date from Jan 3 to Jan 8.");
    expect(errs(form({ type: "stay", endDate: "2027-01-05" })).end_date).toBeUndefined();
  });
  it("a travel arrival date cannot be before the departure date", () => {
    expect(errs(form({ type: "travel", endDate: "2027-01-03" })).end_date).toBe("The arrival date can't be before the departure date.");
    expect(errs(form({ type: "travel", endDate: "2027-01-04" })).end_date).toBeUndefined();
  });
  it("a travel arrival must be after the departure across the two zones", () => {
    // 10:00 in Los Angeles is 18:00 UTC; 18:30 in Paris is 17:30 UTC: arrives before it left.
    const bad = errs(form({ type: "travel", startTime: "10:00", endTime: "18:30", endTimeZone: "Europe/Paris" }));
    expect(bad.end_date).toBe("Arrival must be after departure.");
    // the same wall-clock times in one zone are fine
    expect(errs(form({ type: "travel", startTime: "10:00", endTime: "18:30" })).end_date).toBeUndefined();
    // 10:00 LA to 03:00 Paris the same day is 02:00 UTC next day: fine
    expect(errs(form({ type: "travel", startTime: "10:00", endTime: "23:30", endTimeZone: "Europe/Paris" })).end_date).toBeUndefined();
    expect(errs(form({ type: "travel", startTime: "10:00", endTime: "10:00" })).end_date).toBe("Arrival must be after departure.");
  });
  it("a travel arrival time without a departure time is refused on the start time", () => {
    expect(errs(form({ type: "travel", endTime: "10:00" })).start_time).toBe("Enter a departure time too, or clear the arrival time.");
    expect(errs(form({ type: "travel", startTime: "10:00" })).start_time).toBeUndefined();
  });
  it("a stay may have a check-out time without a check-in time", () => {
    expect(errs(form({ type: "stay", endDate: "2027-01-05", endTime: "11:00" }))).toEqual({});
  });
  it("refuses a link that is not an absolute http(s) address or is over 2000 bytes", () => {
    expect(errs(form({ link: "example.com" })).link).toBeDefined();
    expect(errs(form({ link: "ftp://example.com/x" })).link).toBeDefined();
    expect(errs(form({ link: "javascript:alert(1)" })).link).toBeDefined();
    expect(errs(form({ link: "https://example.com/" + "a".repeat(1990) })).link).toBeDefined();
    expect(errs(form({ link: "https://example.com/a" })).link).toBeUndefined();
    expect(errs(form({ link: "" })).link).toBeUndefined();
  });
  it("refuses an oversized booking field, naming it, and accepts the limit", () => {
    expect(errs(form({ confirmationNumber: "a".repeat(101) })).details).toBe("Confirmation number can be at most 100 characters.");
    expect(errs(form({ address: "a".repeat(301) })).details).toBe("Address can be at most 300 characters.");
    expect(errs(form({ cost: "a".repeat(51) })).details).toBe("Cost can be at most 50 characters.");
    expect(errs(form({ notes: "a".repeat(2001) })).details).toBe("Notes can be at most 2000 characters.");
    expect(errs(form({ confirmationNumber: "a".repeat(100), address: "a".repeat(300), cost: "a".repeat(50), notes: "a".repeat(2000) }))).toEqual({});
  });
  it("firstErrorField follows the order the type shows its fields", () => {
    const f = form({ type: "travel", endDate: "2027-01-03", startDate: "2027-01-04", title: "" });
    expect(firstErrorField(f, errs(f))).toBe("title");
    const g = form({ type: "stay", endDate: "2027-01-04", link: "nope" });
    expect(firstErrorField(g, errs(g))).toBe("end_date");
    expect(firstErrorField(form(), {})).toBe(null);
  });
});

describe("itemFieldFor", () => {
  const f = (kind: Parameters<typeof itemFieldFor>[0], over: Partial<ItemInput> = {}) => itemFieldFor(kind, input(over), TRIP);
  it("maps the unambiguous codes", () => {
    expect(f("invalid_title")).toBe("title");
    expect(f("invalid_time")).toBe("start_time");
    expect(f("invalid_slot")).toBe("slot");
    expect(f("invalid_link")).toBe("link");
    expect(f("invalid_detail")).toBe("details");
    expect(f("invalid_type")).toBe("type");
    expect(f("too_many_items")).toBe(null);
    expect(f("generic")).toBe(null);
  });
  it("invalid_date and outside_trip_dates land on the date whose sent value is bad", () => {
    for (const kind of ["invalid_date", "outside_trip_dates"] as const) {
      expect(f(kind, { type: "stay", start_date: "2027-02-01", end_date: "2027-01-05" })).toBe("start_date");
      expect(f(kind, { type: "stay", start_date: "2027-01-04", end_date: "2030-01-05" })).toBe("end_date");
      expect(f(kind, { type: "travel", start_date: "2027-01-04", end_date: "nope" })).toBe("end_date");
      expect(f(kind, { type: "stay", start_date: "2027-01-04", end_date: "2027-01-05" })).toBe("start_date");
      // the kept end date has no field of its own
      expect(f(kind, { type: "activity", start_date: "2027-01-04", end_date: "2030-01-05" })).toBe("start_date");
    }
  });
  it("invalid_zone lands on the zone whose sent value is bad, else the first", () => {
    expect(f("invalid_zone", { time_zone: "Nope/Nope" })).toBe("time_zone");
    expect(f("invalid_zone", { type: "travel", time_zone: "Europe/Paris", end_time_zone: "Nope/Nope" })).toBe("end_time_zone");
    expect(f("invalid_zone", { type: "travel", time_zone: "Nope/Nope", end_time_zone: "Nope/Nope" })).toBe("time_zone");
    expect(f("invalid_zone", { type: "travel", time_zone: "Europe/Paris", end_time_zone: "Asia/Tokyo" })).toBe("time_zone");
  });
  it("invalid_range lands on a field the sent type shows", () => {
    expect(f("invalid_range", { type: "stay", start_date: "2027-01-04", end_date: "2027-01-04" })).toBe("end_date");
    expect(f("invalid_range", { type: "travel", start_time: "10:00", end_time: "09:00" })).toBe("end_date");
    expect(f("invalid_range", { type: "activity", start_time: "10:00", end_time: "09:00" })).toBe("end_time");
    expect(f("invalid_range", { type: "activity", start_date: "2027-01-05", end_date: "2027-01-04" })).toBe("start_date");
    // both conditions true: the kept end date is checked first
    expect(f("invalid_range", { type: "food", start_date: "2027-01-05", end_date: "2027-01-04", start_time: "10:00", end_time: "09:00" })).toBe("start_date");
  });
});
