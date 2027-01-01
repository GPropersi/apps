import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const JSON_CT = { "Content-Type": "application/json" };
const HTML_CT = { "Content-Type": "text/html" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
function html(status: number): Response {
  return new Response("<html>edge</html>", { status, headers: HTML_CT });
}
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const PHONE = { ntfy: false, destinations: 0, stale_destinations: 0 };
const meBody = (scheme: string = "confetti", name: string = "") => ({
  email: "alex@example.com",
  notifs: true,
  phone: PHONE,
  settings: { color_scheme: scheme, display_name: name, send_hour: 7, time_zone: "America/Los_Angeles" },
});
const ME: Handler = () => json(meBody());
const TRIPS_H = "Your trips";
const PHONE_HEADING = "Phone notifications";
const STORE_KEY = "trips:palette";

let calls: string[] = [];
let bodies: Record<string, string[]> = {};

function mount(routes: Routes = {}, hash = "") {
  calls = [];
  bodies = {};
  window.location.hash = hash;
  const table: Routes = { "GET /api/me": ME, "GET /api/notify/destinations": () => json({ destinations: [] }), "GET /api/trips": () => json({ trips: [] }), ...routes };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      (bodies[key] ??= []).push(String(init?.body ?? ""));
      const h = table[key];
      return Promise.resolve(h ? h(init) : html(404));
    }),
  );
  return { user: userEvent.setup(), ...render(<App />) };
}

// A PATCH route whose every response is held until the test resolves it, in call order.
function heldPatches() {
  const held: ReturnType<typeof deferred>[] = [];
  const handler: Handler = () => {
    const d = deferred();
    held.push(d);
    return d.promise;
  };
  return { held, handler };
}

const who = () => document.querySelector(".who") as HTMLElement;
const palette = () => document.documentElement.getAttribute("data-palette");
const cached = () => window.localStorage.getItem(STORE_KEY);
const tripsHeading = () => screen.queryByRole("heading", { level: 2, name: TRIPS_H });
const radio = (name: string) => screen.getByRole("radio", { name }) as HTMLInputElement;
const settingsStatus = () => screen.getByTestId("settings-status").textContent;
const patchCount = () => calls.filter((c) => c === "PATCH /api/settings").length;
const tab = (name: string) => screen.getByRole("link", { name });

async function loaded() {
  await screen.findByText("Signed in as", { exact: false });
}

async function goTo(hash: string) {
  act(() => {
    window.location.hash = hash;
  });
  await waitFor(() => expect(window.location.hash).toBe(hash));
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(window, "visualViewport");
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-palette");
  window.location.hash = "";
});

