import { describe, expect, it } from "vitest";
import { ROUTES, currentTab, hrefFor, parseHash, readRoute, routeKey } from "./route";
import type { RouteEntry, RouteTable } from "./route";

const HASHES = ["#/", "#/settings", "#/items/new", "#/items/7/edit", "#/items/999999999999999/edit"];

describe("parseHash and hrefFor", () => {
  it("parses every route", () => {
    expect(parseHash("#/")).toEqual({ name: "today" });
    expect(parseHash("")).toEqual({ name: "today" });
    expect(parseHash("#")).toEqual({ name: "today" });
    expect(parseHash("#/settings")).toEqual({ name: "settings" });
    expect(parseHash("#/items/new")).toEqual({ name: "item-new" });
    expect(parseHash("#/items/42/edit")).toEqual({ name: "item-edit", id: 42 });
  });

  it.each(HASHES)("round-trips %j", (hash) => {
    const r = parseHash(hash);
    expect(r !== null && hrefFor(r) === hash).toBe(true);
  });

  it.each(["#/items/0/edit", "#/items/01/edit", "#/items/1x/edit", "#/items/1234567890123456/edit", "#/nope", "#/items/new/", "#/items//edit", "#/items/-3/edit"])(
    "treats %j as unknown",
    (hash) => {
      expect(parseHash(hash) === null).toBe(true);
    },
  );
});

describe("readRoute", () => {
  it("replaces an unknown hash with #/ without growing history", () => {
    window.history.replaceState(null, "", "#/nope");
    const before = window.history.length;
    expect(readRoute().name).toBe("today");
    expect(window.location.hash).toBe("#/");
    expect(window.history.length).toBe(before);
  });

  it("replaces a zero and a leading-zero id the same way", () => {
    for (const hash of ["#/items/0/edit", "#/items/01/edit"]) {
      window.history.replaceState(null, "", hash);
      const before = window.history.length;
      expect(readRoute().name).toBe("today");
      expect(window.location.hash).toBe("#/");
      expect(window.history.length).toBe(before);
    }
  });

  it("keeps a known hash", () => {
    window.history.replaceState(null, "", "#/items/5/edit");
    expect(routeKey(readRoute())).toBe("item-edit:5");
    expect(window.location.hash).toBe("#/items/5/edit");
  });
});

describe("currentTab and routeKey", () => {
  it("marks item routes as Today", () => {
    expect(currentTab({ name: "today" })).toBe("today");
    expect(currentTab({ name: "item-new" })).toBe("today");
    expect(currentTab({ name: "item-edit", id: 3 })).toBe("today");
    expect(currentTab({ name: "settings" })).toBe("settings");
  });

  it("keys an edit route by its id", () => {
    expect(routeKey({ name: "item-edit", id: 3 })).toBe("item-edit:3");
    expect(routeKey({ name: "item-edit", id: 4 })).toBe("item-edit:4");
    expect(routeKey({ name: "settings" })).toBe("settings");
  });

  it("marks only the tab roots as roots", () => {
    expect(ROUTES.filter((e) => e.root).map((e) => e.name)).toEqual(["today", "settings"]);
  });
});

describe("an extended table", () => {
  type Extra = { name: "extra"; n: number };
  const extra: RouteEntry<Extra> = {
    name: "extra",
    parse: (hash) => (hash === "#/extra" ? { name: "extra", n: 1 } : null),
    href: () => "#/extra",
    tab: "settings",
    root: false,
    render: () => null,
  };
  const table: RouteTable = [...ROUTES, extra];

  it("parses, builds and maps a route outside Route with no other change", () => {
    const r = parseHash<Extra>("#/extra", table);
    expect(r?.n).toBe(1);
    expect(r !== null && hrefFor(r, table) === "#/extra").toBe(true);
    expect(currentTab({ name: "extra" }, table)).toBe("settings");
    expect(parseHash("#/extra") === null).toBe(true);
  });

  it("keeps an extra route on readRoute", () => {
    window.history.replaceState(null, "", "#/extra");
    expect(readRoute(table).name).toBe("extra");
    expect(window.location.hash).toBe("#/extra");
  });
});
