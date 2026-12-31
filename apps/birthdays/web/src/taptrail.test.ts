import { describe, expect, it } from "vitest";
import { CacheTrail, clearTrail, defaultTrail, EMPTY_TRAIL, isNewer, safeCaches, tappedRow } from "./taptrail";
import type { Trail } from "./taptrail";
import { memoryCaches } from "./test-caches";

const T1 = "2026-12-29T18:00:00.000Z";
const T2 = "2026-12-29T18:01:00.000Z";

function trail(over: Partial<Trail>): Trail {
  return { ...EMPTY_TRAIL, ...over };
}
const arrived = (at: string) => ({ at, kind: "classic", link: "/#/b/1" });
const tapped = (at: string) => ({ at, link: "/#/b/1" });
const opened = (at: string) => ({ at, link: "/", standalone: true });

describe("isNewer", () => {
  it("is true only for a strictly later time with both records", () => {
    expect(isNewer({ at: T2 }, { at: T1 })).toBe(true);
    expect(isNewer({ at: T1 }, { at: T2 })).toBe(false);
    expect(isNewer({ at: T1 }, { at: T1 })).toBe(false);
    expect(isNewer(null, { at: T1 })).toBe(false);
    expect(isNewer({ at: T1 }, null)).toBe(false);
    expect(isNewer({ at: "nope" }, { at: T1 })).toBe(false);
    expect(isNewer({ at: T2 }, { at: "nope" })).toBe(false);
  });
});

describe("tappedRow", () => {
  it("is handled when tapped is newer than arrived", () => {
    expect(tappedRow(trail({ arrived: arrived(T1), tapped: tapped(T2) })).kind).toBe("handled");
  });
  it("is handled, not not_seen, when both tapped and opened are newer than arrived", () => {
    expect(tappedRow(trail({ arrived: arrived(T1), tapped: tapped(T2), opened: opened(T2) })).kind).toBe("handled");
  });
  it("is none for a tap with no arrival", () => {
    expect(tappedRow(trail({ tapped: tapped(T2) })).kind).toBe("none");
  });
  it("is not_seen when opened is newer and no tap is newer", () => {
    expect(tappedRow(trail({ arrived: arrived(T1), opened: opened(T2) })).kind).toBe("not_seen");
    expect(tappedRow(trail({ arrived: arrived(T2), tapped: tapped(T1), opened: opened(T2) })).kind).toBe("none");
  });
  it("is none for nothing, ties, an old tap and an unparsable time", () => {
    expect(tappedRow(EMPTY_TRAIL).kind).toBe("none");
    expect(tappedRow(trail({ arrived: arrived(T1), opened: opened(T1) })).kind).toBe("none");
    expect(tappedRow(trail({ arrived: arrived(T1), tapped: tapped(T1) })).kind).toBe("none");
    expect(tappedRow(trail({ arrived: arrived(T2), tapped: tapped(T1) })).kind).toBe("none");
    expect(tappedRow(trail({ arrived: arrived("bad"), opened: opened(T2) })).kind).toBe("none");
    expect(tappedRow(trail({ opened: opened(T2) })).kind).toBe("none");
  });
});

describe("CacheTrail", () => {
  it("reads the three entries and clears them", async () => {
    const mem = memoryCaches();
    mem.entries.set("/__taptrail/arrived", JSON.stringify(arrived(T1)));
    mem.entries.set("/__taptrail/tapped", JSON.stringify(tapped(T2)));
    mem.entries.set("/__taptrail/opened", JSON.stringify(opened(T2)));
    const t = new CacheTrail(mem.store);
    const got = await t.read();
    expect(got.arrived?.link).toBe("/#/b/1");
    expect(got.tapped?.at).toBe(T2);
    expect(got.opened?.standalone).toBe(true);
    await t.clear();
    expect(mem.entries.size).toBe(0);
    expect(mem.deleted.length).toBe(3);
  });

  it("deletes the old dates-taptrail cache once and reads the push-taptrail cache", async () => {
    const mem = memoryCaches();
    const t = new CacheTrail(mem.store);
    await t.read();
    await t.read();
    expect(mem.droppedCaches).toEqual(["dates-taptrail"]);
    expect(mem.openedCaches.every((n) => n === "push-taptrail")).toBe(true);
    expect(mem.openedCaches.length).toBe(2);
  });

  it("ignores a failing legacy cache delete", async () => {
    const mem = memoryCaches();
    const failing = {
      open: mem.store.open.bind(mem.store),
      delete: () => Promise.reject(new Error("x")),
    } as unknown as CacheStorage;
    mem.entries.set("/__taptrail/opened", JSON.stringify(opened(T2)));
    expect((await new CacheTrail(failing).read()).opened?.at).toBe(T2);
  });

  it("reads an empty trail from a missing, throwing or garbled cache", async () => {
    expect((await new CacheTrail(undefined).read()).arrived).toBe(null);
    const boom = {
      open: () => {
        throw new Error("x");
      },
    } as unknown as CacheStorage;
    expect((await new CacheTrail(boom).read()).opened).toBe(null);
    const mem = memoryCaches();
    mem.entries.set("/__taptrail/arrived", "{not json");
    mem.entries.set("/__taptrail/tapped", JSON.stringify({ at: 5 }));
    const got = await new CacheTrail(mem.store).read();
    expect(got.arrived).toBe(null);
    expect(got.tapped).toBe(null);
  });

  it("clear swallows a throwing delete and clearTrail swallows a rejecting store", async () => {
    const store = {
      open: async () => ({
        delete: async () => {
          throw new Error("del");
        },
      }),
    } as unknown as CacheStorage;
    await expect(new CacheTrail(store).clear()).resolves.toBeUndefined();
    await expect(clearTrail({ clear: () => Promise.reject(new Error("no")) })).resolves.toBeUndefined();
    await expect(
      clearTrail({
        clear: () => {
          throw new Error("sync");
        },
      }),
    ).resolves.toBeUndefined();
  });
});

describe("safeCaches and defaultTrail", () => {
  it("return the storage when readable", () => {
    const mem = memoryCaches();
    Object.defineProperty(globalThis, "caches", { value: mem.store, configurable: true, writable: true });
    expect(safeCaches() === mem.store).toBe(true);
  });

  it("fail closed when reading caches throws: no storage, empty trail, no throw", async () => {
    Object.defineProperty(globalThis, "caches", {
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
      configurable: true,
    });
    expect(safeCaches() === undefined).toBe(true);
    const t = defaultTrail();
    expect((await t.read()).arrived).toBe(null);
    await expect(t.clear()).resolves.toBeUndefined();
  });
});
