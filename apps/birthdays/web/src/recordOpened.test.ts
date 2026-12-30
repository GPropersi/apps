import { describe, expect, it } from "vitest";
import { recordOpened } from "./recordOpened";
import type { OpenedEnv } from "./recordOpened";
import { memoryCaches } from "./test-caches";

const KEY = "/__taptrail/opened";

function env(over: Partial<OpenedEnv> & { hash?: string; standalone?: boolean } = {}) {
  const mem = memoryCaches();
  const e: OpenedEnv = {
    caches: mem.store,
    location: { pathname: "/", hash: over.hash ?? "" },
    matchMedia: () => ({ matches: over.standalone ?? false }),
    now: () => new Date("2026-12-29T18:04:09.123Z"),
    ...over,
  };
  return { mem, e };
}

function recorded(mem: ReturnType<typeof memoryCaches>): Record<string, unknown> {
  return JSON.parse(mem.entries.get(KEY) ?? "null") as Record<string, unknown>;
}

describe("recordOpened", () => {
  it("records the link with a date in the address, standalone true", async () => {
    const { mem, e } = env({ hash: "#/b/12", standalone: true });
    await recordOpened(e);
    expect(recorded(mem).link).toBe("/#/b/12");
    expect(recorded(mem).standalone).toBe(true);
    expect(recorded(mem).at).toBe("2026-12-29T18:04:09.123Z");
  });

  it("records the link without a date, standalone false, and writes only its own key", async () => {
    const { mem, e } = env();
    await recordOpened(e);
    expect(recorded(mem).link).toBe("/");
    expect(recorded(mem).standalone).toBe(false);
    expect([...mem.entries.keys()].join("|")).toBe(KEY);
  });

  it("does not throw or reject for a missing caches or matchMedia", async () => {
    const a = env({ caches: undefined });
    await recordOpened(a.e);
    expect(a.mem.entries.size).toBe(0);
    const b = env({ matchMedia: undefined });
    await recordOpened(b.e);
    expect(recorded(b.mem).standalone).toBe(false);
  });

  it("does not throw or reject for a throwing put or open", async () => {
    const put = {
      open: async () => ({
        put: async () => {
          throw new Error("put");
        },
      }),
    } as unknown as CacheStorage;
    await recordOpened(env({ caches: put }).e);
    const open = {
      open: () => {
        throw new Error("open");
      },
    } as unknown as CacheStorage;
    await recordOpened(env({ caches: open }).e);
    const mm = env({
      matchMedia: () => {
        throw new Error("mm");
      },
    });
    await recordOpened(mm.e);
    expect(mm.mem.entries.size).toBe(0);
  });

  it("reads location synchronously, before its first await", async () => {
    const mem = memoryCaches();
    const loc = { pathname: "/", hash: "#/b/1" };
    const e: OpenedEnv = { caches: mem.store, location: loc, matchMedia: undefined, now: () => new Date(0) };
    const p = recordOpened(e);
    loc.hash = "#/b/2";
    await p;
    expect(recorded(mem).link).toBe("/#/b/1");
  });

  it("returns a promise at once even when the cache never answers", () => {
    const hang = { open: () => new Promise(() => undefined) } as unknown as CacheStorage;
    const p = recordOpened(env({ caches: hang }).e);
    expect(p instanceof Promise).toBe(true);
  });
});
