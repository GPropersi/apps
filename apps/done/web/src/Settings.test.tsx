import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bodyOf, count, deferred, focusName, goTo, html, json, mountDone } from "./doneTestKit";
import type { Handler, Routes } from "./doneTestKit";
import { readCachedLook } from "./palette";

const zone = vi.hoisted(() => ({ device: "Europe/Rome" as string | null }));
vi.mock("./zones", async (importOriginal) => {
  const real = await importOriginal<typeof import("./zones")>();
  return { ...real, browserZone: () => zone.device };
});

type Body = {
  time_zone: string;
  day_ends_at: number;
  week_start: string;
  tap_mode: string;
  celebration: string;
  haptics: boolean;
  tile_look: string;
  scheme: string;
  is_default: boolean;
};
const S: Body = {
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

// A PATCH that carries time_zone confirms the zone, like the server.
function applyPatch(held: Body, body: Record<string, unknown>): void {
  Object.assign(held, body);
  if ("time_zone" in body) {
    held.is_default = false;
  }
}

type Who = { email: string | null };
type ServerOpts = {
  who?: Who;
  initial?: Partial<Body>;
  // Custom answers receive the server's held settings, so they can apply a change to them like the real one does.
  patch?: (n: number, body: Record<string, unknown>, held: Body) => Response | Promise<Response>;
  get?: (n: number, held: Body) => Response | Promise<Response>;
  extra?: Routes;
};

// A fake server: it holds the settings, applies PATCHes to them, and answers 401 while `who.email` is null.
function server(o: ServerOpts = {}) {
  const who = o.who ?? { email: "alex@example.com" };
  const held: Body = { ...S, ...o.initial };
  let gets = 0;
  let patches = 0;
  const gate = (f: Handler): Handler => (init) => (who.email === null ? html(401) : f(init));
  const routes: Routes = {
    "GET /api/me": gate(() => json({ email: who.email })),
    "GET /api/settings": gate(() => {
      gets += 1;
      return o.get ? o.get(gets, held) : json(held);
    }),
    "PATCH /api/settings": gate((init) => {
      patches += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (o.patch) {
        return o.patch(patches, body, held);
      }
      applyPatch(held, body);
      return json(held);
    }),
    ...o.extra,
  };
  return { who, held, routes };
}

async function openSettings(o: ServerOpts = {}) {
  const s = server(o);
  const { user } = mountDone(s.routes, "#/settings");
  await screen.findByLabelText("Time zone");
  return { ...s, user };
}

// The text of the one screen alert ("none" when absent); the always-mounted announcer region is not a screen alert.
const alertText = (): string => document.querySelector("[role=alert]:not([data-announcer])")?.textContent ?? "none";
const statusOf = (el: HTMLElement): string => el.closest(".setting")?.querySelector("[role=status]")?.textContent ?? "none";
const statusClassOf = (el: HTMLElement): string => el.closest(".setting")?.querySelector("[role=status]")?.className ?? "none";
const radio = (name: string) => screen.getByRole("radio", { name });
const patchCount = () => count("PATCH /api/settings");
const patchBody = (n = 0) => JSON.stringify(bodyOf("PATCH /api/settings", n));
const prompt = () => screen.queryByRole("group", { name: /Your sign-in has expired/ });
const htmlAttr = (a: string) => document.documentElement.getAttribute(a) ?? "none";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  zone.device = "Europe/Rome";
});

type RadioCase = [string, () => HTMLElement, Record<string, string>];
const RADIO_CASES: RadioCase[] = [
  ["week start", () => radio("Sunday"), { week_start: "sunday" }],
  ["tap mode", () => radio("Press and hold"), { tap_mode: "hold" }],
  ["celebration", () => radio("Off"), { celebration: "off" }],
  ["colour scheme", () => radio("Frosting"), { scheme: "frosting" }],
  ["done tiles", () => radio("Bold fill"), { tile_look: "strong" }],
];

