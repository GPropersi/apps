import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Destination, Routing, Settings } from "./api";
import { failureText } from "./messages";
import { withEmptyShares, withNotes } from "./test-helpers";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const EMAIL = "alex@example.com";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(withNotes(body)), { status, headers: { "Content-Type": "application/json" } });
}
function html(status: number): Response {
  return new Response("<html>edge</html>", { status, headers: { "Content-Type": "text/html" } });
}

const SETTINGS: Settings = {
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
  destinations: 2,
  stale_destinations: 0,
};

const D_OK: Destination = { id: 5, kind: "discord", label: "family-server", hint: "Webhook ending k3Q", stale: false };
const D_HOOK: Destination = { id: 7, kind: "webhook", label: "hooks", hint: "Webhook ending abc", stale: false };
const D_STALE: Destination = { id: 6, kind: "webhook", label: "old-server", hint: "Webhook ending x9Z", stale: true };
const EMPTY: Routing = { kind_rules: [], date_rules: [], setup_url: null };

const BIRTHDAY_KIND = { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true };
const ANNIV_KIND = { id: 2, name: "Anniversary", built_in: true, tint: 1, gift_ideas: true, notes: true };
const KINDS = [
  { ...BIRTHDAY_KIND, date_count: 0 },
  { ...ANNIV_KIND, date_count: 0 },
];

function bd(id: number, name: string, over: Partial<Birthday> = {}): Birthday {
  return {
    id,
    name,
    month: 12,
    day: 25,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: EMAIL,
    reminder_offsets: [7],
    kind: BIRTHDAY_KIND,
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
    ...over,
  };
}

const SAM = bd(1, "Sam Rivera");
const ANNIV = bd(2, "Our Anniversary", { kind: ANNIV_KIND });
const ZED = bd(3, "Zed Young", { is_mine: false, owner_email: "pat@example.com", kind_source: "default" });
const NONE = bd(4, "No Offsets", { reminder_offsets: [] });
const LIST = [SAM, ANNIV, ZED, NONE];

let calls: string[] = [];
let server: Routing = EMPTY;
let destList: Destination[] = [D_OK, D_HOOK];
let sent: { m: string; id: number; body: { ntfy?: string; destination_ids?: number[] } }[] = [];

function writeRoutes(): Routes {
  const t: Routes = {
    "GET /api/routing": () => json(server),
    "GET /api/notify/destinations": () => json({ destinations: destList }),
  };
  for (const b of LIST) {
    t[`GET /api/birthdays/${b.id}`] = () => json({ birthday: b, shares: b.is_mine ? [] : undefined, gifts: [] });
    t[`PUT /api/birthdays/${b.id}/routing`] = (init) => {
      const body = JSON.parse(String(init?.body));
      sent.push({ m: "PUT", id: b.id, body });
      server = { ...server, date_rules: [...server.date_rules.filter((r) => r.birthday_id !== b.id), { birthday_id: b.id, ...body }] };
      return json(server);
    };
    t[`DELETE /api/birthdays/${b.id}/routing`] = (init) => {
      sent.push({ m: "DELETE", id: b.id, body: JSON.parse(String(init?.body)) });
      server = { ...server, date_rules: server.date_rules.filter((r) => r.birthday_id !== b.id) };
      return new Response(null, { status: 204 });
    };
  }
  return t;
}

function mount(
  at: string,
  rules: Partial<Routing> = {},
  over: Routes = {},
  settings: Settings = SETTINGS,
  dests: Destination[] = [D_OK, D_HOOK],
) {
  calls = [];
  sent = [];
  server = { ...EMPTY, ...rules };
  destList = dests;
  const table: Routes = {
    ...withEmptyShares({}),
    "GET /api/me": () => json({ email: EMAIL, settings }),
    "GET /api/birthdays": () => json({ birthdays: LIST }),
    "GET /api/kinds": () => json({ kinds: KINDS }),
    ...writeRoutes(),
    ...over,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const h = table[key];
      return Promise.resolve(h ? h(init) : html(404));
    }),
  );
  window.history.replaceState(null, "", at);
  return { user: userEvent.setup(), ...render(<App />) };
}

