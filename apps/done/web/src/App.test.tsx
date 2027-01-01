import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { count, focusName, goTo, mountDone } from "./doneTestKit";
import { ROUTES } from "./route";
import type { RouteEntry, RouteTable } from "./route";

type Handler = () => Response | Promise<Response>;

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

const ME: Handler = () => json({ email: "alex@example.com", notifs: true });

function mount(me: Handler = ME) {
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string) => Promise.resolve(path === "/api/me" ? me() : path === "/api/items" ? json({ items: [] }) : html(404))),
  );
  return render(<App />);
}

async function loaded() {
  await screen.findByText("Signed in as", { exact: false });
}

const statuses = () => screen.getAllByRole("status");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("shell", () => {
  it("shows the single h1, the email, Sign out and the placeholder when signed in", async () => {
    vi.stubEnv("DEV", false);
    mount();
    await loaded();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("done");
    expect(screen.getByText("alex@example.com").textContent).toBe("alex@example.com");
    expect(screen.getByRole("link", { name: "Sign out" }).getAttribute("href")).toBe("/cdn-cgi/access/logout");
    expect(screen.getByText("Signs you out of all family apps").textContent).toBe("Signs you out of all family apps");
    expect(screen.getByRole("heading", { level: 2, name: "Today" }).textContent).toBe("Today");
    expect(screen.getByText("Your grid of things to tap arrives in the next update.", { exact: false }).textContent).toBe(
      "Your grid of things to tap arrives in the next update. For now you can add and edit items.",
    );
    expect(screen.queryByText("Notes")).toBeNull();
    expect(screen.queryByText("Background task")).toBeNull();
    expect(screen.queryByText("Phone notifications", { exact: false })).toBeNull();
  });

  it("hides Sign out and appends (dev) when DEV is true", async () => {
    vi.stubEnv("DEV", true);
    mount();
    await loaded();
    expect(screen.queryByRole("link", { name: "Sign out" })).toBeNull();
    expect(screen.queryByText("Signs you out of all family apps")).toBeNull();
    expect(screen.getByText("(dev)", { exact: false }).textContent).toContain("(dev)");
  });

  it("shows Checking sign-in and the placeholder while /api/me loads", async () => {
    const me = deferred();
    mount(() => me.promise);
    expect(screen.getByText("Checking sign-in…").textContent).toBe("Checking sign-in…");
    expect(screen.getByRole("heading", { level: 2, name: "Today" }).textContent).toBe("Today");
    me.resolve(json({ email: "alex@example.com" }));
    await loaded();
  });
});