describe("controls and save on change", () => {
  it.each(RADIO_CASES)("sends only the %s key and says Saved. by it", async (_n, control, patch) => {
    const { user } = await openSettings();
    const el = control();
    await user.click(el);
    await waitFor(() => expect(statusOf(el)).toBe("Saved."));
    expect(patchCount()).toBe(1);
    expect(patchBody()).toBe(JSON.stringify(patch));
    expect((control() as HTMLInputElement).checked).toBe(true);
  });

  it("sends day_ends_at as a number and the haptics checkbox as a boolean", async () => {
    const { user } = await openSettings();
    await user.selectOptions(screen.getByLabelText("Day ends at"), "5");
    await waitFor(() => expect(patchCount()).toBe(1));
    expect(patchBody()).toBe('{"day_ends_at":5}');
    const haptics = screen.getByRole("checkbox", { name: "Haptics" });
    await user.click(haptics);
    await waitFor(() => expect(patchCount()).toBe(2));
    expect(patchBody(1)).toBe('{"haptics":false}');
    await waitFor(() => expect(statusOf(haptics)).toBe("Saved."));
  });

  it("offers the seven day-end labels", async () => {
    await openSettings();
    const labels = Array.from(screen.getByLabelText("Day ends at").querySelectorAll("option")).map((o) => o.textContent);
    expect(labels.join("|")).toBe("Midnight|1:00 AM|2:00 AM|3:00 AM|4:00 AM|5:00 AM|6:00 AM");
    expect(screen.getByText("Anything logged before this time counts for the day before.").textContent).toContain("before");
  });

  it("sends a time zone pick as time_zone", async () => {
    const { user } = await openSettings();
    await user.selectOptions(screen.getByLabelText("Time zone"), "Europe/Paris");
    await waitFor(() => expect(patchBody()).toBe('{"time_zone":"Europe/Paris"}'));
  });

  it("keeps a saved zone outside every list as the selected option", async () => {
    await openSettings({ initial: { time_zone: "Mars/Olympus_Mons" } });
    expect((screen.getByLabelText("Time zone") as HTMLSelectElement).value).toBe("Mars/Olympus_Mons");
  });

  it("holds a second pick of a key until the first settles, and B then A ends with A sent", async () => {
    const first = deferred();
    const { user } = await openSettings({
      patch: (n, body, held) => {
        if (n === 1) {
          return first.promise;
        }
        Object.assign(held, body);
        return json(held);
      },
    });
    await user.click(radio("Sunday"));
    await user.click(radio("Monday"));
    expect(patchCount()).toBe(1);
    expect((radio("Monday") as HTMLInputElement).checked).toBe(true);
    first.resolve(json({ ...S, week_start: "sunday" }));
    await waitFor(() => expect(patchCount()).toBe(2));
    expect(patchBody(1)).toBe('{"week_start":"monday"}');
    await waitFor(() => expect(statusOf(radio("Monday"))).toBe("Saved."));
    expect((radio("Monday") as HTMLInputElement).checked).toBe(true);
  });

  it("keeps both new values when two keys are answered in reverse order, and a stale is_default does not bring the offer back", async () => {
    const d = [deferred(), deferred()];
    const { user } = await openSettings({ initial: { is_default: true }, patch: (n) => d[n - 1]!.promise });
    expect(screen.getByRole("button", { name: "Use Europe/Rome" }).textContent).toBe("Use Europe/Rome");
    await user.selectOptions(screen.getByLabelText("Time zone"), "Europe/Paris");
    await user.click(radio("Sunday"));
    expect(patchCount()).toBe(2);
    d[0]!.resolve(json({ ...S, is_default: false, time_zone: "Europe/Paris", week_start: "monday" }));
    await waitFor(() => expect(statusOf(screen.getByLabelText("Time zone"))).toBe("Saved."));
    // The later answer still says is_default: true (it was computed before the zone save): it must not bring the offer back.
    d[1]!.resolve(json({ ...S, is_default: true, week_start: "sunday", time_zone: "America/Los_Angeles" }));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Saved."));
    expect((radio("Sunday") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("Time zone") as HTMLSelectElement).value).toBe("Europe/Paris");
    expect(screen.queryByRole("button", { name: "Use Europe/Rome" })).toBeNull();
  });

  it("puts each status by the control that was changed and not under the heading", async () => {
    const { user } = await openSettings();
    await user.click(radio("Sunday"));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Saved."));
    expect(statusOf(radio("Off"))).toBe("");
    const heading = screen.getByRole("heading", { level: 2, name: "Settings" });
    expect(heading.nextElementSibling?.getAttribute("role") ?? "none").not.toBe("status");
  });

  it("clears another key's Saved. when it announces its own", async () => {
    const { user } = await openSettings();
    await user.click(radio("Sunday"));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Saved."));
    await user.click(radio("Off"));
    await waitFor(() => expect(statusOf(radio("Off"))).toBe("Saved."));
    expect(statusOf(radio("Sunday"))).toBe("");
  });
});

