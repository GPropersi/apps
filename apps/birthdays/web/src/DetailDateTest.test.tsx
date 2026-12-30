import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Settings } from "./api";
import { fakeWebPush, webpushDest, withEmptyShares, withNotes } from "./test-helpers";
import type { DeviceRecord, SubscriptionSnapshot } from "./webpush";

// The "Send a test" button on the date screen, through the whole <App/>: only the device state is mocked
// (`./webpush-dates`), `fetch` is a route table. Unit coverage of every state lives in DateTest.test.tsx.

const mode = vi.hoisted(() => ({ on: true }));

vi.mock("./webpush-dates", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./webpush-dates")>()),
  datesWebPush: () => fakeWebPush(),
  datesDeviceReader: () => ({
    read: (): DeviceRecord | null => (mode.on ? { user: "u", rowId: 101, fingerprint: FP } : null),
  }),
  datesSubscriptionReader: () => ({
    read: (): Promise<SubscriptionSnapshot> =>
      Promise.resolve(mode.on ? { s: "subscribed", endpoint: "https://push.example/x", fingerprint: FP } : { s: "none" }),
    permission: () => "granted" as const,
  }),
}));

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const FP = "9a1c4e7f0b2d3a5c6e8f1a2b3c4d5e6f";
const EMAIL = "alex@example.com";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(withNotes(body)), { status, headers: { "Content-Type": "application/json" } });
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
  destinations: 1,
  stale_destinations: 0,
};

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

const SAM = bd(1, "Sam Rivera", { reminder_offsets: [7, 1] });
const ADA = bd(2, "Ada Lovelace");
const ZED = bd(3, "Zed Young", { is_mine: false, owner_email: "pat@example.com" });
const OLD = bd(4, "Old One", { month: 3, day: 5, year: 2020, yearly: false });
const LIST = [SAM, ADA, ZED, OLD];

let calls: { key: string; body: unknown }[] = [];

function mount(routes: Routes = {}) {
  calls = [];
  const table: Routes = {
    ...withEmptyShares({}),
    "GET /api/me": () => json({ email: EMAIL, settings: SETTINGS }),
    "GET /api/birthdays": () => json({ birthdays: LIST }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    "GET /api/notify/destinations": () => json({ destinations: [webpushDest()] }),
    "GET /api/kinds": () =>
      json({ kinds: [{ id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true, date_count: 0 }] }),
    ...routes,
  };
  for (const b of LIST) {
    table[`GET /api/birthdays/${b.id}`] ??= () => json({ birthday: b, shares: [], gifts: [] });
  }
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push({ key, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      const h = table[key];
      return Promise.resolve(h ? h(init) : new Response("<html>edge</html>", { status: 404 }));
    }),
  );
  return { user: userEvent.setup(), ...render(<App />) };
}

function count(key: string): number {
  return calls.filter((c) => c.key === key).length;
}

const testButton = () => screen.findByRole("button", { name: "Send a test of this reminder to this device" });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 16, 12, 0, 0));
  window.sessionStorage.clear();
  mode.on = true;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

describe("Send a test on the date screen", () => {
  it("on, owner: one POST with the device row id, then the success text", async () => {
    window.history.replaceState(null, "", "#/b/1");
    const { user } = mount({ "POST /api/birthdays/1/test": () => new Response(null, { status: 204 }) });
    const btn = await testButton();
    await waitFor(() => expect(btn.getAttribute("aria-disabled")).toBe(null));
    await user.click(btn);
    await waitFor(() => expect(count("POST /api/birthdays/1/test")).toBe(1));
    expect(JSON.stringify(calls.find((c) => c.key === "POST /api/birthdays/1/test")?.body)).toBe('{"destination_id":101}');
    await waitFor(() => expect(screen.getByText(/^Test sent\./).textContent).toMatch(/tap it to check it opens this date/));
  });

  it("shared viewer and a no-offsets date both show it", async () => {
    window.history.replaceState(null, "", "#/b/3");
    mount();
    expect((await testButton()).tagName).toBe("BUTTON");
  });

  it("no-offsets owner date shows it", async () => {
    window.history.replaceState(null, "", "#/b/2");
    mount();
    expect((await testButton()).tagName).toBe("BUTTON");
  });

  it("off: disabled with the Settings reason, nothing sent", async () => {
    mode.on = false;
    window.history.replaceState(null, "", "#/b/1");
    const { user } = mount();
    const btn = await testButton();
    await waitFor(() =>
      expect(screen.getByText(/to send a test\.$/).textContent).toBe(
        "Turn on notifications for this device in Settings to send a test.",
      ),
    );
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    await user.click(btn);
    expect(count("POST /api/birthdays/1/test")).toBe(0);
  });

  it("a passed one-off date shows no button", async () => {
    window.history.replaceState(null, "", "#/b/4");
    mount();
    await screen.findByText(/This date has passed, so no reminders are sent\./);
    expect(screen.queryAllByRole("button", { name: /Send a test/ }).length).toBe(0);
  });
});