describe("persistent status region", () => {
  it("is the same empty element while loading, then holds the unavailable text", async () => {
    const me = deferred();
    mount(() => me.promise);
    const before = statuses()[0];
    expect(before.textContent).toBe("");
    me.resolve(html(503));
    await waitFor(() => expect(statuses()[0].textContent).toBe("Sign-in status unavailable"));
    const after = statuses()[0];
    expect(before === after).toBe(true);
    expect(screen.queryByText("Checking sign-in…")).toBeNull();
    expect(screen.getByRole("heading", { level: 2, name: "Today" }).textContent).toBe("Today");
  });

  it("has the header status and the account notice, both empty, when signed in", async () => {
    vi.stubEnv("DEV", false);
    mount();
    await loaded();
    expect(statuses()).toHaveLength(2);
    expect(statuses()[0].textContent).toBe("");
    expect(statuses()[1].textContent).toBe("");
  });

  it("has the same two status elements in the unavailable state", async () => {
    mount(() => html(503));
    await screen.findByText("Sign-in status unavailable");
    expect(statuses()).toHaveLength(2);
  });

  it.each([
    ["a 404 page", () => html(404)],
    ["a JSON 500", () => json({ error: "internal" }, 500)],
    ["a wrong-shape body", () => json({ email: 5 })],
    ["a network failure", () => Promise.reject(new Error("boom")) as unknown as Response],
  ])("shows unavailable and keeps the placeholder for %s", async (_name, handler) => {
    mount(handler);
    await screen.findByText("Sign-in status unavailable");
    expect(screen.queryByText("Signed in as", { exact: false })).toBeNull();
    expect(screen.queryByRole("link", { name: "Sign out" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("heading", { level: 2, name: "Today" }).textContent).toBe("Today");
  });
});

// ---------- the in-place sign-in prompt ----------
const SETTINGS_BODY = {
  time_zone: "UTC",
  day_ends_at: 0,
  week_start: "mon",
  tap_mode: "tap",
  celebration: "always",
  haptics: true,
  tile_look: "tint",
  scheme: "confetti",
  is_default: true,
};

// A test-only screen whose buttons stand in for what a later screen does: a refused request the person started,
// a refused automatic load, and a save the person starts.
const SESSION_PROBE: RouteEntry<{ name: "sess" }> = {
  name: "sess",
  parse: (hash) => (hash === "#/sess" ? { name: "sess" } : null),
  href: () => "#/sess",
  tab: "today",
  root: true,
  render: (_route, ctx) => (
    <section>
      <h2 data-screen-h tabIndex={-1}>
        Sess
      </h2>
      <button type="button" onClick={() => ctx.reportSession(true)}>
        Refused
      </button>
      <button type="button" onClick={() => ctx.reportSession(false)}>
        Auto refused
      </button>
      <button type="button" onClick={() => ctx.noteStarted()}>
        Started
      </button>
    </section>
  ),
};
const WITH_SESS: RouteTable = [...ROUTES, SESSION_PROBE];

const visible = () => Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
const promptEl = () => screen.queryByRole("group");
const promptHasFocus = () => document.activeElement === promptEl() && promptEl() !== null;
const headerEmail = () => screen.queryByText("alex@example.com") !== null || screen.queryByText("bo@example.com") !== null;

// Server stub whose answers depend on who is signed in: null is signed out (a non-JSON 401 at the edge).
function account(who: { email: string | null }) {
  const gate = (ok: () => Response) => () => (who.email === null ? html(401) : ok());
  return {
    "GET /api/me": gate(() => json({ email: who.email })),
    "GET /api/settings": gate(() => json(SETTINGS_BODY)),
  };
}

describe("sign-in prompt", () => {
  it.each([
    ["a non-JSON 401", () => html(401)],
    ["a JSON 401 unauthenticated", () => json({ error: "unauthenticated" }, 401)],
  ])("shows the prompt over Today for %s, focused, with no Reload button", async (_n, answer) => {
    mountDone({ "GET /api/me": answer });
    const group = await screen.findByRole("group", { name: /Your sign-in has expired/ });
    await waitFor(() => expect(document.activeElement === group).toBe(true));
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(screen.getByRole("link", { name: "Sign in (new tab)" }).getAttribute("target")).toBe("_blank");
    expect(screen.getByRole("link", { name: "Sign in (new tab)" }).getAttribute("rel")).toBe("noopener");
    expect(heading()).toBe("Today");
    expect(statuses()).toHaveLength(3);
    expect(screen.queryByText("Checking sign-in…")).toBeNull();
  });

  it("keeps an open item route, its heading and the hash when a load is refused", async () => {
    mountDone({ "GET /api/settings": () => json({ error: "unauthenticated" }, 401) }, "#/items/new");
    await screen.findByRole("group", { name: /Your sign-in has expired/ });
    expect(heading()).toBe("New item");
    expect(window.location.hash).toBe("#/items/new");
  });

  it("re-reads on I've signed in, clears the prompt, shows the email, reloads and returns focus", async () => {
    const who = { email: null as string | null };
    const settings = deferred();
    let firstSettings = true;
    const { user } = mountDone({
      ...account(who),
      "GET /api/settings": () => {
        if (firstSettings) {
          firstSettings = false;
          return settings.promise;
        }
        return who.email === null ? html(401) : json(SETTINGS_BODY);
      },
    });
    act(() => tabOf("Settings").focus());
    settings.resolve(html(401));
    await screen.findByRole("group");
    await waitFor(() => expect(promptHasFocus()).toBe(true));
    const settingsCalls = count("GET /api/settings");
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(statuses()[1].textContent).toBe("Still signed out."));
    expect(promptEl()).not.toBeNull();
    who.email = "alex@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(promptEl()).toBeNull());
    expect(headerEmail()).toBe(true);
    expect(count("GET /api/settings")).toBe(settingsCalls + 1);
    expect(focusName()).toBe("Settings");
  });

  it("returns focus to the heading when nothing was remembered", async () => {
    const who = { email: null as string | null };
    const { user } = mountDone(account(who));
    await screen.findByRole("group");
    who.email = "alex@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(promptEl()).toBeNull());
    expect(focusName()).toBe("Today");
  });

  it("leaves focus where the person moved it outside the prompt", async () => {
    const who = { email: null as string | null };
    mountDone(account(who));
    await screen.findByRole("group");
    act(() => tabOf("Settings").focus());
    who.email = "alex@example.com";
    visible();
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(promptEl()).toBeNull());
    expect(focusName()).toBe("Settings");
  });

  it("says Couldn't reach Done. when the re-read fails otherwise, and again on a repeat", async () => {
    const who = { email: null as string | null };
    const { user } = mountDone(account(who));
    await screen.findByRole("group");
    const press = () => user.click(screen.getByRole("button", { name: "I've signed in" }));
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(html(503))));
    await press();
    await waitFor(() => expect(statuses()[1].textContent).toBe("Couldn't reach Done."));
    expect(promptEl()).not.toBeNull();
    await press();
    await waitFor(() => expect(statuses()[1].textContent).toBe("Couldn't reach Done."));
  });

  it("pulls focus back to the prompt when a request the person started is refused while it is up", async () => {
    const who = { email: null as string | null };
    const { user } = mountDone(account(who), "#/sess", WITH_SESS);
    await screen.findByRole("group");
    await waitFor(() => expect(promptHasFocus()).toBe(true));
    await user.click(screen.getByRole("button", { name: "Auto refused" }));
    expect(promptHasFocus()).toBe(false);
    await user.click(screen.getByRole("button", { name: "Refused" }));
    expect(promptHasFocus()).toBe(true);
    who.email = "alex@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(promptEl()).toBeNull());
    expect(focusName()).toBe("Refused");
  });

  it("announces a different account, discards held settings, reloads them and empties the notice on a route change", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user } = mountDone(account(who), "#/sess", WITH_SESS);
    await screen.findByText("alex@example.com");
    await waitFor(() => expect(count("GET /api/settings")).toBe(1));
    await user.click(screen.getByRole("button", { name: "Refused" }));
    who.email = "bo@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(promptEl()).toBeNull());
    expect(screen.getByText("bo@example.com").textContent).toBe("bo@example.com");
    expect(statuses()[1].textContent).toBe("You're now signed in as bo@example.com. Nothing was sent.");
    await waitFor(() => expect(count("GET /api/settings")).toBe(2));
    expect(focusName()).toBe("Sess");
    goTo("#/");
    expect(statuses()[1].textContent).toBe("");
  });

  it("empties the notice when the person starts a save", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user } = mountDone(account(who), "#/sess", WITH_SESS);
    await screen.findByText("alex@example.com");
    await user.click(screen.getByRole("button", { name: "Refused" }));
    who.email = "bo@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(statuses()[1].textContent).toContain("bo@example.com"));
    await user.click(screen.getByRole("button", { name: "Started" }));
    expect(statuses()[1].textContent).toBe("");
  });

  it("does not empty the notice for an automatic refusal", async () => {
    const who = { email: "alex@example.com" as string | null };
    const { user } = mountDone(account(who), "#/sess", WITH_SESS);
    await screen.findByText("alex@example.com");
    await user.click(screen.getByRole("button", { name: "Refused" }));
    who.email = "bo@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(statuses()[1].textContent).toContain("bo@example.com"));
    await user.click(screen.getByRole("button", { name: "Auto refused" }));
    expect(statuses().at(-1)?.textContent).toContain("bo@example.com");
  });

  it("asks /api/me again after a boot failure and then recognises a different account", async () => {
    let meCalls = 0;
    const who = { email: "alex@example.com" as string | null };
    const { user } = mountDone(
      {
        "GET /api/settings": () => json(SETTINGS_BODY),
        "GET /api/me": () => {
          meCalls += 1;
          return meCalls === 1 ? html(503) : who.email === null ? html(401) : json({ email: who.email });
        },
      },
      "#/sess",
      WITH_SESS,
    );
    await screen.findByText("alex@example.com");
    expect(count("GET /api/me")).toBe(2);
    await user.click(screen.getByRole("button", { name: "Refused" }));
    who.email = "bo@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(statuses()[1].textContent).toContain("bo@example.com"));
  });

  it("keeps Sign-in status unavailable while /api/me keeps failing", async () => {
    mountDone({ "GET /api/me": () => html(503), "GET /api/settings": () => json(SETTINGS_BODY) });
    await screen.findByText("Sign-in status unavailable");
    await waitFor(() => expect(count("GET /api/me")).toBe(2));
    expect(statuses()[0].textContent).toBe("Sign-in status unavailable");
    expect(headerEmail()).toBe(false);
  });

  it("records nothing when a retry answer arrives after the prompt opened", async () => {
    const retry = deferred();
    let meCalls = 0;
    const { user } = mountDone(
      {
        "GET /api/settings": () => json(SETTINGS_BODY),
        "GET /api/me": () => {
          meCalls += 1;
          return meCalls === 1 ? html(503) : retry.promise;
        },
      },
      "#/sess",
      WITH_SESS,
    );
    await waitFor(() => expect(count("GET /api/me")).toBe(2));
    await user.click(screen.getByRole("button", { name: "Refused" }));
    retry.resolve(json({ email: "alex@example.com" }));
    await waitFor(() => expect(promptEl()).not.toBeNull());
    expect(headerEmail()).toBe(false);
  });
});