describe("failed saves", () => {
  it("rolls back, announces, and the failure survives another key's Saved. until its key is picked again", async () => {
    const { user } = await openSettings({
      patch: (_n, body, held) => {
        if ("week_start" in body) {
          return json({ error: "invalid", field: "week_start" }, 400);
        }
        Object.assign(held, body);
        return json(held);
      },
    });
    await user.click(radio("Sunday"));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Couldn't save. Try again."));
    expect(statusClassOf(radio("Sunday"))).toBe("status err");
    expect((radio("Monday") as HTMLInputElement).checked).toBe(true);
    await user.click(radio("Off"));
    await waitFor(() => expect(statusOf(radio("Off"))).toBe("Saved."));
    expect(statusOf(radio("Sunday"))).toBe("Couldn't save. Try again.");
    await user.click(radio("Sunday"));
    await waitFor(() => expect(patchCount()).toBe(3));
  });

  it.each([
    ["an error", () => json({ error: "internal" }, 500)],
    ["a failed request", () => Promise.reject(new Error("offline")) as unknown as Response],
  ])("sends the waiting pick without rolling back when %s arrives", async (_n, answer) => {
    const first = deferred();
    const second = deferred();
    const { user } = await openSettings({
      patch: (n, body, held) => {
        if (n === 1) {
          return first.promise;
        }
        Object.assign(held, body);
        return second.promise;
      },
    });
    await user.click(radio("Sunday"));
    await user.click(radio("Monday"));
    first.resolve(answer());
    await waitFor(() => expect(patchCount()).toBe(2));
    expect(patchBody(1)).toBe('{"week_start":"monday"}');
    // No rollback and no failure text while the waiting pick is in flight.
    expect((radio("Monday") as HTMLInputElement).checked).toBe(true);
    expect(statusOf(radio("Monday"))).toBe("");
    second.resolve(json({ ...S, week_start: "monday" }));
    await waitFor(() => expect(statusOf(radio("Monday"))).toBe("Saved."));
  });

  it("clears the failure text as soon as its key is picked again", async () => {
    const second = deferred();
    const { user } = await openSettings({ patch: (n) => (n === 1 ? json({ error: "internal" }, 400) : second.promise) });
    await user.click(radio("Sunday"));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Couldn't save. Try again."));
    await user.click(radio("Sunday"));
    expect(statusOf(radio("Sunday"))).toBe("");
    second.resolve(json({ ...S, week_start: "sunday" }));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Saved."));
  });
});

