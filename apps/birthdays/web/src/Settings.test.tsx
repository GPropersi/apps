import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Destination, Settings } from "./api";
import { SettingsTab } from "./Settings";
import { routingStub, withEmptyCopyLists } from "./test-helpers";
import type { SettingsSaver } from "./useSettingsSaver";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const JSON_CT = { "Content-Type": "application/json" };
const EMAIL = "alex@example.com";
const NTFY_PASSWORD = "7kq2-mx9d-p4tw-a8ne";
const HOOK_SECRET = "q3V8n0cXn1Zl2m6yT7bR4uJk9sEwHd5aPfGoLiYtC-A";
const HOOK_SECRET_2 = "Zz9y8x7w6v5u4t3s2r1q0pOnMlKjIhGfEdCbAaB1c2D";
const SETUP_URL = "https://ntfy.example.test/setup/abc";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
function html(status: number): Response {
  return new Response("<html>edge</html>", { status, headers: { "Content-Type": "text/html" } });
}
function deferred() {
  let resolve!: (r: Response | Promise<Response>) => void;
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

function bd(id: number, name: string, over: Partial<Birthday> = {}): Birthday {
  return {
    id,
    name,
    month: 11,
    day: 20,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: EMAIL,
    reminder_offsets: [],
    kind: { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true },
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
    ...over,
  };
}
function kd(id: number, name: string, over: Record<string, unknown> = {}) {
  return { id, name, built_in: id <= 2, tint: id % 6, gift_ideas: true, notes: true, date_count: 0, ...over };
}
const KINDS = [kd(1, "Birthday", { date_count: 12 }), kd(2, "Anniversary", { date_count: 1 }), kd(10, "Renewal", { date_count: 3, gift_ideas: false })];
const SAM = bd(1, "Sam Rivera", { reminder_offsets: [7, 1] });
const ADA = bd(2, "Ada Lovelace");

const D_OK: Destination = { id: 5, kind: "discord", label: "family-server", hint: "Webhook ending …k3Q", stale: false };
const D_STALE: Destination = { id: 6, kind: "webhook", label: "old-server", hint: "Webhook ending …x9Z", stale: true };

let calls: { key: string; body: unknown }[] = [];

function mount(routes: Routes = {}, s: Settings = BASE, list: Birthday[] = [SAM, ADA]) {
  calls = [];
  const table: Routes = {
    ...withEmptyCopyLists({}),
    "GET /api/me": () => json({ email: EMAIL, settings: s }),
    "GET /api/birthdays": () => json({ birthdays: list }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    "GET /api/kinds": () => json({ kinds: KINDS }),
    ...routes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push({ key, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      const h = table[key];
      return Promise.resolve(h ? h(init) : html(404));
    }),
  );
  return { user: userEvent.setup(), ...render(<App />) };
}

function count(key: string): number {
  return calls.filter((c) => c.key === key).length;
}
function bodyOf(key: string, n = 0): unknown {
  return calls.filter((c) => c.key === key)[n]?.body;
}
function go(hash: string) {
  window.history.replaceState(null, "", hash);
}

const nav = () => screen.getByRole("navigation", { name: "Main" });
const destStatus = () => screen.getByTestId("destinations-status");
// The "Where reminders go" list; the routing cards below it repeat each destination's label as a checkbox.
const destList = () => within(screen.getByRole("list", { name: "Reminder destinations" }));
const confirms = () => screen.queryAllByRole("group").filter((el) => el.classList.contains("confirm"));
const root = () => document.documentElement;

// The form's controls stay disabled until GET /api/me has answered.
async function ready() {
  const radio = await screen.findByRole("radio", { name: "Confetti" });
  await waitFor(() => expect(radio).toBeEnabled());
  await waitFor(() => expect(screen.getByLabelText(/^Label/)).toBeEnabled());
  await waitFor(() => expect(screen.getByLabelText(/webhook URL/i)).toBeEnabled());
}

const fieldErr = (id: "dest-label-err" | "dest-url-err") => document.getElementById(id);
const NO_PROMISE = /prompt|will (ask|warn|confirm)|before (closing|you close)/i;
const secretSections = () => Array.from(document.querySelectorAll("section[data-secret]"));
const NTFY_REGION = "Your phone notification password";
const HOOK_REGION = (label: string) => `Signing secret for webhook: ${label}`;

async function open(routes: Routes = {}, s: Settings = BASE, list?: Birthday[]) {
  go("#/settings");
  const m = mount(routes, s, list);
  await ready();
  return m;
}

// The destination form's Add button (the timing picker has its own, inside the "Default timing" group).
function destAdd(): HTMLElement {
  const el = document.querySelector<HTMLElement>('[data-trigger="add-destination"]');
  if (el === null) {
    throw new Error("destination Add button not found");
  }
  return el;
}

// Paste, not type: each keystroke re-renders all of <App/>, and ~40 of them per add timed tests out under CPU contention.
async function fillAdd(user: ReturnType<typeof userEvent.setup>, label: string, url: string) {
  await user.click(screen.getByLabelText(/^Label/));
  await user.paste(label);
  await user.click(screen.getByLabelText(/webhook URL/i));
  await user.paste(url);
  await user.click(destAdd());
}

const WEBHOOK_CREATED = (id: number, label: string, secret: string | null, over: Partial<Settings> = {}): Handler => () =>
  json(
    {
      destination: { id, kind: "webhook", label, hint: "Webhook ending …abc", stale: false },
      ...(secret === null ? {} : { signing_secret: secret }),
      settings: settings({ destinations: 1, ...over }),
    },
    201,
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 16, 12, 0, 0));
  window.sessionStorage.clear();
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "#/");
  root().removeAttribute("data-palette");
});

describe("add-destination form", () => {
  it("is a group named by its heading, holding the Type, Label and webhook URL fields", async () => {
    await open();
    const group = screen.getByRole("group", { name: "Add a destination" });
    expect(within(group).getByLabelText("Type")).toBeInTheDocument();
    expect(within(group).getByLabelText(/^Label/)).toBeInTheDocument();
    expect(within(group).getByLabelText(/webhook URL/i)).toBeInTheDocument();
  });
});

describe("app preferences", () => {
  it("picking a scheme applies data-palette at once, stores it and PATCHes once", async () => {
    const { user } = await open({ "PATCH /api/settings": (init) => json(settings(JSON.parse(String(init?.body)) as Partial<Settings>)) });
    expect(screen.getByRole("radio", { name: "Confetti" })).toBeChecked();
    expect(screen.getByText("Light or dark follows your device.")).toBeInTheDocument();
    await user.click(screen.getByRole("radio", { name: "Frosting" }));
    expect(root().getAttribute("data-palette")).toBe("frosting");
    expect(window.localStorage.getItem("birthdays:palette")).toBe("frosting");
    await waitFor(() => expect(screen.getByTestId("settings-status")).toHaveTextContent("Saved."));
    expect(count("PATCH /api/settings")).toBe(1);
    expect(bodyOf("PATCH /api/settings")).toEqual({ color_scheme: "frosting" });
  });

  it("keeps the new scheme for this visit when the save fails and shows a quiet status", async () => {
    const { user } = await open({ "PATCH /api/settings": () => json({ error: "internal" }, 500) });
    await user.click(screen.getByRole("radio", { name: "Candlelight" }));
    await waitFor(() => expect(screen.getByTestId("settings-status")).toHaveTextContent("Couldn't save that"));
    expect(root().getAttribute("data-palette")).toBe("candle");
    expect(screen.getByRole("radio", { name: "Candlelight" })).toBeChecked();
  });

  it("arrow keys on the scheme radios keep one PATCH in flight and end on the last value", async () => {
    const first = deferred();
    let n = 0;
    const { user } = await open({
      "PATCH /api/settings": (init) => (++n === 1 ? first.promise : json(settings(JSON.parse(String(init?.body)) as Partial<Settings>))),
    });
    screen.getByRole("radio", { name: "Confetti" }).focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(screen.getByRole("radio", { name: "Candlelight" })).toBeChecked();
    expect(count("PATCH /api/settings")).toBe(1);
    await act(async () => {
      first.resolve(json(settings({ color_scheme: "frosting" })));
    });
    await waitFor(() => expect(count("PATCH /api/settings")).toBe(2));
    expect(bodyOf("PATCH /api/settings", 1)).toEqual({ color_scheme: "candle" });
    await waitFor(() => expect(screen.getByTestId("settings-status")).toHaveTextContent("Saved."));
    expect(root().getAttribute("data-palette")).toBe("candle");
  });

  it("start-tab radios PATCH and the choice applies on the next load", async () => {
    const { user } = await open({ "PATCH /api/settings": () => json(settings({ start_tab: "add" })) });
    await user.click(screen.getByRole("radio", { name: "Always Add" }));
    await waitFor(() => expect(count("PATCH /api/settings")).toBe(1));
    expect(bodyOf("PATCH /api/settings")).toEqual({ start_tab: "add" });
    expect(screen.getByRole("radio", { name: "Always Add" })).toBeChecked();
  });

  it("the view select and the Dates switcher stay in sync", async () => {
    const { user } = await open({
      "PATCH /api/settings": (init) => json(settings(JSON.parse(String(init?.body)) as Partial<Settings>)),
    });
    await user.selectOptions(screen.getByLabelText("Dates view"), "month");
    await waitFor(() => expect(count("PATCH /api/settings")).toBe(1));
    await user.click(within(nav()).getByRole("link", { name: /Dates/ }));
    const switcher = await screen.findByRole("radio", { name: "By month" });
    expect(switcher).toBeChecked();
    await user.click(screen.getByRole("radio", { name: "A–Z" }));
    await waitFor(() => expect(count("PATCH /api/settings")).toBe(2));
    expect(bodyOf("PATCH /api/settings", 1)).toEqual({ list_view: "name" });
    await user.click(within(nav()).getByRole("link", { name: /Settings/ }));
    expect(await screen.findByLabelText("Dates view")).toHaveValue("name");
  });

  it("the calendar zoom select PATCHes", async () => {
    const { user } = await open({ "PATCH /api/settings": () => json(settings({ calendar_zoom: "week" })) });
    await user.selectOptions(screen.getByLabelText("Calendar zoom"), "week");
    await waitFor(() => expect(bodyOf("PATCH /api/settings")).toEqual({ calendar_zoom: "week" }));
  });
});

