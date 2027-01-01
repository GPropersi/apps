import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheLook, readCachedLook } from "./palette";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("readCachedLook", () => {
  it("reads back what cacheLook stored", () => {
    cacheLook("candle", "strong");
    expect(JSON.stringify(readCachedLook())).toBe('{"scheme":"candle","tile_look":"strong"}');
  });

  it("reads nothing when nothing was stored", () => {
    expect(readCachedLook()).toBeNull();
  });

  it.each([
    ["not JSON", "{oops"],
    ["a JSON null", "null"],
    ["a JSON string", '"candle"'],
    ["an unknown scheme", '{"scheme":"neon","tile_look":"tint"}'],
    ["an unknown tile look", '{"scheme":"candle","tile_look":"loud"}'],
    ["a missing field", '{"scheme":"candle"}'],
  ])("reads %s as null", (_n, raw) => {
    window.localStorage.setItem("done.look", raw);
    expect(readCachedLook()).toBeNull();
  });

  it("reads null when getItem throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readCachedLook()).toBeNull();
  });
});

describe("cacheLook", () => {
  it("does not throw when setItem throws", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    expect(() => cacheLook("confetti", "tint")).not.toThrow();
  });
});
