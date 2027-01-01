import { afterEach, describe, expect, it } from "vitest";
import { buildZoneLists, zoneLabel, zoneOptions } from "./zones";

const intl = Intl as unknown as { supportedValuesOf?: unknown };
const original = intl.supportedValuesOf;

function stubSupported(value: unknown) {
  Object.defineProperty(Intl, "supportedValuesOf", { value, configurable: true, writable: true });
}

afterEach(() => {
  Object.defineProperty(Intl, "supportedValuesOf", { value: original, configurable: true, writable: true });
});

describe("zoneLabel", () => {
  it("uses the common label, else the id with underscores replaced by spaces", () => {
    expect(zoneLabel("America/Los_Angeles")).toBe("Pacific Time (Los Angeles)");
    expect(zoneLabel("America/Port_of_Spain")).toBe("America/Port of Spain");
  });
});

describe("buildZoneLists", () => {
  it("puts the common zones first and every other zone after, labelled without underscores, deduped", () => {
    stubSupported(() => ["Europe/Paris", "America/Port_of_Spain", "America/Port_of_Spain", "Africa/Abidjan"]);
    const { common, other } = buildZoneLists();
    expect(common[0]?.id).toBe("Pacific/Honolulu");
    expect(other.map((z) => z.id).join(",")).toBe("America/Port_of_Spain,Africa/Abidjan");
    expect(other[0]?.label).toBe("America/Port of Spain");
    expect(other.some((z) => z.id === "Europe/Paris")).toBe(false);
  });

  it("returns the common list alone when supportedValuesOf is absent", () => {
    stubSupported(undefined);
    const { common, other } = buildZoneLists();
    expect(other.length).toBe(0);
    expect(common.some((z) => z.id === "UTC")).toBe(true);
  });

  it("returns the common list alone when supportedValuesOf throws", () => {
    stubSupported(() => {
      throw new RangeError("unsupported");
    });
    const { common, other } = buildZoneLists();
    expect(other.length).toBe(0);
    expect(common.some((z) => z.id === "Asia/Tokyo")).toBe(true);
  });
});

describe("zoneOptions", () => {
  it("adds an unknown required zone once at the top of the common list and ignores an empty one", () => {
    const { common } = zoneOptions("Mars/Olympus_Mons", "Mars/Olympus_Mons", "");
    expect(common[0]?.id).toBe("Mars/Olympus_Mons");
    expect(common[0]?.label).toBe("Mars/Olympus Mons");
    expect(common.filter((z) => z.id === "Mars/Olympus_Mons").length).toBe(1);
    expect(common.some((z) => z.id === "")).toBe(false);
  });

  it("does not repeat a required zone that is already common", () => {
    const { common, other } = zoneOptions("Europe/Paris");
    const all = [...common, ...other].filter((z) => z.id === "Europe/Paris");
    expect(all.length).toBe(1);
  });
});