describe("reminder defaults", () => {
  it("saves the remind-on-add toggle and default timing through the shared helper", async () => {
    const { user } = await open({
      "PATCH /api/settings": (init) => json(settings(JSON.parse(String(init?.body)) as Partial<Settings>)),
    });
    await user.click(screen.getByRole("checkbox", { name: "Turn reminders on when I add a date" }));
    await waitFor(() => expect(count("PATCH /api/settings")).toBe(1));
    expect(bodyOf("PATCH /api/settings")).toEqual({ auto_remind: true });
    await user.click(screen.getByRole("checkbox", { name: "On the day" }));
    await waitFor(() => expect(count("PATCH /api/settings")).toBe(2));
    expect(bodyOf("PATCH /api/settings", 1)).toEqual({ default_offsets: [7, 1, 0] });
  });

  it("refuses to untick the last timing with an inline message and no PATCH", async () => {
    const { user } = await open({}, settings({ default_offsets: [1] }));
    await user.click(screen.getByRole("checkbox", { name: "1 day before" }));
    const group = screen.getByRole("group", { name: "Default timing" });
    expect(within(group).getByRole("alert")).toHaveTextContent("Pick at least one reminder time.");
    expect(screen.getByRole("checkbox", { name: "1 day before" })).toBeChecked();
    expect(count("PATCH /api/settings")).toBe(0);
  });

  it("shows stored week values and saves week changes in canonical order", async () => {
    const { user } = await open(
      { "PATCH /api/settings": (init) => json(settings(JSON.parse(String(init?.body)) as Partial<Settings>)) },
      settings({ default_offsets: [14, 1] }),
    );
    expect(screen.getByRole("button", { name: "Remove 2 weeks before" })).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText("Add weeks before"), "4");
    await user.click(within(screen.getByRole("group", { name: "Default timing" })).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(count("PATCH /api/settings")).toBe(1));
    expect(bodyOf("PATCH /api/settings")).toEqual({ default_offsets: [28, 14, 1] });
  });

  it("evaluates the last-box rule against the helper's latest value, not the rendered one", async () => {
    const first = deferred();
    const { user } = await open({ "PATCH /api/settings": () => first.promise });
    const week = screen.getByRole("button", { name: "Remove 1 week before" });
    const day = screen.getByRole("checkbox", { name: "1 day before" });
    // Both clicks land before React re-renders in between.
    act(() => {
      fireEvent.click(week);
      fireEvent.click(day);
    });
    const bodies = calls.filter((c) => c.key === "PATCH /api/settings").map((c) => c.body);
    expect(bodies).toEqual([{ default_offsets: [1] }]);
    expect(within(screen.getByRole("group", { name: "Default timing" })).getByRole("alert")).toHaveTextContent(
      "Pick at least one reminder time.",
    );
    await act(async () => {
      first.resolve(json(settings({ default_offsets: [1] })));
    });
    await user.click(screen.getByRole("checkbox", { name: "1 day before" }));
    expect(count("PATCH /api/settings")).toBe(1);
  });

  it("rapid default-timing ticks keep one PATCH in flight and then send the merged latest value", async () => {
    const first = deferred();
    let n = 0;
    const { user } = await open({
      "PATCH /api/settings": (init) => (++n === 1 ? first.promise : json(settings(JSON.parse(String(init?.body)) as Partial<Settings>))),
    });
    await user.click(screen.getByRole("checkbox", { name: "On the day" }));
    await user.click(screen.getByRole("button", { name: "Remove 1 week before" }));
    expect(count("PATCH /api/settings")).toBe(1);
    expect(bodyOf("PATCH /api/settings")).toEqual({ default_offsets: [7, 1, 0] });
    await act(async () => {
      first.resolve(json(settings({ default_offsets: [7, 1, 0] })));
    });
    await waitFor(() => expect(count("PATCH /api/settings")).toBe(2));
    expect(bodyOf("PATCH /api/settings", 1)).toEqual({ default_offsets: [1, 0] });
    await waitFor(() => expect(screen.getByTestId("settings-status")).toHaveTextContent("Saved."));
    expect(screen.queryByRole("button", { name: "Remove 1 week before" })).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "1 day before" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "On the day" })).toBeChecked();
  });
});

