import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Destination, Settings } from "./api";
import { SettingsTab } from "./Settings";
import { fakeWebPush, webpushDest } from "./test-helpers";
import { useRouting } from "./useRouting";
import type { SettingsSaver } from "./useSettingsSaver";
import type { DeviceState, Row, WebPush } from "./webpush";
import { WP_CHECKING, WP_EXPIRED_AFTER_TEST, WP_NOT_CHECKED, WP_RECONNECTED, WP_REPLACED, WP_TEST_OTHER, WP_TEST_OWN } from "./webpushCopy";

const JSON_CT = { "Content-Type": "application/json" };
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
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
  destinations: 1,
  stale_destinations: 0,
};
const OWN = webpushDest({ id: 101, label: "This phone" });
const OTHER = webpushDest({ id: 102, label: "Work laptop", hint: "77ab" });
const OTHER_EXPIRED = webpushDest({ id: 102, label: "Work laptop", hint: "77ab", expired: true });
const ON: DeviceState = { s: "on", rowId: 101 };
const EXPIRED: DeviceState = { s: "expired", rowId: 101 };
const NONE: DeviceState = { s: "none" };

type Handler = (init?: RequestInit) => Response | Promise<Response>;
let list: Destination[] = [];
let routes: Record<string, Handler> = {};
let calls: string[] = [];

function getCount(): number {
  return calls.filter((c) => c === "GET /api/notify/destinations").length;
}

function stubFetch() {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const custom = routes[key];
      if (custom !== undefined) {
        return Promise.resolve(custom(init));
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

type HarnessProps = { webPush: WebPush | null; disabled?: boolean };
function Harness({ webPush, disabled = false }: HarnessProps) {
  const routingInfo = useRouting(true, () => false);
  const saver = { applyCounters: vi.fn(), save: vi.fn(), adopt: vi.fn(), latest: () => undefined, status: "", error: false };
  return (
    <SettingsTab
      settings={SETTINGS}
      disabled={disabled}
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
      webPush={webPush}
      userTag={null}
    />
  );
}

// A fake module whose reconcile answers from `state` (a mutable holder) and records every rows argument it saw.
// While `hold.g` is set every reconcile answers from that gate (resolve it to release them all).
type Gate = { promise: Promise<DeviceState>; resolve: (v: DeviceState) => void };
type Hold = { g: Gate | null };
function makeModule(state: { v: DeviceState }, over: Partial<WebPush> = {}, hold?: Hold) {
  const seen: number[][] = [];
  const wp = fakeWebPush({
    reconcile: vi.fn((rows: Row[]) => {
      seen.push(rows.map((r) => r.id));
      return hold?.g != null ? hold.g.promise : Promise.resolve(state.v);
    }),
    ...over,
  });
  return { wp, seen };
}

const reconcileCalls = (wp: WebPush) => (wp.reconcile as ReturnType<typeof vi.fn>).mock.calls.length;
const noPrompt = () => expect(screen.queryByTestId("ntfy-prompt")).toBeNull();
const isBusy = (name: string) => trigger(name)?.getAttribute("aria-busy") === "true";

// Holds the next GET of the destinations on a gate; `taken()` says whether it has been requested.
function holdNextGet() {
  const gate = deferred<Response>();
  let taken = false;
  routes["GET /api/notify/destinations"] = () => {
    if (!taken) {
      taken = true;
      return gate.promise;
    }
    return json({ destinations: list });
  };
  return { release: () => gate.resolve(json({ destinations: list })), taken: () => taken };
}

const unavailable = () => ({ prepare: vi.fn(() => Promise.resolve({ ok: false as const, kind: "webpush_unavailable" as const })) });

const destStatus = () => screen.getByTestId("destinations-status");
const heading = () => screen.getByRole("heading", { name: "Where reminders go" });
const own = () => screen.getByTestId("this-device");
const trigger = (name: string) => document.querySelector<HTMLElement>(`[data-trigger="${name}"]`);
const triggerName = () => (document.activeElement as HTMLElement | null)?.getAttribute("data-trigger") ?? "";
// Runs pending passive effects (focus rescues) to completion, however late the scheduler would have run them.
async function flushEffects() {
  await act(async () => {});
}
async function settled() {
  await waitFor(() => expect(screen.queryByText(WP_CHECKING)).toBeNull());
}

beforeEach(() => {
  list = [OWN];
  routes = {};
  stubFetch();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Settings: This device mount", () => {
  it("renders no This device row and registers no focus or visibility watcher with webPush null", async () => {
    const add = vi.spyOn(window, "addEventListener");
    render(<Harness webPush={null} />);
    await screen.findByText("Phone notifications (ntfy)");
    expect(screen.queryByTestId("this-device")).toBeNull();
    expect(add.mock.calls.some(([type]) => type === "focus" || type === "visibilitychange")).toBe(false);
    add.mockRestore();
  });

  it("shows the reserved-height placeholder until the first reconcile result, then the own row once", async () => {
    const first = deferred<DeviceState>();
    const { wp } = makeModule({ v: ON }, { reconcile: vi.fn(() => first.promise) });
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(wp.reconcile).toHaveBeenCalledTimes(1));
    expect(own()).toHaveClass("devcheck");
    expect(within(own()).getByText(WP_CHECKING)).toBeInTheDocument();
    expect(within(own()).queryByRole("button")).toBeNull();
    // The own device's webpush row is not listed as an ordinary row meanwhile.
    expect(screen.queryByRole("button", { name: "Remove destination This phone" })).toBeNull();
    await act(async () => {
      first.resolve(ON);
    });
    await settled();
    expect(screen.getAllByTestId("this-device").length).toBe(1);
    expect(screen.queryAllByRole("button", { name: "Remove destination This phone" }).length).toBe(0);
    expect(trigger("webpush-test")).not.toBeNull();
    expect(wp.prepare).toHaveBeenCalledTimes(1);
  });

  it("never reconciles while the destinations are still loading, then reconciles once they arrive", async () => {
    const get = holdNextGet();
    const { wp } = makeModule({ v: ON });
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(wp.prepare).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(get.taken()).toBe(true));
    expect(wp.reconcile).not.toHaveBeenCalled();
    expect(within(own()).getByText(WP_CHECKING)).toBeInTheDocument();
    await act(async () => {
      get.release();
    });
    await settled();
    expect(reconcileCalls(wp)).toBeGreaterThan(0);
  });

  it("shows the could-not-be-checked line after a failed load and never reconciles", async () => {
    routes["GET /api/notify/destinations"] = () => json({ error: "generic" }, 500);
    const { wp } = makeModule({ v: ON });
    render(<Harness webPush={wp} />);
    expect(await within(await screen.findByTestId("this-device")).findByText(WP_NOT_CHECKED)).toBeInTheDocument();
    expect(wp.reconcile).not.toHaveBeenCalled();
    expect(wp.prepare).toHaveBeenCalledTimes(1);
  });
});

