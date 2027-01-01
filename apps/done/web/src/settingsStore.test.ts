import { afterEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "./api";
import { rateLimitedText, SettingsStore } from "./settingsStore";

const S: Settings = {
  time_zone: "America/Los_Angeles",
  day_ends_at: 3,
  week_start: "monday",
  tap_mode: "tap",
  celebration: "goals",
  haptics: true,
  tile_look: "tint",
  scheme: "confetti",
  is_default: false,
};

function make() {
  const fetchMock = vi.fn((_path: string, _init?: RequestInit) => new Promise<Response>(() => undefined));
  vi.stubGlobal("fetch", fetchMock);
  const store = new SettingsStore({ emit: () => undefined, session: () => undefined, noteStarted: () => undefined });
  store.applyLoad(S);
  return { store, fetchMock };
}

afterEach(() => vi.unstubAllGlobals());

describe("SettingsStore", () => {
  it("sends nothing for a pick equal to the latest picked value", () => {
    const { store, fetchMock } = make();
    store.pick("week_start", "monday", false);
    expect(fetchMock).not.toHaveBeenCalled();
    store.pick("week_start", "sunday", false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The latest pick is now sunday, so sunday again sends nothing while the first save is in flight.
    store.pick("week_start", "sunday", false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("leaves a key with a pending pick alone when a settings load answers", () => {
    const { store } = make();
    store.pick("week_start", "sunday", false);
    store.applyLoad({ ...S, week_start: "monday", tap_mode: "hold", is_default: true });
    const v = store.values();
    expect(v?.week_start).toBe("sunday");
    expect(v?.tap_mode).toBe("hold");
    expect(store.confirmed?.week_start).toBe("monday");
  });

  it("never sends an empty patch and sends only the picked key", () => {
    const { store, fetchMock } = make();
    store.pick("celebration", "off", false);
    expect(String(fetchMock.mock.calls[0]?.[1]?.body)).toBe('{"celebration":"off"}');
  });

  it("sends a pick equal to the confirmed value after an unknown outcome that could not be re-read", async () => {
    const fetchMock = vi.fn((_path: string, _init?: RequestInit) => Promise.reject(new Error("offline")));
    vi.stubGlobal("fetch", fetchMock);
    const store = new SettingsStore({ emit: () => undefined, session: () => undefined, noteStarted: () => undefined });
    store.applyLoad(S);
    store.pick("week_start", "sunday", false);
    await vi.waitFor(() => expect(store.values()?.week_start).toBe("monday"));
    const calls = fetchMock.mock.calls.length;
    store.pick("week_start", "monday", false);
    await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(calls));
    const last = fetchMock.mock.calls.filter((c) => c[1]?.method === "PATCH").pop();
    expect(String(last?.[1]?.body)).toBe('{"week_start":"monday"}');
  });

  it("names the export wait, rounded up and at least a minute", () => {
    expect(rateLimitedText(420)).toBe("You can download 5 times every 10 minutes. Try again in 7 minutes.");
    expect(rateLimitedText(421)).toBe("You can download 5 times every 10 minutes. Try again in 8 minutes.");
    expect(rateLimitedText(0)).toBe("You can download 5 times every 10 minutes. Try again in 1 minute.");
    expect(rateLimitedText(null)).toBe("You can download 5 times every 10 minutes. Try again in a few minutes.");
  });
});