describe("destinations", () => {
  const LIST_ROUTES: Routes = { "GET /api/notify/destinations": () => json({ destinations: [D_OK, D_STALE] }) };
  const WITH_DESTS = settings({ ntfy: false, destinations: 2, stale_destinations: 1 });

  it("lists ntfy and destination rows, marking a stale one", async () => {
    await open(LIST_ROUTES, WITH_DESTS);
    const list = await screen.findByRole("list", { name: "Reminder destinations" });
    expect(await within(list).findByText("Discord: family-server")).toBeInTheDocument();
    expect(within(list).getByText(/stale, not used for reminders/)).toBeInTheDocument();
    expect(within(list).getByRole("button", { name: "Set up phone" })).toBeInTheDocument();
    expect(within(list).getByRole("button", { name: "Check again: old-server" })).toBeInTheDocument();
    expect(within(list).queryByRole("button", { name: /Check again: family-server/ })).not.toBeInTheDocument();
  });

  it("Check again is aria-disabled while in flight, announces and focuses Remove on success", async () => {
    const d = deferred();
    // The stale-changing check refetches the list once: the server then answers with the row fresh.
    let fresh = false;
    const { user } = await open({
      "GET /api/notify/destinations": () => json({ destinations: [D_OK, fresh ? { ...D_STALE, stale: false } : D_STALE] }),
      "POST /api/notify/destinations/6/check": () => d.promise,
    }, WITH_DESTS);
    const check = await screen.findByRole("button", { name: "Check again: old-server" });
    await user.click(check);
    expect(check).toHaveAttribute("aria-disabled", "true");
    expect(check).toHaveTextContent("Checking…");
    expect(check).toHaveFocus();
    await user.click(check);
    expect(count("POST /api/notify/destinations/6/check")).toBe(1);
    fresh = true;
    await act(async () => {
      d.resolve(json({ destination: { ...D_STALE, stale: false }, settings: settings({ ntfy: false, destinations: 2, stale_destinations: 0 }) }));
    });
    await waitFor(() => expect(destStatus()).toHaveTextContent("old-server is deliverable again"));
    expect(screen.getByRole("button", { name: "Remove destination old-server" })).toHaveFocus();
    expect(screen.queryByText(/stale, not used/)).not.toBeInTheDocument();
  });

  it("Check again on a still-stale row announces it and keeps focus on the button", async () => {
    const { user } = await open({
      ...LIST_ROUTES,
      "POST /api/notify/destinations/6/check": () => json({ destination: D_STALE, settings: WITH_DESTS }),
    }, WITH_DESTS);
    const check = await screen.findByRole("button", { name: "Check again: old-server" });
    await user.click(check);
    await waitFor(() => expect(destStatus()).toHaveTextContent("old-server still can't be reached"));
    expect(check).toHaveFocus();
    expect(check).not.toHaveAttribute("aria-disabled");
    expect(screen.getByText(/stale, not used/)).toBeInTheDocument();
  });

  it("Check again announces the notify_unavailable copy on a failure", async () => {
    const { user } = await open({
      ...LIST_ROUTES,
      "POST /api/notify/destinations/6/check": () => json({ error: "notify_unavailable" }, 500),
    }, WITH_DESTS);
    const check = await screen.findByRole("button", { name: "Check again: old-server" });
    await user.click(check);
    await waitFor(() => expect(destStatus()).toHaveTextContent("Reminders are unavailable right now. Try again in a minute."));
    expect(check).toHaveFocus();
    expect(check).not.toHaveAttribute("aria-disabled");
    expect(screen.getByText(/stale, not used/)).toBeInTheDocument();
    expect(count("PATCH /api/settings")).toBe(0);
  });

  it("Remove opens a confirm with Cancel first, then removes, announces and focuses the heading", async () => {
    const { user } = await open({
      ...LIST_ROUTES,
      "DELETE /api/notify/destinations/5": () => json({ settings: settings({ ntfy: false, destinations: 1, stale_destinations: 1 }) }),
    }, WITH_DESTS);
    const remove = await screen.findByRole("button", { name: "Remove destination family-server" });
    await user.click(remove);
    const group = screen.getByRole("group", { name: "Remove destination family-server?" });
    expect(within(group).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(group).toHaveTextContent("This app doesn't store the address, so adding it again means pasting it again.");
    expect(group).toHaveTextContent("A webhook gets a new signing secret.");
    expect(count("DELETE /api/notify/destinations/5")).toBe(0);
    await user.keyboard("{Escape}");
    expect(confirms()).toHaveLength(0);
    expect(remove).toHaveFocus();
    await user.click(remove);
    await user.click(within(screen.getByRole("group", { name: "Remove destination family-server?" })).getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Where reminders go" })).toHaveFocus());
    expect(destStatus()).toHaveTextContent("Removed family-server");
    expect(screen.queryByText("Discord: family-server")).not.toBeInTheDocument();
  });

  it("a failed Remove announces it, closes the confirm and returns focus to Remove", async () => {
    const { user } = await open({
      ...LIST_ROUTES,
      "DELETE /api/notify/destinations/5": () => json({ error: "internal" }, 500),
    }, WITH_DESTS);
    const remove = await screen.findByRole("button", { name: "Remove destination family-server" });
    await user.click(remove);
    await user.click(within(screen.getByRole("group", { name: "Remove destination family-server?" })).getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Couldn't remove family-server."));
    expect(confirms()).toHaveLength(0);
    expect(remove).toHaveFocus();
    expect(destList().getByText("Discord: family-server")).toBeInTheDocument();
  });

  it("only one confirm is open at a time and focus follows the new one", async () => {
    const { user } = await open({
      ...LIST_ROUTES,
      "POST /api/notify/ntfy": () => json({ user_id: "u1", setup_url: SETUP_URL, password: null, settings: settings({ destinations: 2, stale_destinations: 1 }) }),
    }, settings({ ntfy: true, destinations: 2, stale_destinations: 1 }));
    await user.click(await screen.findByRole("button", { name: "Remove destination family-server" }));
    await user.click(screen.getByRole("button", { name: "Remove destination old-server" }));
    expect(confirms()).toHaveLength(1);
    const second = screen.getByRole("group", { name: "Remove destination old-server?" });
    expect(within(second).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Show setup again" }));
    const generate = await screen.findByRole("button", { name: "Generate a new password" });
    await user.click(generate);
    expect(confirms()).toHaveLength(1);
    const reset = screen.getByRole("group", { name: "Generate a new password?" });
    expect(within(reset).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Remove destination family-server" }));
    expect(confirms()).toHaveLength(1);
    const last = screen.getByRole("group", { name: "Remove destination family-server?" });
    await user.click(within(last).getByRole("button", { name: "Cancel" }));
    expect(confirms()).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Remove destination family-server" })).toHaveFocus();
  });

  it("copy for invalid_url, url_not_public, rate_limited and notify_unavailable on add", async () => {
    let code = "invalid_url";
    const { user } = await open({ "POST /api/notify/destinations": () => json({ error: code }, code === "notify_unavailable" ? 500 : 400) });
    await fillAdd(user, "Family", "https://example.test/hook");
    await waitFor(() => expect(fieldErr("dest-url-err")).toHaveTextContent("That address doesn't look right. Check it and try again."));
    expect(screen.getByLabelText(/webhook URL/i)).toHaveFocus();
    code = "url_not_public";
    await user.click(destAdd());
    await waitFor(() => expect(fieldErr("dest-url-err")).toHaveTextContent("That address isn't reachable from the internet."));
    code = "rate_limited";
    await user.click(destAdd());
    await waitFor(() => expect(destStatus()).toHaveTextContent("Too many tries. Wait a minute and try again."));
    code = "notify_unavailable";
    await user.click(destAdd());
    await waitFor(() => expect(destStatus()).toHaveTextContent("Reminders are unavailable right now. Try again in a minute."));
  });

  it("asks for a label and a URL before sending", async () => {
    const { user } = await open();
    await user.click(destAdd());
    expect(fieldErr("dest-label-err")).toHaveTextContent("Enter a label of up to 50 characters.");
    expect(fieldErr("dest-url-err")).toHaveTextContent("That address doesn't look right. Check it and try again.");
    expect(screen.getByLabelText(/^Label/)).toHaveFocus();
    expect(destStatus()).toHaveTextContent("Enter a label of up to 50 characters.");
    expect(count("POST /api/notify/destinations")).toBe(0);
  });

  it("focuses the URL field when only the URL is missing", async () => {
    const { user } = await open();
    await user.click(screen.getByLabelText(/^Label/));
    await user.paste("Family");
    await user.click(destAdd());
    expect(screen.getByLabelText(/webhook URL/i)).toHaveFocus();
    expect(destStatus()).toHaveTextContent("That address doesn't look right. Check it and try again.");
  });

  it("keeps a row added before the first destinations load answers, without duplicating it", async () => {
    const initial = deferred();
    const { user } = await open({
      // The add refetches the list too: every caller reads its own copy of the one held answer.
      "GET /api/notify/destinations": () => initial.promise.then((r) => r.clone()),
      "POST /api/notify/destinations": WEBHOOK_CREATED(9, "Hooks", HOOK_SECRET),
    });
    await fillAdd(user, "Hooks", "https://example.com/hook");
    await waitFor(() => expect(count("POST /api/notify/destinations")).toBe(1));
    // The list is not loaded yet, so an added row is invisible until the first load answers.
    expect(screen.queryByText("Webhook: Hooks")).not.toBeInTheDocument();
    const created = { id: 9, kind: "webhook", label: "Hooks", hint: "Webhook ending …abc", stale: false };
    await act(async () => {
      initial.resolve(json({ destinations: [D_OK, created] }));
    });
    await destList().findByText("Discord: family-server");
    expect(destList().getAllByText("Webhook: Hooks")).toHaveLength(1);
  });

  it("does not let an earlier destinations load bring back a removed row or drop an added one", async () => {
    const initial = deferred();
    const { user } = await open({
      "GET /api/notify/destinations": () => initial.promise.then((r) => r.clone()),
      "POST /api/notify/destinations": WEBHOOK_CREATED(9, "Hooks", HOOK_SECRET),
    });
    await fillAdd(user, "Hooks", "https://example.com/hook");
    await waitFor(() => expect(count("POST /api/notify/destinations")).toBe(1));
    expect(screen.queryByText("Webhook: Hooks")).not.toBeInTheDocument();
    await act(async () => {
      initial.resolve(json({ destinations: [D_OK] }));
    });
    await destList().findByText("Discord: family-server");
    expect(destList().getAllByText("Webhook: Hooks")).toHaveLength(1);
  });
});

describe("send test buttons", () => {
  const LIST_ROUTES: Routes = { "GET /api/notify/destinations": () => json({ destinations: [D_OK, D_STALE] }) };
  const WITH = settings({ ntfy: true, destinations: 2, stale_destinations: 1 });
  const GONE = settings({ ntfy: false, destinations: 2, stale_destinations: 1 });
  const PHONE_TEST = "POST /api/notify/ntfy/test";
  const DEST_TEST = "POST /api/notify/destinations/5/test";
  const testStatus = () => screen.getByTestId("test-status");
  const phoneTest = () => screen.getByRole("button", { name: "Send test to your phone" });
  const checkBtn = (id: number) => document.querySelector<HTMLElement>(`[data-check="${id}"]`);
  const GONE_COPY = "family-server no longer exists, so it was removed. Add it again below.";
  const SENT_PHONE = "Test sent to your phone. It can take a few seconds to arrive.";
  const SENT_DEST = "Test sent to family-server. It can take a few seconds to arrive.";
  const heading = () => screen.getByRole("heading", { name: "Where reminders go" });
  // Every per-row status region other than the one carrying test-status is empty.
  const expectEmptyRowStatuses = () => {
    const list = screen.getByRole("list", { name: "Reminder destinations" });
    for (const region of within(list).getAllByRole("status")) {
      if (region.getAttribute("data-testid") !== "test-status") {
        expect(region).toBeEmptyDOMElement();
      }
    }
  };

  it("shows the phone button only when the phone is set up", async () => {
    await open(LIST_ROUTES, settings({ ntfy: false, destinations: 2, stale_destinations: 1 }));
    await screen.findByRole("button", { name: "Send test to family-server" });
    expect(screen.queryByRole("button", { name: "Send test to your phone" })).not.toBeInTheDocument();
  });

  it("shows a destination button only on non-stale rows, which keep Check again", async () => {
    await open(LIST_ROUTES, WITH);
    expect(await screen.findByRole("button", { name: "Send test to family-server" })).toBeInTheDocument();
    expect(phoneTest()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send test to old-server" })).not.toBeInTheDocument();
    expect(checkBtn(6)).not.toBeNull();
    expect(checkBtn(5)).toBeNull();
    expect(screen.getAllByTestId("test-status")).toHaveLength(1);
    expectEmptyRowStatuses();
  });

  it("announces the phone success copy with class ok and applies the counters", async () => {
    const { user } = await open({ ...LIST_ROUTES, [PHONE_TEST]: () => json({ settings: GONE }) }, WITH);
    await screen.findByRole("button", { name: "Send test to family-server" });
    await user.click(phoneTest());
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_PHONE));
    expect(testStatus()).toHaveClass("ok");
    expect(await screen.findByRole("button", { name: "Set up phone" })).toBeInTheDocument();
    expect(bodyOf(PHONE_TEST)).toEqual({});
  });

  it("announces the destination success copy and applies the counters", async () => {
    const { user } = await open({ ...LIST_ROUTES, [DEST_TEST]: () => json({ settings: GONE }) }, WITH);
    await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_DEST));
    expect(testStatus()).toHaveClass("ok");
    expect(screen.getAllByTestId("test-status")).toHaveLength(1);
    expectEmptyRowStatuses();
    expect(await screen.findByRole("button", { name: "Set up phone" })).toBeInTheDocument();
    expect(count(PHONE_TEST)).toBe(0);
  });

  it("is busy while in flight: Sending…, aria-disabled, focus kept, no second post from any test button", async () => {
    const d = deferred();
    const { user } = await open({ ...LIST_ROUTES, [DEST_TEST]: () => d.promise, [PHONE_TEST]: () => json({ settings: WITH }) }, WITH);
    const btn = await screen.findByRole("button", { name: "Send test to family-server" });
    await user.click(btn);
    const busy = screen.getByRole("button", { name: "Sending…: family-server" });
    expect(busy).toBe(btn);
    expect(busy).toHaveTextContent("Sending…");
    expect(busy).toHaveAttribute("aria-disabled", "true");
    expect(busy).toHaveFocus();
    await user.click(busy);
    await user.click(phoneTest());
    expect(count(DEST_TEST)).toBe(1);
    expect(count(PHONE_TEST)).toBe(0);
    await act(async () => {
      d.resolve(json({ settings: WITH }));
    });
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_DEST));
    expect(btn).not.toHaveAttribute("aria-disabled");
  });

  it("names the phone button Sending…: your phone while in flight", async () => {
    const d = deferred();
    const { user } = await open({ ...LIST_ROUTES, [PHONE_TEST]: () => d.promise }, WITH);
    await screen.findByRole("button", { name: "Send test to family-server" });
    await user.click(phoneTest());
    expect(screen.getByRole("button", { name: "Sending…: your phone" })).toHaveAttribute("aria-disabled", "true");
    await act(async () => {
      d.resolve(json({ settings: WITH }));
    });
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_PHONE));
  });

  it.each([
    ["rate_limited", 429, "Too many tries. Wait a minute and try again."],
    ["notify_unavailable", 500, "Reminders are unavailable right now. Try again in a minute."],
    ["ntfy_not_set_up", 409, "Phone notifications aren't set up yet."],
  ])("announces %s for the phone with class err", async (code, status, text) => {
    const { user } = await open({ ...LIST_ROUTES, [PHONE_TEST]: () => json({ error: code }, status) }, WITH);
    await screen.findByRole("button", { name: "Send test to family-server" });
    await user.click(phoneTest());
    await waitFor(() => expect(testStatus()).toHaveTextContent(text));
    expect(testStatus()).toHaveClass("err");
    if (code === "ntfy_not_set_up") {
      expect(testStatus()).toHaveTextContent("Show setup again");
    } else {
      expect(testStatus()).not.toHaveTextContent("Show setup again");
    }
    expect(phoneTest()).toHaveFocus();
  });

  it.each([
    ["rate_limited", 429, "Too many tries. Wait a minute and try again."],
    ["notify_unavailable", 500, "Reminders are unavailable right now. Try again in a minute."],
    ["ntfy_not_set_up", 409, "Phone notifications aren't set up yet."],
  ])("announces %s for a destination without the setup sentence", async (code, status, text) => {
    const { user } = await open({ ...LIST_ROUTES, [DEST_TEST]: () => json({ error: code }, status) }, WITH);
    await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
    await waitFor(() => expect(testStatus()).toHaveTextContent(text));
    expect(testStatus()).toHaveClass("err");
    expect(testStatus()).not.toHaveTextContent("Show setup again");
  });

  it("shows the same result again after a repeated test", async () => {
    const { user } = await open({ ...LIST_ROUTES, [DEST_TEST]: () => json({ settings: WITH }) }, WITH);
    const btn = await screen.findByRole("button", { name: "Send test to family-server" });
    await user.click(btn);
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_DEST));
    await user.click(btn);
    await waitFor(() => expect(count(DEST_TEST)).toBe(2));
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_DEST));
  });

  it("a session_expired shows the reload prompt and no test status", async () => {
    const { user } = await open({ ...LIST_ROUTES, [DEST_TEST]: () => html(200) }, WITH);
    await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
    expect(await screen.findByText("Your sign-in has expired.")).toBeInTheDocument();
    expect(testStatus()).toBeEmptyDOMElement();
  });

  describe("destination_stale", () => {
    const STALE_BODY = () => json({ error: "destination_stale" }, 409);
    function staleRoutes(over: Routes = {}) {
      let stale = false;
      let me = 0;
      return {
        ...LIST_ROUTES,
        "GET /api/me": () => {
          me += 1;
          return json({ email: EMAIL, settings: me === 1 ? WITH : GONE });
        },
        "GET /api/notify/destinations": () => json({ destinations: [{ ...D_OK, stale }, D_STALE] }),
        [DEST_TEST]: () => {
          stale = true;
          return STALE_BODY();
        },
        ...over,
      } satisfies Routes;
    }

    it("announces the copy, refreshes counters via GET /api/me, reloads the list and focuses Check again", async () => {
      const { user } = await open(staleRoutes(), WITH);
      await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
      const copy = "That destination didn't accept the test, so it's marked stale. Check the address, then tap Check again.";
      await waitFor(() => expect(checkBtn(5)).not.toBeNull());
      expect(testStatus()).toHaveTextContent(copy);
      expect(testStatus()).toHaveClass("err");
      expect(checkBtn(5)).toHaveFocus();
      expect(count("GET /api/me")).toBe(2);
      expect(count("GET /api/notify/destinations")).toBe(2);
      expect(screen.getByRole("button", { name: "Set up phone" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Send test to family-server" })).not.toBeInTheDocument();
    });

    it("keeps the copy and counters when GET /api/me fails, and still reloads the list", async () => {
      let me = 0;
      const { user } = await open(
        staleRoutes({
          "GET /api/me": () => {
            me += 1;
            return me === 1 ? json({ email: EMAIL, settings: WITH }) : json({ error: "notify_unavailable" }, 500);
          },
        }),
        WITH,
      );
      await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
      await waitFor(() => expect(checkBtn(5)).not.toBeNull());
      expect(testStatus()).toHaveTextContent("marked stale");
      expect(phoneTest()).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Set up phone" })).not.toBeInTheDocument();
    });

    it("shows the reload prompt when GET /api/me answers session_expired", async () => {
      let me = 0;
      const { user } = await open(
        staleRoutes({
          "GET /api/me": () => {
            me += 1;
            return me === 1 ? json({ email: EMAIL, settings: WITH }) : html(200);
          },
        }),
        WITH,
      );
      await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
      expect(await screen.findByText("Your sign-in has expired.")).toBeInTheDocument();
    });

    it("focuses the Where reminders go heading when the reloaded list no longer has the row", async () => {
      let gone = false;
      const { user } = await open(
        staleRoutes({
          "GET /api/notify/destinations": () => json({ destinations: gone ? [D_STALE] : [D_OK, D_STALE] }),
          [DEST_TEST]: () => {
            gone = true;
            return STALE_BODY();
          },
        }),
        WITH,
      );
      await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
      await waitFor(() => expect(heading()).toHaveFocus());
      expect(testStatus()).toHaveTextContent("marked stale");
    });

    it("keeps the stale copy under the list when the reload no longer has the row", async () => {
      let gone = false;
      const { user } = await open(
        staleRoutes({
          "GET /api/notify/destinations": () => json({ destinations: gone ? [D_STALE] : [D_OK, D_STALE] }),
          [DEST_TEST]: () => {
            gone = true;
            return STALE_BODY();
          },
        }),
        WITH,
      );
      await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
      await waitFor(() => expect(screen.queryByText("Discord: family-server")).not.toBeInTheDocument());
      expect(testStatus()).toHaveTextContent("marked stale");
      expect(testStatus().closest("li")).toBeNull();
    });

    it("keeps focus on Send test when the reload fails, and a later dests change does not move focus", async () => {
      let reloads = 0;
      const { user } = await open(
        staleRoutes({
          "GET /api/notify/destinations": () => {
            reloads += 1;
            if (reloads === 2) {
              return json({ error: "notify_unavailable" }, 500);
            }
            return json({ destinations: [{ ...D_OK, stale: reloads > 2 }, D_STALE] });
          },
        }),
        WITH,
      );
      const btn = await screen.findByRole("button", { name: "Send test to family-server" });
      await user.click(btn);
      await screen.findByRole("button", { name: "Try again" });
      expect(testStatus()).toHaveTextContent("marked stale");
      expect(btn).toHaveFocus();
      await user.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(checkBtn(5)).not.toBeNull());
      expect(checkBtn(5)).not.toHaveFocus();
    });

    it("does not touch state or focus when the tab unmounts before the reload answers", async () => {
      const late = deferred();
      let reloads = 0;
      const { user } = await open(
        staleRoutes({
          "GET /api/notify/destinations": () => {
            reloads += 1;
            return reloads === 2 ? late.promise : json({ destinations: [D_OK, D_STALE] });
          },
        }),
        WITH,
      );
      await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
      await waitFor(() => expect(reloads).toBe(2));
      await user.click(within(nav()).getByRole("link", { name: /Add/ }));
      await act(async () => {
        late.resolve(json({ destinations: [{ ...D_OK, stale: true }, D_STALE] }));
      });
      expect(screen.queryByTestId("test-status")).not.toBeInTheDocument();
      expect(checkBtn(5)).toBeNull();
    });

    it("ignores another test click while the stale refresh is still running", async () => {
      const meLate = deferred();
      let me = 0;
      const { user } = await open(
        staleRoutes({
          "GET /api/me": () => {
            me += 1;
            return me === 1 ? json({ email: EMAIL, settings: WITH }) : meLate.promise;
          },
          [PHONE_TEST]: () => json({ settings: WITH }),
        }),
        WITH,
      );
      await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
      await waitFor(() => expect(me).toBe(2));
      await user.click(phoneTest());
      expect(count(PHONE_TEST)).toBe(0);
      await act(async () => {
        meLate.resolve(json({ email: EMAIL, settings: GONE }));
      });
      await waitFor(() => expect(checkBtn(5)).not.toBeNull());
    });
  });

  it("drops the row on a destination not_found, says so, focuses the heading and reloads once", async () => {
    const { user } = await open({ ...LIST_ROUTES, [DEST_TEST]: () => json({ error: "not_found" }, 404) }, WITH);
    await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
    await waitFor(() => expect(testStatus()).toHaveTextContent(GONE_COPY));
    expect(testStatus()).toHaveClass("err");
    expect(testStatus().closest("li")).toBeNull();
    expect(screen.queryByText("Discord: family-server")).not.toBeInTheDocument();
    expect(heading()).toHaveFocus();
    // The App load plus the one refetch after the row was dropped.
    await waitFor(() => expect(count("GET /api/notify/destinations")).toBe(2));
    expect(testStatus()).not.toHaveTextContent(/birthday/i);
    expect(destStatus()).toHaveTextContent("");
    await waitFor(() => expect(count("GET /api/me")).toBe(2));
  });

  it("puts the phone result under the phone row, not under the destination rows", async () => {
    const { user } = await open({ ...LIST_ROUTES, [PHONE_TEST]: () => json({ settings: WITH }) }, WITH);
    await screen.findByRole("button", { name: "Send test to family-server" });
    await user.click(phoneTest());
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_PHONE));
    expect(testStatus().closest("li")).toBe(phoneTest().closest("li"));
    expect(screen.getAllByTestId("test-status")).toHaveLength(1);
  });

  it("puts a destination result under that destination's row and moves it on the next test", async () => {
    const { user } = await open(
      { ...LIST_ROUTES, [DEST_TEST]: () => json({ settings: WITH }), [PHONE_TEST]: () => json({ settings: WITH }) },
      WITH,
    );
    const destBtn = await screen.findByRole("button", { name: "Send test to family-server" });
    await user.click(destBtn);
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_DEST));
    expect(testStatus().closest("li")).toBe(destBtn.closest("li"));
    await user.click(phoneTest());
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_PHONE));
    expect(testStatus().closest("li")).toBe(phoneTest().closest("li"));
    expect(destBtn.closest("li")).not.toHaveTextContent(SENT_DEST);
  });

  it("clears the old test message when Check again runs", async () => {
    const { user } = await open(
      {
        ...LIST_ROUTES,
        [DEST_TEST]: () => json({ settings: WITH }),
        "POST /api/notify/destinations/6/check": () => json({ destination: D_STALE, settings: WITH }),
      },
      WITH,
    );
    await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_DEST));
    await user.click(screen.getByRole("button", { name: "Check again: old-server" }));
    await waitFor(() => expect(count("POST /api/notify/destinations/6/check")).toBe(1));
    await waitFor(() => expect(screen.queryByText(SENT_DEST)).not.toBeInTheDocument());
  });

  it("clears the gone-destination message once a destination is added again", async () => {
    const { user } = await open(
      {
        ...LIST_ROUTES,
        [DEST_TEST]: () => json({ error: "not_found" }, 404),
        "POST /api/notify/destinations": WEBHOOK_CREATED(9, "Hooks", null),
      },
      WITH,
    );
    await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
    await waitFor(() => expect(testStatus()).toHaveTextContent(GONE_COPY));
    await fillAdd(user, "Hooks", "https://example.com/hook");
    await destList().findByText("Webhook: Hooks");
    await waitFor(() => expect(testStatus()).toHaveTextContent(""));
    expect(screen.queryByText(GONE_COPY)).not.toBeInTheDocument();
  });

  describe("gone destinations", () => {
    const CHECK = "POST /api/notify/destinations/6/check";
    const GONE_OLD = "old-server no longer exists, so it was removed. Add it again below.";
    const LAST = settings({ ntfy: false, destinations: 0, stale_destinations: 0 });
    const goneBody = () => json({ destination: D_STALE, gone: true, settings: LAST });
    const checkAgain = () => screen.findByRole("button", { name: "Check again: old-server" });
    const meAfter = (s: Settings, first: Settings): Routes => {
      let n = 0;
      return {
        "GET /api/me": () => {
          n += 1;
          return json({ email: EMAIL, settings: n === 1 ? first : s });
        },
      };
    };

    it("Check again with a gone result drops the row, says it once, focuses the heading and applies counters", async () => {
      const { user } = await open({ ...LIST_ROUTES, [CHECK]: goneBody }, WITH);
      await user.click(await checkAgain());
      await waitFor(() => expect(testStatus()).toHaveTextContent(GONE_OLD));
      expect(testStatus()).toHaveClass("err");
      expect(destStatus()).toHaveTextContent("");
      expect(screen.queryByRole("button", { name: /Check again: old-server/ })).not.toBeInTheDocument();
      expect(heading()).toHaveFocus();
      await waitFor(() => expect(count("GET /api/notify/destinations")).toBe(2));
      expect(screen.getByText(/^You haven't set up ntfy, so ntfy options send nothing yet/)).toBeInTheDocument();
    });

    it("Check again with a 404 drops the row with the same copy and refreshes counters", async () => {
      const { user } = await open(
        { ...LIST_ROUTES, ...meAfter(LAST, WITH), [CHECK]: () => json({ error: "not_found" }, 404) },
        WITH,
      );
      await user.click(await checkAgain());
      await waitFor(() => expect(testStatus()).toHaveTextContent(GONE_OLD));
      expect(destStatus()).toHaveTextContent("");
      expect(heading()).toHaveFocus();
      await waitFor(() => expect(count("GET /api/me")).toBe(2));
    });

    it("the 404 paths remove and speak before the counters refresh answers", async () => {
      const me = deferred();
      let n = 0;
      const { user } = await open(
        {
          ...LIST_ROUTES,
          "GET /api/me": () => {
            n += 1;
            return n === 1 ? json({ email: EMAIL, settings: WITH }) : me.promise;
          },
          [CHECK]: () => json({ error: "not_found" }, 404),
        },
        WITH,
      );
      await user.click(await checkAgain());
      await waitFor(() => expect(n).toBe(2));
      expect(testStatus()).toHaveTextContent(GONE_OLD);
      expect(screen.queryByRole("button", { name: /Check again: old-server/ })).not.toBeInTheDocument();
      expect(heading()).toHaveFocus();
      await act(async () => {
        me.resolve(json({ email: EMAIL, settings: LAST }));
      });
      expect(screen.getByText(/^You haven't set up ntfy, so ntfy options send nothing yet/)).toBeInTheDocument();
    });

    it("a non-session getMe failure keeps the removal, copy and focus", async () => {
      let n = 0;
      const { user } = await open(
        {
          ...LIST_ROUTES,
          "GET /api/me": () => {
            n += 1;
            return n === 1 ? json({ email: EMAIL, settings: WITH }) : json({ error: "notify_unavailable" }, 500);
          },
          [CHECK]: () => json({ error: "not_found" }, 404),
        },
        WITH,
      );
      await user.click(await checkAgain());
      await waitFor(() => expect(n).toBe(2));
      expect(testStatus()).toHaveTextContent(GONE_OLD);
      expect(screen.queryByRole("button", { name: /Check again: old-server/ })).not.toBeInTheDocument();
      expect(heading()).toHaveFocus();
    });

    it("a getMe session failure shows the reload prompt", async () => {
      let n = 0;
      const { user } = await open(
        {
          ...LIST_ROUTES,
          "GET /api/me": () => {
            n += 1;
            return n === 1 ? json({ email: EMAIL, settings: WITH }) : html(200);
          },
          [CHECK]: () => json({ error: "not_found" }, 404),
        },
        WITH,
      );
      await user.click(await checkAgain());
      expect(await screen.findByText("Your sign-in has expired.")).toBeInTheDocument();
    });

    it("applies nothing when the tab unmounts during the awaited getMe", async () => {
      const me = deferred();
      let n = 0;
      const { user } = await open(
        {
          ...LIST_ROUTES,
          "GET /api/me": () => {
            n += 1;
            return n === 1 ? json({ email: EMAIL, settings: WITH }) : me.promise;
          },
          [CHECK]: () => json({ error: "not_found" }, 404),
        },
        WITH,
      );
      await user.click(await checkAgain());
      await waitFor(() => expect(n).toBe(2));
      await user.click(within(nav()).getByRole("link", { name: /Add/ }));
      await act(async () => {
        me.resolve(json({ email: EMAIL, settings: LAST }));
      });
      expect(screen.queryByTestId("test-status")).not.toBeInTheDocument();
    });

    // The same getMe matrix for runTest's not_found branch (the Check again 404 branch is covered above).
    describe("runTest not_found refresh", () => {
      const notFound = () => json({ error: "not_found" }, 404);
      const meRoutes = (second: () => Response | Promise<Response>): Routes => {
        let n = 0;
        return {
          ...LIST_ROUTES,
          "GET /api/me": () => {
            n += 1;
            return n === 1 ? json({ email: EMAIL, settings: WITH }) : second();
          },
          [DEST_TEST]: notFound,
        };
      };
      const sendTest = async (user: ReturnType<typeof userEvent.setup>) =>
        user.click(await screen.findByRole("button", { name: "Send test to family-server" }));

      it("applies the refreshed counters", async () => {
        const { user } = await open(meRoutes(() => json({ email: EMAIL, settings: LAST })), WITH);
        expect(screen.queryAllByText(/reminders have nowhere to go/)).toHaveLength(0);
        await sendTest(user);
        await waitFor(() => expect(screen.queryAllByText(/reminders have nowhere to go/)).toHaveLength(4));
        expect(testStatus()).toHaveTextContent(GONE_COPY);
        expect(destStatus()).toHaveTextContent("");
      });

      it("shows the reload prompt on a getMe session failure", async () => {
        const { user } = await open(meRoutes(() => html(200)), WITH);
        await sendTest(user);
        expect(await screen.findByText("Your sign-in has expired.")).toBeInTheDocument();
      });

      it("keeps the removal, copy and focus on a non-session getMe failure", async () => {
        const { user } = await open(meRoutes(() => json({ error: "notify_unavailable" }, 500)), WITH);
        await sendTest(user);
        await waitFor(() => expect(count("GET /api/me")).toBe(2));
        expect(testStatus()).toHaveTextContent(GONE_COPY);
        expect(screen.queryByText("Discord: family-server")).not.toBeInTheDocument();
        expect(heading()).toHaveFocus();
      });

      it("removes, speaks and focuses before getMe answers, then applies nothing after an unmount", async () => {
        const me = deferred();
        const { user } = await open(meRoutes(() => me.promise), WITH);
        await sendTest(user);
        await waitFor(() => expect(count("GET /api/me")).toBe(2));
        expect(testStatus()).toHaveTextContent(GONE_COPY);
        expect(heading()).toHaveFocus();
        expect(screen.queryAllByText(/reminders have nowhere to go/)).toHaveLength(0);
        await user.click(within(nav()).getByRole("link", { name: /Add/ }));
        await act(async () => {
          me.resolve(html(200));
        });
        expect(screen.queryByText("Your sign-in has expired.")).not.toBeInTheDocument();
        expect(screen.queryByTestId("test-status")).not.toBeInTheDocument();
      });
    });

    it("says nothing extra and keeps focus when the row was removed while Check again was in flight (gone)", async () => {
      const d = deferred();
      const { user } = await open(
        {
          ...LIST_ROUTES,
          [CHECK]: () => d.promise,
          "DELETE /api/notify/destinations/6": () => json({ settings: WITH }),
        },
        WITH,
      );
      await user.click(await checkAgain());
      await user.click(screen.getByRole("button", { name: "Remove destination old-server" }));
      await user.click(
        within(screen.getByRole("group", { name: "Remove destination old-server?" })).getByRole("button", { name: "Yes, remove" }),
      );
      await waitFor(() => expect(destStatus()).toHaveTextContent("Removed old-server"));
      expect(screen.queryAllByText(/reminders have nowhere to go/)).toHaveLength(0);
      await act(async () => {
        (document.activeElement as HTMLElement | null)?.blur();
        d.resolve(goneBody());
      });
      expect(testStatus()).toHaveTextContent("");
      expect(heading()).not.toHaveFocus();
      expect(screen.queryByRole("button", { name: /Check again: old-server/ })).not.toBeInTheDocument();
      expect(screen.getByText(/^You haven't set up ntfy, so ntfy options send nothing yet/)).toBeInTheDocument();
    });

    it("says nothing extra for a not_found on a row the user already removed", async () => {
      const d = deferred();
      const { user } = await open(
        {
          ...LIST_ROUTES,
          ...meAfter(LAST, WITH),
          [CHECK]: () => d.promise,
          "DELETE /api/notify/destinations/6": () => json({ settings: WITH }),
        },
        WITH,
      );
      await user.click(await checkAgain());
      await user.click(screen.getByRole("button", { name: "Remove destination old-server" }));
      await user.click(
        within(screen.getByRole("group", { name: "Remove destination old-server?" })).getByRole("button", { name: "Yes, remove" }),
      );
      await waitFor(() => expect(destStatus()).toHaveTextContent("Removed old-server"));
      await act(async () => {
        (document.activeElement as HTMLElement | null)?.blur();
        d.resolve(json({ error: "not_found" }, 404));
      });
      await waitFor(() => expect(screen.getByText(/^You haven't set up ntfy, so ntfy options send nothing yet/)).toBeInTheDocument());
      expect(testStatus()).toHaveTextContent("");
      expect(heading()).not.toHaveFocus();
      expect(screen.queryByRole("button", { name: /Check again: old-server/ })).not.toBeInTheDocument();
    });

    it("keeps the stale and deliverable outcomes unchanged", async () => {
      const { user } = await open(
        { ...LIST_ROUTES, [CHECK]: () => json({ destination: D_STALE, settings: WITH }) },
        WITH,
      );
      await user.click(await checkAgain());
      await waitFor(() => expect(destStatus()).toHaveTextContent("old-server still can't be reached"));
      expect(testStatus()).toHaveTextContent("");
    });

    // The confirm is opened while the request is pending (deferred), then the request resolves.
    const pendingConfirm = (name: RegExp) => screen.findByRole("group", { name });

    it("closes a remove confirm opened while Check again was pending (gone)", async () => {
      const d = deferred();
      const { user } = await open({ ...LIST_ROUTES, [CHECK]: () => d.promise }, WITH);
      await user.click(await checkAgain());
      await user.click(screen.getByRole("button", { name: "Remove destination old-server" }));
      await pendingConfirm(/Remove destination old-server\?/);
      await act(async () => {
        d.resolve(goneBody());
      });
      await waitFor(() => expect(confirms()).toHaveLength(0));
      expect(heading()).toHaveFocus();
    });

    it("closes a remove confirm opened while Check again was pending (not_found)", async () => {
      const d = deferred();
      const { user } = await open({ ...LIST_ROUTES, [CHECK]: () => d.promise }, WITH);
      await user.click(await checkAgain());
      await user.click(screen.getByRole("button", { name: "Remove destination old-server" }));
      await pendingConfirm(/Remove destination old-server\?/);
      await act(async () => {
        d.resolve(json({ error: "not_found" }, 404));
      });
      await waitFor(() => expect(confirms()).toHaveLength(0));
    });

    it("closes a remove confirm opened while a test was pending (not_found)", async () => {
      const d = deferred();
      const { user } = await open({ ...LIST_ROUTES, [DEST_TEST]: () => d.promise }, WITH);
      await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
      await user.click(screen.getByRole("button", { name: "Remove destination family-server" }));
      await pendingConfirm(/Remove destination family-server\?/);
      await act(async () => {
        d.resolve(json({ error: "not_found" }, 404));
      });
      await waitFor(() => expect(confirms()).toHaveLength(0));
    });

    it("leaves a remove confirm for another row open", async () => {
      const d = deferred();
      const { user } = await open({ ...LIST_ROUTES, [DEST_TEST]: () => d.promise }, WITH);
      await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
      await user.click(screen.getByRole("button", { name: "Remove destination old-server" }));
      await pendingConfirm(/Remove destination old-server\?/);
      await act(async () => {
        d.resolve(json({ error: "not_found" }, 404));
      });
      await waitFor(() => expect(screen.queryByText("Discord: family-server")).not.toBeInTheDocument());
      expect(confirms()).toHaveLength(1);
    });
  });

  it("announces nothing and moves no focus for a destination removed while its test was in flight", async () => {
    const d = deferred();
    const { user } = await open(
      {
        ...LIST_ROUTES,
        [DEST_TEST]: () => d.promise,
        "DELETE /api/notify/destinations/5": () => json({ settings: WITH }),
      },
      WITH,
    );
    await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
    await user.click(screen.getByRole("button", { name: "Remove destination family-server" }));
    await user.click(
      within(screen.getByRole("group", { name: "Remove destination family-server?" })).getByRole("button", { name: "Yes, remove" }),
    );
    await waitFor(() => expect(heading()).toHaveFocus());
    await act(async () => {
      d.resolve(json({ settings: GONE }));
    });
    expect(testStatus()).toBeEmptyDOMElement();
    expect(heading()).toHaveFocus();
    expect(await screen.findByRole("button", { name: "Set up phone" })).toBeInTheDocument();
  });

  it("posts nothing from a locked Settings tab", async () => {
    const posts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((path: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          posts.push(path);
        }
        return Promise.resolve(json({ destinations: [D_OK] }));
      }),
    );
    const saver = { applyCounters: vi.fn(), save: vi.fn(), adopt: vi.fn(), latest: () => undefined, status: "", error: false };
    const user = userEvent.setup();
    render(
      <SettingsTab
        settings={WITH}
        disabled
        saver={saver as unknown as SettingsSaver}
        onSessionFailure={() => false}
        addSecret={() => undefined}
        hasNtfySecret={false}
        kindsInfo={{ kinds: [], status: "ok", refetch: () => Promise.resolve() }}
        upsertKind={() => undefined}
        kindBusy={{ ids: new Set(), has: () => false, begin: () => undefined, end: () => undefined }}
        tintScheme="confetti"
        onKindChanged={() => undefined}
        onKindDeleted={() => undefined}
        onNotice={() => undefined}
        routingInfo={routingStub([D_OK])}
        webPush={null}
        userTag={null}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
    await user.click(phoneTest());
    expect(posts).toEqual([]);
    expect(saver.applyCounters).not.toHaveBeenCalled();
  });

  it("clears the test status when a new test starts", async () => {
    const d = deferred();
    let n = 0;
    const { user } = await open(
      {
        ...LIST_ROUTES,
        [DEST_TEST]: () => {
          n += 1;
          return n === 1 ? json({ settings: WITH }) : d.promise;
        },
      },
      WITH,
    );
    const btn = await screen.findByRole("button", { name: "Send test to family-server" });
    await user.click(btn);
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_DEST));
    await user.click(btn);
    await waitFor(() => expect(testStatus()).toBeEmptyDOMElement());
    await act(async () => {
      d.resolve(json({ settings: WITH }));
    });
  });

  it("clears the test status when a destination is removed", async () => {
    const { user } = await open(
      {
        ...LIST_ROUTES,
        [DEST_TEST]: () => json({ settings: WITH }),
        "DELETE /api/notify/destinations/6": () => json({ settings: WITH }),
      },
      WITH,
    );
    await user.click(await screen.findByRole("button", { name: "Send test to family-server" }));
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_DEST));
    await user.click(screen.getByRole("button", { name: "Remove destination old-server" }));
    await user.click(
      within(screen.getByRole("group", { name: "Remove destination old-server?" })).getByRole("button", { name: "Yes, remove" }),
    );
    await waitFor(() => expect(destStatus()).toHaveTextContent("Removed old-server"));
    expect(testStatus()).toBeEmptyDOMElement();
  });

  it("clears the test status when the setup block opens and closes", async () => {
    const { user } = await open(
      {
        ...LIST_ROUTES,
        [PHONE_TEST]: () => json({ settings: WITH }),
        "POST /api/notify/ntfy": () => json({ user_id: "u1", setup_url: SETUP_URL, password: null, settings: WITH }),
      },
      WITH,
    );
    await screen.findByRole("button", { name: "Send test to family-server" });
    await user.click(phoneTest());
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_PHONE));
    await user.click(screen.getByRole("button", { name: "Show setup again" }));
    await screen.findByRole("button", { name: "Hide setup" });
    expect(testStatus()).toBeEmptyDOMElement();
    await user.click(phoneTest());
    await waitFor(() => expect(testStatus()).toHaveTextContent(SENT_PHONE));
    await user.click(screen.getByRole("button", { name: "Hide setup" }));
    expect(testStatus()).toBeEmptyDOMElement();
  });
});

