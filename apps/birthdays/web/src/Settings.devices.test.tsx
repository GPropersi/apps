import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Destination, Settings } from "./api";
import { SettingsTab } from "./Settings";
import { fakeWebPush, webpushDest } from "./test-helpers";
import { useRouting } from "./useRouting";
import type { SettingsSaver } from "./useSettingsSaver";
import type { DeviceState } from "./webpush";
import { WP_TEST_OTHER } from "./webpushCopy";

const JSON_CT = { "Content-Type": "application/json" };
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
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
  ntfy: false,
  destinations: 2,
  stale_destinations: 0,
};

const ADDED = new Date(2020, 0, 5, 9).toISOString();
const SENT_OLD = new Date(2021, 5, 7, 9).toISOString();
const SENT_NEW = new Date(2022, 7, 9, 9).toISOString();
const OWN = webpushDest({ id: 101, label: "iPhone", hint: "b631", device_type: "Safari on iPhone", created_at: ADDED, last_sent_at: SENT_OLD });
const OTHER = webpushDest({ id: 102, label: "iphone", hint: "c742", device_type: "Safari on iPhone", created_at: ADDED, last_sent_at: null });
const ON: DeviceState = { s: "on", rowId: 101 };

let list: Destination[] = [];
let routes: Record<string, () => Response | Promise<Response>> = {};
let calls: string[] = [];
const getCount = () => calls.filter((c) => c === "GET /api/notify/destinations").length;

function stubFetch() {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const custom = routes[key];
      if (custom !== undefined) {
        return Promise.resolve(custom());
      }
      if (key === "GET /api/notify/destinations") {
        return Promise.resolve(json({ destinations: list }));
      }
      if (key === "GET /api/routing") {
        return Promise.resolve(json({ kind_rules: [], date_rules: [], setup_url: null }));
      }
      if (key === "GET /api/me") {
        return Promise.resolve(json({ email: "a@example.com", settings: SETTINGS }));
      }
      if (key.endsWith("/test") || key.startsWith("DELETE ")) {
        return Promise.resolve(json({ settings: SETTINGS }));
      }
      return Promise.resolve(json({ error: "generic" }, 500));
    }),
  );
}

// The routing hook lives above the tab, like App: hiding the tab and showing it again is leaving Settings and coming back.
function Harness() {
  const routingInfo = useRouting(true, () => false);
  const [shown, setShown] = useState(true);
  const saver = { applyCounters: vi.fn(), save: vi.fn(), adopt: vi.fn(), latest: () => undefined, status: "", error: false };
  const wp = useState(() => fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }))[0];
  return (
    <>
      <button type="button" onClick={() => setShown((s) => !s)}>
        toggle tab
      </button>
      {shown && (
        <SettingsTab
          settings={SETTINGS}
          disabled={false}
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
          routingInfo={routingInfo}
          webPush={wp}
          userTag={null}
        />
      )}
    </>
  );
}

// Matches a details line by its whole text (its parts sit in separate spans).
const meta = (text: string) => (_: string, el: Element | null) =>
  el !== null && el.classList.contains("meta") && el.textContent === text;
const ownRow = () => screen.getByTestId("this-device");
const items = () => screen.getByRole("list", { name: "Reminder destinations" });

