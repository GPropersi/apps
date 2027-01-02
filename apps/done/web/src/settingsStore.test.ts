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

  it("counts applied saves and exposes the zone getters", async () => {
    const okBody = JSON.stringify({ ...S, time_zone: "Europe/Rome", is_default: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(okBody, { status: 200, headers: { "Content-Type": "application/json" } }))),
    );
    const store = new SettingsStore({ emit: () => undefined, session: () => undefined, noteStarted: () => undefined });
    expect(store.zone).toBeNull();
    store.applyLoad({ ...S, is_default: true });
    expect(store.zone).toBe("America/Los_Angeles");
    expect(store.saveCount).toBe(0);
    store.applyLoad({ ...S, is_default: true });
    expect(store.saveCount).toBe(0);
    store.pick("time_zone", "Europe/Rome", true);
    expect(store.zoneSaving).toBe(true);
    expect(store.zoneFailed).toBe(false);
    await vi.waitFor(() => expect(store.saveCount).toBe(1));
    await vi.waitFor(() => expect(store.zoneSaving).toBe(false));
    expect(store.zone).toBe("Europe/Rome");
    expect(store.zoneFailed).toBe(false);
  });

  it("reports a failed zone save as zoneFailed once no save is busy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: "invalid" }), { status: 400, headers: { "Content-Type": "application/json" } }))),
    );
    const store = new SettingsStore({ emit: () => undefined, session: () => undefined, noteStarted: () => undefined });
    store.applyLoad({ ...S, is_default: true });
    store.pick("time_zone", "Europe/Rome", true);
    await vi.waitFor(() => expect(store.zoneFailed).toBe(true));
    expect(store.zoneSaving).toBe(false);
    expect(store.saveCount).toBe(0);
  });

  it("names the export wait, rounded up and at least a minute", () => {
    expect(rateLimitedText(420)).toBe("You can download 5 times every 10 minutes. Try again in 7 minutes.");
    expect(rateLimitedText(421)).toBe("You can download 5 times every 10 minutes. Try again in 8 minutes.");
    expect(rateLimitedText(0)).toBe("You can download 5 times every 10 minutes. Try again in 1 minute.");
    expect(rateLimitedText(null)).toBe("You can download 5 times every 10 minutes. Try again in a few minutes.");
  });
});