const count = (key: string) => calls.filter((c) => c === key).length;
const live = () => screen.getByTestId("detail-live");
const TRIGGER = "Choose different places for this date";
const trigger = () => screen.getByRole("button", { name: TRIGGER });
// The override block, found by its heading text ("Anniversary goes to" or "This date goes to").
const block = async (name: string | RegExp) => screen.findByRole("group", { name });
const radio = (name: string) => screen.getByRole("radio", { name });
const box = (name: string | RegExp) => screen.getByRole("checkbox", { name });
const chipText = (g: HTMLElement) => within(g).getByText(/^(Default|Custom)$/).textContent;
const summary = (g: HTMLElement) => g.querySelector(".kindgoes")?.textContent ?? "";

async function openCard(user: ReturnType<typeof userEvent.setup>, name: string | RegExp = "Anniversary goes to") {
  const g = await block(name);
  await user.click(within(g).getByRole("button", { name: TRIGGER }));
  await screen.findByRole("radiogroup", { name: "This date on ntfy" });
  return g;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 16, 12, 0, 0));
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "#/");
});

describe("the Kind goes to summary", () => {
  it("names the kind and the inherited places on a Default date", async () => {
    mount("#/b/2");
    const g = await block("Anniversary goes to");
    await waitFor(() => expect(summary(g)).toBe("Main topic, Discord: family-server, Webhook: hooks"));
    expect(chipText(g)).toBe("Default");
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
  });

  it("a Default date inherits an off default_ntfy: no Main topic in the summary", async () => {
    mount("#/b/2", {}, {}, { ...SETTINGS, default_ntfy: "off" });
    const g = await block("Anniversary goes to");
    await waitFor(() => expect(summary(g)).toBe("Discord: family-server, Webhook: hooks"));
    expect(chipText(g)).toBe("Default");
  });

  it("shows a Custom kind rule as the inherited summary", async () => {
    mount("#/b/2", { kind_rules: [{ kind_id: 2, ntfy: "own", destination_ids: [5] }] });
    const g = await block("Anniversary goes to");
    await waitFor(() => expect(summary(g)).toBe("Own topic (Anniversary), Discord: family-server"));
    expect(chipText(g)).toBe("Default");
  });

  it("a deliberate mute on the kind reads Nowhere and the card shows the mute note", async () => {
    const { user } = mount("#/b/2", { kind_rules: [{ kind_id: 2, ntfy: "off", destination_ids: [] }] });
    const g = await block("Anniversary goes to");
    await waitFor(() => expect(summary(g)).toBe("Nowhere: reminders for this date are off"));
    expect(chipText(g)).toBe("Default");
    await user.click(trigger());
    expect(await screen.findByText(/Reminders for this date are off: nothing is picked/)).toBeInTheDocument();
    expect(screen.queryByText(/nowhere to go yet/)).toBeNull();
  });

  it("owner and recipient both get the block", async () => {
    const first = mount("#/b/3");
    expect(await block("Birthday goes to")).toBeInTheDocument();
    first.unmount();
    mount("#/b/1");
    expect(await block("Birthday goes to")).toBeInTheDocument();
  });
});

describe("the empty-offsets hint", () => {
  const HINT = "No reminders are on for this date, so these choices apply once you turn one on.";

  it("shows once above the block when no reminders are on, and the controls stay usable", async () => {
    const { user } = mount("#/b/4");
    await block("Birthday goes to");
    expect(screen.getAllByText(HINT).length).toBe(1);
    await user.click(trigger());
    expect(await screen.findByRole("radiogroup", { name: "This date on ntfy" })).toBeInTheDocument();
    expect(screen.getAllByText(HINT).length).toBe(1);
  });

  it("is absent when a reminder is on", async () => {
    mount("#/b/1");
    await block("Birthday goes to");
    expect(screen.queryByText(HINT)).toBeNull();
  });
});

