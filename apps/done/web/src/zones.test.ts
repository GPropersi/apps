import { afterEach, describe, expect, it, vi } from "vitest";
import { browserZone, zoneOptions } from "./zones";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("zoneOptions", () => {
  it("still lists the common zones when supportedValuesOf is absent", () => {
    vi.stubGlobal("Intl", { DateTimeFormat: Intl.DateTimeFormat });
    const out = zoneOptions();
    expect(out[0]).toBe("America/Los_Angeles");
    expect(out.includes("UTC")).toBe(true);
  });

  it("still lists the common zones when supportedValuesOf throws", () => {
    vi.stubGlobal("Intl", {
      DateTimeFormat: Intl.DateTimeFormat,
      supportedValuesOf: () => {
        throw new RangeError("unsupported");
      },
    });
    const out = zoneOptions();
    expect(out[0]).toBe("America/Los_Angeles");
    expect(out.includes("UTC")).toBe(true);
  });

  it("puts required zones outside the lists first, deduped, and skips empty ones", () => {
    vi.stubGlobal("Intl", { DateTimeFormat: Intl.DateTimeFormat, supportedValuesOf: () => ["Asia/Tokyo", "Zone/Known"] });
    const out = zoneOptions("Zone/Mine", "", "Zone/Mine", "Zone/Other", "Zone/Known");
    expect(out.slice(0, 2).join("|")).toBe("Zone/Mine|Zone/Other");
    expect(out.filter((z) => z === "Zone/Mine").length).toBe(1);
    expect(out.filter((z) => z === "Zone/Known").length).toBe(1);
    expect(out.includes("")).toBe(false);
  });

  it("lists each zone once", () => {
    vi.stubGlobal("Intl", { DateTimeFormat: Intl.DateTimeFormat, supportedValuesOf: () => ["UTC", "Asia/Tokyo", "Europe/Oslo"] });
    const out = zoneOptions();
    expect(out.length).toBe(new Set(out).size);
    expect(out.includes("Europe/Oslo")).toBe(true);
  });
});

describe("browserZone", () => {
  it("returns the resolved zone", () => {
    vi.stubGlobal("Intl", { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: "Europe/Oslo" }) }) });
    expect(browserZone()).toBe("Europe/Oslo");
  });

  it("returns null when Intl throws", () => {
    vi.stubGlobal("Intl", {
      DateTimeFormat: () => {
        throw new Error("no intl");
      },
    });
    expect(browserZone()).toBeNull();
  });

  it("returns null for an empty zone", () => {
    vi.stubGlobal("Intl", { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: "" }) }) });
    expect(browserZone()).toBeNull();
  });
});
