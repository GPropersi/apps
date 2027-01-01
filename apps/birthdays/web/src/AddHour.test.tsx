import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Settings } from "./api";
import { draftTag } from "./draft";
import { withEmptyCopyLists, withNotes } from "./test-helpers";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const EMAIL = "alex@example.com";
const POST = "POST /api/birthdays";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(withNotes(body)), { status, headers: { "Content-Type": "application/json" } });
}

const SETTINGS: Settings = {
  auto_remind: true,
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

const KIND = { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true };
function created(over: Partial<Birthday> = {}): Birthday {
  return {
    id: 9,
    name: "Mia",
    month: 3,
    day: 5,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: EMAIL,
    reminder_offsets: [7, 1],
    kind: KIND,
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
    ...over,
  };
}

let calls: { key: string; body: unknown }[] = [];

function mount(over: Routes = {}, settings: Settings = SETTINGS) {
  calls = [];
  const table: Routes = {
    ...withEmptyCopyLists({}),
    "GET /api/me": () => json({ email: EMAIL, settings }),
    "GET /api/birthdays": () => json({ birthdays: [] }),
    "GET /api/kinds": () => json({ kinds: [{ ...KIND, date_count: 0 }] }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    [POST]: () => json(created(), 201),
    ...over,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push({ key, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      const h = table[key];
      return Promise.resolve(h ? h(init) : new Response("<html></html>", { status: 404 }));
    }),
  );
  return { user: userEvent.setup(), ...render(<App />) };
}

const postCount = () => calls.filter((c) => c.key === POST).length;
const postBody = () => calls.filter((c) => c.key === POST)[0]?.body as Record<string, unknown>;
const addButton = () => screen.getByRole("button", { name: "Add date" });
const remindBox = () => screen.getByRole("checkbox", { name: /^Remind me/ });
const advanced = () => screen.getByTestId("add-advanced");
const summary = () => advanced().querySelector("summary") as HTMLElement;
const hourSelect = () => document.getElementById("add-hour") as HTMLSelectElement;
const status = () => screen.getByTestId("add-status");
const BASE = { name: "Mia", month: 3, day: 5, offsets: [7, 1], kind_id: 1, yearly: true };
const HINT_DEFAULT =
  "Sent at 7am Pacific. Your choice is kept for next time. A time that has already passed this year starts next year.";
const HINT_NINE =
  "Sent at 9pm Pacific for this date only. Your timing choice is kept for next time. A time that has already passed this year starts next year.";

type U = ReturnType<typeof userEvent.setup>;

async function fillAdd(user: U) {
  const name = await screen.findByLabelText("Title");
  await waitFor(() => expect(name).toBeEnabled());
  await user.type(name, "Mia");
  await user.click(screen.getByRole("radio", { name: "March" }));
  await user.type(screen.getByLabelText("Day"), "5");
}

async function openAdvanced(user: U) {
  await user.click(summary());
  await waitFor(() => expect(advanced()).toHaveAttribute("open"));
}

async function pick(user: U, value: string) {
  await user.selectOptions(hourSelect(), value);
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "#/add");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

describe("Add form: Advanced options hour", () => {
  it("is collapsed by default and an untouched add sends no send_hour", async () => {
    const { user } = mount();
    await fillAdd(user);
    expect(advanced()).not.toHaveAttribute("open");
    expect(summary()).toHaveTextContent("Advanced options");
    expect(hourSelect().value).toBe("");
    expect(screen.getByRole("option", { name: "Follow Settings (7 AM)" })).toBeInTheDocument();
    await user.click(addButton());
    await waitFor(() => expect(postCount()).toBe(1));
    expect(postBody()).toEqual(BASE);
  });

  it("is hidden while Remind me is off", async () => {
    const { user } = mount({}, { ...SETTINGS, auto_remind: false });
    await fillAdd(user);
    expect(screen.queryByTestId("add-advanced")).not.toBeInTheDocument();
  });

  it("sends the picked hour", async () => {
    const { user } = mount();
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "21");
    expect(status()).toHaveTextContent("Send hour set to 9 PM.");
    await user.click(addButton());
    await waitFor(() => expect(postCount()).toBe(1));
    expect(postBody()).toEqual({ ...BASE, send_hour: 21 });
  });

  it("sends hour 0 (12 AM) rather than dropping it", async () => {
    const { user } = mount();
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "0");
    await user.click(addButton());
    await waitFor(() => expect(postCount()).toBe(1));
    expect(postBody()).toEqual({ ...BASE, send_hour: 0 });
  });

  it("an hour equal to the global hour is a real override", async () => {
    const { user } = mount();
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "7");
    await user.click(addButton());
    await waitFor(() => expect(postCount()).toBe(1));
    expect(postBody()).toEqual({ ...BASE, send_hour: 7 });
  });

  it("Reset to default sends no send_hour and announces it", async () => {
    const { user } = mount();
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "21");
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(status()).toHaveTextContent("Send hour back to default.");
    expect(document.activeElement?.id === "add-hour").toBe(true);
    await user.click(addButton());
    await waitFor(() => expect(postCount()).toBe(1));
    expect(postBody()).toEqual(BASE);
  });

  it("choosing the Follow Settings placeholder means no override", async () => {
    const { user } = mount();
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "21");
    await pick(user, "");
    expect(status()).toHaveTextContent("Send hour back to default.");
    await user.click(addButton());
    await waitFor(() => expect(postCount()).toBe(1));
    expect(postBody()).toEqual(BASE);
  });

  it("turning Remind me off drops the hour from the body, and on again brings it back", async () => {
    const { user } = mount();
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "21");
    await user.click(remindBox());
    expect(screen.queryByTestId("add-advanced")).not.toBeInTheDocument();
    await user.click(remindBox());
    expect(advanced()).toHaveAttribute("open");
    expect(summary()).toHaveTextContent("Advanced options · 9 PM");
    expect(hourSelect().value).toBe("21");
    expect(screen.getByText("Custom")).toBeInTheDocument();
    await user.click(addButton());
    await waitFor(() => expect(postCount()).toBe(1));
    expect(postBody()).toEqual({ ...BASE, send_hour: 21 });
  });

  it("with Remind me off at submit no send_hour is sent", async () => {
    const { user } = mount();
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "21");
    await user.click(remindBox());
    await user.click(addButton());
    await waitFor(() => expect(postCount()).toBe(1));
    expect(postBody()).toEqual({ ...BASE, offsets: [] });
  });

  it("a restored draft with an hour shows the disclosure open on 9 PM", async () => {
    window.sessionStorage.setItem(
      "birthdays:add-draft",
      JSON.stringify({ who: draftTag(EMAIL), name: "Kept", month: 4, day: "9", year: "", remind: true, sendHour: 21 }),
    );
    mount();
    await waitFor(() => expect(screen.getByLabelText("Title")).toHaveValue("Kept"));
    await waitFor(() => expect(advanced()).toHaveAttribute("open"));
    expect(hourSelect().value).toBe("21");
    expect(summary()).toHaveTextContent("Advanced options · 9 PM");
  });

  it("after a successful add the disclosure is collapsed and back to Default", async () => {
    const { user } = mount();
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "21");
    await user.click(addButton());
    await waitFor(() => expect(postCount()).toBe(1));
    await waitFor(() => expect(advanced()).not.toHaveAttribute("open"));
    expect(hourSelect().value).toBe("");
    expect(summary()).toHaveTextContent("Advanced options");
    expect(summary().textContent).not.toContain("·");
  });

  it("an invalid_hour response opens the disclosure, shows the error and focuses the select", async () => {
    const { user } = mount({ [POST]: () => json({ error: "invalid_hour" }, 400) });
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "21");
    await user.click(summary());
    await waitFor(() => expect(advanced()).not.toHaveAttribute("open"));
    await user.click(addButton());
    await waitFor(() => expect(postCount()).toBe(1));
    await waitFor(() => expect(advanced()).toHaveAttribute("open"));
    expect(screen.getByText("Pick an hour from the list.")).toBeInTheDocument();
    expect(hourSelect()).toHaveAttribute("aria-invalid", "true");
    await waitFor(() => expect(document.activeElement?.id === "add-hour").toBe(true));
    expect(screen.getByTestId("add-alert")).toBeEmptyDOMElement();
  });

  it("picking another hour after invalid_hour clears the error", async () => {
    const { user } = mount({ [POST]: () => json({ error: "invalid_hour" }, 400) });
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "21");
    await user.click(addButton());
    await screen.findByText("Pick an hour from the list.");
    await pick(user, "20");
    expect(screen.queryByText("Pick an hour from the list.")).not.toBeInTheDocument();
    expect(hourSelect()).not.toHaveAttribute("aria-invalid");
  });

  it("a stale invalid_hour error is cleared at the start of the next submit", async () => {
    let n = 0;
    let release!: (r: Response) => void;
    const gate = new Promise<Response>((r) => {
      release = r;
    });
    const { user } = mount({ [POST]: () => (++n === 1 ? json({ error: "invalid_hour" }, 400) : gate) });
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "21");
    await user.click(addButton());
    await screen.findByText("Pick an hour from the list.");
    await user.click(addButton());
    await waitFor(() => expect(postCount()).toBe(2));
    expect(screen.queryByText("Pick an hour from the list.")).not.toBeInTheDocument();
    expect(hourSelect()).not.toHaveAttribute("aria-invalid");
    release(json(created(), 201));
    await waitFor(() => expect(advanced()).not.toHaveAttribute("open"));
  });

  it("Remind me off then on shows no stale hour error", async () => {
    const { user } = mount({ [POST]: () => json({ error: "invalid_hour" }, 400) });
    await fillAdd(user);
    await openAdvanced(user);
    await pick(user, "21");
    await user.click(addButton());
    await screen.findByText("Pick an hour from the list.");
    await user.click(remindBox());
    await user.click(remindBox());
    expect(screen.queryByText("Pick an hour from the list.")).not.toBeInTheDocument();
    expect(hourSelect()).not.toHaveAttribute("aria-invalid");
  });

  it("names the picked hour in the timing hint and the summary while collapsed", async () => {
    const { user } = mount();
    await fillAdd(user);
    expect(document.getElementById("add-timing-hint")?.textContent).toBe(HINT_DEFAULT);
    await openAdvanced(user);
    await pick(user, "21");
    await user.click(summary());
    await waitFor(() => expect(advanced()).not.toHaveAttribute("open"));
    expect(document.getElementById("add-timing-hint")?.textContent).toBe(HINT_NINE);
    expect(summary()).toHaveTextContent("Advanced options · 9 PM");
  });
});
