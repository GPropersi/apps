import { afterEach, describe, expect, it } from "vitest";
import { currentTab, hrefFor, parseHash, readRoute, routeKey } from "./route";

afterEach(() => {
  window.location.hash = "";
});

describe("parseHash", () => {
  it("parses the three routes", () => {
    expect(parseHash("#/trips")).toEqual({ name: "trips" });
    expect(parseHash("#/settings")).toEqual({ name: "settings" });
    expect(parseHash("#/trips/42")).toEqual({ name: "trip", id: 42 });
  });

  it.each(["", "#", "#/", "#/nope", "#/trips/", "#/trips/0", "#/trips/abc", "#/trips/1/x", "#/trips/-3", "#/trips/1234567890123456"])(
    "treats %j as unknown",
    (hash) => {
      expect(parseHash(hash) === null).toBe(true);
    },
  );
});

describe("hrefFor", () => {
  it("round-trips every route", () => {
    for (const hash of ["#/trips", "#/settings", "#/trips/7"]) {
      const r = parseHash(hash);
      expect(r !== null && hrefFor(r) === hash).toBe(true);
    }
  });
});

describe("readRoute", () => {
  it("replaces an unknown hash with #/trips without adding a history entry", () => {
    window.location.hash = "#/nope";
    const before = window.history.length;
    expect(readRoute().name).toBe("trips");
    expect(window.location.hash).toBe("#/trips");
    expect(window.history.length).toBe(before);
  });

  it("leaves a known hash alone", () => {
    window.location.hash = "#/settings";
    expect(readRoute().name).toBe("settings");
    expect(window.location.hash).toBe("#/settings");
  });
});

describe("currentTab and routeKey", () => {
  it("marks a trip as the Trips tab and keys it by id", () => {
    expect(currentTab({ name: "trip", id: 3 })).toBe("trips");
    expect(currentTab({ name: "settings" })).toBe("settings");
    expect(routeKey({ name: "trip", id: 3 })).toBe("trip:3");
    expect(routeKey({ name: "trips" })).toBe("trips");
  });
});