describe("saves with an unknown outcome", () => {
  const reach = () => Promise.reject(new Error("offline")) as unknown as Response;

  it("re-reads after a network failure: the server holding the pick says Saved.", async () => {
    const { user } = await openSettings({
      patch: (_n, body, held) => {
        Object.assign(held, body);
        return reach();
      },
    });
    await user.click(radio("Sunday"));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Saved."));
    expect(count("GET /api/settings")).toBe(2);
    expect((radio("Sunday") as HTMLInputElement).checked).toBe(true);
  });

  it("re-reads after an ok body that fails validation: the server holding the old value rolls back with the failure", async () => {
    const { user } = await openSettings({ patch: () => json({ nonsense: true }) });
    await user.click(radio("Sunday"));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Couldn't save. Try again."));
    expect((radio("Monday") as HTMLInputElement).checked).toBe(true);
    expect(count("GET /api/settings")).toBe(2);
  });

  it("rolls back when the re-read fails too, and the next change of that key is sent", async () => {
    const { user } = await openSettings({
      get: (n, held) => (n === 1 ? json(held) : reach()),
      patch: (n, body, held) => {
        if (n === 1) {
          return reach();
        }
        Object.assign(held, body);
        return json(held);
      },
    });
    await user.click(radio("Sunday"));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Couldn't save. Try again."));
    expect((radio("Monday") as HTMLInputElement).checked).toBe(true);
    // Picking the value already shown repairs the key: a native radio fires nothing for it, so go away and back.
    await user.click(radio("Sunday"));
    await waitFor(() => expect(patchCount()).toBe(2));
    expect(patchBody(1)).toBe('{"week_start":"sunday"}');
  });

  it("keeps the pick and shows Not saved yet when the re-read is refused for sign-in, then resends once", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user } = await openSettings({
      who,
      patch: (n, body, held) => {
        if (n === 1) {
          who.email = null;
          return reach();
        }
        Object.assign(held, body);
        return json(held);
      },
    });
    await user.click(radio("Sunday"));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Not saved yet. Sign in to save it."));
    expect((radio("Sunday") as HTMLInputElement).checked).toBe(true);
    who.email = "alex@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(patchCount()).toBe(2));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Saved."));
    expect(patchCount()).toBe(2);
  });

  it("a select pick of a zone with a timed-out PATCH and a re-read still unconfirmed says it failed", async () => {
    const { user } = await openSettings({
      initial: { is_default: true },
      get: () => json({ ...S, is_default: true }),
      patch: () => Promise.reject(new Error("timeout")) as unknown as Response,
    });
    await user.selectOptions(screen.getByLabelText("Time zone"), "Europe/Paris");
    await waitFor(() => expect(statusOf(screen.getByLabelText("Time zone"))).toBe("Couldn't save. Try again."));
    expect(patchBody()).toBe('{"time_zone":"Europe/Paris"}');
  });

  it.each([
    ["same zone, still unconfirmed", true, "Couldn't save. Try again.", true],
    ["same zone, now confirmed", false, "Saved.", false],
  ])("Use <zone> with a timed-out PATCH and a re-read with %s", async (_n, stillDefault, text, offerStays) => {
    zone.device = "America/Los_Angeles";
    const { user } = await openSettings({
      initial: { is_default: true },
      get: (n) => json({ ...S, is_default: n === 1 ? true : stillDefault }),
      patch: () => Promise.reject(new Error("timeout")) as unknown as Response,
    });
    await user.click(screen.getByRole("button", { name: "Use America/Los_Angeles" }));
    await waitFor(() => expect(statusOf(screen.getByLabelText("Time zone"))).toBe(text));
    expect(patchBody()).toBe('{"time_zone":"America/Los_Angeles"}');
    expect(screen.queryByRole("button", { name: "Use America/Los_Angeles" }) !== null).toBe(offerStays);
  });
});