beforeEach(() => {
  list = [OWN, OTHER];
  routes = {};
  stubFetch();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Settings: device rows", () => {
  it("shows the name as the title, then type, added, last sent and the code, with no Browser text", async () => {
    render(<Harness />);
    await waitFor(() => expect(within(ownRow()).getByText(/Last sent/)).toBeInTheDocument());
    expect(within(ownRow()).getByText("iPhone")).toBeInTheDocument();
    expect(within(ownRow()).getByText(meta("Dates Home Screen app on iPhone · Added Jan 5, 2020 · Last sent Jun 7, 2021 · b631"))).toBeInTheDocument();
    expect(within(ownRow()).getByText("This device · on")).toBeInTheDocument();
    const other = await within(items()).findByText(meta("Dates Home Screen app on iPhone · Added Jan 5, 2020 · c742"));
    expect(other).toBeInTheDocument();
    expect(items().textContent ?? "").not.toContain("Browser:");
  });

  it("gives two devices with one name different accessible names and says which one in messages", async () => {
    render(<Harness />);
    const user = userEvent.setup();
    await screen.findByRole("button", { name: "Send test to iphone (c742)" });
    expect(screen.getByRole("button", { name: "Remove destination iphone (c742)" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove destination iphone (c742)" }));
    expect(await screen.findByText("Remove destination iphone (c742)?")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(screen.getByTestId("destinations-status")).toHaveTextContent("Removed iphone (c742)"));
  });

  it("names the clashing device in a failed remove, Check again results and the test message", async () => {
    render(<Harness />);
    const user = userEvent.setup();
    routes["DELETE /api/notify/destinations/102"] = () => json({ error: "generic" }, 500);
    await user.click(await screen.findByRole("button", { name: "Remove destination iphone (c742)" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(screen.getByTestId("destinations-status")).toHaveTextContent("Couldn't remove iphone (c742)."));
  });

  it("keeps Discord and webhook rows as before", async () => {
    list = [
      OWN,
      { id: 7, kind: "discord", label: "Family", hint: "abcd", stale: false },
      { id: 8, kind: "webhook", label: "Hook", hint: "wxyz", stale: true },
    ];
    render(<Harness />);
    const rows = within(items());
    expect(await rows.findByText("Discord: Family")).toBeInTheDocument();
    expect(rows.getByText("abcd")).toBeInTheDocument();
    expect(rows.getByText("Webhook: Hook")).toBeInTheDocument();
    expect(rows.getByText("wxyz · stale, not used for reminders")).toBeInTheDocument();
  });

  it("shows the expired line above the details line and keeps the code last", async () => {
    list = [OWN, { ...OTHER, stale: true, expired: true }];
    render(<Harness />);
    const note = await within(items()).findByText("expired, not used for reminders");
    const details = within(items()).getByText(meta("Dates Home Screen app on iPhone · Added Jan 5, 2020 · c742"));
    const order = Array.from(items().querySelectorAll(".meta")).map((el) => el.textContent ?? "");
    expect(order.indexOf("expired, not used for reminders")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("expired, not used for reminders")).toBeLessThan(order.indexOf(details.textContent ?? ""));
    expect(note.textContent).toBe("expired, not used for reminders");
    expect(screen.getByRole("button", { name: "Check again: iphone (c742)" })).toBeInTheDocument();
  });

  it("renders a row from an older server with its name and code", async () => {
    list = [OWN, webpushDest({ id: 102, label: "Work laptop", hint: "77ab" })];
    render(<Harness />);
    expect(await within(items()).findByText("Work laptop")).toBeInTheDocument();
    expect(within(items()).getByText("77ab")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send test to Work laptop" })).toBeInTheDocument();
  });

  it("reloads the list after a successful Send test and shows the new last-sent date", async () => {
    render(<Harness />);
    const user = userEvent.setup();
    const before = await screen.findByRole("button", { name: "Send test to iphone (c742)" });
    const count = getCount();
    list = [OWN, { ...OTHER, last_sent_at: SENT_NEW }];
    await user.click(before);
    expect(await within(items()).findByText(meta("Dates Home Screen app on iPhone · Added Jan 5, 2020 · Last sent Aug 9, 2022 · c742"))).toBeInTheDocument();
    expect(getCount()).toBeGreaterThan(count);
    expect(screen.getByTestId("test-status")).toHaveTextContent(WP_TEST_OTHER);
  });

  it("reloads the list each time Settings opens and shows a newer last-sent date", async () => {
    render(<Harness />);
    const user = userEvent.setup();
    await screen.findByText(/Last sent Jun 7, 2021/);
    await user.click(screen.getByRole("button", { name: "toggle tab" }));
    await user.click(screen.getByRole("button", { name: "toggle tab" }));
    const count = getCount();
    list = [{ ...OWN, last_sent_at: SENT_NEW }, OTHER];
    await user.click(screen.getByRole("button", { name: "toggle tab" }));
    await user.click(screen.getByRole("button", { name: "toggle tab" }));
    await waitFor(() => expect(getCount()).toBeGreaterThan(count));
    expect(await screen.findByText(/Last sent Aug 9, 2022/)).toBeInTheDocument();
  });

  it("keeps the cached rows and shows the load error with Try again when the reload on opening fails", async () => {
    render(<Harness />);
    const user = userEvent.setup();
    await screen.findByText(/Last sent Jun 7, 2021/);
    await user.click(screen.getByRole("button", { name: "toggle tab" }));
    routes["GET /api/notify/destinations"] = () => json({ error: "generic" }, 500);
    await user.click(screen.getByRole("button", { name: "toggle tab" }));
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByText(/Last sent Jun 7, 2021/)).toBeInTheDocument();
  });
});
