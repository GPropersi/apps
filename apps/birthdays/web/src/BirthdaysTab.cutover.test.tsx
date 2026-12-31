import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Settings } from "./api";
import { RELOAD_PLAIN, failureText } from "./messages";
import { withEmptyShares } from "./test-helpers";

// The one-time cutover notice on the Dates tab, driven through <App/> so the real /api/me wiring is proven.

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const JSON_CT = { "Content-Type": "application/json" };
const EMAIL = "alex@example.com";
const DISMISS = "POST /api/me/cutover-notice/dismiss";

const SETTINGS: Settings = {
  auto_remind: false,
  default_offsets: [7, 1],
  start_tab: "auto",
  list_view: "name",
  calendar_zoom: "month",
  color_scheme: "confetti",
  send_hour: 7,
  time_zone: "America/Los_Angeles",
  default_ntfy: "main",
  ntfy: true,
  destinations: 0,
  stale_destinations: 0,
};

function bd(id: number, name: string, day: number): Birthday {
  return {
    id,
    name,
    month: 11,
    day,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: EMAIL,
    reminder_offsets: [],
    kind: { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true },
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
  };
}

const ADA = bd(2, "Ada Lovelace", 17);
const BOB = bd(5, "Bob Stone", 18);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
function errJson(code: string, status: number): Response {
  return new Response(JSON.stringify({ error: code }), { status, headers: JSON_CT });
}
function expired(): Response {
  return new Response("<html>login</html>", { status: 401, headers: { "Content-Type": "text/html" } });
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const noContent = () => new Response(null, { status: 204 });

let calls: string[] = [];
let rows: Birthday[] = [];

function mount(me: Record<string, unknown>, routes: Routes = {}, settings: Settings = SETTINGS) {
  calls = [];
  const table: Routes = {
    ...withEmptyShares({}),
    "GET /api/me": () => json({ email: EMAIL, settings, ...me }),
    "GET /api/birthdays": () => json({ birthdays: rows }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    "GET /api/kinds": () => json({ kinds: [{ id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true, date_count: 2 }] }),
    "GET /api/members/recipients?q=": () => json({ members: [] }),
    ...routes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const h = table[key];
      return Promise.resolve(h ? h(init) : errJson("not_found", 404));
    }),
  );
  return { user: userEvent.setup(), ...render(<App />) };
}

function manualFrames() {
  const queue: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    queue.push(cb);
    return queue.length;
  });
  return () =>
    act(() => {
      for (const cb of queue.splice(0)) {
        cb(0);
      }
    });
}

const count = (key: string) => calls.filter((c) => c === key).length;
const heading = () => screen.queryByRole("heading", { name: "Sharing has changed" });
const gotIt = () => screen.getByRole("button", { name: "Got it" });
const noticeEl = () => screen.getByTestId("app-notice");
const datesHeading = () => screen.getByRole("heading", { level: 2, name: /Dates/ });
const paragraphs = () => Array.from(document.querySelectorAll("section.cutover p")).map((p) => p.textContent);

const OWNER = "Dates you shared are now linked copies: the people you shared them with have their own copy, and shared notes and gift ideas still show for both of you.";
const OWNER_DROPPED = "Sharing now works with linked copies. Anyone you shared with who had signed in has their own copy, and shared notes and gift ideas still show for both of you.";
const DROPPED = "Some shares were removed because that person had never signed in. Send them a copy once they have.";
const RECIPIENT = "Dates shared with you are now your own copies, linked with the owner's. You can edit or delete them, and shared notes and gift ideas still show for both of you.";
const RECIPIENT_BOTH = "Dates shared with you are now your own copies, linked with the owner's. You can edit or delete them.";
const LINKED = "A date that is linked shows who with under Linked with.";
const OPEN = "Open a date and see Linked with to manage who you share with.";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 16, 12, 0, 0));
  window.history.replaceState(null, "", "#/");
  window.sessionStorage.clear();
  rows = [ADA, BOB];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

