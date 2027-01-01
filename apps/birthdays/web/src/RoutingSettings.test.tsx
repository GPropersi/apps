import { configure, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Destination, KindWithCount, Routing, Settings } from "./api";
import { failureText } from "./messages";
import { RoutingSettings } from "./RoutingSettings";
import { kindAdapter, RuleQueue } from "./ruleQueue";
import type { QueueCtx } from "./ruleQueue";
import { routingStub, withEmptyCopyLists } from "./test-helpers";
import type { RuleKey } from "./useRouting";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const EMAIL = "alex@example.com";
// The setup link the server builds; copied from TestBuildSetupURLGolden in internal/app/setupurl_test.go.
const GOLDEN =
  "https://notifs-setup.4irl.app/?app=apps_dates&channel=k12%3AAnniversary&channel=k3%3AOther+kinds&name=Dates&return=https%3A%2F%2Fdates.4irl.app%2F&user=u_v4sf4e5teivpe3zi";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const BASE: Settings = {
  auto_remind: false,
  default_offsets: [7, 1],
  start_tab: "auto",
  list_view: "upcoming",
  calendar_zoom: "month",
  color_scheme: "confetti",
  send_hour: 7,
  time_zone: "America/Los_Angeles",
  default_ntfy: "main",
  ntfy: true,
  destinations: 0,
  stale_destinations: 0,
};
function settings(over: Partial<Settings> = {}): Settings {
  return { ...BASE, ...over };
}
function kd(id: number, name: string): KindWithCount {
  return { id, name, built_in: id <= 2, tint: id % 6, gift_ideas: true, notes: true, date_count: 0 };
}
const KINDS = [kd(1, "Birthday"), kd(2, "Anniversary"), kd(10, "Renewal")];
const D_OK: Destination = { id: 5, kind: "discord", label: "family-server", hint: "Webhook ending …k3Q", stale: false };
const D_STALE: Destination = { id: 6, kind: "webhook", label: "old-server", hint: "Webhook ending …x9Z", stale: true };
const EMPTY: Routing = { kind_rules: [], date_rules: [], setup_url: null };

let calls: string[] = [];

function mount(routes: Routes = {}, s: Settings = BASE, kinds: KindWithCount[] = KINDS) {
  calls = [];
  const table: Routes = {
    ...withEmptyCopyLists({}),
    "GET /api/me": () => json({ email: EMAIL, settings: s }),
    "GET /api/birthdays": () => json({ birthdays: [] }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    "GET /api/routing": () => json(EMPTY),
    "GET /api/kinds": () => json({ kinds }),
    ...routes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const h = table[key];
      return Promise.resolve(h ? h(init) : new Response("<html>edge</html>", { status: 404, headers: { "Content-Type": "text/html" } }));
    }),
  );
  window.history.replaceState(null, "", "#/settings");
  return { user: userEvent.setup(), ...render(<App />) };
}

const count = (key: string) => calls.filter((c) => c === key).length;
const section = () => screen.getByRole("heading", { name: "Where each kind goes" }).closest("section") as HTMLElement;
const radios = (name: string) => screen.getByRole("radiogroup", { name: `${name} on ntfy` });
const card = (name: string) => radios(name).closest(".route") as HTMLElement;
const nowhere = () => screen.queryAllByText(/reminders have nowhere to go/);

async function fillAdd(user: ReturnType<typeof userEvent.setup>, label: string, url: string) {
  const labelInput = await screen.findByLabelText(/^Label/);
  await waitFor(() => expect(labelInput).toBeEnabled());
  // Paste, not type: each keystroke re-renders all of <App/>, and ~40 of them per add timed tests out under CPU contention.
  await user.click(labelInput);
  await user.paste(label);
  await user.click(screen.getByLabelText(/webhook URL/i));
  await user.paste(url);
  await user.click(document.querySelector('[data-trigger="add-destination"]') as HTMLElement);
}

const CREATED = (id: number, label: string): Handler => () =>
  json({ destination: { id, kind: "webhook", label, hint: "Webhook ending …abc", stale: false }, settings: settings({ destinations: 1 }) }, 201);

// Most cases mount all of <App/> and wait for its five loads before the first card shows. With 6 workers on 1 CPU that
// took 1.4-2.7 s (about 60 ms alone), past the 1000 ms findBy/waitFor default; the 5000 ms test timeout still bounds it.
beforeAll(() => {
  configure({ asyncUtilTimeout: 3000 });
});
afterAll(() => {
  configure({ asyncUtilTimeout: 1000 });
});

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "#/");
});