describe("the no-destination card notes", () => {
  const NONE = settings({ ntfy: false, destinations: 0, stale_destinations: 0 });
  const nowhere = () => screen.queryAllByText(/reminders have nowhere to go/);

  it("no longer renders the old Settings alert", async () => {
    await open({}, NONE);
    await screen.findAllByText(/reminders have nowhere to go/);
    expect(screen.queryByText("No place to send reminders yet.")).not.toBeInTheDocument();
    expect(document.querySelector(".alert")).toBeNull();
  });

  it("every card says it has nowhere to go when nothing can receive reminders", async () => {
    await open({}, NONE);
    expect(await screen.findByText("Birthday reminders have nowhere to go yet. Add a place above or set up ntfy.")).toBeInTheDocument();
    expect(screen.getByText("Other kinds reminders have nowhere to go yet. Add a place above or set up ntfy.")).toBeInTheDocument();
    expect(nowhere()).toHaveLength(4);
  });

  it("names the removed-or-stopped cause when a destination is stale", async () => {
    await open({ "GET /api/notify/destinations": () => json({ destinations: [D_STALE] }) }, settings({ ntfy: false, destinations: 1, stale_destinations: 1 }));
    expect(
      await screen.findByText("Birthday reminders have nowhere to go: the places picked were removed or stopped working."),
    ).toBeInTheDocument();
  });

  it("shows no note when ntfy is set up", async () => {
    await open({}, settings({ ntfy: true }));
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    expect(nowhere()).toHaveLength(0);
  });

  it("shows no note when a non-stale destination exists", async () => {
    await open(
      { "GET /api/notify/destinations": () => json({ destinations: [D_OK, D_STALE] }) },
      settings({ ntfy: false, destinations: 2, stale_destinations: 1 }),
    );
    await screen.findByRole("radiogroup", { name: "Birthday on ntfy" });
    expect(nowhere()).toHaveLength(0);
  });

  it("clears right after a destination is added, with no reload and no preference change", async () => {
    const pending = deferred();
    const { user } = await open({
      "PATCH /api/settings": () => pending.promise,
      "POST /api/notify/destinations": WEBHOOK_CREATED(9, "Hooks", HOOK_SECRET, { ntfy: false, list_view: "upcoming", color_scheme: "confetti" }),
    }, NONE);
    await screen.findAllByText(/reminders have nowhere to go/);
    await user.selectOptions(screen.getByLabelText("Dates view"), "month");
    await user.click(screen.getByRole("radio", { name: "Frosting" }));
    await fillAdd(user, "Hooks", "https://example.com/hook");
    await waitFor(() => expect(nowhere()).toHaveLength(0));
    // The notify response carried older preference values: the pending ones stay.
    expect(screen.getByLabelText("Dates view")).toHaveValue("month");
    expect(screen.getByRole("radio", { name: "Frosting" })).toBeChecked();
    expect(root().getAttribute("data-palette")).toBe("frosting");
    await act(async () => {
      pending.resolve(json(settings({ list_view: "month", color_scheme: "frosting" })));
    });
  });
});