describe("the disclosure", () => {
  it("opening sets aria-expanded and focuses the checked radio; closing returns focus to the trigger", async () => {
    const { user } = mount("#/b/2");
    await openCard(user);
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    expect(trigger()).toHaveAttribute("aria-controls", "dt-route");
    expect(document.getElementById("dt-route") !== null).toBe(true);
    await waitFor(() => expect(radio("Main topic")).toHaveFocus());
    await user.click(trigger());
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById("dt-route")).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it("with no date rule under a kind with a Custom kind rule the card equals that rule while the chip says Default", async () => {
    const { user } = mount("#/b/2", { kind_rules: [{ kind_id: 2, ntfy: "main", destination_ids: [7] }] });
    const g = await openCard(user);
    expect(radio("Main topic")).toBeChecked();
    expect(box("Webhook: hooks")).toBeChecked();
    expect(box("Discord: family-server")).not.toBeChecked();
    expect(within(g).getAllByText("Default").length).toBe(2);
  });

  it("a stopped-working destination is not ticked, not summarized and not in the first write", async () => {
    const { user } = mount("#/b/2", {}, {}, SETTINGS, [D_OK, D_STALE]);
    const g = await openCard(user);
    expect(box(/old-server/)).not.toBeChecked();
    expect(box("Discord: family-server")).toBeChecked();
    expect(summary(g)).toBe("Main topic, Discord: family-server");
    await user.click(radio("No ntfy"));
    await waitFor(() => expect(sent.length).toBe(1));
    expect(sent[0].body).toEqual({ ntfy: "off", destination_ids: [5] });
  });
});

describe("per-date rule writes", () => {
  it("ticking a place on a Default card sends the whole rule, shows Custom and announces saved", async () => {
    const { user } = mount("#/b/2");
    await openCard(user);
    await user.click(box("Webhook: hooks"));
    await waitFor(() => expect(sent.length).toBe(1));
    expect(sent[0]).toEqual({ m: "PUT", id: 2, body: { ntfy: "main", destination_ids: [5] } });
    const g = await block("This date goes to");
    expect(chipText(g.querySelector(".rhead") as HTMLElement)).toBe("Custom");
    await waitFor(() => expect(live()).toHaveTextContent("This date saved."));
    expect(box("Webhook: hooks")).not.toBeChecked();
    expect(count("PUT /api/birthdays/2/routing")).toBe(1);
  });

  it("Own topic names the date's kind, never This date, and announces the own topic", async () => {
    const { user } = mount("#/b/2");
    await openCard(user);
    await user.click(radio("Own topic"));
    await waitFor(() => expect(sent.length).toBe(1));
    expect(sent[0].body).toEqual({ ntfy: "own", destination_ids: [5, 7] });
    const topic = document.querySelector("#dt-route .topic") as HTMLElement;
    expect(within(topic).getByText("Anniversary", { selector: "b" })).toBeInTheDocument();
    expect(within(topic).queryByText("This date", { selector: "b" })).toBeNull();
    expect(topic.textContent?.startsWith("Own topic: Anniversary")).toBe(true);
    await waitFor(() => expect(live()).toHaveTextContent("This date now uses the Anniversary own topic. Subscribe on the setup page."));
  });

  it("Reset sends DELETE, shows Default and parks focus on the checked radio", async () => {
    const { user } = mount("#/b/2", { date_rules: [{ birthday_id: 2, ntfy: "own", destination_ids: [5] }] });
    await openCard(user, "This date goes to");
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await waitFor(() => expect(sent.length).toBe(1));
    expect(sent[0]).toEqual({ m: "DELETE", id: 2, body: {} });
    const g = await block("Anniversary goes to");
    await waitFor(() => expect(within(g).queryByRole("button", { name: "Reset to default" })).toBeNull());
    expect(within(g).getAllByText("Default").length).toBe(2);
    await waitFor(() => expect(radio("Main topic")).toHaveFocus());
    await waitFor(() => expect(live()).toHaveTextContent("This date is back to default."));
  });

  it("invalid_rule shows its message and reverts the card to the last saved rule", async () => {
    const { user } = mount("#/b/2", {}, { "PUT /api/birthdays/2/routing": () => json({ error: "invalid_rule" }, 400) });
    await openCard(user);
    await user.click(radio("Own topic"));
    await waitFor(() => expect(screen.getByTestId("routing-err-date")).toHaveTextContent(failureText("invalid_rule")));
    expect(radio("Main topic")).toBeChecked();
    expect(radio("Own topic")).not.toBeChecked();
    expect(box("Discord: family-server")).toBeChecked();
    expect(box("Webhook: hooks")).toBeChecked();
  });

  it("destination_not_found shows its message and refetches the destinations", async () => {
    const { user } = mount("#/b/2", {}, { "PUT /api/birthdays/2/routing": () => json({ error: "destination_not_found" }, 400) });
    await openCard(user);
    expect(count("GET /api/notify/destinations")).toBe(1);
    await user.click(box("Webhook: hooks"));
    await waitFor(() => expect(screen.getByTestId("routing-err-date")).toHaveTextContent(failureText("destination_not_found")));
    await waitFor(() => expect(count("GET /api/notify/destinations")).toBe(2));
    expect(box("Webhook: hooks")).toBeChecked();
  });

  it("a rule saved here is that date's rule after leaving and returning, and the list banner agrees", async () => {
    const settings = { ...SETTINGS, ntfy: false };
    const { user } = mount("#/birthdays", {}, {}, settings, [D_STALE]);
    expect(await screen.findByText("Some reminders have nowhere to go:")).toBeInTheDocument();
    act(() => {
      window.location.hash = "#/b/1";
    });
    await openCard(user, "Birthday goes to");
    await user.click(radio("No ntfy"));
    await waitFor(() => expect(sent.length).toBe(1));
    expect(sent[0].body).toEqual({ ntfy: "off", destination_ids: [] });
    await block("This date goes to");
    act(() => {
      window.location.hash = "#/birthdays";
    });
    await waitFor(() => expect(screen.queryByText("Some reminders have nowhere to go:")).toBeNull());
    act(() => {
      window.location.hash = "#/b/1";
    });
    const g = await block("This date goes to");
    expect(chipText(g.querySelector(".rhead") as HTMLElement)).toBe("Custom");
    expect(summary(g)).toBe("Nowhere: reminders for this date are off");
  });

  it("not_found on the rule PUT shows the not-found panel", async () => {
    const { user } = mount("#/b/2", {}, { "PUT /api/birthdays/2/routing": () => json({ error: "not_found" }, 404) });
    await openCard(user);
    await user.click(radio("No ntfy"));
    expect(await screen.findByText("That date isn't here.")).toBeInTheDocument();
  });

  it("not_found on the Reset DELETE shows the not-found panel", async () => {
    const { user } = mount(
      "#/b/2",
      { date_rules: [{ birthday_id: 2, ntfy: "own", destination_ids: [5] }] },
      { "DELETE /api/birthdays/2/routing": () => json({ error: "not_found" }, 404) },
    );
    await openCard(user, "This date goes to");
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(await screen.findByText("That date isn't here.")).toBeInTheDocument();
  });
});

describe("blocked states", () => {
  it("a locked session disables the trigger and the card sends nothing more", async () => {
    const { user } = mount("#/b/2", {}, { "PUT /api/birthdays/2/routing": () => html(200) });
    await openCard(user);
    await user.click(radio("No ntfy"));
    expect(await screen.findByText(/Your sign-in has expired/)).toBeInTheDocument();
    expect(count("PUT /api/birthdays/2/routing")).toBe(1);
    expect(trigger()).toBeDisabled();
    expect(radio("Own topic")).toHaveAttribute("aria-disabled", "true");
    await user.click(radio("Own topic"));
    await user.click(box("Webhook: hooks"));
    expect(count("PUT /api/birthdays/2/routing")).toBe(1);
  });

  it("while destinations are loading the trigger is aria-disabled and no card opens", async () => {
    const never = new Promise<Response>(() => undefined);
    const { user } = mount("#/b/2", {}, { "GET /api/notify/destinations": () => never });
    const g = await block("Anniversary goes to");
    expect(within(g).getByText("Loading where reminders go…")).toBeInTheDocument();
    expect(trigger()).toHaveAttribute("aria-disabled", "true");
    await user.click(trigger());
    expect(screen.queryByRole("radiogroup", { name: "This date on ntfy" })).toBeNull();
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(sent.length).toBe(0);
  });

  it("a failed routing load shows the alert and Try again, no trigger; Try again recovers", async () => {
    let n = 0;
    const { user } = mount("#/b/2", {}, { "GET /api/routing": () => (++n === 1 ? json({}, 500) : json(server)) });
    const g = await block("Anniversary goes to");
    const alert = await within(g).findByRole("alert");
    expect(alert).toHaveTextContent("Couldn't load where reminders go.");
    expect(screen.queryByRole("button", { name: TRIGGER })).toBeNull();
    await user.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(summary(g)).toBe("Main topic, Discord: family-server, Webhook: hooks"));
    expect(screen.queryByRole("button", { name: TRIGGER })).not.toBeNull();
  });
});