describe("routing cards through App", () => {
  it("renders one card per kind plus Other kinds last, Default and Custom, all controls enabled", async () => {
    mount(
      {
        "GET /api/notify/destinations": () => json({ destinations: [D_OK, D_STALE] }),
        "GET /api/routing": () => json({ ...EMPTY, kind_rules: [{ kind_id: 2, ntfy: "off", destination_ids: [5, 99] }] }),
      },
      settings({ destinations: 2, stale_destinations: 1 }),
    );
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    const names = Array.from(section().querySelectorAll(".rhead h3"), (h) => h.textContent);
    expect(names).toEqual(["Birthday", "Anniversary", "Renewal", "Other kinds"]);
    expect(section().querySelector("details.morekinds")).toBeNull();

    const def = within(card("Birthday"));
    expect(def.getByText("Default")).toHaveClass("chip");
    expect(def.getByRole("radio", { name: "Main topic" })).toBeChecked();
    expect(def.getByRole("checkbox", { name: "Discord: family-server" })).toBeChecked();
    expect(def.getByRole("checkbox", { name: /Webhook: old-server/ })).not.toBeChecked();
    expect(def.getByText("stopped working")).toBeInTheDocument();
    expect(def.queryByRole("button", { name: "Reset to default" })).not.toBeInTheDocument();

    const cus = within(card("Anniversary"));
    expect(cus.getByText("Custom")).toHaveClass("chip");
    expect(cus.getByRole("radio", { name: "No ntfy" })).toBeChecked();
    expect(cus.getByRole("radio", { name: "No ntfy" }).closest("label")).toHaveClass("on");
    expect(cus.getByRole("checkbox", { name: "Discord: family-server" })).toBeChecked();
    expect(cus.getByRole("checkbox", { name: /Webhook: old-server/ })).not.toBeChecked();
    expect(cus.getByRole("checkbox", { name: /Removed destination/ })).toBeChecked();
    expect(cus.getByText("untick to drop it")).toBeInTheDocument();
    expect(cus.getByRole("button", { name: "Reset to default" })).toBeEnabled();

    const controls = Array.from(section().querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button"));
    expect(controls.length).toBeGreaterThan(0);
    expect(controls.every((c) => !c.disabled && !c.hasAttribute("aria-disabled"))).toBe(true);
    expect(within(card("Other kinds")).getByRole("checkbox", { name: "Discord: family-server" })).toBeInTheDocument();
  });

  it("keeps the mute note for a Custom mute and the nowhere note for a rule whose picks are all gone", async () => {
    mount(
      {
        "GET /api/notify/destinations": () => json({ destinations: [D_STALE] }),
        "GET /api/routing": () =>
          json({
            ...EMPTY,
            kind_rules: [
              { kind_id: 1, ntfy: "off", destination_ids: [] },
              { kind_id: 2, ntfy: "off", destination_ids: [6, 99] },
              { kind_id: 10, ntfy: "main", destination_ids: [] },
            ],
          }),
      },
      settings({ ntfy: false, destinations: 1, stale_destinations: 1 }),
    );
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    expect(within(card("Birthday")).getByText("Birthday reminders are off: nothing is picked. Choose a place or an ntfy option to turn them back on.")).toBeInTheDocument();
    expect(within(card("Anniversary")).getByText("Anniversary reminders have nowhere to go: the places picked were removed or stopped working.")).toBeInTheDocument();
    expect(within(card("Renewal")).getByText("Renewal reminders have nowhere to go yet. Add a place above or set up ntfy.")).toBeInTheDocument();
    expect(screen.queryByText("No place to send reminders yet.")).not.toBeInTheDocument();
  });

  it("says so under the intro when ntfy is not set up, and offers the no-places hint", async () => {
    mount({}, settings({ ntfy: false }));
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    expect(within(section()).getByText("You haven't set up ntfy, so ntfy options send nothing yet. Use Set up phone above.")).toBeInTheDocument();
    expect(within(section()).getByText(/^Default sends to every place above/)).toBeInTheDocument();
    expect(within(card("Birthday")).queryAllByRole("checkbox")).toHaveLength(0);
    expect(within(card("Birthday")).getByText("No places yet. Add one under Where reminders go.")).toBeInTheDocument();
    expect(card("Other kinds").querySelector(".kdot")?.className === "kdot").toBe(true);
    expect(card("Birthday").querySelector(".kdot")?.className === "kdot").toBe(false);
  });

  it("names each destination group and marks the Default ntfy choice", async () => {
    mount({ "GET /api/notify/destinations": () => json({ destinations: [D_OK] }) }, settings({ destinations: 1 }));
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    expect(within(card("Birthday")).getByRole("group", { name: "Birthday destinations" })).toBeInTheDocument();
    expect(within(card("Birthday")).getByRole("radio", { name: "Main topic" }).closest("label")?.className === "on").toBe(true);
  });

  it("an own topic with no ntfy id and no working pick says it has nowhere to go", async () => {
    mount(
      { "GET /api/routing": () => json({ ...EMPTY, kind_rules: [{ kind_id: 2, ntfy: "own", destination_ids: [] }] }) },
      settings({ ntfy: false }),
    );
    await screen.findByRole("radiogroup", { name: "Anniversary on ntfy" });
    expect(within(card("Anniversary")).getByText("Anniversary reminders have nowhere to go yet. Add a place above or set up ntfy.")).toBeInTheDocument();
  });

  it("starts More kinds open when a card inside already has the nowhere note, and follows the user's toggles", async () => {
    const five = [kd(1, "Birthday"), kd(2, "Anniversary"), kd(10, "Renewal"), kd(11, "Pet"), kd(12, "Move")];
    const { user } = mount({}, settings({ ntfy: false }), five);
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    const details = () => section().querySelector("details.morekinds") as HTMLDetailsElement;
    await waitFor(() => expect(details().open).toBe(true));
    await user.click(within(details()).getByText("More kinds (3)"));
    expect(details().open).toBe(false);
    await user.click(within(details()).getByText("More kinds (3)"));
    expect(details().open).toBe(true);
  });

  it("links the own topic to the server's setup URL exactly, and shows the null note without a link", async () => {
    const rules = [{ kind_id: 2, ntfy: "own", destination_ids: [] }];
    mount({ "GET /api/routing": () => json({ ...EMPTY, kind_rules: rules, setup_url: GOLDEN }) });
    await screen.findByRole("radiogroup", { name: "Anniversary on ntfy" });
    const link = within(card("Anniversary")).getByRole("link", { name: "Subscribe on the setup page" });
    expect(link.getAttribute("href") === GOLDEN).toBe(true);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(within(card("Anniversary")).getByText("Subscribe on your phone, or these reminders won't show up there.")).toBeInTheDocument();
    expect(within(card("Birthday")).queryByText(/^Own topic:/)).not.toBeInTheDocument();
  });

  it("with no setup URL there is no link and the own topic says it sends nothing", async () => {
    mount({ "GET /api/routing": () => json({ ...EMPTY, kind_rules: [{ kind_id: 2, ntfy: "own", destination_ids: [] }] }) });
    await screen.findByRole("radiogroup", { name: "Anniversary on ntfy" });
    expect(within(card("Anniversary")).queryByRole("link")).not.toBeInTheDocument();
    expect(within(card("Anniversary")).getByText("The own topic sends nothing until you set up ntfy.")).toBeInTheDocument();
  });

  it("a failed routing load shows the failure message and Try again, no cards; Try again recovers", async () => {
    let n = 0;
    const { user } = mount({ "GET /api/routing": () => (++n === 1 ? json({}, 500) : json(EMPTY)) });
    await screen.findByRole("button", { name: "Try again" });
    expect(within(section()).getByText(failureText("generic"))).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Birthday on ntfy" })).not.toBeInTheDocument();
    await user.click(within(section()).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("radiogroup", { name: "Birthday on ntfy" })).toBeInTheDocument();
    expect(count("GET /api/routing")).toBe(2);
    expect(within(section()).queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("a failed destinations load with routing ok shows the failure and Try again; a destination added meanwhile stays out until the retry", async () => {
    let n = 0;
    const { user } = mount({
      // The add refetches both lists once: that load fails too, so the list stays out until the retry.
      "GET /api/notify/destinations": () => (++n <= 2 ? json({}, 500) : json({ destinations: [] })),
      "POST /api/notify/destinations": CREATED(9, "Hooks"),
    });
    await waitFor(() => expect(within(section()).getByRole("button", { name: "Try again" })).toBeInTheDocument());
    await fillAdd(user, "Hooks", "https://example.com/hook");
    await waitFor(() => expect(count("POST /api/notify/destinations")).toBe(1));
    expect(screen.queryByRole("radiogroup", { name: "Birthday on ntfy" })).not.toBeInTheDocument();
    expect(screen.queryByText("Removed destination")).not.toBeInTheDocument();
    expect(nowhere()).toHaveLength(0);
    await user.click(within(section()).getByRole("button", { name: "Try again" }));
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    expect(within(card("Birthday")).getByRole("checkbox", { name: "Webhook: Hooks" })).toBeChecked();
  });

  it("a held destinations load keeps the section on Loading, also after an add, and then fills in", async () => {
    const held = deferred();
    const { user } = mount({
      "GET /api/notify/destinations": () => held.promise.then((r) => r.clone()),
      "POST /api/notify/destinations": CREATED(9, "Hooks"),
    });
    await within(section()).findByText("Loading…");
    await fillAdd(user, "Hooks", "https://example.com/hook");
    await waitFor(() => expect(count("POST /api/notify/destinations")).toBe(1));
    expect(within(section()).getByText("Loading…")).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Birthday on ntfy" })).not.toBeInTheDocument();
    expect(screen.queryByText("Removed destination")).not.toBeInTheDocument();
    held.resolve(json({ destinations: [] }));
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    expect(within(card("Birthday")).getByRole("checkbox", { name: "Webhook: Hooks" })).toBeInTheDocument();
  });

  it("More kinds opens when a card inside gains the nowhere note and stays open when a later add clears it", async () => {
    const five = [kd(1, "Birthday"), kd(2, "Anniversary"), kd(10, "Renewal"), kd(11, "Pet"), kd(12, "Move")];
    const { user } = mount(
      {
        "GET /api/notify/destinations": () => json({ destinations: [D_OK] }),
        "DELETE /api/notify/destinations/5": () => json({ settings: settings({ ntfy: false }) }),
        "POST /api/notify/destinations": CREATED(9, "Hooks"),
      },
      settings({ ntfy: false, destinations: 1 }),
      five,
    );
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    const details = () => section().querySelector("details.morekinds") as HTMLDetailsElement;
    expect(details().querySelector("summary")?.textContent).toBe("More kinds (3)");
    expect(details().open).toBe(false);
    expect(nowhere()).toHaveLength(0);

    await user.click(screen.getByRole("button", { name: "Remove destination family-server" }));
    await user.click(within(screen.getByRole("group", { name: "Remove destination family-server?" })).getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(nowhere()).toHaveLength(6));
    expect(details().open).toBe(true);

    await fillAdd(user, "Hooks", "https://example.com/hook");
    await waitFor(() => expect(nowhere()).toHaveLength(0));
    expect(details().open).toBe(true);
  });
});

describe("default ntfy checkbox", () => {
  const box = () => within(section()).getByRole("checkbox", { name: /Default also sends to the main ntfy topic/ });
  const status = () => within(section()).getByTestId("routing-status");
  const echo: Handler = (init) => json(settings(JSON.parse(String(init?.body)) as Partial<Settings>));
  const ready = () => screen.findByRole("radiogroup", { name: "Birthday on ntfy" });

  it("is checked for main, and a stored off shows No ntfy on a non-custom card and drops the topic from the meta line", async () => {
    mount({}, settings({ default_ntfy: "off" }));
    await ready();
    expect(box()).not.toBeChecked();
    expect(within(radios("Birthday")).getByRole("radio", { name: "No ntfy" })).toBeChecked();
    expect(section().querySelector("p.meta")?.textContent?.includes("main ntfy topic")).toBe(false);
  });

  it("a settings response without default_ntfy, or with an unknown value, loads as main", async () => {
    const { default_ntfy: _d, ...rest } = BASE;
    const first = mount({}, rest as Settings);
    await ready();
    expect(box()).toBeChecked();
    expect(section().querySelector("p.meta")?.textContent?.includes("and the main ntfy topic")).toBe(true);
    first.unmount();
    mount({}, { ...BASE, default_ntfy: "own" } as unknown as Settings);
    await ready();
    expect(box()).toBeChecked();
  });

  it("unchecking sends one PATCH, adopts the value and announces", async () => {
    const { user } = mount({ "PATCH /api/settings": echo });
    await ready();
    await user.click(box());
    await waitFor(() => expect(count("PATCH /api/settings")).toBe(1));
    await waitFor(() => expect(box()).not.toBeChecked());
    expect(status().textContent).toBe("Default no longer sends to ntfy.");
    expect(within(radios("Birthday")).getByRole("radio", { name: "No ntfy" })).toBeChecked();
    await user.click(box());
    await waitFor(() => expect(box()).toBeChecked());
    expect(status().textContent).toBe("Default sends to ntfy again.");
  });

  it("a failed save leaves the stored value shown and announces the failure", async () => {
    const { user } = mount({ "PATCH /api/settings": () => json({ error: "internal" }, 500) });
    await ready();
    await user.click(box());
    await waitFor(() => expect(status().textContent).not.toBe(""));
    expect(box()).toBeChecked();
  });

  it("a second activation while saving sends one PATCH, and the cards are inert with aria-busy on the box", async () => {
    const held = deferred();
    const { user } = mount({ "PATCH /api/settings": () => held.promise });
    await ready();
    await user.click(box());
    await waitFor(() => expect(box()).toHaveAttribute("aria-busy", "true"));
    await user.click(box());
    expect(count("PATCH /api/settings")).toBe(1);
    await user.click(within(radios("Birthday")).getByRole("radio", { name: "Own topic" }));
    expect(calls.filter((c) => c.startsWith("PUT /api/routing")).length).toBe(0);
    held.resolve(json(settings({ default_ntfy: "off" })));
    await waitFor(() => expect(box()).not.toHaveAttribute("aria-busy"));
    expect(box()).not.toBeChecked();
  });

  it("is disabled with the hint when ntfy is not set up", async () => {
    mount({}, settings({ ntfy: false }));
    await ready();
    expect(box()).toBeDisabled();
    expect(within(section()).getByText("Set up ntfy to use this.")).toBeInTheDocument();
  });

  it("is disabled while the settings are not loaded", () => {
    mount({ "GET /api/me": () => new Promise<Response>(() => undefined) });
    expect(box()).toBeDisabled();
  });

  it("is disabled while the screen is disabled", () => {
    render(
      <RoutingSettings
        kinds={KINDS}
        routingInfo={routingStub([D_OK])}
        hasNtfy
        defaultNtfy="main"
        defaultWriting={false}
        onDefaultNtfy={() => Promise.resolve({ kind: "ok" })}
        loaded
        kindBusy={{ ids: new Set(), has: () => false, begin: () => undefined, end: () => undefined }}
        disabled
        refetchKinds={() => Promise.resolve()}
      />,
    );
    expect(box()).toBeDisabled();
  });

  it("is disabled while a kind rule write is in flight and enabled again once it settles", async () => {
    const g = gate();
    const { user } = mountW();
    await ready();
    gates = [g.p];
    await user.click(within(radios("Birthday")).getByRole("radio", { name: "Own topic" }));
    await waitFor(() => expect(box()).toBeDisabled());
    g.open();
    await waitFor(() => expect(box()).toBeEnabled());
  });

  it("while the PATCH is in flight no kind DELETE is sent, and a Reset after it settles decides with the new default", async () => {
    const held = deferred();
    const { user } = mountW([{ kind_id: 2, ntfy: "own", destination_ids: [5] }], { "PATCH /api/settings": () => held.promise });
    await ready();
    await user.click(box());
    await waitFor(() => expect(box()).toHaveAttribute("aria-busy", "true"));
    await user.click(within(card("Anniversary")).getByRole("button", { name: "Reset to default" }));
    expect(sent.length).toBe(0);
    held.resolve(json(settings({ default_ntfy: "off", destinations: 2 })));
    await waitFor(() => expect(box()).not.toBeChecked());
    expect(sent.length).toBe(0);
    await user.click(within(card("Anniversary")).getByRole("button", { name: "Reset to default" }));
    await waitFor(() => expect(sent.map((s) => s.m)).toEqual(["DELETE"]));
    expect(radio("Anniversary", "No ntfy")).toBeChecked();
    expect(chip("Anniversary")).toBe("Default");
  });

  it("a session_expired failure announces no sentence and re-enables the box", async () => {
    const { user } = mount({
      "PATCH /api/settings": () => new Response("<html>edge</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    });
    await ready();
    await user.click(box());
    await waitFor(() => expect(count("PATCH /api/settings")).toBe(1));
    await waitFor(() => expect(box()).not.toHaveAttribute("aria-busy"));
    expect(box()).toBeChecked();
    expect(status().textContent).toBe("");
  });

  it("a session failure announces no sentence and leaves the box as it was", async () => {
    const { user } = mount({ "PATCH /api/settings": () => json({ error: "unauthenticated" }, 401) });
    await ready();
    await user.click(box());
    await waitFor(() => expect(count("PATCH /api/settings")).toBe(1));
    expect(box()).toBeChecked();
    expect(status().textContent).toBe("");
  });
});

describe("RoutingSettings rendered directly", () => {
  function renderCards(kinds: KindWithCount[], over = {}) {
    return render(
      <RoutingSettings
        kinds={kinds}
        routingInfo={routingStub([D_OK], over)}
        hasNtfy
        defaultNtfy="main"
        defaultWriting={false}
        onDefaultNtfy={() => Promise.resolve({ kind: "ok" })}
        loaded
        kindBusy={{ ids: new Set(), has: () => false, begin: () => undefined, end: () => undefined }}
        disabled={false}
        refetchKinds={() => Promise.resolve()}
      />,
    );
  }
  const many = (n: number) => Array.from({ length: n }, (_, i) => kd(i + 20, `Kind ${i + 1}`));

  it("puts the last 3 of 6 cards under More kinds (3), and the last 4 of 7 under More kinds (4)", () => {
    const first = renderCards(many(5));
    expect(first.container.querySelectorAll(".route")).toHaveLength(6);
    expect(first.container.querySelectorAll("details.morekinds .route")).toHaveLength(3);
    expect(screen.getByText("More kinds (3)")).toBeInTheDocument();
    first.unmount();
    renderCards(many(6));
    expect(screen.getByText("More kinds (4)")).toBeInTheDocument();
    expect(document.querySelectorAll("details.morekinds .route")).toHaveLength(4);
  });

  it("groups from five cards: the last 2 of 5 sit under More kinds (2)", () => {
    renderCards(many(4));
    expect(screen.getByText("More kinds (2)")).toBeInTheDocument();
    expect(document.querySelectorAll("details.morekinds .route")).toHaveLength(2);
  });

  it("does not group four cards", () => {
    renderCards(many(3));
    expect(document.querySelector("details.morekinds")).toBeNull();
    expect(screen.getByRole("radiogroup", { name: "Other kinds on ntfy" })).toBeInTheDocument();
  });

  it("withholds the own-topic link and the null note while routing settles, showing the name and hint only", () => {
    const own: Routing = { kind_rules: [{ kind_id: 20, ntfy: "own", destination_ids: [] }], date_rules: [], setup_url: GOLDEN };
    renderCards(many(1), { routing: own, settling: true });
    const c = within(screen.getByRole("radiogroup", { name: "Kind 1 on ntfy" }).closest(".route") as HTMLElement);
    expect(c.getByText("Subscribe on your phone, or these reminders won't show up there.")).toBeInTheDocument();
    expect(c.queryByRole("link")).not.toBeInTheDocument();
    expect(c.queryByText("The own topic sends nothing until you set up ntfy.")).not.toBeInTheDocument();
  });

  it("withholds the link for a kind with a write in flight", () => {
    const own: Routing = { kind_rules: [{ kind_id: 20, ntfy: "own", destination_ids: [] }], date_rules: [], setup_url: GOLDEN };
    renderCards(many(1), { routing: own, writingKinds: new Set([20]) });
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });
});

// ---- Step 5: writes, reset, keyboard ----

const D2: Destination = { id: 7, kind: "webhook", label: "hooks", hint: "Webhook ending …abc", stale: false };
const PUT = (id: number) => `PUT /api/kinds/${id}/routing`;
const DEL = (id: number) => `DELETE /api/kinds/${id}/routing`;
const KIND_IDS = [1, 2, 10, 11, 12, 3];

type Sent = { m: "PUT" | "DELETE"; id: number; body: { ntfy?: string; destination_ids?: number[] } };
let server: Routing = EMPTY;
let destList: Destination[] = [D_OK, D2];
let sent: Sent[] = [];
// Each PUT/DELETE waits for the next gate in this list (undefined = answer at once).
let gates: (Promise<void> | undefined)[] = [];
// When set, a PUT answer carries this setup_url instead of the server's.
let putSetup: string | null | undefined;

function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => {
    open = r;
  });
  return { p, open };
}

function writeRoutes(over: Routes = {}): Routes {
  const t: Routes = {
    "GET /api/routing": () => json(server),
    "GET /api/notify/destinations": () => json({ destinations: destList }),
  };
  for (const id of KIND_IDS) {
    t[PUT(id)] = async (init) => {
      const body = JSON.parse(String(init?.body));
      sent.push({ m: "PUT", id, body });
      const g = gates.shift();
      if (g !== undefined) {
        await g;
      }
      server = { ...server, kind_rules: [...server.kind_rules.filter((r) => r.kind_id !== id), { kind_id: id, ...body }] };
      return json(putSetup === undefined ? server : { ...server, setup_url: putSetup });
    };
    t[DEL(id)] = async (init) => {
      sent.push({ m: "DELETE", id, body: JSON.parse(String(init?.body)) });
      const g = gates.shift();
      if (g !== undefined) {
        await g;
      }
      server = { ...server, kind_rules: server.kind_rules.filter((r) => r.kind_id !== id) };
      return new Response(null, { status: 204 });
    };
  }
  return { ...t, ...over };
}

function mountW(
  rules: Routing["kind_rules"] = [],
  over: Routes = {},
  s: Settings = settings({ destinations: 2 }),
  kinds = KINDS,
  setup: string | null = null,
) {
  server = { ...EMPTY, kind_rules: rules, setup_url: setup };
  destList = [D_OK, D2];
  sent = [];
  gates = [];
  putSetup = undefined;
  return mount(writeRoutes(over), s, kinds);
}

const status = () => screen.getByTestId("routing-status");
const radio = (kind: string, name: string) => within(card(kind)).getByRole("radio", { name });
const box = (kind: string, name: string | RegExp) => within(card(kind)).getByRole("checkbox", { name });
const chip = (kind: string) => within(card(kind)).getByText(/^(Default|Custom)$/).textContent;
const sentCount = () => sent.length;

describe("routing card writes", () => {
  it("under StrictMode the effect's dispose then revive leaves the queue live: a change still sends its PUT", async () => {
    configure({ reactStrictMode: true });
    try {
      const { user } = mountW();
      await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
      await user.click(box("Birthday", "Webhook: hooks"));
      await waitFor(() => expect(sentCount()).toBe(1));
      await waitFor(() => expect(chip("Birthday")).toBe("Custom"));
    } finally {
      configure({ reactStrictMode: false });
    }
  });

  it("ticking a place on a Default card sends the whole rule and the card reads Custom after the answer", async () => {
    const { user } = mountW();
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await user.click(box("Birthday", "Webhook: hooks"));
    await waitFor(() => expect(chip("Birthday")).toBe("Custom"));
    expect(sent).toEqual([{ m: "PUT", id: 1, body: { ntfy: "main", destination_ids: [5] } }]);
    await waitFor(() => expect(status()).toHaveTextContent("Birthday saved."));
    expect(box("Birthday", "Webhook: hooks")).not.toBeChecked();
  });

  it("a change from Custom keeps the other picks and drops ids missing from the destinations list", async () => {
    const { user } = mountW([{ kind_id: 2, ntfy: "off", destination_ids: [5, 99] }]);
    await screen.findByRole("radiogroup", { name: "Anniversary on ntfy" });
    await user.click(radio("Anniversary", "Main topic"));
    await waitFor(() => expect(sentCount()).toBe(1));
    expect(sent[0].body).toEqual({ ntfy: "main", destination_ids: [5] });
  });

  it("unticking a Removed destination row is a write that drops it", async () => {
    const { user } = mountW([{ kind_id: 2, ntfy: "main", destination_ids: [5, 99] }]);
    await screen.findByRole("radiogroup", { name: "Anniversary on ntfy" });
    await user.click(box("Anniversary", /Removed destination/));
    await waitFor(() => expect(sentCount()).toBe(1));
    expect(sent[0].body).toEqual({ ntfy: "main", destination_ids: [5] });
  });

  it("two quick changes send two PUTs in order with the latest values and one refetch round after the last settle", async () => {
    const g = gate();
    const { user } = mountW();
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    gates = [g.p];
    await user.click(radio("Birthday", "Own topic"));
    await user.click(radio("Birthday", "No ntfy"));
    expect(radio("Birthday", "No ntfy")).toBeChecked();
    expect(sentCount()).toBe(1);
    g.open();
    await waitFor(() => expect(sentCount()).toBe(2));
    expect(sent[1].body.ntfy).toBe("off");
    await waitFor(() => expect(count("GET /api/routing")).toBe(2));
    await waitFor(() => expect(count("GET /api/notify/destinations")).toBe(2));
    await waitFor(() => expect(status()).toHaveTextContent("Birthday saved."));
    expect(radio("Birthday", "No ntfy")).toBeChecked();
    expect(count("GET /api/routing")).toBe(2);
    expect(count("GET /api/notify/destinations")).toBe(2);
  });

  it("ticking place A then place B before A is answered sends a second PUT carrying both", async () => {
    const g = gate();
    const { user } = mountW([{ kind_id: 1, ntfy: "main", destination_ids: [] }]);
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    gates = [g.p];
    await user.click(box("Birthday", "Discord: family-server"));
    await user.click(box("Birthday", "Webhook: hooks"));
    g.open();
    await waitFor(() => expect(sentCount()).toBe(2));
    expect(sent[0].body.destination_ids).toEqual([5]);
    expect(sent[1].body.destination_ids).toEqual([5, 7]);
  });

  it("a queued write is re-filtered at send time: a destination removed while the earlier PUT is in flight is absent", async () => {
    const g = gate();
    const { user } = mountW(
      [{ kind_id: 1, ntfy: "main", destination_ids: [5] }],
      {
        "DELETE /api/notify/destinations/7": () => {
          destList = [D_OK];
          return json({ settings: settings({ destinations: 1 }) });
        },
      },
    );
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    gates = [g.p];
    await user.click(radio("Birthday", "Own topic"));
    await user.click(box("Birthday", "Webhook: hooks"));
    await user.click(screen.getByRole("button", { name: "Remove destination hooks" }));
    await user.click(within(screen.getByRole("group", { name: "Remove destination hooks?" })).getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(count("DELETE /api/notify/destinations/7")).toBe(1));
    g.open();
    await waitFor(() => expect(sentCount()).toBe(2));
    expect(sent[1].body.destination_ids).toEqual([5]);
  });

  it("a destination removed while a PUT is in flight keeps the overlay during the refetch and ends on the server view", async () => {
    const g = gate();
    const { user } = mountW([], {
      "DELETE /api/notify/destinations/7": () => {
        destList = [D_OK];
        return json({ settings: settings({ destinations: 1 }) });
      },
    });
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    gates = [g.p];
    await user.click(radio("Birthday", "No ntfy"));
    await user.click(screen.getByRole("button", { name: "Remove destination hooks" }));
    await user.click(within(screen.getByRole("group", { name: "Remove destination hooks?" })).getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(count("GET /api/routing")).toBe(2));
    // The refetch answered with the old (pre-write) rules: the card still shows the choice.
    expect(radio("Birthday", "No ntfy")).toBeChecked();
    expect(chip("Birthday")).toBe("Custom");
    g.open();
    await waitFor(() => expect(count("GET /api/routing")).toBe(3));
    expect(radio("Birthday", "No ntfy")).toBeChecked();
    expect(chip("Birthday")).toBe("Custom");
  });

  it("a failed PUT drops the queued write, announces once, shows the line in the card and restores the server value", async () => {
    const g = gate();
    const failing: Handler = async (init) => {
      sent.push({ m: "PUT", id: 1, body: JSON.parse(String(init?.body)) });
      await g.p;
      return json({ error: "boom" }, 500);
    };
    const { user } = mountW([], { [PUT(1)]: failing });
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await user.click(radio("Birthday", "Own topic"));
    await user.click(radio("Birthday", "No ntfy"));
    g.open();
    await waitFor(() => expect(status()).toHaveTextContent(failureText("generic")));
    expect(sentCount()).toBe(1);
    expect(screen.getByTestId("routing-err-1")).toHaveTextContent(failureText("generic"));
    expect(screen.getByTestId("routing-err-1")).not.toHaveAttribute("role");
    expect(chip("Birthday")).toBe("Default");
    expect(radio("Birthday", "Main topic")).toBeChecked();
    await waitFor(() => expect(count("GET /api/routing")).toBe(2));
    expect(sentCount()).toBe(1);
  });
});

const nav = (name: string) => within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name });
const settleCounts = async (n: number) => {
  await waitFor(() => expect(count("GET /api/routing")).toBe(n));
  await waitFor(() => expect(count("GET /api/notify/destinations")).toBe(n));
  // Exactly n: give a stray extra refetch time to show up before the count is trusted.
  await new Promise((r) => setTimeout(r, 60));
  expect(count("GET /api/routing")).toBe(n);
  expect(count("GET /api/notify/destinations")).toBe(n);
};

describe("routing card reset", () => {
  it("Reset sends DELETE {}, shows Default at once, announces, focuses the checked radio and refetches once", async () => {
    const { user } = mountW([{ kind_id: 2, ntfy: "own", destination_ids: [5] }]);
    await screen.findByRole("radiogroup", { name: "Anniversary on ntfy" });
    await user.click(within(card("Anniversary")).getByRole("button", { name: "Reset to default" }));
    expect(chip("Anniversary")).toBe("Default");
    expect(radio("Anniversary", "Main topic")).toHaveFocus();
    await waitFor(() => expect(status()).toHaveTextContent("Anniversary is back to default."));
    expect(sent).toEqual([{ m: "DELETE", id: 2, body: {} }]);
    await settleCounts(2);
    expect(radio("Anniversary", "Main topic")).toHaveFocus();
    expect(count("GET /api/routing")).toBe(2);
    expect(count("GET /api/notify/destinations")).toBe(2);
  });

  it("Reset during an in-flight PUT with a queued change drops the queued PUT, runs after the PUT and never flips back", async () => {
    const g = gate();
    const { user } = mountW([{ kind_id: 1, ntfy: "main", destination_ids: [5, 7] }]);
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    gates = [g.p];
    await user.click(radio("Birthday", "Own topic"));
    await user.click(box("Birthday", "Webhook: hooks"));
    await user.click(within(card("Birthday")).getByRole("button", { name: "Reset to default" }));
    expect(chip("Birthday")).toBe("Default");
    expect(sent.map((s) => s.m)).toEqual(["PUT"]);
    g.open();
    await waitFor(() => expect(sent.map((s) => s.m)).toEqual(["PUT", "DELETE"]));
    await waitFor(() => expect(status()).toHaveTextContent("Birthday is back to default."));
    expect(chip("Birthday")).toBe("Default");
    expect(screen.queryByText("Birthday saved.")).not.toBeInTheDocument();
    await settleCounts(2);
    expect(count("GET /api/routing")).toBe(2);
    expect(chip("Birthday")).toBe("Default");
  });

  it("a failed DELETE drops the overlay, announces the failure once and keeps focus on the checked radio", async () => {
    const { user } = mountW([{ kind_id: 2, ntfy: "own", destination_ids: [5] }], { [DEL(2)]: () => json({}, 500) });
    await screen.findByRole("radiogroup", { name: "Anniversary on ntfy" });
    await user.click(within(card("Anniversary")).getByRole("button", { name: "Reset to default" }));
    await waitFor(() => expect(status()).toHaveTextContent(failureText("generic")));
    expect(chip("Anniversary")).toBe("Custom");
    expect(radio("Anniversary", "Own topic")).toBeChecked();
    expect(radio("Anniversary", "Own topic")).toHaveFocus();
    expect(screen.getByTestId("routing-err-2")).toHaveTextContent(failureText("generic"));
  });

  it("a rule change after a Reset runs after the DELETE as a queued PUT and the card ends on the changed rule", async () => {
    const g = gate();
    const { user } = mountW([{ kind_id: 2, ntfy: "main", destination_ids: [5] }]);
    await screen.findByRole("radiogroup", { name: "Anniversary on ntfy" });
    gates = [g.p];
    await user.click(within(card("Anniversary")).getByRole("button", { name: "Reset to default" }));
    await user.click(radio("Anniversary", "Own topic"));
    expect(sentCount()).toBe(1);
    g.open();
    await waitFor(() => expect(sent.map((s) => s.m)).toEqual(["DELETE", "PUT"]));
    expect(sent[1].body).toEqual({ ntfy: "own", destination_ids: [5, 7] });
    await waitFor(() => expect(status()).toHaveTextContent(/Anniversary now uses its own topic/));
    expect(chip("Anniversary")).toBe("Custom");
    expect(radio("Anniversary", "Own topic")).toBeChecked();
  });
});

describe("routing card failures and teardown", () => {
  it("a session failure clears the queue, reaches App once with no refetch and nothing is sent afterwards", async () => {
    const g = gate();
    const expired: Handler = async (init) => {
      sent.push({ m: "PUT", id: 1, body: JSON.parse(String(init?.body)) });
      await g.p;
      return new Response("<html>login</html>", { status: 401, headers: { "Content-Type": "text/html" } });
    };
    const { user } = mountW([], { [PUT(1)]: expired });
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await user.click(radio("Birthday", "Own topic"));
    await user.click(radio("Birthday", "No ntfy"));
    g.open();
    await screen.findByText("Your sign-in has expired.");
    await waitFor(() => expect(chip("Birthday")).toBe("Default"));
    expect(sentCount()).toBe(1);
    expect(count("GET /api/routing")).toBe(1);
    expect(count("GET /api/notify/destinations")).toBe(1);
  });

  it("an unauthenticated answer reaches App as such, also when it settles after leaving Settings", async () => {
    const g = gate();
    const denied: Handler = async (init) => {
      sent.push({ m: "PUT", id: 1, body: JSON.parse(String(init?.body)) });
      await g.p;
      return json({ error: "unauthenticated" }, 401);
    };
    const { user } = mountW([], { [PUT(1)]: denied });
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await user.click(radio("Birthday", "Own topic"));
    await user.click(nav("Dates"));
    g.open();
    await screen.findByText("We couldn't confirm your sign-in.");
    expect(count("GET /api/routing")).toBe(1);
  });

  it("kind_not_found drops the queue, announces, refetches kinds and routing and focuses the heading", async () => {
    const g = gate();
    const gone: Handler = async (init) => {
      sent.push({ m: "PUT", id: 1, body: JSON.parse(String(init?.body)) });
      await g.p;
      return json({ error: "kind_not_found" }, 404);
    };
    const { user } = mountW([], { [PUT(1)]: gone });
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    const kindsBefore = count("GET /api/kinds");
    await user.click(radio("Birthday", "Own topic"));
    await user.click(radio("Birthday", "No ntfy"));
    g.open();
    await waitFor(() => expect(status()).toHaveTextContent(failureText("kind_not_found")));
    expect(count("GET /api/kinds")).toBe(kindsBefore + 1);
    expect(screen.getByRole("heading", { name: "Where each kind goes" })).toHaveFocus();
    await settleCounts(2);
    expect(sentCount()).toBe(1);
  });

  it("destination_not_found announces its message and reloads both lists through the last-settle refetch", async () => {
    const { user } = mountW([], { [PUT(1)]: () => json({ error: "destination_not_found" }, 404) });
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await user.click(radio("Birthday", "Own topic"));
    await waitFor(() => expect(status()).toHaveTextContent(failureText("destination_not_found")));
    await settleCounts(2);
  });

  it("leaving Settings discards an unsent queued write; the in-flight request still settles with one refetch", async () => {
    const g = gate();
    const { user } = mountW();
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    gates = [g.p];
    await user.click(radio("Birthday", "Own topic"));
    await user.click(radio("Birthday", "No ntfy"));
    await user.click(nav("Dates"));
    g.open();
    await settleCounts(2);
    expect(sentCount()).toBe(1);
    expect(count("GET /api/routing")).toBe(2);
  });

  it("answers for two kinds out of order never regress the other card and end with one refetch round", async () => {
    const g1 = gate();
    const g2 = gate();
    const { user } = mountW();
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    gates = [g1.p, g2.p];
    await user.click(radio("Birthday", "No ntfy"));
    await user.click(radio("Anniversary", "Own topic"));
    g2.open();
    await waitFor(() => expect(chip("Anniversary")).toBe("Custom"));
    expect(count("GET /api/routing")).toBe(1);
    expect(radio("Birthday", "No ntfy")).toBeChecked();
    g1.open();
    await settleCounts(2);
    expect(radio("Birthday", "No ntfy")).toBeChecked();
    expect(radio("Anniversary", "Own topic")).toBeChecked();
    expect(chip("Birthday")).toBe("Custom");
    expect(count("GET /api/routing")).toBe(2);
  });

  it("a failed PUT in the card stays through another kind's dispatch and success and clears on its own next dispatch", async () => {
    const g2 = gate();
    let n = 0;
    const flaky: Handler = async (init) => {
      sent.push({ m: "PUT", id: 1, body: JSON.parse(String(init?.body)) });
      return ++n === 1 ? json({}, 500) : json({ ...server, kind_rules: [{ kind_id: 1, ...JSON.parse(String(init?.body)) }] });
    };
    const { user } = mountW([], { [PUT(1)]: flaky });
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await user.click(radio("Birthday", "Own topic"));
    await waitFor(() => expect(screen.getByTestId("routing-err-1")).toHaveTextContent(failureText("generic")));
    expect(status()).toHaveTextContent(failureText("generic"));
    gates = [g2.p];
    await user.click(radio("Anniversary", "No ntfy"));
    expect(status()).toHaveTextContent("");
    expect(screen.getByTestId("routing-err-1")).toBeInTheDocument();
    g2.open();
    await waitFor(() => expect(status()).toHaveTextContent("Anniversary saved."));
    expect(screen.getByTestId("routing-err-1")).toBeInTheDocument();
    await user.click(radio("Birthday", "No ntfy"));
    await waitFor(() => expect(screen.queryByTestId("routing-err-1")).not.toBeInTheDocument());
  });
});

describe("routing card announcements and own-topic link", () => {
  it("empties the routing-status region at dispatch so two identical saves each announce", async () => {
    const g = gate();
    const { user } = mountW([{ kind_id: 2, ntfy: "main", destination_ids: [5] }]);
    await screen.findByRole("radiogroup", { name: "Anniversary on ntfy" });
    await user.click(box("Anniversary", "Webhook: hooks"));
    await waitFor(() => expect(status()).toHaveTextContent("Anniversary saved."));
    gates = [g.p];
    await user.click(box("Anniversary", "Webhook: hooks"));
    expect(status()).toHaveTextContent("");
    g.open();
    await waitFor(() => expect(status()).toHaveTextContent("Anniversary saved."));
  });

  it("choosing Own topic announces the subscribe hint, or the sends-nothing text without an ntfy id", async () => {
    const first = mountW();
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await first.user.click(radio("Birthday", "Own topic"));
    await waitFor(() => expect(status()).toHaveTextContent("Birthday now uses its own topic. Subscribe on the setup page."));
    first.unmount();
    const second = mountW([], {}, settings({ ntfy: false, destinations: 2 }));
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await second.user.click(radio("Birthday", "Own topic"));
    await waitFor(() =>
      expect(status()).toHaveTextContent("Birthday now uses its own topic. It sends nothing until you set up ntfy."),
    );
  });

  it("shows the topic name and hint but no link and no null note while the PUT and the settle refetch are pending", async () => {
    const getGate = gate();
    let holdGet = false;
    const { user } = mountW([], {
      "GET /api/routing": async () => {
        if (holdGet) {
          await getGate.p;
        }
        return json(server);
      },
    }, settings({ destinations: 2 }), KINDS, GOLDEN);
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    holdGet = true;
    await user.click(radio("Birthday", "Own topic"));
    await waitFor(() => expect(count("GET /api/routing")).toBe(2));
    const c = within(card("Birthday"));
    expect(c.getByText("Subscribe on your phone, or these reminders won't show up there.")).toBeInTheDocument();
    expect(c.queryByRole("link")).not.toBeInTheDocument();
    expect(c.queryByText("The own topic sends nothing until you set up ntfy.")).not.toBeInTheDocument();
    getGate.open();
    const link = await within(card("Birthday")).findByRole("link", { name: "Subscribe on the setup page" });
    expect(link.getAttribute("href") === GOLDEN).toBe(true);
  });

  it("a per-kind PUT answer never changes setup_url: the link comes from the last-settle refetch", async () => {
    const g1 = gate();
    const g2 = gate();
    const { user } = mountW([], {}, settings({ destinations: 2 }), KINDS, GOLDEN);
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    putSetup = "https://old.example/setup";
    gates = [g1.p, g2.p];
    await user.click(radio("Birthday", "Own topic"));
    await user.click(radio("Anniversary", "Own topic"));
    g2.open();
    g1.open();
    await settleCounts(2);
    const link = await within(card("Birthday")).findByRole("link", { name: "Subscribe on the setup page" });
    expect(link.getAttribute("href") === GOLDEN).toBe(true);
    expect(document.querySelector('a[href="https://old.example/setup"]')).toBeNull();
  });

  it("with ntfy false and no setup_url an Own topic shows the null note", async () => {
    mountW([{ kind_id: 2, ntfy: "own", destination_ids: [] }], {}, settings({ ntfy: false, destinations: 2 }));
    await screen.findByRole("radiogroup", { name: "Anniversary on ntfy" });
    expect(within(card("Anniversary")).getByText("The own topic sends nothing until you set up ntfy.")).toBeInTheDocument();
  });
});

describe("routing card keyboard", () => {
  async function focused(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.click(radio("Birthday", name));
  }

  it("ArrowRight, wrap, ArrowLeft, Home and End each select and send one PUT", async () => {
    const { user } = mountW();
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await focused(user, "Main topic");
    await user.keyboard("{ArrowRight}");
    await waitFor(() => expect(sentCount()).toBe(1));
    expect(sent[0].body.ntfy).toBe("own");
    expect(radio("Birthday", "Own topic")).toHaveFocus();
    await waitFor(() => expect(status()).toHaveTextContent(/Birthday now uses its own topic/));
    await user.keyboard("{ArrowRight}");
    await waitFor(() => expect(sentCount()).toBe(2));
    expect(sent[1].body.ntfy).toBe("off");
    expect(radio("Birthday", "No ntfy")).toHaveFocus();
    await waitFor(() => expect(status()).toHaveTextContent("Birthday saved."));
    await user.keyboard("{ArrowLeft}");
    await waitFor(() => expect(sentCount()).toBe(3));
    expect(sent[2].body.ntfy).toBe("own");
    await waitFor(() => expect(radio("Birthday", "Own topic")).toBeChecked());
    await user.keyboard("{Home}");
    await waitFor(() => expect(sentCount()).toBe(4));
    expect(sent[3].body.ntfy).toBe("off");
    await waitFor(() => expect(radio("Birthday", "No ntfy")).toBeChecked());
    await user.keyboard("{End}");
    await waitFor(() => expect(sentCount()).toBe(5));
    expect(sent[4].body.ntfy).toBe("own");
  });

  it("ArrowDown moves to the next choice and ArrowUp to the previous", async () => {
    const { user } = mountW();
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await focused(user, "Main topic");
    await user.keyboard("{ArrowDown}");
    await waitFor(() => expect(sentCount()).toBe(1));
    expect(sent[0].body.ntfy).toBe("own");
    await waitFor(() => expect(radio("Birthday", "Own topic")).toBeChecked());
    await user.keyboard("{ArrowUp}");
    await waitFor(() => expect(sentCount()).toBe(2));
    expect(sent[1].body.ntfy).toBe("main");
  });

  it("two quick arrow presses send two PUTs and announce only the last choice", async () => {
    const { user } = mountW();
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await focused(user, "Main topic");
    const g = gate();
    gates = [g.p];
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(sentCount()).toBe(1);
    g.open();
    await waitFor(() => expect(sentCount()).toBe(2));
    expect(sent.map((s) => s.body.ntfy)).toEqual(["own", "off"]);
    await waitFor(() => expect(status()).toHaveTextContent("Birthday saved."));
    await settleCounts(2);
    expect(screen.queryByText(/now uses its own topic/)).not.toBeInTheDocument();
  });
});

describe("routing write gate", () => {
  const notBusy = { ids: new Set<number>(), has: () => false, begin: () => undefined, end: () => undefined };
  const hook = {
    beginWrite: vi.fn((key: RuleKey) => ({ key, seq: 1 })),
    endWrite: vi.fn(),
    adopt: vi.fn(),
    dropRule: vi.fn(),
  };
  const ui = {
    overlay: vi.fn(),
    announce: vi.fn(),
    clearStatus: vi.fn(),
    ruleErr: vi.fn(),
    clearAllErrs: vi.fn(),
    focusCard: vi.fn(),
    ruleGone: vi.fn(),
  };
  const queue = (over: Partial<QueueCtx>) =>
    new RuleQueue(
      () => ({
        dests: [D_OK],
        routing: EMPTY,
        disabled: false,
        kindBusy: notBusy,
        writingKinds: new Set<number>(),
        writingDates: new Set<number>(),
        passed: false,
        hasNtfy: true,
        defaultNtfy: "main",
        defaultWriting: false,
        hook,
        kindName: () => "Birthday",
        ...over,
      }),
      ui,
      kindAdapter,
    );

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json(EMPTY))));
    hook.beginWrite.mockClear();
  });

  it("sends nothing while dests is null, disabled, the kind is busy or busy from a request this queue did not start", () => {
    const change = (b: { ntfy: "off" | "main" | "own"; destination_ids: number[] }) => ({ ...b, ntfy: "own" as const });
    queue({ dests: null }).submitRule(1, change);
    queue({ disabled: true }).submitRule(1, change);
    queue({ kindBusy: { ...notBusy, has: (id: number) => id === 1 } }).submitRule(1, change);
    queue({ writingKinds: new Set([1]) }).submitRule(1, change);
    queue({ defaultWriting: true }).submitRule(1, change);
    queue({ dests: null }).submitReset(1);
    expect(hook.beginWrite).not.toHaveBeenCalled();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("sends once when nothing gates it", async () => {
    queue({}).submitRule(1, (b) => ({ ...b, ntfy: "own" }));
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalledTimes(1));
    expect(hook.beginWrite).toHaveBeenCalledTimes(1);
  });

  function renderGated(over: { busy?: boolean; disabled?: boolean }) {
    return render(
      <RoutingSettings
        kinds={KINDS}
        routingInfo={routingStub([D_OK])}
        hasNtfy
        defaultNtfy="main"
        defaultWriting={false}
        onDefaultNtfy={() => Promise.resolve({ kind: "ok" })}
        loaded
        kindBusy={{ ...notBusy, has: (id: number) => over.busy === true && id === 1 }}
        disabled={over.disabled === true}
        refetchKinds={() => Promise.resolve()}
      />,
    );
  }

  it("a click and an arrow key on a kind in kindBusy send no PUT and its controls are aria-disabled", async () => {
    const user = userEvent.setup();
    renderGated({ busy: true });
    const r = within(radios("Birthday")).getByRole("radio", { name: "Main topic" });
    expect(r).toHaveAttribute("aria-disabled", "true");
    expect(within(radios("Anniversary")).getByRole("radio", { name: "Main topic" })).not.toHaveAttribute("aria-disabled");
    await user.click(within(radios("Birthday")).getByRole("radio", { name: "Own topic" }));
    await user.click(r);
    await user.keyboard("{ArrowRight}");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("a click and an arrow key send nothing while disabled", async () => {
    const user = userEvent.setup();
    renderGated({ disabled: true });
    const r = within(radios("Birthday")).getByRole("radio", { name: "Main topic" });
    await user.click(within(radios("Birthday")).getByRole("radio", { name: "Own topic" }));
    await user.click(r);
    await user.keyboard("{ArrowRight}{Home}");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});

describe("destination changes refetch", () => {
  const confirmRemove = async (user: ReturnType<typeof userEvent.setup>, label: string) => {
    await user.click(await screen.findByRole("button", { name: `Remove destination ${label}` }));
    await user.click(within(screen.getByRole("group", { name: `Remove destination ${label}?` })).getByRole("button", { name: "Yes, remove" }));
  };

  it("a Settings mount triggers no further GET", async () => {
    mountW();
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    expect(count("GET /api/routing")).toBe(1);
    expect(count("GET /api/notify/destinations")).toBe(1);
  });

  it("an add triggers one further GET of each list", async () => {
    const { user } = mountW([], { "POST /api/notify/destinations": CREATED(9, "Extra") });
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await fillAdd(user, "Extra", "https://example.com/hook");
    await settleCounts(2);
    expect(count("GET /api/routing")).toBe(2);
    expect(count("GET /api/notify/destinations")).toBe(2);
  });

  it("a removal triggers one further GET of each list", async () => {
    const { user } = mountW([], {
      "DELETE /api/notify/destinations/7": () => {
        destList = [D_OK];
        return json({ settings: settings({ destinations: 1 }) });
      },
    });
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await confirmRemove(user, "hooks");
    await settleCounts(2);
    expect(screen.queryByRole("checkbox", { name: "Webhook: hooks" })).not.toBeInTheDocument();
  });

  it("a stale-changing check triggers one further GET of each list; a check that leaves stale unchanged triggers none", async () => {
    let fresh = true;
    const { user } = mountW([], {
      "GET /api/notify/destinations": () => json({ destinations: [D_OK, fresh ? { ...D_STALE, stale: false } : D_STALE] }),
      "POST /api/notify/destinations/6/check": () =>
        json({ destination: fresh ? { ...D_STALE, stale: false } : D_STALE, settings: settings({ destinations: 2 }) }),
    });
    fresh = false;
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    const check = await screen.findByRole("button", { name: "Check again: old-server" });
    await user.click(check);
    await waitFor(() => expect(screen.getByTestId("destinations-status")).toHaveTextContent("old-server still can't be reached"));
    expect(count("GET /api/routing")).toBe(1);
    expect(count("GET /api/notify/destinations")).toBe(1);
    fresh = true;
    await user.click(await screen.findByRole("button", { name: "Check again: old-server" }));
    await settleCounts(2);
  });

  it("a destination removed here is not brought back by a lagging server answer, in the card or elsewhere", async () => {
    const { user } = mountW([], { "DELETE /api/notify/destinations/7": () => json({ settings: settings({ destinations: 1 }) }) });
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    await confirmRemove(user, "hooks");
    await settleCounts(2);
    expect(screen.queryByRole("checkbox", { name: "Webhook: hooks" })).not.toBeInTheDocument();
    expect(screen.queryByText("Webhook: hooks")).not.toBeInTheDocument();
  });
});

describe("More kinds with writes", () => {
  it("stays open with focus intact when a write clears the card's nowhere note", async () => {
    const five = [kd(1, "Birthday"), kd(2, "Anniversary"), kd(10, "Renewal"), kd(11, "Pet"), kd(12, "Move")];
    const { user } = mountW([{ kind_id: 11, ntfy: "main", destination_ids: [99] }], {}, settings({ ntfy: false, destinations: 2 }), five);
    await screen.findByRole("radiogroup", { name: "Pet on ntfy" });
    const details = () => section().querySelector("details.morekinds") as HTMLDetailsElement;
    await waitFor(() => expect(details().open).toBe(true));
    expect(within(card("Pet")).getByText(/Pet reminders have nowhere to go/)).toBeInTheDocument();
    await user.click(box("Pet", "Discord: family-server"));
    await waitFor(() => expect(within(card("Pet")).queryByText(/nowhere to go/)).not.toBeInTheDocument());
    expect(details().open).toBe(true);
    expect(box("Pet", "Discord: family-server")).toHaveFocus();
  });
});

describe("routing cards across a Settings remount and at 390px", () => {
  it("a kind with a request from before the remount is aria-disabled and sends nothing until it settles", async () => {
    const g = gate();
    const { user } = mountW();
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    gates = [g.p];
    await user.click(radio("Birthday", "Own topic"));
    await user.click(nav("Dates"));
    await user.click(nav("Settings"));
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    expect(radio("Birthday", "No ntfy")).toHaveAttribute("aria-disabled", "true");
    await user.click(radio("Birthday", "No ntfy"));
    expect(sentCount()).toBe(1);
    g.open();
    await waitFor(() => expect(radio("Birthday", "No ntfy")).not.toHaveAttribute("aria-disabled"));
    await user.click(radio("Birthday", "No ntfy"));
    await waitFor(() => expect(sentCount()).toBe(2));
  });

  it("renders the cards with named controls on a narrow screen", async () => {
    vi.stubGlobal("matchMedia", (q: string) => ({
      matches: true,
      media: q,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }));
    mountW([{ kind_id: 2, ntfy: "own", destination_ids: [5] }]);
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    expect(radio("Birthday", "Main topic")).toBeChecked();
    expect(box("Anniversary", "Discord: family-server")).toBeChecked();
    expect(within(card("Anniversary")).getByRole("button", { name: "Reset to default" })).toBeEnabled();
  });
});