describe("time-zone offer", () => {
  it("shows only with is_default and a device zone", async () => {
    await openSettings({ initial: { is_default: true } });
    expect(screen.getByText("Your device is set to", { exact: false }).textContent).toContain("Europe/Rome");
    expect(screen.getByRole("button", { name: "Not now" }).textContent).toBe("Not now");
  });

  it("is absent when the zone is confirmed or the device has none", async () => {
    await openSettings();
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
  });

  it("is absent without a device zone", async () => {
    zone.device = null;
    await openSettings({ initial: { is_default: true } });
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
  });

  it("Use sends time_zone, moves focus to the select and then goes away", async () => {
    const { user } = await openSettings({ initial: { is_default: true } });
    await user.click(screen.getByRole("button", { name: "Use Europe/Rome" }));
    expect(focusName()).toBe("tz");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Not now" })).toBeNull());
    expect(patchBody()).toBe('{"time_zone":"Europe/Rome"}');
    expect((screen.getByLabelText("Time zone") as HTMLSelectElement).value).toBe("Europe/Rome");
    expect(statusOf(screen.getByLabelText("Time zone"))).toBe("Saved.");
  });

  it("Not now sends nothing, focuses the select, and the offer stays away after a remount", async () => {
    const { user } = await openSettings({ initial: { is_default: true } });
    await user.click(screen.getByRole("button", { name: "Not now" }));
    expect(focusName()).toBe("tz");
    expect(patchCount()).toBe(0);
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
    goTo("#/");
    await screen.findByRole("heading", { level: 2, name: "Today" });
    goTo("#/settings");
    await screen.findByLabelText("Time zone");
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
    expect(count("GET /api/settings")).toBe(1);
  });

  it("the offer returns on a fresh App mount after Not now", async () => {
    const { user, routes } = await openSettings({ initial: { is_default: true } });
    await user.click(screen.getByRole("button", { name: "Not now" }));
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
    cleanup();
    mountDone(routes, "#/settings");
    await screen.findByLabelText("Time zone");
    expect(screen.getByRole("button", { name: "Not now" }).textContent).toBe("Not now");
  });

  it("Use sends time_zone even when the device zone equals the saved zone", async () => {
    zone.device = "America/Los_Angeles";
    const { user } = await openSettings({ initial: { is_default: true } });
    await user.click(screen.getByRole("button", { name: "Use America/Los_Angeles" }));
    await waitFor(() => expect(patchCount()).toBe(1));
    expect(patchBody()).toBe('{"time_zone":"America/Los_Angeles"}');
  });

  it("a zone picked in the select confirms the zone and removes the offer", async () => {
    const { user } = await openSettings({ initial: { is_default: true } });
    await user.selectOptions(screen.getByLabelText("Time zone"), "Europe/Paris");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Not now" })).toBeNull());
  });
});

describe("look", () => {
  it("applies the cached look before the settings load", async () => {
    window.localStorage.setItem("done.look", JSON.stringify({ scheme: "candle", tile_look: "strong" }));
    const never = deferred();
    mountDone({ "GET /api/settings": () => never.promise }, "#/settings");
    await screen.findByRole("region", { name: "Loading" });
    expect(htmlAttr("data-palette")).toBe("candle");
    expect(htmlAttr("data-look")).toBe("strong");
    expect(htmlAttr("data-theme")).toBe("none");
  });

  it("sets and clears the html attributes and the cache from the confirmed values", async () => {
    const { user } = await openSettings({ initial: { scheme: "frosting", tile_look: "strong" } });
    expect(htmlAttr("data-palette")).toBe("frosting");
    expect(htmlAttr("data-look")).toBe("strong");
    expect(JSON.stringify(readCachedLook())).toBe('{"scheme":"frosting","tile_look":"strong"}');
    await user.click(radio("Confetti"));
    await user.click(radio("Soft tint"));
    await waitFor(() => expect(statusOf(radio("Soft tint"))).toBe("Saved."));
    expect(htmlAttr("data-palette")).toBe("none");
    expect(htmlAttr("data-look")).toBe("none");
    expect(JSON.stringify(readCachedLook())).toBe('{"scheme":"confetti","tile_look":"tint"}');
  });

  it("changes on pick and reverts on failure while the cache keeps the confirmed value", async () => {
    const held = deferred();
    const { user } = await openSettings({ patch: () => held.promise });
    await user.click(radio("Frosting"));
    expect(htmlAttr("data-palette")).toBe("frosting");
    expect(JSON.stringify(readCachedLook())).toBe('{"scheme":"confetti","tile_look":"tint"}');
    held.resolve(json({ error: "internal" }, 400));
    await waitFor(() => expect(statusOf(radio("Frosting"))).toBe("Couldn't save. Try again."));
    expect(htmlAttr("data-palette")).toBe("none");
    expect(JSON.stringify(readCachedLook())).toBe('{"scheme":"confetti","tile_look":"tint"}');
  });
});

