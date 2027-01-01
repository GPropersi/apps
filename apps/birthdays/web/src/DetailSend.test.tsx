import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Settings } from "./api";
import { failureText } from "./messages";
import { SendCopySection } from "./SendCopySection";
import { withEmptyShares, withNotes } from "./test-helpers";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const JSON_CT = { "Content-Type": "application/json" };
const EMAIL = "alex@example.com";
const TO = "pat@example.test";
const GET = "GET /api/birthdays/1";
const SEND = "POST /api/birthdays/send";
const SENT_TEXT = `Sent a copy of Sam Rivera to ${TO}. They'll review it in Dates.`;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(withNotes(body)), { status, headers: JSON_CT });
}
function errJson(code: string, status: number): Response {
  return new Response(JSON.stringify({ error: code }), { status, headers: JSON_CT });
}
// A non-JSON 401 is how the client reads an expired sign-in (the edge answers with its login page).
function expired(): Response {
  return new Response("<html>login</html>", { status: 401, headers: { "Content-Type": "text/html" } });
}
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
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
  destinations: 0,
  stale_destinations: 0,
};

function bd(id: number, name: string, over: Partial<Birthday> = {}): Birthday {
  return {
    id,
    name,
    month: 11,
    day: 16,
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

const SAM = bd(1, "Sam Rivera");
const ZED = bd(3, "Zed Young", { is_mine: false, owner_email: "pat@example.com" });

let calls: string[] = [];
let sendBodies: unknown[] = [];

function mount(routes: Routes = {}) {
  calls = [];
  sendBodies = [];
  const table: Routes = {
    ...withEmptyShares({}),
    "GET /api/me": () => json({ email: EMAIL, settings: SETTINGS }),
    "GET /api/birthdays": () => json({ birthdays: [SAM, ZED] }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    "GET /api/kinds": () => json({ kinds: [] }),
    "GET /api/birthdays/sent": () => json({ batches: [] }),
    "GET /api/members/recipients?q=": () => json({ members: [] }),
    [GET]: () => json({ birthday: SAM, gifts: [], notes: [], linked_with: [] }),
    ...routes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      if (key === SEND && typeof init?.body === "string") {
        sendBodies.push(JSON.parse(init.body));
      }
      const h = table[key];
      return Promise.resolve(h ? h(init) : errJson("not_found", 404));
    }),
  );
  return { user: userEvent.setup(), ...render(<App />) };
}

const live = () => screen.getByTestId("detail-live");
const notice = () => screen.getByTestId("app-notice");
const openBtn = () => screen.getByRole("button", { name: "Send a copy…" });
const dialog = () => screen.queryByRole("dialog");
const visible = () => document.querySelector("p.status.added");

async function openDetail(routes: Routes = {}) {
  window.history.replaceState(null, "", "#/b/1");
  const m = mount(routes);
  await screen.findByRole("heading", { level: 2, name: "Send a copy" });
  return m;
}

async function sendFromDate(user: ReturnType<typeof userEvent.setup>) {
  fireEvent.click(openBtn());
  await user.type(within(await screen.findByRole("dialog")).getByRole("combobox"), TO);
  await user.click(screen.getByRole("button", { name: "Send copy" }));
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
});

