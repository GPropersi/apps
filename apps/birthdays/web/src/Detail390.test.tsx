import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Destination, Kind, Routing, Settings } from "./api";
import { withEmptyCopyLists, withNotes } from "./test-helpers";

// Per-date overrides (routing, send hour, re-file) at a 390px viewport: a narrow matchMedia stub, every new control.

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const EMAIL = "alex@example.com";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(withNotes(body)), { status, headers: { "Content-Type": "application/json" } });
}
const gone = () => new Response(null, { status: 204 });

function setMedia(narrow: boolean) {
  vi.stubGlobal(
    "matchMedia",
    (q: string) =>
      ({
        matches: q.includes("max-width") ? narrow : q.includes("pointer: fine") ? !narrow : false,
        media: q,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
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

const BIRTHDAY_KIND: Kind = { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true };
const OTHER_KIND: Kind = { id: 3, name: "Other kinds", built_in: true, tint: 2, gift_ideas: true, notes: true };
const FAMILY: Kind = { id: 9, name: "Family", built_in: false, tint: 3, gift_ideas: true, notes: true };
const QUIET: Kind = { id: 10, name: "Quiet", built_in: false, tint: 4, gift_ideas: true, notes: false };
const ALL_KINDS = [BIRTHDAY_KIND, OTHER_KIND, FAMILY, QUIET];

function owned(over: Partial<Birthday> = {}): Birthday {
  return {
    id: 1,
    name: "Sam Rivera",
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
const PAST = { year: 2026, month: 11, day: 15, yearly: false };

const EMPTY: Routing = { kind_rules: [], date_rules: [], setup_url: null };

let calls: string[] = [];
let date: Birthday = owned();
let server: Routing = EMPTY;

function mount(start: Birthday, over: Routes = {}) {
  calls = [];
  date = start;
  server = EMPTY;
  const id = start.id;
  const table: Routes = {
    ...withEmptyCopyLists({}),
    "GET /api/me": () => json({ email: EMAIL, settings: SETTINGS }),
    "GET /api/birthdays": () => json({ birthdays: [date] }),
    "GET /api/kinds": () => json({ kinds: ALL_KINDS.map((k) => ({ ...k, date_count: 0 })) }),
    "GET /api/routing": () => json(server),
    "GET /api/notify/destinations": () => json({ destinations: [D_OK, D_HOOK] }),
    [`GET /api/birthdays/${id}`]: () => json({ birthday: date, gifts: [] }),
    [`PUT /api/birthdays/${id}/routing`]: (init) => {
      server = {
        ...server,
        date_rules: [{ birthday_id: id, ...JSON.parse(String(init?.body)) }],
      };
      return json(server);
    },
    [`DELETE /api/birthdays/${id}/routing`]: () => {
      server = { ...server, date_rules: [] };
      return gone();
    },
    [`PUT /api/birthdays/${id}/send-hour`]: (init) => {
      date = { ...date, send_hour: JSON.parse(String(init?.body)).send_hour };
      return json({ send_hour: date.send_hour });
    },
    [`DELETE /api/birthdays/${id}/send-hour`]: () => {
      date = { ...date, send_hour: null };
      return gone();
    },
    ...over,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const h = table[key];
      return Promise.resolve(h ? h(init) : new Response("<html></html>", { status: 404 }));
    }),
  );
  window.history.replaceState(null, "", `#/b/${id}`);
  return { user: userEvent.setup(), ...render(<App />) };
}

function gate() {
  let release: (r: Response) => void = () => undefined;
  const p = new Promise<Response>((res) => {
    release = res;
  });
  return { p, release: (r: Response) => release(r) };
}

async function nextDay() {
  vi.setSystemTime(new Date(2026, 10, 17, 12, 0, 0));
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

const count = (key: string) => calls.filter((c) => c === key).length;
const live = () => screen.getByTestId("detail-live");
const TRIGGER = "Choose different places for this date";
const trigger = () => screen.getByRole("button", { name: TRIGGER });
const hourSel = () => screen.getByRole("combobox", { name: "Send hour for this date" }) as HTMLSelectElement;
const chipOf = (g: HTMLElement) => (g.querySelector(".rhead .chip") ?? g.querySelector(".chip"))?.textContent ?? "";
const resetBtn = () => screen.queryByRole("button", { name: "Reset to default" });
const activeId = () => document.activeElement?.id ?? "";

function expectNoOverrides() {
  expect(screen.queryByRole("button", { name: TRIGGER })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Send hour for this date" })).toBeNull();
  expect(screen.queryByText(/goes to/)).toBeNull();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 16, 12, 0, 0));
  window.sessionStorage.clear();
  setMedia(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "#/");
});

describe("per-date overrides at 390px", () => {
  it("the Send a test button and its own status region render", async () => {
    mount(owned());
    const btn = await screen.findByRole("button", { name: "Send a test of this reminder to this device" });
    const box = btn.closest(".datetest");
    expect(box === null).toBe(false);
    expect(box?.querySelectorAll('button[data-trigger="date-test"]').length).toBe(1);
    expect(box?.querySelectorAll('p.status[role="status"]').length).toBe(1);
  });

  it("a per-date routing override: open, tick, Custom, Reset back to Default", async () => {
    const { user } = mount(owned());
    const g = await screen.findByRole("group", { name: "Birthday goes to" });
    await waitFor(() => expect(chipOf(g)).toBe("Default"));
    await user.click(trigger());
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    await waitFor(() => expect(screen.getByRole("radio", { name: "Main topic" })).toHaveFocus());
    await user.click(screen.getByRole("checkbox", { name: "Webhook: hooks" }));
    const custom = await screen.findByRole("group", { name: "This date goes to" });
    await waitFor(() => expect(chipOf(custom)).toBe("Custom"));
    expect(count("PUT /api/birthdays/1/routing")).toBe(1);
    await waitFor(() => expect(live()).toHaveTextContent("This date saved."));
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    const back = await screen.findByRole("group", { name: "Birthday goes to" });
    await waitFor(() => expect(chipOf(back)).toBe("Default"));
    expect(count("DELETE /api/birthdays/1/routing")).toBe(1);
    expect(resetBtn()).toBeNull();
  });

  it("the disclosure toggles aria-expanded and returns focus to the trigger on close", async () => {
    const { user } = mount(owned());
    await screen.findByRole("group", { name: "Birthday goes to" });
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger());
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    await user.click(trigger());
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    expect(trigger()).toHaveFocus();
  });

  it("a per-date hour override: choose, Custom, Reset back to Default", async () => {
    const { user } = mount(owned());
    await user.click(await screen.findByText("Advanced options"));
    const g = await screen.findByRole("group", { name: "Send hour for this date" });
    expect(chipOf(g)).toBe("Default");
    await user.selectOptions(hourSel(), "9");
    await waitFor(() => expect(chipOf(g)).toBe("Custom"));
    await waitFor(() => expect(live()).toHaveTextContent("Send hour for this date saved."));
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await waitFor(() => expect(chipOf(g)).toBe("Default"));
    expect(hourSel().value).toBe("");
    expect(count("DELETE /api/birthdays/1/send-hour")).toBe(1);
  });

});

describe("past one-off at 390px", () => {
  it("shows none of the controls for the owner, only the passed note", async () => {
    mount(owned(PAST));
    await screen.findByRole("heading", { name: "Sam Rivera" });
    await screen.findByText("This date has passed", { exact: false });
    expectNoOverrides();
    expect(document.getElementById("rm-passed") !== null).toBe(true);
  });

  it("opening a past one-off directly does not move focus to the passed note", async () => {
    mount(owned(PAST));
    await screen.findByText("This date has passed", { exact: false });
    expect(activeId()).not.toBe("rm-passed");
  });

  it("a later today removes the controls without throwing and focuses the passed note", async () => {
    const { user } = mount(owned({ year: 2026, month: 11, day: 16, yearly: false }));
    await user.click(await screen.findByRole("combobox", { name: "Send hour for this date" }));
    expect(hourSel()).toHaveFocus();
    await nextDay();
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Send hour for this date" })).toBeNull());
    expectNoOverrides();
    expect(activeId()).toBe("rm-passed");
    expect(document.getElementById("rm-passed")).toHaveAttribute("tabindex", "-1");
    expect(within(live()).queryByText(/./)).toBeNull();
  });

  it("focus already elsewhere is not stolen when the date turns past", async () => {
    mount(owned({ year: 2026, month: 11, day: 16, yearly: false }));
    await screen.findByRole("group", { name: "Send hour for this date" });
    const back = document.querySelector("nav.back a") as HTMLElement;
    back.focus();
    await nextDay();
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Send hour for this date" })).toBeNull());
    expect(document.activeElement === back).toBe(true);
    expect(activeId()).not.toBe("rm-passed");
  });

  it("a rule write that settles after the date turned past is silent and does not throw", async () => {
    const first = gate();
    const { user } = mount(owned({ year: 2026, month: 11, day: 16, yearly: false }), {
      "PUT /api/birthdays/1/routing": () => first.p,
    });
    await screen.findByRole("group", { name: "Birthday goes to" });
    await user.click(trigger());
    await user.click(screen.getByRole("checkbox", { name: "Webhook: hooks" }));
    await waitFor(() => expect(count("PUT /api/birthdays/1/routing")).toBe(1));
    await nextDay();
    await waitFor(() => expect(screen.queryByRole("button", { name: TRIGGER })).toBeNull());
    await act(async () => {
      first.release(json({ kind_rules: [], date_rules: [{ birthday_id: 1, ntfy: "main", destination_ids: [5] }], setup_url: null }));
    });
    expect(live().textContent).toBe("");
    expectNoOverrides();
  });

  it("a failed rule write after the date turned past is silent", async () => {
    const first = gate();
    const { user } = mount(owned({ year: 2026, month: 11, day: 16, yearly: false }), {
      "PUT /api/birthdays/1/routing": () => first.p,
    });
    await screen.findByRole("group", { name: "Birthday goes to" });
    await user.click(trigger());
    await user.click(screen.getByRole("checkbox", { name: "Webhook: hooks" }));
    await waitFor(() => expect(count("PUT /api/birthdays/1/routing")).toBe(1));
    await nextDay();
    await waitFor(() => expect(screen.queryByRole("button", { name: TRIGGER })).toBeNull());
    await act(async () => {
      first.release(json({ error: "invalid_rule" }, 400));
    });
    expect(live().textContent).toBe("");
  });

  it("a successful hour write that settles after the date turned past is silent", async () => {
    const first = gate();
    const { user } = mount(owned({ year: 2026, month: 11, day: 16, yearly: false }), {
      "PUT /api/birthdays/1/send-hour": () => first.p,
    });
    await user.selectOptions(await screen.findByRole("combobox", { name: "Send hour for this date" }), "9");
    await waitFor(() => expect(count("PUT /api/birthdays/1/send-hour")).toBe(1));
    await nextDay();
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Send hour for this date" })).toBeNull());
    await act(async () => {
      first.release(json({ send_hour: 9 }));
    });
    expect(live().textContent).toBe("");
    expectNoOverrides();
  });

  it("a failed hour write that settles after the date turned past is silent", async () => {
    const first = gate();
    const { user } = mount(owned({ year: 2026, month: 11, day: 16, yearly: false }), {
      "PUT /api/birthdays/1/send-hour": () => first.p,
    });
    await user.selectOptions(await screen.findByRole("combobox", { name: "Send hour for this date" }), "9");
    await waitFor(() => expect(count("PUT /api/birthdays/1/send-hour")).toBe(1));
    await nextDay();
    await waitFor(() => expect(screen.queryByRole("combobox", { name: "Send hour for this date" })).toBeNull());
    await act(async () => {
      first.release(json({ error: "invalid_hour" }, 400));
    });
    expect(live().textContent).toBe("");
    expectNoOverrides();
  });
});