describe("load states", () => {
  it("shows the skeleton while loading", async () => {
    const never = deferred();
    mountDone({ "GET /api/settings": () => never.promise }, "#/settings");
    await screen.findByRole("region", { name: "Loading" });
    expect(screen.queryByLabelText("Time zone")).toBeNull();
  });

  it("a failed load is an alert with no controls, and Try again focuses the heading, refetches and renders the controls", async () => {
    const s = server({ get: (n) => (n === 1 ? html(503) : json(S)) });
    const { user } = mountDone(s.routes, "#/settings");
    await waitFor(() => expect(alertText()).toBe("Couldn't load your settings."));
    expect(screen.queryByLabelText("Time zone")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(focusName()).toBe("Settings");
    await screen.findByLabelText("Time zone");
    expect(count("GET /api/settings")).toBe(2);
    expect(alertText()).toBe("none");
  });

  it("removes the alert when a retry starts and shows it again when that fails too", async () => {
    const retry = deferred();
    const s = server({ get: (n) => (n === 1 ? html(503) : retry.promise) });
    const { user } = mountDone(s.routes, "#/settings");
    await waitFor(() => expect(alertText()).toBe("Couldn't load your settings."));
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(alertText()).toBe("none");
    await screen.findByRole("region", { name: "Loading" });
    retry.resolve(html(503));
    await waitFor(() => expect(alertText()).toBe("Couldn't load your settings."));
  });

  it("keeps the skeleton under the prompt when the load is refused, and loads after sign-in", async () => {
    const who = { email: null as string | null };
    const s = server({ who });
    const { user } = mountDone(s.routes, "#/settings");
    await waitFor(() => expect(prompt()).not.toBeNull());
    expect(screen.queryByRole("region", { name: "Loading" }) === null).toBe(false);
    who.email = "alex@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await screen.findByLabelText("Time zone");
  });
});

describe("sign-in during a save", () => {
  it("keeps the value, shows the prompt and resends once after I've signed in", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user, held } = await openSettings({ who });
    who.email = null;
    await user.click(radio("Sunday"));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Not saved yet. Sign in to save it."));
    expect(prompt()).not.toBeNull();
    expect((radio("Sunday") as HTMLInputElement).checked).toBe(true);
    expect(patchCount()).toBe(1);
    who.email = "alex@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(patchCount()).toBe(2));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Saved."));
    expect(held.week_start).toBe("sunday");
    expect(prompt()).toBeNull();
  });

  it("does not resend for a different account", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user } = await openSettings({ who });
    who.email = null;
    await user.click(radio("Sunday"));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Not saved yet. Sign in to save it."));
    who.email = "bo@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await screen.findByText("You're now signed in as bo@example.com. Nothing was sent.");
    await screen.findByLabelText("Time zone");
    expect(patchCount()).toBe(1);
    expect((radio("Monday") as HTMLInputElement).checked).toBe(true);
    expect(statusOf(radio("Sunday"))).toBe("");
  });

  it("a revert made while a pick is unsent replaces it", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user, held } = await openSettings({ who });
    who.email = null;
    await user.click(radio("Sunday"));
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Not saved yet. Sign in to save it."));
    await user.click(radio("Monday"));
    await waitFor(() => expect(patchCount()).toBe(2));
    await waitFor(() => expect(statusOf(radio("Monday"))).toBe("Not saved yet. Sign in to save it."));
    who.email = "alex@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(patchCount()).toBe(3));
    expect(patchBody(2)).toBe('{"week_start":"monday"}');
    await waitFor(() => expect(statusOf(radio("Monday"))).toBe("Saved."));
    expect(held.week_start).toBe("monday");
  });

  it("moves focus back to the prompt when a further pick is refused while it is already up", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user } = await openSettings({ who });
    who.email = null;
    await user.click(radio("Sunday"));
    await waitFor(() => expect(prompt()).not.toBeNull());
    await waitFor(() => expect(document.activeElement === prompt()).toBe(true));
    act(() => radio("Off").focus());
    expect(document.activeElement === prompt()).toBe(false);
    await user.click(radio("Off"));
    await waitFor(() => expect(document.activeElement === prompt()).toBe(true));
  });

  const NOTICE = "You're now signed in as bo@example.com. Nothing was sent.";
  async function switchAccount(initial: Partial<Body> = {}) {
    const who = { email: "alex@example.com" as string | null };
    const { user } = await openSettings({ who, initial: { ...initial, is_default: initial.is_default ?? false } });
    who.email = null;
    await user.click(radio("Sunday"));
    await waitFor(() => expect(prompt()).not.toBeNull());
    who.email = "bo@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await screen.findByText(NOTICE);
    await screen.findByLabelText("Time zone");
    return user;
  }

  it("empties the account notice on a settings pick", async () => {
    const user = await switchAccount();
    await user.click(radio("Off"));
    await waitFor(() => expect(screen.queryByText(NOTICE)).toBeNull());
  });
});