describe("Send a copy on the date", () => {
  it("is absent on a date shared with you", async () => {
    window.history.replaceState(null, "", "#/b/3");
    mount({ "GET /api/birthdays/3": () => json({ birthday: ZED, gifts: [] }) });
    await screen.findByRole("heading", { level: 2, name: "Zed Young" });
    expect(screen.queryByRole("heading", { name: "Send a copy" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send a copy…" })).toBeNull();
  });

  it("has no live-share section, share form or Stop sharing control", async () => {
    await openDetail();
    expect(screen.getByRole("heading", { name: "Send a copy" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Share live (being retired)" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    expect(screen.queryByRole("form", { name: "Share this date" })).toBeNull();
    expect(screen.queryByText("Stop sharing", { exact: false })).toBeNull();
  });

  it("is disabled and opens nothing with the page down", () => {
    render(<SendCopySection id={1} name="Sam Rivera" disabled say={() => {}} fail={() => null} onNotice={() => {}} />);
    const b = openBtn() as HTMLButtonElement;
    expect(b.disabled).toBe(true);
    fireEvent.click(b);
    expect(dialog()).toBeNull();
  });

  it("opens the dialog titled for the date and POSTs that id", async () => {
    const { user } = await openDetail({ [SEND]: () => json({ batch_id: 9, created: 1, skipped: 0 }, 201) });
    await sendFromDate(user);
    await waitFor(() => expect(dialog()).toBeNull());
    expect(JSON.stringify(sendBodies)).toBe(JSON.stringify([{ ids: [1], email: TO, link: true }]));
  });

  it("shows the dialog title for the date", async () => {
    await openDetail();
    fireEvent.click(openBtn());
    expect((await screen.findByRole("heading", { name: "Send a copy of Sam Rivera" })).textContent).toBe(
      "Send a copy of Sam Rivera",
    );
  });

  it("a 201 focuses the button, announces, shows the text in a non-live line, and reopening clears it", async () => {
    const { user } = await openDetail({ [SEND]: () => json({ batch_id: 9, created: 1, skipped: 0 }, 201) });
    await sendFromDate(user);
    await waitFor(() => expect(live().textContent).toBe(SENT_TEXT));
    expect(document.activeElement === openBtn()).toBe(true);
    expect(visible()?.textContent).toBe(SENT_TEXT);
    expect(visible()?.getAttribute("role")).toBeNull();
    expect(visible()?.getAttribute("aria-live")).toBeNull();
    fireEvent.click(openBtn());
    await screen.findByRole("dialog");
    expect(visible()).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(visible()).toBeNull();
    expect(document.activeElement === openBtn()).toBe(true);
  });

  it("an all-skipped 200 reads as nothing sent", async () => {
    const { user } = await openDetail({ [SEND]: () => json({ created: 0, skipped: 1 }) });
    await sendFromDate(user);
    const text = `Nothing sent: Sam Rivera is already linked with ${TO}.`;
    await waitFor(() => expect(live().textContent).toBe(text));
    expect(visible()?.textContent).toBe(text);
    expect(document.activeElement === openBtn()).toBe(true);
  });

  it("Escape closes with focus on the button, also when opened with fireEvent.click", async () => {
    const { user } = await openDetail();
    fireEvent.click(openBtn());
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(document.activeElement === openBtn()).toBe(true);
  });

  it.each([
    ["empty", "Nothing to save."],
    ["too_many_ids", "Too many dates were selected at once."],
  ])("%s closes, leaves focus on the button and announces in detail-live only", async (code, text) => {
    const { user } = await openDetail({ [SEND]: () => errJson(code, 400) });
    await sendFromDate(user);
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(live().textContent).toBe(text));
    await waitFor(() => expect(document.activeElement === openBtn()).toBe(true));
    expect(visible()).toBeNull();
  });

  it("not_found takes the not-found path with focus on the detail heading", async () => {
    const { user } = await openDetail({ [SEND]: () => errJson("not_found", 404) });
    await sendFromDate(user);
    await screen.findByText("That date isn't here.");
    await waitFor(() => expect(document.activeElement?.id).toBe("detail-h"));
    expect(dialog()).toBeNull();
  });

  it("a session failure closes the dialog and the banner takes focus on Reload", async () => {
    const { user } = await openDetail({ [SEND]: () => expired() });
    await sendFromDate(user);
    await screen.findByText("Your sign-in has expired.");
    expect(dialog()).toBeNull();
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Reload"));
    expect(live().textContent).toBe("");
    expect((openBtn() as HTMLButtonElement).disabled).toBe(true);
  });

  it("a session failure after leaving the date reaches the banner", async () => {
    const hold = deferred();
    const { user } = await openDetail({ [SEND]: () => hold.promise });
    await sendFromDate(user);
    act(() => {
      window.location.hash = "#/";
    });
    await screen.findByRole("button", { name: "Select" });
    await act(async () => {
      hold.resolve(expired());
    });
    await screen.findByText("Your sign-in has expired.");
  });

  it("a result after leaving the date reaches the app notice", async () => {
    const hold = deferred();
    const { user } = await openDetail({ [SEND]: () => hold.promise });
    await sendFromDate(user);
    act(() => {
      window.location.hash = "#/";
    });
    await screen.findByRole("button", { name: "Select" });
    await act(async () => {
      hold.resolve(json({ batch_id: 9, created: 1, skipped: 0 }, 201));
    });
    await waitFor(() => expect(notice().textContent).toBe(SENT_TEXT));
  });

  it("a not_found after leaving the date drops it from the list and reaches the app notice", async () => {
    const hold = deferred();
    const { user } = await openDetail({ [SEND]: () => hold.promise });
    await sendFromDate(user);
    act(() => {
      window.location.hash = "#/";
    });
    await screen.findByRole("button", { name: "Select" });
    await act(async () => {
      hold.resolve(errJson("not_found", 404));
    });
    await waitFor(() => expect(notice().textContent).toBe(failureText("not_found")));
    await waitFor(() => expect(screen.queryByText("Sam Rivera")).toBeNull());
  });
});