describe("Dates tab cutover notice text", () => {
  it.each([
    ["owner", "owner", false, [OWNER, OPEN]],
    ["owner with dropped", "owner", true, [OWNER_DROPPED, DROPPED, LINKED]],
    ["recipient", "recipient", false, [RECIPIENT, OPEN]],
    ["recipient with dropped true", "recipient", true, [RECIPIENT, OPEN]],
    ["both", "both", false, [OWNER, RECIPIENT_BOTH, OPEN]],
    ["both with dropped", "both", true, [OWNER_DROPPED, DROPPED, RECIPIENT_BOTH, LINKED]],
  ])("%s", async (_n, kind, dropped, want) => {
    mount({ cutover_notice: kind, cutover_dropped: dropped });
    await screen.findByRole("heading", { name: "Sharing has changed" });
    expect(paragraphs()).toEqual(want);
  });

  it("shows nothing with a null or unknown notice", async () => {
    mount({ cutover_notice: "everyone" });
    await screen.findByText("Ada Lovelace");
    expect(heading()).toBeNull();
  });

  it("shows nothing when the server sends no notice fields", async () => {
    mount({});
    await screen.findByText("Ada Lovelace");
    expect(heading()).toBeNull();
  });

  it("shows with zero dates", async () => {
    rows = [];
    mount({ cutover_notice: "owner", cutover_dropped: false });
    expect(await screen.findByRole("heading", { name: "Sharing has changed" })).toBeTruthy();
  });

  it("shows in the kind-filter zero state", async () => {
    // The stored filter is pruned to kinds that have dates at mount, so reach the zero state by deleting the last
    // date of the filtered kind.
    window.localStorage.setItem("birthdays:kind-filter", "[9]");
    const renewal = { ...bd(7, "Passport", 20), kind: { id: 9, name: "Renewal", built_in: false, tint: 0, gift_ideas: false, notes: false } };
    rows = [ADA, renewal];
    const kinds = [
      { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true, date_count: 1 },
      { id: 9, name: "Renewal", built_in: false, tint: 0, gift_ideas: false, notes: false, date_count: 1 },
    ];
    const { user } = mount(
      { cutover_notice: "owner", cutover_dropped: false },
      {
        "GET /api/kinds": () => json({ kinds }),
        "GET /api/birthdays/7": () => json({ birthday: renewal, shares: [], gifts: [] }),
        "DELETE /api/birthdays/7": () => noContent(),
      },
    );
    await user.click(await screen.findByRole("link", { name: "Passport" }));
    await user.click(await screen.findByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Yes, delete" }));
    expect(await screen.findByText("No dates of these kinds.")).toBeTruthy();
    expect(heading()).not.toBeNull();
    window.localStorage.clear();
  });

  it("shows in calendar view", async () => {
    mount({ cutover_notice: "owner", cutover_dropped: false }, {}, { ...SETTINGS, list_view: "calendar" });
    expect(await screen.findByRole("heading", { name: "Sharing has changed" })).toBeTruthy();
  });

  it("renders above the incoming card", async () => {
    const batch = {
      id: 4,
      sender_email: "pat@example.test",
      link: true,
      created_at: "2026-12-24T12:00:00",
      items: [{ id: 1, name: "Cy", month: 3, day: 9, year: null, yearly: true, kind_name: "Birthday" }],
    };
    mount({ cutover_notice: "owner", cutover_dropped: false }, { "GET /api/birthdays/incoming": () => json({ batches: [batch] }) });
    await screen.findByRole("heading", { name: "Sharing has changed" });
    const incoming = await screen.findByTestId("incoming-section");
    const section = document.querySelector("section.cutover") as HTMLElement;
    expect(Boolean(section.compareDocumentPosition(incoming) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });
});

describe("Dates tab cutover dismissal", () => {
  it("sends one POST, focuses the Dates heading, announces, and stays gone after a tab switch", async () => {
    const frames = manualFrames();
    const { user } = mount({ cutover_notice: "owner", cutover_dropped: false }, { [DISMISS]: noContent });
    await screen.findByRole("heading", { name: "Sharing has changed" });
    await user.click(gotIt());
    await waitFor(() => expect(heading()).toBeNull());
    expect(count(DISMISS)).toBe(1);
    expect(document.activeElement === datesHeading()).toBe(true);
    frames();
    expect(noticeEl().textContent).toBe("Notice dismissed.");
    await user.click(screen.getByRole("link", { name: /Settings/ }));
    await user.click(await screen.findByRole("link", { name: /Dates/ }));
    await screen.findByText("Ada Lovelace");
    expect(heading()).toBeNull();
    expect(count(DISMISS)).toBe(1);
  });

  it("aria-disables the button in flight and sends no second POST on repeat clicks", async () => {
    const hold = deferred<Response>();
    const { user } = mount({ cutover_notice: "owner", cutover_dropped: false }, { [DISMISS]: () => hold.promise });
    await screen.findByRole("heading", { name: "Sharing has changed" });
    await user.click(gotIt());
    await waitFor(() => expect(gotIt().getAttribute("aria-disabled")).toBe("true"));
    await user.click(gotIt());
    expect(count(DISMISS)).toBe(1);
    hold.resolve(noContent());
    await waitFor(() => expect(heading()).toBeNull());
  });

  it("keeps the notice and shows the failure text in an alert, focus staying on the button", async () => {
    const { user } = mount({ cutover_notice: "owner", cutover_dropped: false }, { [DISMISS]: () => errJson("boom", 500) });
    await screen.findByRole("heading", { name: "Sharing has changed" });
    await user.click(gotIt());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(failureText("generic"));
    expect(heading()).not.toBeNull();
    expect(document.activeElement === gotIt()).toBe(true);
    expect(gotIt().getAttribute("aria-disabled")).toBeNull();
  });

  it("on a session failure shows the reload banner", async () => {
    const { user } = mount({ cutover_notice: "owner", cutover_dropped: false }, { [DISMISS]: expired });
    await screen.findByRole("heading", { name: "Sharing has changed" });
    await user.click(gotIt());
    await waitFor(() => expect(document.body.textContent?.includes(RELOAD_PLAIN) ?? false).toBe(true));
    expect(heading()).not.toBeNull();
  });

  it("keeps select mode and the selection", async () => {
    const { user } = mount({ cutover_notice: "owner", cutover_dropped: false }, { [DISMISS]: noContent });
    await user.click(await screen.findByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("checkbox", { name: "Ada Lovelace" }));
    await user.click(gotIt());
    await waitFor(() => expect(heading()).toBeNull());
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect((screen.getByRole("checkbox", { name: "Ada Lovelace" }) as HTMLInputElement).checked).toBe(true);
  });

  it("does not take focus from a control outside the notice", async () => {
    const hold = deferred<Response>();
    const { user } = mount({ cutover_notice: "owner", cutover_dropped: false }, { [DISMISS]: () => hold.promise });
    await screen.findByRole("heading", { name: "Sharing has changed" });
    await user.click(gotIt());
    const other = screen.getByRole("button", { name: "Select" });
    other.focus();
    hold.resolve(noContent());
    await waitFor(() => expect(heading()).toBeNull());
    expect(document.activeElement === other).toBe(true);
  });
});