describe("account notice and Use <zone>", () => {
  it("is emptied by Use <zone>", async () => {
    const who = { email: "alex@example.com" as string | null };
    const opts: ServerOpts = { who, initial: { is_default: true } };
    const { user } = await openSettings(opts);
    who.email = null;
    await user.click(radio("Sunday"));
    await waitFor(() => expect(prompt()).not.toBeNull());
    who.email = "bo@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await screen.findByText("You're now signed in as bo@example.com. Nothing was sent.");
    await user.click(await screen.findByRole("button", { name: "Use Europe/Rome" }));
    await waitFor(() => expect(screen.queryByText("You're now signed in as bo@example.com. Nothing was sent.")).toBeNull());
  });
});

describe("outcomes across leaving Settings", () => {
  it("shows a save outcome that settles while Settings is closed when it is next opened, then clears it on leaving", async () => {
    const held = deferred();
    const { user } = await openSettings({ patch: () => held.promise });
    await user.click(radio("Sunday"));
    goTo("#/");
    await screen.findByRole("heading", { level: 2, name: "Today" });
    held.resolve(json({ ...S, week_start: "sunday" }));
    await act(async () => {
      await Promise.resolve();
    });
    goTo("#/settings");
    await screen.findByLabelText("Time zone");
    await waitFor(() => expect(statusOf(radio("Sunday"))).toBe("Saved."));
    goTo("#/");
    await screen.findByRole("heading", { level: 2, name: "Today" });
    goTo("#/settings");
    await screen.findByLabelText("Time zone");
    expect(statusOf(radio("Sunday"))).toBe("");
    expect((radio("Sunday") as HTMLInputElement).checked).toBe(true);
  });
});