describe("Settings: a rejected reconcile", () => {
  it("shows the could-not-be-checked line and keeps other webpush rows listed", async () => {
    list = [OWN, OTHER];
    const { wp } = makeModule({ v: ON }, { reconcile: vi.fn(() => Promise.reject(new Error("boom"))) });
    render(<Harness webPush={wp} />);
    expect(await within(await screen.findByTestId("this-device")).findByText(WP_NOT_CHECKED)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Remove destination Work laptop" })).toBeInTheDocument();
  });
});

describe("Settings: Remove, 409 and expiry", () => {
  it("Remove of the own row calls forgetRow once the delete succeeded", async () => {
    const { wp } = makeModule({ v: EXPIRED });
    list = [{ ...OWN, stale: true, expired: true }];
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(await screen.findByRole("button", { name: "Remove destination This phone" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(wp.forgetRow).toHaveBeenCalledWith(101));
  });

  it("Remove of another row does not call forgetRow", async () => {
    list = [OWN, OTHER];
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(await screen.findByRole("button", { name: "Remove destination Work laptop" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Removed Work laptop"));
    // The module itself ignores an id that is not its device's row; the own row is never named.
    expect(wp.forgetRow).not.toHaveBeenCalledWith(101);
  });

  it("destination_changed from Remove reloads, announces and focuses the heading, without retrying", async () => {
    list = [OWN, OTHER];
    routes["DELETE /api/notify/destinations/102"] = () => json({ error: "destination_changed" }, 409);
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = getCount();
    await user.click(await screen.findByRole("button", { name: "Remove destination Work laptop" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent(WP_REPLACED));
    expect(getCount()).toBe(before + 1);
    expect(calls.filter((c) => c === "DELETE /api/notify/destinations/102").length).toBe(1);
    expect(heading()).toHaveFocus();
  });

  it("destination_changed from Check again reloads, announces and focuses the heading", async () => {
    list = [OWN, OTHER_EXPIRED];
    routes["POST /api/notify/destinations/102/check"] = () => json({ error: "destination_changed" }, 409);
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = getCount();
    await user.click(await screen.findByRole("button", { name: "Check again: Work laptop" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent(WP_REPLACED));
    expect(getCount()).toBe(before + 1);
    expect(heading()).toHaveFocus();
  });

  it("destination_changed from Send test reloads, announces and focuses the heading", async () => {
    list = [OWN, OTHER];
    routes["POST /api/notify/destinations/102/test"] = () => json({ error: "destination_changed" }, 409);
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = getCount();
    await user.click(await screen.findByRole("button", { name: "Send test to Work laptop" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent(WP_REPLACED));
    expect(getCount()).toBe(before + 1);
    expect(heading()).toHaveFocus();
  });

  it("destination_changed from Turn off reloads once, announces and focuses the heading", async () => {
    const { wp } = makeModule({ v: ON }, { turnOff: vi.fn(() => Promise.resolve({ ok: false as const, kind: "destination_changed" })) });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = getCount();
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    await waitFor(() => expect(destStatus()).toHaveTextContent(WP_REPLACED));
    expect(getCount()).toBe(before + 1);
    expect(heading()).toHaveFocus();
  });

  it("Send test wording differs for the own row and another device", async () => {
    list = [OWN, OTHER];
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(trigger("webpush-test") as HTMLElement);
    await waitFor(() => expect(within(own()).getByRole("status")).toHaveTextContent(WP_TEST_OWN));
    await user.click(await screen.findByRole("button", { name: "Send test to Work laptop" }));
    await waitFor(() => expect(screen.getByText(WP_TEST_OTHER)).toBeInTheDocument());
  });

  it("destination_stale on another row says expired and focuses its Remove", async () => {
    list = [OWN, OTHER];
    routes["POST /api/notify/destinations/102/test"] = () => {
      list = [OWN, OTHER_EXPIRED];
      return json({ error: "destination_stale" }, 409);
    };
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = getCount();
    await user.click(await screen.findByRole("button", { name: "Send test to Work laptop" }));
    await waitFor(() => expect(screen.getByText(WP_EXPIRED_AFTER_TEST)).toBeInTheDocument());
    await waitFor(() => expect(document.querySelector('[data-remove="102"]')).toHaveFocus());
    expect(getCount()).toBe(before + 1);
  });

  it("destination_stale on the own row says expired and lands focus on Turn on once the state is expired", async () => {
    const state = { v: ON as DeviceState };
    const { wp } = makeModule(state);
    routes["POST /api/notify/destinations/101/test"] = () => {
      list = [{ ...OWN, stale: true, expired: true }];
      state.v = EXPIRED;
      return json({ error: "destination_stale" }, 409);
    };
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(trigger("webpush-test") as HTMLElement);
    await waitFor(() => expect(triggerName()).toBe("webpush-turn-on"));
    expect(within(own()).getByText(WP_EXPIRED_AFTER_TEST)).toBeInTheDocument();
  });

  it("a Send test result for a row that vanished takes the isRemoved fallback (no sentence)", async () => {
    list = [OWN, OTHER];
    const gate = deferred<Response>();
    routes["POST /api/notify/destinations/102/test"] = () => gate.promise as unknown as Response;
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(await screen.findByRole("button", { name: "Send test to Work laptop" }));
    await user.click(await screen.findByRole("button", { name: "Remove destination Work laptop" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Removed Work laptop"));
    await act(async () => {
      gate.resolve(json({ settings: SETTINGS }));
    });
    expect(screen.queryByText(WP_TEST_OTHER)).toBeNull();
  });
});

describe("Settings: device ops, reconcile and focus", () => {
  it("Turn on registers through the module, never reconciles on the pre-reload list, then focuses Send test", async () => {
    list = [];
    const state = { v: NONE as DeviceState };
    const { wp, seen } = makeModule(state, {
      turnOn: vi.fn(() => {
        list = [OWN];
        state.v = ON;
        return Promise.resolve({ ok: true as const, rowId: 101 });
      }),
    });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    const before = seen.length;
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(triggerName()).toBe("webpush-test"));
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
    // No reconcile after the op ran against the empty (pre-reload) list.
    expect(seen.slice(before).length).toBeGreaterThan(0);
    expect(seen.slice(before).some((ids) => ids.length === 0)).toBe(false);
  });

  it("Turn off moves focus to Turn on once the state is none", async () => {
    const state = { v: ON as DeviceState };
    const { wp } = makeModule(state, {
      turnOff: vi.fn(() => {
        list = [];
        state.v = NONE;
        return Promise.resolve({ ok: true as const });
      }),
    });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    await waitFor(() => expect(triggerName()).toBe("webpush-turn-on"));
  });

  type OpCase = { op: "on" | "off"; kind: string; result: { ok: boolean; kind?: string; rowId?: number }; reloads: number };
  const RELOAD_CASES: OpCase[] = [
    { op: "on", kind: "success", result: { ok: true, rowId: 101 }, reloads: 1 },
    { op: "on", kind: "destination_changed", result: { ok: false, kind: "destination_changed" }, reloads: 1 },
    { op: "on", kind: "dismissed", result: { ok: false, kind: "dismissed" }, reloads: 0 },
    { op: "on", kind: "denied", result: { ok: false, kind: "denied" }, reloads: 0 },
    { op: "on", kind: "subscribe_failed", result: { ok: false, kind: "subscribe_failed" }, reloads: 0 },
    { op: "off", kind: "success", result: { ok: true }, reloads: 1 },
    { op: "off", kind: "destination_changed", result: { ok: false, kind: "destination_changed" }, reloads: 1 },
    { op: "off", kind: "delete_failed", result: { ok: false, kind: "delete_failed" }, reloads: 0 },
    { op: "off", kind: "unsubscribe_failed (failed after the delete)", result: { ok: false, kind: "unsubscribe_failed" }, reloads: 1 },
  ];
  // The epoch bump (a new reconcile) is the deterministic signal that the op result was handled, so the destination
  // reload count can be read right after it with no sleep.
  it.each(RELOAD_CASES)("Turn $op $kind reloads the destinations $reloads time(s)", async ({ op, result, reloads }) => {
    list = op === "on" ? [] : [OWN];
    const call = vi.fn(() => Promise.resolve(result as never));
    const { wp } = makeModule({ v: op === "on" ? NONE : ON }, op === "on" ? { turnOn: call } : { turnOff: call });
    const name = op === "on" ? "webpush-turn-on" : "webpush-turn-off";
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await waitFor(() => expect(trigger(name)).not.toBeNull());
    const getsBefore = getCount();
    const reconcilesBefore = reconcileCalls(wp);
    await user.click(trigger(name) as HTMLElement);
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(reconcilesBefore));
    expect(call).toHaveBeenCalledTimes(1);
    expect(getCount() - getsBefore).toBe(reloads);
  });

  it("calls the module in the click's synchronous prefix, before any await", async () => {
    list = [];
    const { wp } = makeModule({ v: NONE });
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    await settled();
    const before = reconcileCalls(wp);
    fireEvent.click(trigger("webpush-turn-on") as HTMLElement);
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
    expect(reconcileCalls(wp)).toBe(before);
  });

  it("a failed Turn off bumps the epoch so reconcile runs again without a destinations change", async () => {
    const state = { v: ON as DeviceState };
    const { wp } = makeModule(state, {
      turnOff: vi.fn(() => {
        state.v = { s: "needs_attention", rowId: 101, reason: "turn_off_failed" };
        return Promise.resolve({ ok: false as const, kind: "delete_failed" });
      }),
    });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = (wp.reconcile as ReturnType<typeof vi.fn>).mock.calls.length;
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    await waitFor(() => expect((wp.reconcile as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(within(own()).getByText("This device · needs attention")).toBeInTheDocument());
    expect(trigger("webpush-turn-off")).not.toBeNull();
  });

  it("a busy module result changes nothing: no reload, no reconcile, no message", async () => {
    const turnOn = vi.fn(() => Promise.resolve({ ok: false as const, kind: "busy" }));
    const { wp } = makeModule({ v: NONE }, { turnOn });
    list = [];
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    await settled();
    const getsBefore = getCount();
    const reconcilesBefore = reconcileCalls(wp);
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    // Wait on the module's own promise (the wrapper awaited it first), then flush, instead of sleeping.
    await act(async () => {
      await turnOn.mock.results[0].value;
    });
    await act(async () => {});
    expect(getCount()).toBe(getsBefore);
    expect(reconcileCalls(wp)).toBe(reconcilesBefore);
    expect(isBusy("webpush-turn-on")).toBe(false);
    expect(within(own()).getByRole("status")).toBeEmptyDOMElement();
  });

  it("keeps Turn on busy until the marker settles, so a second tap calls the module once", async () => {
    list = [];
    const gate = deferred<DeviceState>();
    let reconcileRuns = 0;
    const state = { v: NONE as DeviceState };
    const { wp } = makeModule(state, {
      turnOn: vi.fn(() => {
        list = [OWN];
        return Promise.resolve({ ok: true as const, rowId: 101 });
      }),
      reconcile: vi.fn((rows: Row[]) => {
        reconcileRuns += 1;
        return rows.length > 0 ? gate.promise : Promise.resolve(NONE);
      }),
    });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(reconcileRuns).toBeGreaterThan(1));
    const btn = trigger("webpush-turn-on") as HTMLElement;
    expect(btn).toHaveAttribute("aria-disabled", "true");
    expect(btn).toHaveAttribute("aria-busy", "true");
    await user.click(btn);
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
    await act(async () => {
      gate.resolve(ON);
    });
    await waitFor(() => expect(triggerName()).toBe("webpush-test"));
  });

  it("a first result that is not the target clears the marker: a later on moves no focus", async () => {
    list = [];
    const state = { v: NONE as DeviceState };
    const { wp } = makeModule(state, {
      turnOn: vi.fn(() => {
        list = [OWN];
        state.v = { s: "needs_attention", rowId: 101, reason: "subscription_gone" };
        return Promise.resolve({ ok: true as const, rowId: 101 });
      }),
    });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(within(own()).getByText("This device · needs attention")).toBeInTheDocument());
    // A later unrelated transition (focus event) to on must not steal focus.
    state.v = ON;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(trigger("webpush-test")).not.toBeNull());
    // Focus was rescued to the heading (the unmounted Turn on had it), never moved to Send test; no prompt opens.
    expect(triggerName()).toBe("");
    expect(heading()).toHaveFocus();
    noPrompt();
  });

  it("announces a reconnected device and reloads the list", async () => {
    const state = { v: { s: "reconnected", rowId: 101 } as DeviceState };
    const { wp } = makeModule(state);
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(destStatus()).toHaveTextContent(WP_RECONNECTED));
    await waitFor(() => expect(getCount()).toBeGreaterThan(1));
  });

  it("drops a stale reconcile result (latest wins)", async () => {
    const slow = deferred<DeviceState>();
    let n = 0;
    const { wp } = makeModule(
      { v: ON },
      {
        reconcile: vi.fn(() => {
          n += 1;
          return n === 1 ? slow.promise : Promise.resolve(ON);
        }),
      },
    );
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(wp.reconcile).toHaveBeenCalledTimes(1));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(trigger("webpush-test")).not.toBeNull());
    await act(async () => {
      slow.resolve(NONE);
    });
    await act(async () => {});
    expect(trigger("webpush-test")).not.toBeNull();
  });

  it("rescues focus to Turn on when a reconcile unmounts the focused Send test", async () => {
    const state = { v: ON as DeviceState };
    const { wp } = makeModule(state);
    render(<Harness webPush={wp} />);
    await settled();
    (trigger("webpush-test") as HTMLElement).focus();
    expect(triggerName()).toBe("webpush-test");
    const before = reconcileCalls(wp);
    state.v = NONE;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    // Readiness: the focus reconcile ran, the Send test button unmounted and Turn on rendered; only then assert the rescued focus.
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(before));
    await waitFor(() => expect(trigger("webpush-test")).toBeNull());
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    // The rescue is a passive effect of the render above; waitFor polls outside act, so under load that effect can be
    // scheduled later than its timeout. Flushing effects inside act makes the rescue deterministic.
    // A late result (the mount-time reconcile settling under load) can re-run the rescue after the first flush, so
    // flush and re-check until the focus lands instead of asserting once.
    await waitFor(async () => {
      await flushEffects();
      expect(triggerName()).toBe("webpush-turn-on");
    });
  });

  it("keeps the focus rescue when a second reconcile result lands after the first render but before its focus effect", async () => {
    const state = { v: ON as DeviceState };
    const gate: { defer: boolean; late: ((s: DeviceState) => void) | null } = { defer: false, late: null };
    const { wp } = makeModule(state, {
      reconcile: vi.fn(() => (gate.defer ? new Promise<DeviceState>((res) => (gate.late = res)) : Promise.resolve(state.v))),
    });
    render(<Harness webPush={wp} />);
    await settled();
    (trigger("webpush-test") as HTMLElement).focus();
    state.v = NONE;
    // Outside act, so React commits on its own schedule: result 1 renders, and its passive focus effect is a later task.
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    env.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      const before = reconcileCalls(wp);
      window.dispatchEvent(new Event("focus"));
      // Readiness: the first focus reconcile must have been requested (un-deferred) before the gate closes,
      // however many microtask turns the handler takes under load.
      for (let i = 0; i < 50 && reconcileCalls(wp) === before; i += 1) {
        await Promise.resolve();
      }
      expect(reconcileCalls(wp)).toBeGreaterThan(before);
      gate.defer = true;
      window.dispatchEvent(new Event("focus"));
      // Queued after React's render task and before its passive-effects task: result 2 lands between them.
      const nextTask = (globalThis as unknown as { setImmediate: (f: () => void) => void }).setImmediate;
      await new Promise<void>((res) => nextTask(res));
      // Readiness: the second reconcile must be in flight, or resolving it would be a silent no-op.
      for (let i = 0; i < 50 && gate.late === null; i += 1) {
        await Promise.resolve();
      }
      expect(gate.late).not.toBeNull();
      gate.late?.(NONE);
      await waitFor(() => expect(trigger("webpush-test")).toBeNull());
      await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
      // Two task turns let React's render task and then its passive focus effect run, however loaded the worker is.
      await new Promise<void>((res) => nextTask(res));
      await new Promise<void>((res) => nextTask(res));
      await waitFor(() => expect(triggerName()).toBe("webpush-turn-on"));
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = true;
    }
  });

  it("an open Remove confirm leaves the own row's Turn on and Turn off aria-disabled", async () => {
    list = [OWN, OTHER];
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(await screen.findByRole("button", { name: "Remove destination Work laptop" }));
    expect(trigger("webpush-turn-off")).toHaveAttribute("aria-disabled", "true");
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    expect(wp.turnOff).not.toHaveBeenCalled();
  });

  it("a locked Settings tab disables the new controls", async () => {
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} disabled />);
    await settled();
    expect(trigger("webpush-turn-off")).toHaveAttribute("aria-disabled", "true");
    await user.click(trigger("webpush-test") as HTMLElement);
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    expect(wp.turnOff).not.toHaveBeenCalled();
  });

  it("Check again clears an expired webpush row and focuses its Remove", async () => {
    list = [OWN, OTHER_EXPIRED];
    routes["POST /api/notify/destinations/102/check"] = () => {
      list = [OWN, OTHER];
      return json({ destination: OTHER, settings: SETTINGS });
    };
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    expect(screen.getByText(/expired, not used for reminders/)).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Check again: Work laptop" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Work laptop is deliverable again"));
    await waitFor(() => expect(screen.queryByText(/expired, not used for reminders/)).toBeNull());
    await waitFor(() => expect(document.querySelector('[data-remove="102"]')).toHaveFocus());
  });
});

describe("Settings: Turn off, the unsubscribe retry and the busy window", () => {
  // A Turn off that failed after the delete: the row is gone, the browser subscription is not.
  function unsubscribeFailed(over: Partial<WebPush> = {}) {
    list = [OWN];
    const state = { v: ON as DeviceState };
    const made = makeModule(state, {
      turnOff: vi.fn(() => {
        list = [];
        state.v = NONE;
        return Promise.resolve({ ok: false as const, kind: "unsubscribe_failed" });
      }),
      ...over,
    });
    return made.wp;
  }

  it("a Turn off failed after the delete reloads once and shows the unsubscribe retry", async () => {
    const wp = unsubscribeFailed();
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = getCount();
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    await waitFor(() => expect(trigger("webpush-unsubscribe-retry")).not.toBeNull());
    expect(getCount() - before).toBe(1);
    expect(wp.turnOff).toHaveBeenCalledTimes(1);
  });

  it("the unsubscribe retry reaches the module in the click's sync prefix; success sets the turn_off marker (focus Turn on)", async () => {
    const wp = unsubscribeFailed({ retryUnsubscribe: vi.fn(() => Promise.resolve({ ok: true as const })) });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    await waitFor(() => expect(trigger("webpush-unsubscribe-retry")).not.toBeNull());
    const before = reconcileCalls(wp);
    const getsBefore = getCount();
    (trigger("webpush-unsubscribe-retry") as HTMLElement).focus();
    fireEvent.click(trigger("webpush-unsubscribe-retry") as HTMLElement);
    expect(wp.retryUnsubscribe).toHaveBeenCalledTimes(1);
    expect(reconcileCalls(wp)).toBe(before);
    // The retry button leaves once the success settled; the marker then moves focus to Turn on.
    await waitFor(() => expect(trigger("webpush-unsubscribe-retry")).toBeNull());
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(before));
    await waitFor(() => expect(triggerName()).toBe("webpush-turn-on"));
    expect(getCount() - getsBefore).toBe(1);
    noPrompt();
  });

  it("a failed unsubscribe retry bumps the epoch without a destinations reload and keeps the retry", async () => {
    const wp = unsubscribeFailed({
      retryUnsubscribe: vi.fn(() => Promise.resolve({ ok: false as const, kind: "unsubscribe_failed" })),
    });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    await waitFor(() => expect(trigger("webpush-unsubscribe-retry")).not.toBeNull());
    const before = reconcileCalls(wp);
    const getsBefore = getCount();
    await user.click(trigger("webpush-unsubscribe-retry") as HTMLElement);
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(before));
    expect(getCount()).toBe(getsBefore);
    await waitFor(() => expect(isBusy("webpush-unsubscribe-retry")).toBe(false));
    expect(trigger("webpush-unsubscribe-retry")).not.toBeNull();
  });

  it("the Turn off busy window: a second activation calls the module once, and a failed op re-enables it at once", async () => {
    const gate = deferred<{ ok: false; kind: string }>();
    const { wp } = makeModule({ v: ON }, { turnOff: vi.fn(() => gate.promise) });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    fireEvent.click(trigger("webpush-turn-off") as HTMLElement);
    expect(wp.turnOff).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(isBusy("webpush-turn-off")).toBe(true));
    expect(trigger("webpush-turn-off")).toHaveAttribute("aria-disabled", "true");
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    expect(wp.turnOff).toHaveBeenCalledTimes(1);
    await act(async () => {
      gate.resolve({ ok: false, kind: "delete_failed" });
    });
    await waitFor(() => expect(isBusy("webpush-turn-off")).toBe(false));
    expect(trigger("webpush-turn-off")).not.toHaveAttribute("aria-disabled");
  });

  it("keeps Turn off busy until the marker settles after a successful Turn off", async () => {
    const hold: Hold = { g: null };
    const state = { v: ON as DeviceState };
    const { wp } = makeModule(
      state,
      {
        turnOff: vi.fn(() => {
          list = [];
          state.v = NONE;
          return Promise.resolve({ ok: true as const });
        }),
      },
      hold,
    );
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    hold.g = deferred<DeviceState>();
    const before = reconcileCalls(wp);
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(before));
    expect(isBusy("webpush-turn-off")).toBe(true);
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    expect(wp.turnOff).toHaveBeenCalledTimes(1);
    await act(async () => {
      hold.g?.resolve(NONE);
    });
    await waitFor(() => expect(triggerName()).toBe("webpush-turn-on"));
  });
});

