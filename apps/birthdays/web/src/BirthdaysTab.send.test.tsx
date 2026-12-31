import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Settings } from "./api";
import { failureText } from "./messages";
import { withEmptyShares } from "./test-helpers";

// The Dates tab's Send copies flow, driven through <App/> so the real banner, notice and list-refetch wiring is proven.

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const JSON_CT = { "Content-Type": "application/json" };
const EMAIL = "alex@example.com";
const TO = "pat@example.test";
const SEND = "POST /api/birthdays/send";
const LIST = "GET /api/birthdays";
const SENT = "GET /api/birthdays/sent";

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

function bd(id: number, name: string, day: number, over: Partial<Birthday> = {}): Birthday {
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
    ...over,
  };
}

const ADA = bd(2, "Ada Lovelace", 17);
const BOB = bd(5, "Bob Stone", 18);
const CAL = bd(7, "Cal Reed", 19, { is_mine: false, owner_email: "pat@example.com" });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
function errJson(code: string, status: number): Response {
  return new Response(JSON.stringify({ error: code }), { status, headers: JSON_CT });
}
// A non-JSON 401 is how the client reads an expired sign-in (the edge answers with its login page).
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

let calls: string[] = [];
let rows: Birthday[] = [];
let sendBodies: unknown[] = [];

