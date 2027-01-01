import { describe, expect, it } from "vitest";
import type { CustomType, ItemInput } from "./api";
import { timeLabel } from "./dates";
import { itemCompareRows } from "./itemText";

const BASE: ItemInput = {
  type: "activity",
  custom_type_id: null,
  title: "Museum",
  start_date: "2026-12-24",
  start_time: null,
  slot: null,
  time_zone: "Europe/Paris",
  end_date: null,
  end_time: null,
  end_time_zone: null,
  confirmation_number: "",
  address: "",
  link: "",
  cost: "",
  notes: "",
};

const NO_TYPES: CustomType[] = [];

function row(rows: { label: string; yours: string; theirs: string }[], label: string) {
  return rows.find((r) => r.label === label);
}

describe("itemCompareRows", () => {
  it("always lists the five base rows and no detail rows for identical items", () => {
    const rows = itemCompareRows(BASE, BASE, NO_TYPES);
    expect(rows.map((r) => r.label).join(",")).toBe("Type,Title,Date,Time,Time zone");
  });

  it("adds a booking-detail row only when it differs, with a dash for empty", () => {
    const rows = itemCompareRows({ ...BASE, address: "1 Rue X" }, BASE, NO_TYPES);
    expect(rows.length).toBe(6);
    expect(row(rows, "Address")?.yours).toBe("1 Rue X");
    expect(row(rows, "Address")?.theirs).toBe("–");
    expect(row(rows, "Notes")).toBeUndefined();
  });

  it("describes a travel item with two zones as A to B", () => {
    const mine: ItemInput = { ...BASE, type: "travel", start_time: "09:00", time_zone: "Europe/Paris", end_time_zone: "America/New_York" };
    const rows = itemCompareRows(mine, BASE, NO_TYPES);
    expect(row(rows, "Time zone")?.yours).toBe("Central European Time (Paris) to Eastern Time (New York)");
  });

  it("describes an end-time-only item as until HH:MM", () => {
    const rows = itemCompareRows({ ...BASE, end_time: "17:30" }, BASE, NO_TYPES);
    expect(row(rows, "Time")?.yours).toBe(`until ${timeLabel("17:30")}`);
    expect(row(rows, "Time")?.theirs).toBe("Any time");
  });

  it("capitalises a slot", () => {
    const rows = itemCompareRows({ ...BASE, slot: "evening" }, BASE, NO_TYPES);
    expect(row(rows, "Time")?.yours).toBe("Evening");
  });

  it("names a removed custom type", () => {
    const mine: ItemInput = { ...BASE, type: "custom", custom_type_id: 99 };
    const rows = itemCompareRows(mine, BASE, NO_TYPES);
    expect(row(rows, "Type")?.yours).toBe("Custom (removed)");
  });

  it("uses the custom type's own name when it exists", () => {
    const types: CustomType[] = [{ id: 7, name: "Spa", icon: "x", tint: 0, version: 1, updated_at: "" }];
    const mine: ItemInput = { ...BASE, type: "custom", custom_type_id: 7 };
    expect(row(itemCompareRows(mine, BASE, types), "Type")?.yours).toBe("Spa");
  });
});