describe("Settings: the previous state is kept and the reload rules", () => {
  it("keeps the previous state (no placeholder) while a reconcile runs after Turn on", async () => {
    list = [OWN];
    const hold: Hold = { g: null };
    const { wp } = makeModule({ v: NONE }, {}, hold);
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    hold.g = deferred<DeviceState>();
    const before = reconcileCalls(wp);
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(before));
    expect(screen.queryByText(WP_CHECKING)).toBeNull();
    expect(trigger("webpush-turn-on")).not.toBeNull();
    expect(isBusy("webpush-turn-on")).toBe(true);
    await act(async () => {
      hold.g?.resolve(ON);
    });
    await waitFor(() => expect(triggerName()).toBe("webpush-test"));
  });

  it("a failed reload after Turn on keeps the previous state, holds the Turn on marker and never reconciles on the old list", async () => {
    list = [OWN];
    const { wp } = makeModule({ v: NONE });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    routes["GET /api/notify/destinations"] = () => json({ error: "generic" }, 500);
    const before = reconcileCalls(wp);
    const getsBefore = getCount();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(getCount() - getsBefore).toBe(1));
    await act(async () => {
      await Promise.resolve();
    });
    // The Turn on marker clears only when a load that started after the Turn on is applied, so a failed one keeps it.
    expect(isBusy("webpush-turn-on")).toBe(true);
    expect(reconcileCalls(wp)).toBe(before);
    expect(trigger("webpush-turn-on")).not.toBeNull();
    expect(screen.queryByText(WP_CHECKING)).toBeNull();
    noPrompt();
  });

  it("a superseded reload bumps nothing and clears the marker at once", async () => {
    list = [OTHER];
    routes["POST /api/notify/destinations/102/test"] = () => json({ error: "destination_changed" }, 409);
    const { wp } = makeModule({ v: NONE });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const get = holdNextGet();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(get.taken()).toBe(true));
    expect(isBusy("webpush-turn-on")).toBe(true);
    // A second load (a 409 elsewhere) supersedes the held post-op reload.
    await user.click(await screen.findByRole("button", { name: "Send test to Work laptop" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent(WP_REPLACED));
    const reconciles = reconcileCalls(wp);
    await act(async () => {
      get.release();
    });
    await act(async () => {});
    await waitFor(() => expect(isBusy("webpush-turn-on")).toBe(false));
    expect(reconcileCalls(wp)).toBe(reconciles);
  });
});