describe("export", () => {
  const CSV = (extra: Record<string, string> = {}) =>
    new Response("a,b\n", { status: 200, headers: { "Content-Type": "text/csv", "Content-Disposition": 'attachment; filename="done-export-2026-12-31.csv"', ...extra } });
  let revoked = 0;
  const stubBlob = () => {
    revoked = 0;
    URL.createObjectURL = vi.fn(() => "blob:done-test");
    URL.revokeObjectURL = vi.fn(() => {
      revoked += 1;
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
  };
  const download = () => screen.getByRole("button", { name: "Download CSV" });
  const exportStatus = () => statusOf(download());

  it("saves a 200 CSV under the header filename, revokes the URL and says so", async () => {
    stubBlob();
    const { user } = await openSettings({ extra: { "GET /api/export.csv": () => CSV() } });
    await user.click(download());
    await waitFor(() => expect(exportStatus()).toBe("Downloaded done-export-2026-12-31.csv."));
    // The revoke is deferred about 1 s so a slow browser can start the download first.
    await waitFor(() => expect(revoked).toBe(1), { timeout: 4000 });
  });

  it("a new press empties an earlier Downloaded line and a double press makes one request", async () => {
    stubBlob();
    const second = deferred();
    let n = 0;
    const { user } = await openSettings({ extra: { "GET /api/export.csv": () => ((n += 1) === 1 ? CSV() : second.promise) } });
    await user.click(download());
    await waitFor(() => expect(exportStatus()).toContain("Downloaded"));
    await user.click(download());
    expect(exportStatus()).toBe("");
    await user.click(download());
    expect(count("GET /api/export.csv")).toBe(2);
    expect(download().getAttribute("aria-disabled")).toBe("true");
    second.resolve(json({ error: "rate_limited" }, 429));
    await waitFor(() => expect(exportStatus()).toContain("Try again in a few minutes."));
  });

  it("names the wait from Retry-After and the fallback without it", async () => {
    let n = 0;
    const { user } = await openSettings({
      extra: {
        "GET /api/export.csv": () =>
          (n += 1) === 1
            ? new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "420" } })
            : json({ error: "rate_limited" }, 429),
      },
    });
    await user.click(download());
    await waitFor(() => expect(exportStatus()).toBe("You can download 5 times every 10 minutes. Try again in 7 minutes."));
    expect(statusClassOf(download())).toBe("status err");
    await user.click(download());
    await waitFor(() => expect(exportStatus()).toBe("You can download 5 times every 10 minutes. Try again in a few minutes."));
  });

  it("says it failed for a server error", async () => {
    const { user } = await openSettings({ extra: { "GET /api/export.csv": () => json({ error: "internal" }, 500) } });
    await user.click(download());
    await waitFor(() => expect(exportStatus()).toBe("Couldn't download. Try again."));
  });

  it("a refused download opens the prompt, then says nothing was downloaded after sign-in, with no second GET", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user } = await openSettings({ who, extra: { "GET /api/export.csv": () => html(403) } });
    who.email = null;
    await user.click(download());
    await waitFor(() => expect(prompt()).not.toBeNull());
    who.email = "alex@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(exportStatus()).toBe("Not downloaded. Press Download CSV again."));
    expect(statusClassOf(download())).toBe("status err");
    expect(count("GET /api/export.csv")).toBe(1);
  });

  it("shows the not-downloaded line when Settings was closed at sign-in, and not for a different account", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user } = await openSettings({ who, extra: { "GET /api/export.csv": () => html(403) } });
    who.email = null;
    await user.click(download());
    await waitFor(() => expect(prompt()).not.toBeNull());
    goTo("#/");
    await screen.findByRole("heading", { level: 2, name: "Today" });
    who.email = "alex@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(prompt()).toBeNull());
    goTo("#/settings");
    await screen.findByLabelText("Time zone");
    await waitFor(() => expect(exportStatus()).toBe("Not downloaded. Press Download CSV again."));
  });

  it("drops the not-downloaded mark for a different account", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user } = await openSettings({ who, extra: { "GET /api/export.csv": () => html(403) } });
    who.email = null;
    await user.click(download());
    await waitFor(() => expect(prompt()).not.toBeNull());
    who.email = "bo@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await screen.findByText("You're now signed in as bo@example.com. Nothing was sent.");
    await screen.findByLabelText("Time zone");
    expect(exportStatus()).toBe("");
  });

  it("empties the account notice when Download is pressed", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user } = await openSettings({ who, extra: { "GET /api/export.csv": () => json({ error: "internal" }, 500) } });
    who.email = null;
    await user.click(radio("Sunday"));
    await waitFor(() => expect(prompt()).not.toBeNull());
    who.email = "bo@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await screen.findByText("You're now signed in as bo@example.com. Nothing was sent.");
    await screen.findByLabelText("Time zone");
    await user.click(download());
    await waitFor(() => expect(screen.queryByText("You're now signed in as bo@example.com. Nothing was sent.")).toBeNull());
  });
});