// ---------- screen frame: tabs, focus, title, scroll, Back, keyboard ----------
const tabOf = (name: string) => within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name });
const current = () => ["Today", "Settings"].filter((n) => tabOf(n).getAttribute("aria-current") === "page");
const heading = () => screen.getByRole("heading", { level: 2 }).textContent;
const title = () => document.title;

// A test-only route: registered in the table alone, with its own screen, tab and a button that pushes an item route.
type Probe = { name: "probe" };
const PROBE: RouteEntry<Probe> = {
  name: "probe",
  parse: (hash) => (hash === "#/probe" ? { name: "probe" } : null),
  href: () => "#/probe",
  tab: "settings",
  root: true,
  render: (_route, ctx) => (
    <section>
      <h2 data-screen-h tabIndex={-1}>
        Probe
      </h2>
      <button type="button" onClick={() => ctx.navigate({ name: "item-new" })}>
        Open
      </button>
    </section>
  ),
};
const EXTENDED: RouteTable = [...ROUTES, PROBE];

describe("screen frame", () => {
  it.each([
    ["#/", ["Today"]],
    ["#/settings", ["Settings"]],
    ["#/items/new", ["Today"]],
    ["#/items/12/edit", ["Today"]],
  ])("marks the current tab for %s", async (hash, expected) => {
    mountDone({}, hash);
    await screen.findByRole("heading", { level: 2 });
    expect(current()).toEqual(expected);
    expect(screen.getAllByRole("link", { name: /^(Today|Settings)$/ })).toHaveLength(2);
  });

  it("points the tabs at #/ and #/settings", async () => {
    mountDone();
    await screen.findByRole("heading", { level: 2 });
    expect(tabOf("Today").getAttribute("href")).toBe("#/");
    expect(tabOf("Settings").getAttribute("href")).toBe("#/settings");
  });

  it("sets the title on first load and leaves focus alone", async () => {
    mountDone();
    await waitFor(() => expect(title()).toBe("Today - Done"));
    expect(focusName()).toBe("body");
  });

  it("moves focus to the heading and sets the title on each route change, with no reload", async () => {
    mountDone();
    await waitFor(() => expect(title()).toBe("Today - Done"));
    goTo("#/settings");
    expect(focusName()).toBe("Settings");
    await waitFor(() => expect(title()).toBe("Settings - Done"));
    goTo("#/items/new");
    expect(focusName()).toBe("New item");
    await waitFor(() => expect(title()).toBe("New item - Done"));
    goTo("#/items/3/edit");
    expect(focusName()).toBe("Edit item");
    await waitFor(() => expect(title()).toBe("Edit item - Done"));
    goTo("#/");
    expect(focusName()).toBe("Today");
    await waitFor(() => expect(title()).toBe("Today - Done"));
    expect(heading()).toBe("Today");
  });

  it("asks /api/me once however many screens are visited", async () => {
    mountDone();
    await screen.findByText("Signed in as", { exact: false });
    goTo("#/settings");
    goTo("#/");
    expect(count("GET /api/me")).toBe(1);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(heading()).toBe("Today");
  });

  it.each(["#/nope", "#/items/0/edit", "#/items/01/edit", "#/items/1x/edit", "#/items/1234567890123456/edit"])(
    "shows Today for the unknown hash %s without adding a history entry",
    async (hash) => {
      window.history.replaceState(null, "", "/");
      const before = window.history.length;
      mountDone({}, hash);
      await waitFor(() => expect(title()).toBe("Today - Done"));
      expect(heading()).toBe("Today");
      expect(window.location.hash).toBe("#/");
      expect(window.history.length).toBe(before);
    },
  );

  it("restores Today's scroll position on return", async () => {
    const setY = (y: number) => Object.defineProperty(window, "scrollY", { value: y, configurable: true });
    try {
      mountDone();
      await waitFor(() => expect(title()).toBe("Today - Done"));
      setY(240);
      goTo("#/settings");
      expect(window.scrollTo).toHaveBeenLastCalledWith(0, 0);
      setY(0);
      goTo("#/");
      expect(window.scrollTo).toHaveBeenLastCalledWith(0, 240);
      expect(focusName()).toBe("Today");
    } finally {
      setY(0);
    }
  });

  it("sets history.scrollRestoration to manual", async () => {
    mountDone();
    await waitFor(() => expect(title()).toBe("Today - Done"));
    expect(window.history.scrollRestoration).toBe("manual");
  });

  it("renders Back on item routes only, labelled Back", async () => {
    mountDone({}, "#/items/new");
    await screen.findByRole("link", { name: "Back" });
    goTo("#/settings");
    expect(screen.queryByRole("link", { name: "Back" })).toBeNull();
    goTo("#/");
    expect(screen.queryByRole("link", { name: "Back" })).toBeNull();
  });

  it("Back calls history.back() when the app pushed the entry", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    try {
      const { user } = mountDone({}, "#/", EXTENDED);
      await screen.findByRole("heading", { level: 2, name: "Today" });
      goTo("#/probe");
      await user.click(screen.getByRole("button", { name: "Open" }));
      expect(heading()).toBe("New item");
      await waitFor(() => expect(title()).toBe("New item - Done"));
      expect(focusName()).toBe("New item");
      await user.click(screen.getByRole("link", { name: "Back" }));
      expect(back).toHaveBeenCalledTimes(1);
    } finally {
      back.mockRestore();
    }
  });

  it("Back on a directly opened item route replaces to #/ and stays in the app", async () => {
    const back = vi.spyOn(window.history, "back").mockImplementation(() => undefined);
    try {
      const { user } = mountDone({}, "#/items/new");
      await screen.findByRole("link", { name: "Back" });
      const before = window.history.length;
      await user.click(screen.getByRole("link", { name: "Back" }));
      expect(back).toHaveBeenCalledTimes(0);
      expect(window.location.hash).toBe("#/");
      expect(window.history.length).toBe(before);
      expect(heading()).toBe("Today");
      expect(focusName()).toBe("Today");
      await waitFor(() => expect(title()).toBe("Today - Done"));
    } finally {
      back.mockRestore();
    }
  });

  it("gives a route registered only in the table its screen, focus, title and tab", async () => {
    mountDone({}, "#/", EXTENDED);
    await screen.findByRole("heading", { level: 2, name: "Today" });
    goTo("#/probe");
    expect(heading()).toBe("Probe");
    expect(focusName()).toBe("Probe");
    await waitFor(() => expect(title()).toBe("Probe - Done"));
    expect(current()).toEqual(["Settings"]);
  });

  describe("soft keyboard", () => {
    type Listener = () => void;
    const listeners: Listener[] = [];
    const vv = {
      scale: 1,
      height: window.innerHeight,
      addEventListener: (_t: string, l: Listener) => void listeners.push(l),
      removeEventListener: (_t: string, l: Listener) => void listeners.splice(listeners.indexOf(l), 1),
    };
    const resize = (height: number, scale = 1) => {
      vv.height = height;
      vv.scale = scale;
      act(() => listeners.slice().forEach((l) => l()));
    };
    const open = () => screen.getByRole("navigation", { name: "Main" }).getAttribute("data-kbd");

    afterEach(() => {
      Reflect.deleteProperty(window, "visualViewport");
      listeners.length = 0;
    });

    it("toggles data-kbd with the visual viewport and ignores a pinch zoom", async () => {
      Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });
      vv.height = window.innerHeight;
      vv.scale = 1;
      mountDone();
      await screen.findByRole("heading", { level: 2 });
      expect(open()).toBeNull();
      resize(window.innerHeight - 400);
      expect(open()).toBe("open");
      resize(window.innerHeight);
      expect(open()).toBeNull();
      resize(window.innerHeight - 400, 2);
      expect(open()).toBeNull();
    });
  });
});