describe("shell states", () => {
  it("shows the list route, keeps .who as a status region while loading and mounts no screen yet", async () => {
    const me = deferred();
    mount({ "GET /api/me": () => me.promise });
    expect(screen.getByText("Checking sign-in…")).toBeInTheDocument();
    expect(tripsHeading() === null).toBe(true);
    expect(who().getAttribute("role")).toBe("status");
    expect(who().textContent).toBe("Checking sign-in…");
    me.resolve(json(meBody()));
    await loaded();
    expect(tripsHeading() !== null).toBe(true);
    expect(window.location.hash).toBe("#/trips");
  });

  it("shows the app name as the single h1 and an always-rendered app-notice status", async () => {
    mount();
    await loaded();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Trips");
    expect(screen.getByTestId("app-notice").getAttribute("role")).toBe("status");
    expect(screen.getByTestId("app-notice").className).toBe("sr-only");
  });

  it("signed in: header email and Sign out", async () => {
    vi.stubEnv("DEV", false);
    mount();
    await loaded();
    expect(who().textContent?.includes("alex@example.com")).toBe(true);
    expect(screen.getByRole("link", { name: "Sign out" }).getAttribute("href")).toBe("/cdn-cgi/access/logout");
    expect(screen.getByText("Signs you out of all family apps")).toBeInTheDocument();
    expect(screen.queryByText("(dev)", { exact: false })).not.toBeInTheDocument();
  });

  it("hides Sign out and appends (dev) when DEV is true", async () => {
    vi.stubEnv("DEV", true);
    mount();
    await loaded();
    expect(screen.queryByRole("link", { name: "Sign out" })).not.toBeInTheDocument();
    expect(screen.getByText("(dev)", { exact: false })).toBeInTheDocument();
  });

  it("a 503 on /api/me still mounts the routed screen, shows a status line on Settings and never retries", async () => {
    mount({ "GET /api/me": () => html(503) });
    await screen.findByText("Sign-in status unavailable");
    expect(who().textContent).toBe("Sign-in status unavailable");
    expect(tripsHeading() !== null).toBe(true);
    await goTo("#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    expect(screen.getByText("Settings are unavailable.")).toBeInTheDocument();
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(screen.queryByRole("heading", { name: PHONE_HEADING }) === null).toBe(true);
    expect(calls.filter((c) => c === "GET /api/me")).toHaveLength(1);
  });

  it("makes no request to /api/items or /api/tasks", async () => {
    mount();
    await loaded();
    expect(calls.filter((c) => c.includes("/api/items") || c.includes("/api/tasks"))).toHaveLength(0);
  });
});

describe("routing and navigation", () => {
  it("#/settings shows the picker", async () => {
    mount({}, "#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(screen.getByText("Light or dark follows your device.")).toBeInTheDocument();
  });

  it("an unknown hash becomes #/trips and #/trips/<id> renders the trip screen, not the list", async () => {
    mount({}, "#/nope");
    await loaded();
    expect(window.location.hash).toBe("#/trips");
    await goTo("#/trips/12");
    expect(tripsHeading() === null).toBe(true);
    expect(screen.getByRole("heading", { level: 2, name: "Trip" }) !== null).toBe(true);
    expect(document.querySelector('main[data-route="trip"]') !== null).toBe(true);
    expect(tab("Trips").getAttribute("aria-current")).toBe("page");
  });

  it("aria-current follows the route", async () => {
    mount();
    await loaded();
    expect(tab("Trips").getAttribute("aria-current")).toBe("page");
    expect(tab("Settings").getAttribute("aria-current")).toBe(null);
    await goTo("#/settings");
    await waitFor(() => expect(tab("Settings").getAttribute("aria-current")).toBe("page"));
    expect(tab("Trips").getAttribute("aria-current")).toBe(null);
    expect(screen.getByRole("navigation", { name: "Main" })).toBeInTheDocument();
  });

  it("a route change focuses the screen's h2 and the first render does not", async () => {
    mount();
    await loaded();
    expect(document.activeElement === screen.getByRole("heading", { level: 2, name: TRIPS_H })).toBe(false);
    await goTo("#/settings");
    const h2 = await screen.findByRole("heading", { level: 2, name: "Settings" });
    await waitFor(() => expect(document.activeElement === h2).toBe(true));
  });

  it("history navigation (pushState plus popstate) changes the routed screen", async () => {
    mount();
    await loaded();
    expect(tripsHeading() !== null).toBe(true);
    act(() => {
      window.history.pushState(null, "", "#/settings");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    expect(tripsHeading() === null).toBe(true);
  });

  it("no router dependency is used for navigation: links are plain hash anchors", async () => {
    mount();
    await loaded();
    expect(tab("Settings").getAttribute("href")).toBe("#/settings");
    expect(tab("Trips").getAttribute("href")).toBe("#/trips");
  });
});

describe("data-kbd", () => {
  it("hides the tab bar only while the keyboard is open", async () => {
    const vv = Object.assign(new EventTarget(), { height: window.innerHeight, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
    mount();
    await loaded();
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(nav.getAttribute("data-kbd")).toBe(null);
    // A pinch-zoom shrinks the viewport too but is not a keyboard.
    vv.scale = 2;
    vv.height = window.innerHeight - 300;
    act(() => {
      vv.dispatchEvent(new Event("resize"));
    });
    expect(nav.getAttribute("data-kbd")).toBe(null);
    vv.scale = 1;
    vv.height = window.innerHeight - 300;
    act(() => {
      vv.dispatchEvent(new Event("resize"));
    });
    expect(nav.getAttribute("data-kbd")).toBe("open");
    vv.height = window.innerHeight;
    act(() => {
      vv.dispatchEvent(new Event("resize"));
    });
    expect(nav.getAttribute("data-kbd")).toBe(null);
  });

  it("without visualViewport the attribute is never set and nothing throws", async () => {
    mount();
    await loaded();
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(screen.getByRole("navigation", { name: "Main" }).getAttribute("data-kbd")).toBe(null);
  });
});

describe("colour scheme", () => {
  it("the server scheme sets data-palette, confetti removes it", async () => {
    mount({ "GET /api/me": () => json(meBody("frosting")) });
    await loaded();
    expect(palette()).toBe("frosting");
    expect(cached()).toBe("frosting");
  });

  it("confetti from the server removes a cached palette", async () => {
    window.localStorage.setItem(STORE_KEY, "candle");
    mount();
    await loaded();
    expect(palette()).toBe(null);
    expect(cached()).toBe("confetti");
  });

  it("applies the cached scheme before /api/me answers", async () => {
    window.localStorage.setItem(STORE_KEY, "candle");
    const me = deferred();
    mount({ "GET /api/me": () => me.promise });
    expect(palette()).toBe("candle");
    me.resolve(json(meBody("candle")));
    await loaded();
  });

  it("an unknown stored scheme and an unknown server scheme never reach data-palette", async () => {
    window.localStorage.setItem(STORE_KEY, "neon");
    const me = deferred();
    mount({ "GET /api/me": () => me.promise });
    expect(palette()).toBe(null);
    me.resolve(json(meBody("neon")));
    await loaded();
    expect(palette()).toBe(null);
    expect(cached()).toBe("confetti");
  });

  it("a throwing localStorage still loads and applies the server scheme", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    try {
      mount({ "GET /api/me": () => json(meBody("frosting")) });
      await loaded();
      expect(palette()).toBe("frosting");
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("choosing Candlelight sends the PATCH and shows Saved.", async () => {
    const { user } = mount({ "PATCH /api/settings": () => json({ color_scheme: "candle", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" }) }, "#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    await user.click(radio("Candlelight"));
    await waitFor(() => expect(settingsStatus()).toBe("Saved."));
    expect(bodies["PATCH /api/settings"]).toEqual(['{"color_scheme":"candle"}']);
    expect(palette()).toBe("candle");
    expect(cached()).toBe("candle");
    expect(radio("Candlelight").checked).toBe(true);
  });

  it("a failed save rolls back and shows the failure message", async () => {
    const { user } = mount({ "PATCH /api/settings": () => json({ error: "internal" }, 500) }, "#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    await user.click(radio("Candlelight"));
    await waitFor(() => expect(settingsStatus()).toBe("Something went wrong on our side. Try again in a minute."));
    expect(palette()).toBe(null);
    expect(radio("Confetti").checked).toBe(true);
    expect(cached()).toBe("confetti");
  });

  it("overlapping picks answered out of order leave the later pick, its status and its cache", async () => {
    const { held, handler } = heldPatches();
    const { user } = mount({ "PATCH /api/settings": handler }, "#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    await user.click(radio("Frosting"));
    await user.click(radio("Candlelight"));
    expect(held).toHaveLength(2);
    await act(async () => {
      held[1]!.resolve(json({ color_scheme: "candle", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" }));
    });
    await waitFor(() => expect(settingsStatus()).toBe("Saved."));
    await act(async () => {
      held[0]!.resolve(json({ color_scheme: "frosting", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" }));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(palette()).toBe("candle");
    expect(cached()).toBe("candle");
    expect(radio("Candlelight").checked).toBe(true);
    expect(settingsStatus()).toBe("Saved.");
  });

  it("a failed older request does not roll back", async () => {
    const { held, handler } = heldPatches();
    const { user } = mount({ "PATCH /api/settings": handler }, "#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    await user.click(radio("Frosting"));
    await user.click(radio("Candlelight"));
    await act(async () => {
      held[1]!.resolve(json({ color_scheme: "candle", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" }));
    });
    await waitFor(() => expect(settingsStatus()).toBe("Saved."));
    await act(async () => {
      held[0]!.resolve(json({ error: "internal" }, 500));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(palette()).toBe("candle");
    expect(cached()).toBe("candle");
    expect(settingsStatus()).toBe("Saved.");
  });

  it("with B failing first, B stays visible until A settles, then the confirmed scheme shows", async () => {
    const { held, handler } = heldPatches();
    const { user } = mount({ "PATCH /api/settings": handler }, "#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    await user.click(radio("Frosting"));
    await user.click(radio("Candlelight"));
    await act(async () => {
      held[1]!.resolve(json({ error: "internal" }, 500));
    });
    await waitFor(() => expect(settingsStatus()).toBe("Something went wrong on our side. Try again in a minute."));
    expect(palette()).toBe("candle");
    await act(async () => {
      held[0]!.resolve(json({ color_scheme: "frosting", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" }));
    });
    await waitFor(() => expect(palette()).toBe("frosting"));
    expect(cached()).toBe("frosting");
    expect(radio("Frosting").checked).toBe(true);
  });

  it("with B failing first and A failing too, the boot scheme shows once A settles", async () => {
    const { held, handler } = heldPatches();
    const { user } = mount({ "PATCH /api/settings": handler }, "#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    await user.click(radio("Frosting"));
    await user.click(radio("Candlelight"));
    await act(async () => {
      held[1]!.resolve(json({ error: "internal" }, 500));
    });
    await waitFor(() => expect(settingsStatus()).not.toBe(""));
    expect(palette()).toBe("candle");
    await act(async () => {
      held[0]!.resolve(json({ error: "internal" }, 500));
    });
    await waitFor(() => expect(palette()).toBe(null));
    expect(cached()).toBe("confetti");
  });

  it("an older successful pick advances the confirmed scheme so a failed latest rolls back to it", async () => {
    const { held, handler } = heldPatches();
    const { user } = mount({ "PATCH /api/settings": handler }, "#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    await user.click(radio("Frosting"));
    await user.click(radio("Candlelight"));
    await act(async () => {
      held[0]!.resolve(json({ color_scheme: "frosting", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" }));
    });
    expect(palette()).toBe("candle");
    await act(async () => {
      held[1]!.resolve(json({ error: "internal" }, 500));
    });
    await waitFor(() => expect(palette()).toBe("frosting"));
    expect(cached()).toBe("frosting");
  });

  it("pick, leave Settings and return: the picker keeps the pick and a later failure rolls back to it", async () => {
    let n = 0;
    const { user } = mount(
      { "PATCH /api/settings": () => (++n === 1 ? json({ color_scheme: "candle", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" }) : json({ error: "internal" }, 500)) },
      "#/settings",
    );
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    await user.click(radio("Candlelight"));
    await waitFor(() => expect(settingsStatus()).toBe("Saved."));
    await goTo("#/trips");
    await screen.findByRole("heading", { level: 2, name: TRIPS_H });
    await goTo("#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    expect(radio("Candlelight").checked).toBe(true);
    await user.click(radio("Frosting"));
    await waitFor(() => expect(settingsStatus()).not.toBe(""));
    await waitFor(() => expect(radio("Candlelight").checked).toBe(true));
    expect(palette()).toBe("candle");
    expect(cached()).toBe("candle");
  });

  it("a failing latest save in flight across a route change still rolls back", async () => {
    const { held, handler } = heldPatches();
    const { user } = mount({ "PATCH /api/settings": handler }, "#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    await user.click(radio("Candlelight"));
    expect(palette()).toBe("candle");
    await goTo("#/trips");
    await screen.findByRole("heading", { level: 2, name: TRIPS_H });
    await act(async () => {
      held[0]!.resolve(json({ error: "internal" }, 500));
    });
    await waitFor(() => expect(palette()).toBe(null));
    expect(cached()).toBe("confetti");
  });
});

describe("expired and unconfirmed sign-in", () => {
  it("non-JSON 401: expired banner, Reload focused, screen still mounted, .who still a status region", async () => {
    // The list read also fails: any ok call after the banner clears an expired one (and only an expired one).
    mount({ "GET /api/me": () => html(401), "GET /api/trips": () => html(401) });
    const reload = await screen.findByRole("button", { name: "Reload" });
    expect(screen.getByText("Your sign-in has expired.")).toBeInTheDocument();
    expect(screen.queryByText("We couldn't confirm your sign-in.")).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement === reload).toBe(true));
    expect(tripsHeading() !== null).toBe(true);
    expect(who().getAttribute("role")).toBe("status");
    expect(screen.queryByText("Checking sign-in…")).not.toBeInTheDocument();
  });

  it("an ok call after the expired banner clears it; after an unconfirmed identity it does not", async () => {
    const list = deferred();
    mount({ "GET /api/me": () => html(401), "GET /api/trips": () => list.promise });
    await screen.findByText("Your sign-in has expired.");
    list.resolve(json({ trips: [] }));
    await waitFor(() => expect(screen.queryByText("Your sign-in has expired.")).not.toBeInTheDocument());
  });

  it("an ok call keeps the unconfirmed-identity banner", async () => {
    const list = deferred();
    mount({ "GET /api/me": () => json({ error: "unauthenticated" }, 401), "GET /api/trips": () => list.promise });
    await screen.findByText("We couldn't confirm your sign-in.");
    list.resolve(json({ trips: [] }));
    // The list renders its empty state once the ok call has been handled by run; the banner must still be up then.
    await screen.findByText("No trips yet.");
    expect(screen.queryByText("We couldn't confirm your sign-in.") !== null).toBe(true);
  });

  it("JSON 401: couldn't-confirm banner, Reload focused", async () => {
    mount({ "GET /api/me": () => json({ error: "unauthenticated" }, 401) });
    const reload = await screen.findByRole("button", { name: "Reload" });
    expect(screen.getByText("We couldn't confirm your sign-in.")).toBeInTheDocument();
    expect(screen.queryByText("Your sign-in has expired.")).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement === reload).toBe(true));
    expect(tripsHeading() !== null).toBe(true);
  });

  it("a settings write returning session_expired shows the banner, rolls back, leaves the status empty and resets the phone section", async () => {
    const dests = deferred();
    const { user } = mount(
      { "PATCH /api/settings": () => html(401), "GET /api/notify/destinations": () => dests.promise },
      "#/settings",
    );
    await screen.findByRole("heading", { level: 2, name: PHONE_HEADING });
    await screen.findByText("Loading destinations…");
    await user.click(radio("Candlelight"));
    await screen.findByText("Your sign-in has expired.");
    await waitFor(() => expect(palette()).toBe(null));
    expect(settingsStatus()).toBe("");
    expect(cached()).toBe("confetti");
    // The phone section's reset clears its refreshing state.
    await waitFor(() => expect(screen.queryByText("Loading destinations…") === null).toBe(true));
    expect(screen.getByRole("heading", { level: 2, name: "Settings" })).toBeInTheDocument();
  });

  it("with the page down the radios are aria-disabled and a pick sends no request and changes nothing", async () => {
    const { user } = mount({ "PATCH /api/settings": () => html(401) }, "#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    await user.click(radio("Candlelight"));
    await screen.findByText("Your sign-in has expired.");
    expect(radio("Frosting").getAttribute("aria-disabled")).toBe("true");
    expect(radio("Confetti").getAttribute("aria-disabled")).toBe("true");
    await user.click(radio("Frosting"));
    expect(patchCount()).toBe(1);
    expect(palette()).toBe(null);
    expect(radio("Confetti").checked).toBe(true);
  });

  it("a session failure from a phone action shows the banner and keeps the screen mounted", async () => {
    const PW = ["pw", "one", "time"].join("-");
    const { user } = mount(
      {
        "POST /api/notify/ntfy": () => json({ user_id: "u", setup_url: "https://setup.example.test/", password: PW, phone: { ...PHONE, ntfy: true } }),
        "POST /api/notify/ntfy/test": () => json({ error: "unauthenticated" }, 401),
      },
      "#/settings",
    );
    await screen.findByRole("heading", { level: 2, name: PHONE_HEADING });
    await user.click(screen.getByRole("button", { name: "Set up phone" }));
    await screen.findByText(PW);
    await user.click(screen.getByRole("button", { name: "Send test to your phone" }));
    expect(await screen.findByText("We couldn't confirm your sign-in.")).toBeInTheDocument();
    expect(screen.queryByText(PW) !== null).toBe(true);
    expect(screen.getByRole("heading", { level: 2, name: "Settings" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement === screen.getByRole("button", { name: "Reload" })).toBe(true));
  });
});

describe("phone section under Settings", () => {
  it("is absent without notifs and on the Trips route", async () => {
    mount({ "GET /api/me": () => json({ email: "alex@example.com", notifs: false, settings: { color_scheme: "confetti", display_name: "" } }) }, "#/settings");
    await screen.findByRole("heading", { level: 2, name: "Settings" });
    expect(screen.queryByRole("heading", { name: PHONE_HEADING }) === null).toBe(true);
    expect(calls.some((c) => c.includes("/api/notify"))).toBe(false);
  });

  it("issues /api/me on its first refresh, on every remount", async () => {
    mount({}, "#/settings");
    await screen.findByRole("heading", { level: 2, name: PHONE_HEADING });
    await waitFor(() => expect(calls.filter((c) => c === "GET /api/me")).toHaveLength(2));
    await goTo("#/trips");
    await screen.findByRole("heading", { level: 2, name: TRIPS_H });
    expect(screen.queryByRole("heading", { name: PHONE_HEADING }) === null).toBe(true);
    await goTo("#/settings");
    await screen.findByRole("heading", { level: 2, name: PHONE_HEADING });
    await waitFor(() => expect(calls.filter((c) => c === "GET /api/me")).toHaveLength(3));
  });
});