describe("Settings: reconcile re-runs", () => {
  it("re-runs after Remove of another row, on a list without it", async () => {
    list = [OWN, OTHER];
    const { wp, seen } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = reconcileCalls(wp);
    await user.click(await screen.findByRole("button", { name: "Remove destination Work laptop" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(before));
    expect(seen[seen.length - 1].includes(102)).toBe(false);
  });

  it("re-runs after Check again", async () => {
    list = [OWN, OTHER_EXPIRED];
    routes["POST /api/notify/destinations/102/check"] = () => json({ destination: OTHER_EXPIRED, settings: SETTINGS });
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = reconcileCalls(wp);
    await user.click(await screen.findByRole("button", { name: "Check again: Work laptop" }));
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(before));
  });

  it("re-runs after a 409 reload", async () => {
    list = [OWN, OTHER];
    routes["POST /api/notify/destinations/102/test"] = () => json({ error: "destination_changed" }, 409);
    const { wp } = makeModule({ v: ON });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = reconcileCalls(wp);
    await user.click(await screen.findByRole("button", { name: "Send test to Work laptop" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent(WP_REPLACED));
    expect(reconcileCalls(wp)).toBeGreaterThan(before);
  });

  it("re-runs after Turn off on the reloaded (empty) list", async () => {
    const state = { v: ON as DeviceState };
    const { wp, seen } = makeModule(state, {
      turnOff: vi.fn(() => {
        list = [];
        state.v = NONE;
        return Promise.resolve({ ok: true as const });
      }),
    });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = reconcileCalls(wp);
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    await waitFor(() => expect(triggerName()).toBe("webpush-turn-on"));
    expect(reconcileCalls(wp)).toBeGreaterThan(before);
    expect(seen[seen.length - 1].length).toBe(0);
  });
});

describe("Settings: marker resets (deferred reconcile)", () => {
  it("a failed op clears the marker: the later on moves no focus and opens no prompt", async () => {
    list = [OWN];
    const hold: Hold = { g: null };
    const { wp } = makeModule({ v: NONE }, { turnOn: vi.fn(() => Promise.resolve({ ok: false as const, kind: "subscribe_failed" })) }, hold);
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    hold.g = deferred<DeviceState>();
    const before = reconcileCalls(wp);
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(before));
    await waitFor(() => expect(isBusy("webpush-turn-on")).toBe(false));
    await act(async () => {
      hold.g?.resolve(ON);
    });
    await waitFor(() => expect(trigger("webpush-test")).not.toBeNull());
    expect(triggerName()).toBe("");
    noPrompt();
  });

  it("own-row removal clears the marker", async () => {
    list = [{ ...OWN, stale: true, expired: true }];
    const hold: Hold = { g: null };
    const { wp } = makeModule({ v: EXPIRED }, {}, hold);
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    hold.g = deferred<DeviceState>();
    const before = reconcileCalls(wp);
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(before));
    expect(isBusy("webpush-turn-on")).toBe(true);
    await user.click(screen.getByRole("button", { name: "Remove destination This phone" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Removed This phone"));
    expect(isBusy("webpush-turn-on")).toBe(false);
    await act(async () => {
      hold.g?.resolve(ON);
    });
    await act(async () => {});
    expect(triggerName()).not.toBe("webpush-test");
    noPrompt();
  });

  it("unmount clears the marker: a late reconcile result updates nothing and logs no error", async () => {
    list = [OWN];
    const hold: Hold = { g: null };
    const { wp } = makeModule({ v: NONE }, {}, hold);
    const user = userEvent.setup();
    const view = render(<Harness webPush={wp} />);
    await settled();
    hold.g = deferred<DeviceState>();
    const before = reconcileCalls(wp);
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(before));
    view.unmount();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await act(async () => {
      hold.g?.resolve(ON);
    });
    await act(async () => {});
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("Check again sets the marker to null: the pending post-op reload does not re-arm it", async () => {
    list = [OWN, OTHER_EXPIRED];
    routes["POST /api/notify/destinations/102/check"] = () => {
      list = [OWN, OTHER];
      return json({ destination: OTHER, settings: SETTINGS });
    };
    const state = { v: NONE as DeviceState };
    const { wp } = makeModule(state, {
      turnOn: vi.fn(() => {
        state.v = ON;
        return Promise.resolve({ ok: true as const, rowId: 101 });
      }),
    });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const get = holdNextGet();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(get.taken()).toBe(true));
    await user.click(await screen.findByRole("button", { name: "Check again: Work laptop" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Work laptop is deliverable again"));
    await act(async () => {
      get.release();
    });
    await waitFor(() => expect(trigger("webpush-test")).not.toBeNull());
    await waitFor(() => expect(isBusy("webpush-turn-on")).toBe(false));
    expect(triggerName()).not.toBe("webpush-test");
    noPrompt();
  });

  it("a marker consumed while a Remove confirm is open moves no focus", async () => {
    list = [OWN, OTHER];
    const hold: Hold = { g: null };
    const { wp } = makeModule({ v: NONE }, {}, hold);
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    hold.g = deferred<DeviceState>();
    const before = reconcileCalls(wp);
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(reconcileCalls(wp)).toBeGreaterThan(before));
    await user.click(await screen.findByRole("button", { name: "Remove destination Work laptop" }));
    const active = document.activeElement;
    await act(async () => {
      hold.g?.resolve(ON);
    });
    await waitFor(() => expect(trigger("webpush-test")).not.toBeNull());
    expect(screen.getByRole("button", { name: "Yes, remove" })).toBeInTheDocument();
    expect(document.activeElement === active).toBe(true);
    expect(triggerName()).not.toBe("webpush-test");
  });
});

describe("Settings: focus fallbacks and the denied state", () => {
  it("Turn on success falls back to the heading when Send test is absent", async () => {
    list = [];
    const state = { v: NONE as DeviceState };
    const { wp } = makeModule(state, {
      turnOn: vi.fn(() => {
        state.v = ON;
        return Promise.resolve({ ok: true as const, rowId: 101 });
      }),
    });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(heading()).toHaveFocus());
    expect(trigger("webpush-test")).toBeNull();
  });

  it("with the relay unavailable, Turn off success falls back to the heading (no Turn on to focus)", async () => {
    list = [OWN];
    const state = { v: ON as DeviceState };
    const { wp } = makeModule(state, {
      ...unavailable(),
      turnOff: vi.fn(() => {
        list = [];
        state.v = NONE;
        return Promise.resolve({ ok: true as const });
      }),
    });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    await waitFor(() => expect(heading()).toHaveFocus());
    expect(trigger("webpush-turn-on")).toBeNull();
  });

  it("rescues focus to the own Remove when Turn on is absent (relay unavailable)", async () => {
    list = [{ ...OWN, stale: true, expired: true }];
    const state = { v: ON as DeviceState };
    const { wp } = makeModule(state, unavailable());
    render(<Harness webPush={wp} />);
    await settled();
    await waitFor(() => expect(trigger("webpush-test")).not.toBeNull());
    (trigger("webpush-test") as HTMLElement).focus();
    state.v = EXPIRED;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    // Readiness: the focus-triggered reconcile has landed and re-rendered (Send test gone, own Remove present) before
    // focus is asserted, so the focus check below measures only the rescue, not the async refresh.
    await waitFor(() => expect(trigger("webpush-test")).toBeNull());
    await waitFor(() => expect(document.querySelector('[data-remove="101"]')).not.toBeNull());
    await flushEffects();
    expect(document.querySelector('[data-remove="101"]') === document.activeElement).toBe(true);
  });

  it("rescues focus to the heading when neither Turn on nor Remove exists (relay unavailable)", async () => {
    list = [OWN];
    const state = { v: ON as DeviceState };
    const { wp } = makeModule(state, unavailable());
    render(<Harness webPush={wp} />);
    await settled();
    (trigger("webpush-test") as HTMLElement).focus();
    state.v = NONE;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    // Readiness: the focus-triggered reconcile has landed and re-rendered (Send test gone) before focus is asserted,
    // so the focus check below measures only the rescue, not the async refresh.
    await waitFor(() => expect(trigger("webpush-test")).toBeNull());
    await flushEffects();
    expect(heading() === document.activeElement).toBe(true);
  });

  it("a denied state with a Remove confirm open: activating Turn on calls turnOn zero more times", async () => {
    list = [OTHER];
    const { wp } = makeModule({ v: NONE }, { turnOn: vi.fn(() => Promise.resolve({ ok: false as const, kind: "denied" })) });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(within(own()).getByRole("status")).not.toBeEmptyDOMElement());
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
    await user.click(await screen.findByRole("button", { name: "Remove destination Work laptop" }));
    expect(trigger("webpush-turn-on")).toHaveAttribute("aria-disabled", "true");
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    fireEvent.click(trigger("webpush-turn-on") as HTMLElement);
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
  });
});