function mount(routes: Routes = {}) {
  calls = [];
  sendBodies = [];
  const table: Routes = {
    ...withEmptyShares({}),
    "GET /api/me": () => json({ email: EMAIL, settings: SETTINGS }),
    [LIST]: () => json({ birthdays: rows }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    "GET /api/kinds": () => json({ kinds: [{ id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true, date_count: 3 }] }),
    "GET /api/members/recipients?q=": () => json({ members: [] }),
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
const status = () => screen.getByTestId("select-status");
const notice = () => screen.getByTestId("app-notice");
const box = (name: string) => screen.getByRole("checkbox", { name });
const bar = () => screen.getByRole("region", { name: "Actions for selected dates" });
const sendRow = () => screen.getByRole("button", { name: "Send copies…" });
const dialog = () => screen.queryByRole("dialog");
const focusedText = () => document.activeElement?.textContent ?? "";

async function enter(selection: string[], routes: Routes = {}) {
  rows = [ADA, BOB, CAL];
  const m = mount(routes);
  await m.user.click(await screen.findByRole("button", { name: "Select" }));
  for (const name of selection) {
    await m.user.click(box(name));
  }
  return m;
}

async function sendTo(user: ReturnType<typeof userEvent.setup>, label: RegExp) {
  await user.click(sendRow());
  await user.type(within(await screen.findByRole("dialog")).getByRole("combobox"), TO);
  await user.click(screen.getByRole("button", { name: label }));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 16, 12, 0, 0));
  window.history.replaceState(null, "", "#/");
  window.sessionStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

describe("Dates tab Send copies", () => {
  it("names the region, and Send copies… is aria-disabled with nothing selected and opens nothing", async () => {
    const { user } = await enter([]);
    expect(bar().getAttribute("aria-label")).toBe("Actions for selected dates");
    expect(sendRow().getAttribute("aria-disabled")).toBe("true");
    await user.click(sendRow());
    expect(dialog()).toBeNull();
  });

  it("a 201 closes the dialog, clears the selection, stays in select mode, focuses the status and refetches Sent, waiting", async () => {
    const { user } = await enter(["Ada Lovelace", "Bob Stone"], {
      [SEND]: () => json({ batch_id: 9, created: 2, skipped: 0 }, 201),
    });
    const before = count(SENT);
    await sendTo(user, /^Send 2 dates$/);
    await waitFor(() => expect(status().textContent).toBe(`Sent 2 dates to ${TO}. They'll review them in Dates.`));
    expect(dialog()).toBeNull();
    expect(document.activeElement === status()).toBe(true);
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect((bar().querySelector(".count") as HTMLElement).textContent).toBe("None selected");
    expect(sendBodies).toEqual([{ ids: [2, 5], email: TO, link: true }]);
    await waitFor(() => expect(count(SENT)).toBeGreaterThan(before));
  });

  it("an all-skipped 200 closes the dialog and keeps the selection", async () => {
    const { user } = await enter(["Ada Lovelace"], { [SEND]: () => json({ created: 0, skipped: 1 }) });
    await sendTo(user, /^Send 1 date$/);
    await waitFor(() => expect(status().textContent).toBe(`Nothing sent: every date was already linked with ${TO}.`));
    expect(dialog()).toBeNull();
    expect(document.activeElement === status()).toBe(true);
    expect((bar().querySelector(".count") as HTMLElement).textContent).toBe("1 selected");
  });

  it.each([
    ["not_found", 404],
    ["empty", 400],
    ["too_many_ids", 400],
  ] as const)("a %s closes the dialog, shows the error in the bar with Change kind kept, and refetches the list", async (code, httpStatus) => {
    const { user } = await enter(["Ada Lovelace"], { [SEND]: () => errJson(code, httpStatus) });
    const before = count(LIST);
    await sendTo(user, /^Send 1 date$/);
    await waitFor(() => expect(status().classList.contains("err")).toBe(true));
    expect(status().textContent).toBe(failureText(code));
    expect(dialog()).toBeNull();
    expect(document.activeElement === status()).toBe(true);
    expect(screen.getByRole("button", { name: "Change kind" })).toBeTruthy();
    await waitFor(() => expect(count(LIST)).toBeGreaterThan(before));
  });

  it("works while kinds failed to load", async () => {
    const { user } = await enter(["Ada Lovelace"], {
      "GET /api/kinds": () => errJson("boom", 500),
      [SEND]: () => json({ batch_id: 1, created: 1, skipped: 0 }, 201),
    });
    await screen.findByText("Couldn't load kinds.");
    expect(sendRow().getAttribute("aria-disabled")).toBeNull();
    await sendTo(user, /^Send 1 date$/);
    await waitFor(() => expect(status().textContent).toContain("Sent 1 date to"));
    expect(screen.getByText("Couldn't load kinds.")).toBeTruthy();
  });

  it("Cancel and Escape send nothing, keep the selection and return focus to Send copies…", async () => {
    const { user } = await enter(["Ada Lovelace"]);
    await user.click(sendRow());
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement === sendRow()).toBe(true));
    expect(dialog()).toBeNull();
    await user.click(sendRow());
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(document.activeElement === sendRow()).toBe(true));
    expect(count(SEND)).toBe(0);
    expect((bar().querySelector(".count") as HTMLElement).textContent).toBe("1 selected");
  });

  it("with owned and shared dates selected the dialog names the shared count and only the owned ids are posted, sorted", async () => {
    const { user } = await enter(["Cal Reed", "Bob Stone", "Ada Lovelace"], {
      [SEND]: () => json({ batch_id: 1, created: 2, skipped: 0 }, 201),
    });
    await user.click(sendRow());
    await screen.findByRole("dialog");
    expect(screen.getByText(/^1 shared date left out: only dates you own can be sent\.$/)).toBeTruthy();
    await user.type(within(screen.getByRole("dialog")).getByRole("combobox"), TO);
    await user.click(screen.getByRole("button", { name: /^Send 2 dates$/ }));
    await waitFor(() => expect(dialog()).toBeNull());
    expect(sendBodies).toEqual([{ ids: [2, 5], email: TO, link: true }]);
  });

  it("only shared dates selected: the dialog opens with Send disabled", async () => {
    const { user } = await enter(["Cal Reed"]);
    await user.click(sendRow());
    await screen.findByRole("dialog");
    expect(screen.getByText(/Select at least one of your own dates\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("a not_found closes the dialog, refetches the list and the vanished id leaves the selection", async () => {
    let gone = false;
    const { user } = await enter(["Ada Lovelace", "Bob Stone"], {
      [SEND]: () => {
        gone = true;
        return errJson("not_found", 404);
      },
      [LIST]: () => json({ birthdays: gone ? [BOB, CAL] : rows }),
    });
    await sendTo(user, /^Send 2 dates$/);
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "Ada Lovelace" })).toBeNull());
    expect(box("Bob Stone")).toBeChecked();
    expect(dialog()).toBeNull();
  });

  it("Send copies… is aria-disabled while Change kind is in flight and opens nothing", async () => {
    const hold = deferred<Response>();
    const { user } = await enter(["Ada Lovelace"], { "POST /api/birthdays/kind": () => hold.promise });
    await user.click(screen.getByRole("button", { name: "Change kind" }));
    await waitFor(() => expect(sendRow().getAttribute("aria-disabled")).toBe("true"));
    await user.click(sendRow());
    expect(dialog()).toBeNull();
    hold.resolve(new Response(null, { status: 204 }));
  });

  // The dialog inerts the page for a real user; jsdom does not enforce `inert`, so Done stands in for "select mode exited
  // under the open dialog" (any list change that empties the list bumps the same epoch).
  it("with select mode exited under the dialog, a closing result goes to the app notice and focus lands on Dates", async () => {
    const hold = deferred<Response>();
    const { user } = await enter(["Ada Lovelace"], { [SEND]: () => hold.promise });
    await sendTo(user, /^Send 1 date$/);
    await user.click(screen.getByRole("button", { name: "Done" }));
    hold.resolve(json({ batch_id: 4, created: 1, skipped: 0 }, 201));
    await waitFor(() => expect(notice().textContent).toBe(`Sent 1 date to ${TO}. They'll review it in Dates.`));
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(focusedText()).toBe("Dates"));
  });

  it("with select mode exited under the dialog, an inline error stays open and Escape then focuses Dates", async () => {
    const { user } = await enter(["Ada Lovelace"], { [SEND]: () => errJson("unknown_recipient", 404) });
    await user.click(sendRow());
    await user.click(screen.getByRole("button", { name: "Done" }));
    await user.type(within(screen.getByRole("dialog")).getByRole("combobox"), TO);
    await user.click(screen.getByRole("button", { name: /^Send 1 date$/ }));
    await waitFor(() => expect(screen.getAllByRole("alert").map((a) => a.textContent).join("|")).toContain("They need to open Dates once first."));
    expect(dialog()).not.toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog()).toBeNull());
    await waitFor(() => expect(focusedText()).toBe("Dates"));
  });

  it("an inline error (unknown_recipient) keeps the dialog open and the bar untouched", async () => {
    const { user } = await enter(["Ada Lovelace"], { [SEND]: () => errJson("unknown_recipient", 404) });
    await sendTo(user, /^Send 1 date$/);
    await waitFor(() => expect(screen.getAllByRole("alert").map((a) => a.textContent).join("|")).toContain("They need to open Dates once first."));
    expect(dialog()).not.toBeNull();
    expect(status().textContent).toBe("");
  });

  describe("a not_found whose refetch leaves no dates", () => {
    it("with the refetch landing before the status text is written, the notice carries the text and the heading takes focus", async () => {
      let gone = false;
      const frames = manualFrames();
      const { user } = await enter(["Ada Lovelace"], {
        [SEND]: () => {
          gone = true;
          return errJson("not_found", 404);
        },
        [LIST]: () => json({ birthdays: gone ? [] : rows }),
      });
      await sendTo(user, /^Send 1 date$/);
      await waitFor(() => expect(count(LIST)).toBeGreaterThan(1));
      await waitFor(() => expect(screen.queryByRole("button", { name: "Select" })).toBeNull());
      // Flush inside the wait: a frame queued late (after the dialog's unmount effect) still runs.
      await waitFor(async () => {
        await frames();
        expect(notice().textContent).not.toBe("");
      });
      expect(focusedText()).toBe("Dates");
    });

    it("with the refetch landing after the status text is written, the same happens when the list empties", async () => {
      let gone = false;
      const hold = deferred<Response>();
      const frames = manualFrames();
      const { user } = await enter(["Ada Lovelace"], {
        [SEND]: () => {
          gone = true;
          return errJson("not_found", 404);
        },
        [LIST]: () => (gone ? hold.promise : json({ birthdays: rows })),
      });
      await sendTo(user, /^Send 1 date$/);
      await waitFor(() => expect(dialog()).toBeNull());
      await waitFor(async () => {
        await frames();
        expect(status().classList.contains("err")).toBe(true);
      });
      expect(notice().textContent).toBe("");
      hold.resolve(json({ birthdays: [] }));
      await waitFor(() => expect(notice().textContent).not.toBe(""));
      expect(focusedText()).toBe("Dates");
    });
  });

  it("an error replaced by a later message is not resent to the notice when the list then empties", async () => {
    let gone = false;
    const hold = deferred<Response>();
    const { user } = await enter(["Ada Lovelace"], {
      [SEND]: () => errJson("empty", 400),
      [LIST]: () => (gone ? hold.promise : json({ birthdays: rows })),
    });
    gone = true;
    await sendTo(user, /^Send 1 date$/);
    await waitFor(() => expect(status().classList.contains("err")).toBe(true));
    await user.click(screen.getByRole("button", { name: "Select all shown" }));
    await waitFor(() => expect(status().textContent).toMatch(/^Selected/));
    hold.resolve(json({ birthdays: [] }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Select" })).toBeNull());
    expect(notice().textContent).toBe("");
  });

  it("a session failure closes the dialog and the app banner takes focus on Reload", async () => {
    const { user } = await enter(["Ada Lovelace"], { [SEND]: () => expired() });
    await sendTo(user, /^Send 1 date$/);
    await screen.findByText("Your sign-in has expired.");
    expect(dialog()).toBeNull();
    await waitFor(() => expect(focusedText()).toBe("Reload"));
  });

  it("a result after leaving the tab reaches the app notice", async () => {
    const hold = deferred<Response>();
    const { user } = await enter(["Ada Lovelace"], { [SEND]: () => hold.promise });
    await sendTo(user, /^Send 1 date$/);
    act(() => {
      window.location.hash = "#/settings";
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Select" })).toBeNull());
    hold.resolve(json({ batch_id: 3, created: 1, skipped: 0 }, 201));
    await waitFor(() => expect(notice().textContent).toBe(`Sent 1 date to ${TO}. They'll review it in Dates.`));
  });

  it("a not_found after leaving the tab also refetches the list", async () => {
    const hold = deferred<Response>();
    const { user } = await enter(["Ada Lovelace"], { [SEND]: () => hold.promise });
    await sendTo(user, /^Send 1 date$/);
    act(() => {
      window.location.hash = "#/settings";
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Select" })).toBeNull());
    const before = count(LIST);
    hold.resolve(errJson("not_found", 404));
    await waitFor(() => expect(count(LIST)).toBeGreaterThan(before));
    await waitFor(() => expect(notice().textContent).not.toBe(""));
  });

  it("a session failure after leaving the tab reaches the app banner", async () => {
    const hold = deferred<Response>();
    const { user } = await enter(["Ada Lovelace"], { [SEND]: () => hold.promise });
    await sendTo(user, /^Send 1 date$/);
    act(() => {
      window.location.hash = "#/settings";
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Select" })).toBeNull());
    hold.resolve(expired());
    await screen.findByText("Your sign-in has expired.");
  });

  it("Sent, waiting shows the new batch even when its first load had failed", async () => {
    let sentOk = false;
    const { user } = await enter(["Ada Lovelace"], {
      [SENT]: () =>
        sentOk
          ? json({ batches: [{ id: 9, email: TO, count: 1, link: true, created_at: "2026-11-16T12:00:00Z" }] })
          : errJson("boom", 500),
      [SEND]: () => {
        sentOk = true;
        return json({ batch_id: 9, created: 1, skipped: 0 }, 201);
      },
    });
    await sendTo(user, /^Send 1 date$/);
    await waitFor(() => expect(screen.getByText(/^Sent, waiting/).textContent).toBe("Sent, waiting · 1"));
  });
});