describe("one-time secrets", () => {
  it("shows a webhook signing secret in a labelled panel that takes focus and is announced", async () => {
    const { user } = await open({ "POST /api/notify/destinations": WEBHOOK_CREATED(9, "old-server", HOOK_SECRET) });
    await fillAdd(user, "old-server", "https://example.com/hook");
    const region = await screen.findByRole("region", { name: "Signing secret for webhook: old-server" });
    expect(within(region).getByText(HOOK_SECRET)).toBeInTheDocument();
    const h2 = within(region).getByRole("heading", { level: 2 });
    await waitFor(() => expect(h2).toHaveFocus());
    expect(screen.getByTestId("secret-notice")).toHaveTextContent("Signing secret for webhook: old-server");
    expect(region).toHaveTextContent("Copy it before you leave this page");
    expect(region).toHaveTextContent("Lost it? Remove this destination and add it again");
    expect(region.textContent).not.toMatch(NO_PROMISE);
    await user.click(within(region).getByRole("button", { name: "Copy" }));
    expect(within(region).getByRole("status")).toHaveTextContent("Copied");
    expect(await navigator.clipboard.readText()).toBe(HOOK_SECRET);
  });

  it("says so when copying fails", async () => {
    const { user } = await open({ "POST /api/notify/destinations": WEBHOOK_CREATED(9, "old-server", HOOK_SECRET) });
    await fillAdd(user, "old-server", "https://example.com/hook");
    const region = await screen.findByRole("region", { name: HOOK_REGION("old-server") });
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    await user.click(within(region).getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(within(region).getByRole("status")).toHaveTextContent("Couldn't copy"));
  });

  it("keeps the secret when the person leaves Settings while the add is still in flight", async () => {
    const pending = deferred();
    const { user } = await open({ "POST /api/notify/destinations": () => pending.promise });
    await fillAdd(user, "old-server", "https://example.com/hook");
    await user.click(within(nav()).getByRole("link", { name: /Add/ }));
    expect(screen.queryByLabelText("Dates view")).not.toBeInTheDocument();
    await act(async () => {
      pending.resolve(WEBHOOK_CREATED(9, "old-server", HOOK_SECRET)());
    });
    const region = await screen.findByRole("region", { name: HOOK_REGION("old-server") });
    expect(region).toHaveTextContent(HOOK_SECRET);
  });

  it("stacks a second webhook secret, and acknowledging one leaves the other", async () => {
    let n = 0;
    const { user } = await open({
      "POST /api/notify/destinations": () => WEBHOOK_CREATED(++n + 8, n === 1 ? "first" : "second", n === 1 ? HOOK_SECRET : HOOK_SECRET_2)(),
    });
    await fillAdd(user, "first", "https://example.com/a");
    await screen.findByRole("region", { name: "Signing secret for webhook: first" });
    await fillAdd(user, "second", "https://example.com/b");
    const second = await screen.findByRole("region", { name: "Signing secret for webhook: second" });
    const first = screen.getByRole("region", { name: "Signing secret for webhook: first" });
    expect(first).toHaveTextContent(HOOK_SECRET);
    await waitFor(() => expect(within(second).getByRole("heading", { level: 2 })).toHaveFocus());
    await waitFor(() => expect(screen.getByTestId("secret-notice")).toHaveTextContent("Signing secret for webhook: second"));
    expect(screen.getByTestId("secret-notice")).not.toHaveTextContent("webhook: first");
    const regions = screen.getAllByRole("region");
    expect(regions.indexOf(first)).toBeLessThan(regions.indexOf(second));
    await user.click(within(first).getByRole("button", { name: "I've saved it" }));
    expect(screen.queryByRole("region", { name: "Signing secret for webhook: first" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Signing secret for webhook: second" })).toHaveTextContent(HOOK_SECRET_2);
  });

  it("acknowledging returns focus to the still-mounted trigger", async () => {
    const { user } = await open({ "POST /api/notify/destinations": WEBHOOK_CREATED(9, "old-server", HOOK_SECRET) });
    await fillAdd(user, "old-server", "https://example.com/hook");
    const region = await screen.findByRole("region", { name: "Signing secret for webhook: old-server" });
    await user.click(within(region).getByRole("button", { name: "I've saved it" }));
    expect(destAdd()).toHaveFocus();
  });

  it("acknowledging falls back to the screen heading when the trigger is gone, never another panel", async () => {
    const { user } = await open({ "POST /api/notify/destinations": WEBHOOK_CREATED(9, "old-server", HOOK_SECRET) });
    await fillAdd(user, "old-server", "https://example.com/hook");
    const region = await screen.findByRole("region", { name: "Signing secret for webhook: old-server" });
    await user.click(within(nav()).getByRole("link", { name: /Add/ }));
    await user.click(within(region).getByRole("button", { name: "I've saved it" }));
    expect(await screen.findByRole("heading", { level: 2, name: /Add/ })).toHaveFocus();
  });

  it("acknowledging never focuses another panel's heading", async () => {
    let n = 0;
    const { user } = await open({
      "POST /api/notify/destinations": () => WEBHOOK_CREATED(++n + 8, n === 1 ? "first" : "second", n === 1 ? HOOK_SECRET : HOOK_SECRET_2)(),
    });
    await fillAdd(user, "first", "https://example.com/a");
    const first = await screen.findByRole("region", { name: HOOK_REGION("first") });
    await fillAdd(user, "second", "https://example.com/b");
    const second = await screen.findByRole("region", { name: HOOK_REGION("second") });
    await user.click(within(nav()).getByRole("link", { name: /Add/ }));
    await user.click(within(second).getByRole("button", { name: "I've saved it" }));
    const screenH = await screen.findByRole("heading", { level: 2, name: /Add/ });
    expect(screenH).toHaveFocus();
    expect(within(first).getByRole("heading", { level: 2 })).not.toHaveFocus();
  });

  it("the panel is on every tab and survives a tab press, a hash change and the expired-session state", async () => {
    const { user } = await open({
      "POST /api/notify/destinations": WEBHOOK_CREATED(9, "old-server", HOOK_SECRET),
      "PATCH /api/settings": () => html(200),
    });
    await fillAdd(user, "old-server", "https://example.com/hook");
    await screen.findByRole("region", { name: "Signing secret for webhook: old-server" });
    await user.click(within(nav()).getByRole("link", { name: /Dates/ }));
    expect(screen.getByRole("region", { name: "Signing secret for webhook: old-server" })).toBeInTheDocument();
    await user.click(within(nav()).getByRole("link", { name: /Add/ }));
    expect(screen.getByRole("region", { name: "Signing secret for webhook: old-server" })).toBeInTheDocument();
    act(() => {
      window.history.pushState(null, "", "#/settings");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await user.selectOptions(await screen.findByLabelText("Dates view"), "month");
    expect(await screen.findByText("Your sign-in has expired.")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Signing secret for webhook: old-server" })).toHaveTextContent(HOOK_SECRET);
  });

  it("registers a beforeunload guard while a secret is held and removes it after the last acknowledgement", async () => {
    let n = 0;
    const { user } = await open({
      "POST /api/notify/destinations": () => WEBHOOK_CREATED(++n + 8, n === 1 ? "first" : "second", n === 1 ? HOOK_SECRET : HOOK_SECRET_2)(),
    });
    const fire = () => {
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(fire()).toBe(false);
    await fillAdd(user, "first", "https://example.com/a");
    const first = await screen.findByRole("region", { name: "Signing secret for webhook: first" });
    await fillAdd(user, "second", "https://example.com/b");
    const second = await screen.findByRole("region", { name: "Signing secret for webhook: second" });
    expect(fire()).toBe(true);
    await user.click(within(first).getByRole("button", { name: "I've saved it" }));
    expect(fire()).toBe(true);
    await user.click(within(second).getByRole("button", { name: "I've saved it" }));
    expect(fire()).toBe(false);
  });

  it("shows the ntfy password once, then the lost-password state on a repeat call", async () => {
    let n = 0;
    const { user } = await open({
      "POST /api/notify/ntfy": () =>
        json({ user_id: "u1", setup_url: SETUP_URL, password: ++n === 1 ? NTFY_PASSWORD : null, settings: settings({ ntfy: true }) }),
    }, settings({ ntfy: false }));
    await user.click(screen.getByRole("button", { name: "Set up phone" }));
    const region = await screen.findByRole("region", { name: "Your phone notification password" });
    expect(region).toHaveTextContent(NTFY_PASSWORD);
    expect(region).toHaveTextContent("Lost it? Generate a new password");
    expect(within(region).getByRole("link", { name: "Open the setup page" })).toHaveAttribute("href", SETUP_URL);
    await waitFor(() => expect(within(region).getByRole("heading", { level: 2 })).toHaveFocus());
    expect(screen.queryByRole("heading", { name: "Phone notifications are set up" })).not.toBeInTheDocument();
    expect(region.textContent).not.toMatch(NO_PROMISE);
    await user.click(within(region).getByRole("button", { name: "I've saved it" }));
    expect(screen.getByRole("button", { name: "Show setup again" })).toHaveFocus();
    // No password:null answer has happened yet, so acknowledging alone does not show the lost-password state.
    expect(screen.queryByRole("heading", { name: "Phone notifications are set up" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show setup again" }));
    expect(await screen.findByRole("heading", { name: "Phone notifications are set up" })).toBeInTheDocument();
    expect(screen.queryByText(NTFY_PASSWORD)).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Your phone notification password" })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Phone notifications are set up" })).toBeInTheDocument();
    expect(screen.getByText(/If you lost it, generate a new one/)).toBeInTheDocument();
  });

  it("a password:null repeat call never replaces an entry that is still held", async () => {
    let n = 0;
    const { user } = await open({
      "POST /api/notify/ntfy": () =>
        json({ user_id: "u1", setup_url: SETUP_URL, password: ++n === 1 ? NTFY_PASSWORD : null, settings: settings({ ntfy: true }) }),
    }, settings({ ntfy: false }));
    await user.click(screen.getByRole("button", { name: "Set up phone" }));
    await screen.findByRole("region", { name: "Your phone notification password" });
    await user.click(screen.getByRole("button", { name: "Show setup again" }));
    await waitFor(() => expect(count("POST /api/notify/ntfy")).toBe(2));
    expect(document.querySelectorAll("section[data-secret]")).toHaveLength(1);
    expect(screen.getByTestId("secret-1-value")).toHaveTextContent(NTFY_PASSWORD);
    expect(screen.queryByRole("heading", { name: "Phone notifications are set up" })).not.toBeInTheDocument();
  });

  it("Generate a new password asks for confirm first, then shows the new password beside the webhook secret", async () => {
    const { user } = await open({
      "POST /api/notify/ntfy": () => json({ user_id: "u1", setup_url: SETUP_URL, password: null, settings: settings({ ntfy: true, destinations: 1 }) }),
      "POST /api/notify/destinations": WEBHOOK_CREATED(9, "old-server", HOOK_SECRET),
      "POST /api/notify/ntfy/reset": () => json({ password: NTFY_PASSWORD, setup_url: SETUP_URL, settings: settings({ ntfy: true, destinations: 1 }) }),
    });
    await fillAdd(user, "old-server", "https://example.com/hook");
    const hook = await screen.findByRole("region", { name: "Signing secret for webhook: old-server" });
    await user.click(screen.getByRole("button", { name: "Show setup again" }));
    const generate = await screen.findByRole("button", { name: "Generate a new password" });
    await user.click(generate);
    expect(count("POST /api/notify/ntfy/reset")).toBe(0);
    await user.click(within(screen.getByRole("group", { name: "Generate a new password?" })).getByRole("button", { name: "Yes, generate" }));
    const ntfy = await screen.findByRole("region", { name: "Your phone notification password" });
    expect(ntfy).toHaveTextContent(NTFY_PASSWORD);
    expect(hook).toHaveTextContent(HOOK_SECRET);
    await waitFor(() => expect(within(ntfy).getByRole("heading", { level: 2 })).toHaveFocus());
    expect(secretSections()).toHaveLength(2);
    // The block is closed after a reset, so acknowledging lands on the phone row button.
    expect(screen.queryByRole("group", { name: "Phone notifications are set up" })).not.toBeInTheDocument();
    await user.click(within(ntfy).getByRole("button", { name: "I've saved it" }));
    expect(screen.getByRole("button", { name: "Show setup again" })).toHaveFocus();
    expect(screen.getByRole("region", { name: HOOK_REGION("old-server") })).toHaveTextContent(HOOK_SECRET);
  });

  it("a new ntfy password replaces only the ntfy entry and leaves the webhook entry as it was", async () => {
    const NEW_PASSWORD = "n3w0-pass-wrd9-zz11";
    let n = 0;
    const { user } = await open({
      "POST /api/notify/ntfy": () =>
        json({ user_id: "u1", setup_url: SETUP_URL, password: ++n === 1 ? NTFY_PASSWORD : NEW_PASSWORD, settings: settings({ ntfy: true }) }),
      "POST /api/notify/destinations": WEBHOOK_CREATED(9, "old-server", HOOK_SECRET),
    }, settings({ ntfy: false }));
    await user.click(screen.getByRole("button", { name: "Set up phone" }));
    await screen.findByRole("region", { name: NTFY_REGION });
    await fillAdd(user, "old-server", "https://example.com/hook");
    const hook = await screen.findByRole("region", { name: HOOK_REGION("old-server") });
    await user.click(screen.getByRole("button", { name: "Show setup again" }));
    await waitFor(() => expect(screen.getByRole("region", { name: NTFY_REGION })).toHaveTextContent(NEW_PASSWORD));
    expect(secretSections()).toHaveLength(2);
    expect(screen.queryByText(NTFY_PASSWORD)).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: HOOK_REGION("old-server") })).toBe(hook);
    expect(hook).toHaveTextContent(HOOK_SECRET);
    await waitFor(() => expect(within(screen.getByRole("region", { name: NTFY_REGION })).getByRole("heading", { level: 2 })).toHaveFocus());
  });

  const NULL_NTFY: Handler = () => json({ user_id: "u1", setup_url: SETUP_URL, password: null, settings: settings({ ntfy: true }) });
  const SETUP_GROUP = "Phone notifications are set up";
  const phoneBtn = (name: "Show setup again" | "Hide setup") => screen.getByRole("button", { name });

  it("opens the setup block inside the phone row when the first set-up answers password:null", async () => {
    const { user } = await open({ "POST /api/notify/ntfy": NULL_NTFY }, settings({ ntfy: false }));
    await user.click(screen.getByRole("button", { name: "Set up phone" }));
    const group = await screen.findByRole("group", { name: SETUP_GROUP });
    expect(within(screen.getByRole("list", { name: "Reminder destinations" })).getByRole("group", { name: SETUP_GROUP })).toBe(group);
    expect(screen.getByRole("heading", { level: 3, name: SETUP_GROUP })).toHaveFocus();
    const hide = phoneBtn("Hide setup");
    expect(hide).toHaveAttribute("aria-expanded", "true");
    expect(hide).toHaveAttribute("aria-controls", "ntfy-setup");
    expect(screen.getByText(/If you lost it, generate a new one/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Generate a new password" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open the setup page" })).toHaveAttribute("href", SETUP_URL);
    expect(secretSections()).toHaveLength(0);
    expect(document.querySelectorAll("#pw-h")).toHaveLength(1);
  });

  it("a phone set-up (ntfy false to true) reloads routing and destinations exactly once more; true on first load never does", async () => {
    const { user } = await open({ "POST /api/notify/ntfy": NULL_NTFY }, settings({ ntfy: false }));
    await waitFor(() => expect(count("GET /api/routing")).toBe(1));
    expect(count("GET /api/notify/destinations")).toBe(1);
    await user.click(screen.getByRole("button", { name: "Set up phone" }));
    await screen.findByRole("group", { name: SETUP_GROUP });
    await waitFor(() => expect(count("GET /api/routing")).toBe(2));
    await waitFor(() => expect(count("GET /api/notify/destinations")).toBe(2));
    await user.click(phoneBtn("Hide setup"));
    await user.click(phoneBtn("Show setup again"));
    await waitFor(() => expect(count("POST /api/notify/ntfy")).toBe(2));
    expect(count("GET /api/routing")).toBe(2);
    expect(count("GET /api/notify/destinations")).toBe(2);
  });

  it("ntfy already true on the first load causes no extra reload", async () => {
    await open({}, settings({ ntfy: true }));
    await waitFor(() => expect(count("GET /api/routing")).toBe(1));
    expect(count("GET /api/notify/destinations")).toBe(1);
  });

  it("Hide setup closes the block without a request and keeps focus on the button", async () => {
    const { user } = await open({ "POST /api/notify/ntfy": NULL_NTFY });
    await user.click(phoneBtn("Show setup again"));
    await screen.findByRole("group", { name: SETUP_GROUP });
    await user.click(phoneBtn("Hide setup"));
    expect(screen.queryByRole("group", { name: SETUP_GROUP })).not.toBeInTheDocument();
    expect(count("POST /api/notify/ntfy")).toBe(1);
    const show = phoneBtn("Show setup again");
    expect(show).toHaveFocus();
    expect(show).toHaveAttribute("aria-expanded", "false");
    expect(show).not.toHaveAttribute("aria-controls");
  });

  it("reopening posts again, opens the block and focuses the heading", async () => {
    const { user } = await open({ "POST /api/notify/ntfy": NULL_NTFY });
    await user.click(phoneBtn("Show setup again"));
    await screen.findByRole("group", { name: SETUP_GROUP });
    await user.click(phoneBtn("Hide setup"));
    await user.click(phoneBtn("Show setup again"));
    await screen.findByRole("group", { name: SETUP_GROUP });
    expect(count("POST /api/notify/ntfy")).toBe(2);
    expect(screen.getByRole("heading", { level: 3, name: SETUP_GROUP })).toHaveFocus();
  });

  it("Hide setup clears an open reset confirm so reopening shows no stale prompt", async () => {
    const { user } = await open({ "POST /api/notify/ntfy": NULL_NTFY });
    await user.click(phoneBtn("Show setup again"));
    await user.click(await screen.findByRole("button", { name: "Generate a new password" }));
    expect(confirms()).toHaveLength(1);
    await user.click(phoneBtn("Hide setup"));
    await user.click(phoneBtn("Show setup again"));
    await screen.findByRole("group", { name: SETUP_GROUP });
    expect(confirms()).toHaveLength(0);
  });

  it("Hide setup is ignored and aria-disabled while a reset is in flight", async () => {
    const reset = deferred();
    const { user } = await open({
      "POST /api/notify/ntfy": NULL_NTFY,
      "POST /api/notify/ntfy/reset": () => reset.promise,
    });
    await user.click(phoneBtn("Show setup again"));
    await user.click(await screen.findByRole("button", { name: "Generate a new password" }));
    await user.click(within(screen.getByRole("group", { name: "Generate a new password?" })).getByRole("button", { name: "Yes, generate" }));
    await waitFor(() => expect(phoneBtn("Hide setup")).toHaveAttribute("aria-disabled", "true"));
    await user.click(phoneBtn("Hide setup"));
    expect(screen.getByRole("group", { name: SETUP_GROUP })).toBeInTheDocument();
    expect(count("POST /api/notify/ntfy/reset")).toBe(1);
    reset.resolve(json({ password: NTFY_PASSWORD, setup_url: SETUP_URL, settings: settings({ ntfy: true }) }));
    const region = await screen.findByRole("region", { name: NTFY_REGION });
    expect(region).toHaveTextContent(NTFY_PASSWORD);
    expect(screen.queryByRole("group", { name: SETUP_GROUP })).not.toBeInTheDocument();
    expect(phoneBtn("Show setup again")).not.toHaveAttribute("aria-disabled");
  });

  it.each([
    [409, "ntfy_not_set_up", "Phone notifications aren't set up yet."],
    [429, "rate_limited", "Too many tries. Wait a minute and try again."],
    [500, "notify_unavailable", "Reminders are unavailable right now. Try again in a minute."],
  ])("a failed reset (%i) keeps the block open, shows the error and refocuses Generate", async (status, code, text) => {
    const { user } = await open({
      "POST /api/notify/ntfy": NULL_NTFY,
      "POST /api/notify/ntfy/reset": () => json({ error: code }, status),
    });
    await user.click(phoneBtn("Show setup again"));
    await user.click(await screen.findByRole("button", { name: "Generate a new password" }));
    await user.click(within(screen.getByRole("group", { name: "Generate a new password?" })).getByRole("button", { name: "Yes, generate" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent(text));
    expect(screen.getByRole("group", { name: SETUP_GROUP })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Generate a new password" })).toHaveFocus());
  });

  it("an unrelated settings change never moves focus back to the setup heading", async () => {
    const { user } = await open({
      "POST /api/notify/ntfy": NULL_NTFY,
      "PATCH /api/settings": (init) => json(settings({ ntfy: true, ...(JSON.parse(String(init?.body)) as Partial<Settings>) })),
    });
    await user.click(phoneBtn("Show setup again"));
    await screen.findByRole("group", { name: SETUP_GROUP });
    const radio = screen.getByRole("radio", { name: "Frosting" });
    await user.click(radio);
    await waitFor(() => expect(radio).toBeChecked());
    expect(screen.getByRole("heading", { level: 3, name: SETUP_GROUP })).not.toHaveFocus();
    expect(radio).toHaveFocus();
  });

  it("a held secret with password:null focuses the panel heading and keeps the block closed", async () => {
    let n = 0;
    const { user } = await open({
      "POST /api/notify/ntfy": () =>
        json({ user_id: "u1", setup_url: SETUP_URL, password: ++n === 1 ? NTFY_PASSWORD : null, settings: settings({ ntfy: true }) }),
    }, settings({ ntfy: false }));
    await user.click(screen.getByRole("button", { name: "Set up phone" }));
    const region = await screen.findByRole("region", { name: NTFY_REGION });
    await user.click(phoneBtn("Show setup again"));
    await waitFor(() => expect(count("POST /api/notify/ntfy")).toBe(2));
    await waitFor(() => expect(within(region).getByRole("heading", { level: 2 })).toHaveFocus());
    expect(destStatus()).toHaveTextContent("Your phone notification password is shown above.");
    expect(screen.queryByRole("group", { name: SETUP_GROUP })).not.toBeInTheDocument();
    const show = phoneBtn("Show setup again");
    expect(show).toHaveAttribute("aria-expanded", "false");
    expect(show).not.toHaveAttribute("aria-controls");
  });

  it("cancelling the reset confirm focuses Generate a new password", async () => {
    const { user } = await open({ "POST /api/notify/ntfy": NULL_NTFY });
    await user.click(phoneBtn("Show setup again"));
    await user.click(await screen.findByRole("button", { name: "Generate a new password" }));
    await user.click(within(screen.getByRole("group", { name: "Generate a new password?" })).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Generate a new password" })).toHaveFocus();
  });

  it("copy for ntfy_not_set_up and rate_limited on reset", async () => {
    let code = "ntfy_not_set_up";
    const { user } = await open({
      "POST /api/notify/ntfy": () => json({ user_id: "u1", setup_url: SETUP_URL, password: null, settings: settings({ ntfy: true }) }),
      "POST /api/notify/ntfy/reset": () => json({ error: code }, code === "rate_limited" ? 429 : 409),
    });
    await user.click(screen.getByRole("button", { name: "Show setup again" }));
    for (const [c, text] of [
      ["ntfy_not_set_up", "Phone notifications aren't set up yet."],
      ["rate_limited", "Too many tries. Wait a minute and try again."],
    ] as const) {
      code = c;
      await user.click(await screen.findByRole("button", { name: "Generate a new password" }));
      await user.click(within(screen.getByRole("group", { name: "Generate a new password?" })).getByRole("button", { name: "Yes, generate" }));
      await waitFor(() => expect(destStatus()).toHaveTextContent(text));
    }
  });

  it("never writes either secret to localStorage or sessionStorage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { user } = await open({
      "PATCH /api/settings": (init) => json(settings({ ntfy: false, ...(JSON.parse(String(init?.body)) as Partial<Settings>) })),
      "POST /api/notify/ntfy": () => json({ user_id: "u1", setup_url: SETUP_URL, password: NTFY_PASSWORD, settings: settings({ ntfy: true }) }),
      "POST /api/notify/destinations": WEBHOOK_CREATED(9, "old-server", HOOK_SECRET),
    }, settings({ ntfy: false }));
    // Picking a scheme writes the palette to localStorage, so the stores really are in use during this flow.
    await user.click(screen.getByRole("radio", { name: "Frosting" }));
    await user.click(screen.getByRole("button", { name: "Set up phone" }));
    await screen.findByRole("region", { name: NTFY_REGION });
    await fillAdd(user, "old-server", "https://example.com/hook");
    const hook = await screen.findByRole("region", { name: HOOK_REGION("old-server") });
    const noSecrets = () => {
      expect(window.localStorage.length).toBeGreaterThan(0);
      for (const store of [window.localStorage, window.sessionStorage]) {
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i) ?? "";
          const entry = `${k}=${store.getItem(k) ?? ""}`;
          expect(entry).not.toContain(NTFY_PASSWORD);
          expect(entry).not.toContain(HOOK_SECRET);
        }
      }
      expect(setItem).toHaveBeenCalled();
      for (const [k, v] of setItem.mock.calls) {
        expect(`${k}=${v}`).not.toContain(NTFY_PASSWORD);
        expect(`${k}=${v}`).not.toContain(HOOK_SECRET);
      }
    };
    noSecrets();
    await user.click(within(hook).getByRole("button", { name: "I've saved it" }));
    await user.click(within(screen.getByRole("region", { name: NTFY_REGION })).getByRole("button", { name: "I've saved it" }));
    noSecrets();
  });
});
