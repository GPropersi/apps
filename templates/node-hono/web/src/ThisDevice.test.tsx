import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Destination } from "./api";
import { APP_NAME } from "./appName";
import { failureText } from "./messages";
import { deviceView, ThisDevice } from "./ThisDevice";
import type { DeviceRowActions, Relay } from "./ThisDevice";
import type { DeviceState, NeedsAttentionReason, PrepareResult, WebPush } from "./webpush";
import * as copy from "./webpushCopy";
import {
  WP_CHECKING,
  WP_DENIED,
  WP_DISMISSED,
  WP_EXPIRED_STATUS,
  WP_EXPIRED_STATUS_NO_TURN_ON,
  WP_IDLE_META,
  WP_NEEDS_TAP,
  WP_NOT_AVAILABLE,
  WP_NOT_CHECKED,
  WP_RELAY_DISABLED,
  WP_RETRY,
  WP_SUBSCRIPTION_GONE,
  WP_TURN_OFF_FAILED,
  WP_RECONNECT_FAILED,
  WP_TURNED_OFF,
  WP_TURNED_ON,
  WP_UNSUBSCRIBE_FAILED,
  needsAttentionText,
  turnOffFailText,
  turnOnFailText,
} from "./webpushCopy";

function webpushDest(over: Partial<Destination> = {}): Destination {
  const expired = over.expired === true || over.stale === true;
  return {
    id: 101,
    kind: "webpush",
    label: "Chrome on Android",
    hint: "9a1c",
    stale: expired,
    fingerprint: "9a1c4e7f0b2d3a5c6e8f1a2b3c4d5e6f",
    expired,
    ...over,
  };
}

function fakeWebPush(over: Partial<WebPush> = {}): WebPush {
  return {
    support: vi.fn(() => "supported" as const),
    prepare: vi.fn(() => Promise.resolve({ ok: true } as PrepareResult)),
    turnOn: vi.fn(() => Promise.resolve({ ok: true as const, rowId: 101 })),
    turnOff: vi.fn(() => Promise.resolve({ ok: true as const })),
    retryUnsubscribe: vi.fn(() => Promise.resolve({ ok: true as const })),
    forgetRow: vi.fn(),
    reconcile: vi.fn(() => Promise.resolve({ s: "none" as const })),
    runOperation: vi.fn(),
    snapshot: vi.fn(() => ({ s: "unknown" as const })),
    ...over,
  } as WebPush;
}

function fakeDeviceActions(over: Partial<DeviceRowActions> = {}): DeviceRowActions {
  return {
    testing: null,
    testResult: null,
    sendTest: vi.fn(),
    checkAgain: vi.fn(),
    remove: vi.fn(),
    turnOn: vi.fn(() => Promise.resolve({ ok: true as const, rowId: 101 })),
    turnOff: vi.fn(() => Promise.resolve({ ok: true as const })),
    retryUnsubscribe: vi.fn(() => Promise.resolve({ ok: true as const })),
    ...over,
  };
}

const NONE: DeviceState = { s: "none" };
const ON: DeviceState = { s: "on", rowId: 101 };
const EXPIRED: DeviceState = { s: "expired", rowId: 101 };
const attention = (reason: NeedsAttentionReason): DeviceState => ({ s: "needs_attention", rowId: 101, reason });

describe("deviceView precedence", () => {
  const rows: [string, Relay, DeviceState, boolean, boolean, string][] = [
    ["pending relay beats everything", "pending", ON, true, false, "checking"],
    ["ios tab beats unsupported relay states", "disabled", { s: "ios_tab" }, false, false, "ios_tab"],
    ["ios tab with unavailable relay", "unavailable", { s: "ios_tab" }, true, false, "ios_tab"],
    ["unsupported", "n/a", { s: "unsupported" }, false, false, "unsupported"],
    ["disabled relay with no rows and none: no row", "disabled", NONE, false, false, "hidden"],
    ["disabled relay with rows and none", "disabled", NONE, true, false, "relay_disabled"],
    ["disabled relay on an on row", "disabled", ON, true, false, "relay_disabled"],
    ["unavailable relay beats permission states", "unavailable", NONE, false, true, "relay_unavailable"],
    ["needs attention beats expired", "enabled", attention("subscription_gone"), true, false, "needs_attention"],
    ["expired", "enabled", EXPIRED, true, false, "expired"],
    ["on", "enabled", ON, true, false, "on"],
    ["reconnected renders as on", "enabled", { s: "reconnected", rowId: 101 }, true, false, "on"],
    ["granted with no own row: Turn on, no error", "enabled", NONE, false, false, "none"],
    ["denied needs the flag", "enabled", NONE, false, true, "denied"],
    ["the flag is ignored once on", "enabled", ON, true, true, "on"],
    ["n/a relay falls back to the state view", "n/a", NONE, false, false, "none"],
    ["n/a relay with an on row", "n/a", ON, true, false, "on"],
  ];
  it.each(rows)("%s", (_name, relay, state, has, blocked, tier) => {
    expect(deviceView(relay, state, has, blocked).tier).toBe(tier);
  });

  it("is total over every combination", () => {
    const relays: Relay[] = ["pending", "enabled", "disabled", "unavailable", "n/a"];
    const states: DeviceState[] = [
      { s: "ios_tab" },
      { s: "unsupported" },
      NONE,
      ON,
      EXPIRED,
      attention("denied"),
      { s: "reconnected", rowId: 101 },
    ];
    let count = 0;
    for (const r of relays) {
      for (const s of states) {
        for (const has of [true, false]) {
          for (const b of [true, false]) {
            expect(typeof deviceView(r, s, has, b).tier).toBe("string");
            count += 1;
          }
        }
      }
    }
    expect(count).toBe(140);
  });
});

type Over = {
  webPush?: WebPush;
  actions?: DeviceRowActions;
  rows?: Destination[];
  relay?: Relay;
  state?: DeviceState | null;
  loadFailed?: boolean;
  postOpPending?: boolean;
  locked?: boolean;
  confirmOpen?: boolean;
  onRelay?: (relay: Relay) => void;
  onSessionEnded?: () => void;
};

function view(over: Over = {}) {
  const webPush = over.webPush ?? fakeWebPush();
  const actions = over.actions ?? fakeDeviceActions();
  const element = (o: Over) => (
    <ul>
      <ThisDevice
        webPush={webPush}
        actions={o.actions ?? actions}
        rows={o.rows ?? []}
        relay={o.relay ?? "enabled"}
        state={o.state === undefined ? NONE : o.state}
        loadFailed={o.loadFailed ?? false}
        postOpPending={o.postOpPending ?? false}
        locked={o.locked ?? false}
        confirmOpen={o.confirmOpen ?? false}
        onRelay={o.onRelay}
        onSessionEnded={o.onSessionEnded}
      />
    </ul>
  );
  const r = render(element(over));
  return { webPush, actions, rerender: (o: Over) => r.rerender(element({ ...over, ...o })), unmount: r.unmount };
}

const turnOn = () => screen.queryByRole("button", { name: /^Turn on notifications|^Turning on/ });
const status = () => screen.getByRole("status").textContent;
const has = (name: string | RegExp) => screen.queryByRole("button", { name }) !== null;
const hasText = (text: string) => screen.queryAllByText(text).length > 0;
const TURN_ON = "Turn on notifications for this device";
const TURN_OFF = "Turn off notifications for this device";
const RETRY_RELAY = "Retry reaching the notification service";
const FINISH = "Finish turning off this browser";

describe("ThisDevice views (mock frames T1 to T10)", () => {
  it("T1: shows Turn on with the idle meta and no error when permission is default", () => {
    view();
    expect(turnOn() !== null).toBe(true);
    expect(status()).toBe("");
    expect(hasText(WP_IDLE_META)).toBe(true);
    expect(WP_IDLE_META.includes(APP_NAME)).toBe(true);
    expect(screen.getByTestId("this-device").className).toBe("");
  });

  it("T2: an on row shows its meta, Send test and Turn off", () => {
    view({ state: ON, rows: [webpushDest()] });
    expect(hasText("This device · on")).toBe(true);
    expect(has("Send test to this device")).toBe(true);
    expect(has(TURN_OFF)).toBe(true);
    expect(turnOn() === null).toBe(true);
  });

  it("T3: explains the Home Screen on an iOS tab, with the app name", () => {
    view({ state: { s: "ios_tab" } });
    const group = screen.getByRole("group");
    expect(group.textContent?.includes(`Add ${APP_NAME} to your Home Screen first`)).toBe(true);
    expect(group.textContent?.includes(`Open ${APP_NAME} from the Home Screen and come back here.`)).toBe(true);
    expect(screen.getByRole("heading", { name: `Add ${APP_NAME} to your Home Screen first` }).tagName).toBe("H3");
    expect(screen.queryAllByRole("button").length).toBe(0);
  });

  it("T4: relay unavailable shows the retry message and Try again in place of Turn on", () => {
    view({ relay: "unavailable" });
    expect(status()).toBe(WP_RETRY);
    expect(turnOn() === null).toBe(true);
    expect(has(RETRY_RELAY)).toBe(true);
  });

  it("T5: relay disabled replaces Turn on with the explanation and keeps another expired row's controls", () => {
    view({ relay: "disabled", state: NONE, rows: [webpushDest({ id: 5 })] });
    expect(screen.getAllByText(WP_RELAY_DISABLED).length).toBe(1);
    expect(turnOn() === null).toBe(true);
    expect(has(RETRY_RELAY)).toBe(false);
  });

  it("T6: an expired own row says so in its status line, with Check again and Remove", () => {
    view({ state: EXPIRED, rows: [webpushDest({ expired: true })] });
    expect(hasText("This device · expired, not used")).toBe(true);
    expect(status()).toBe(WP_EXPIRED_STATUS);
    expect(has("Check again: Chrome on Android")).toBe(true);
    expect(has("Remove destination Chrome on Android")).toBe(true);
    expect(turnOn() !== null).toBe(true);
  });

  it("T7: a blocked permission disables Turn on and describes it by the status", async () => {
    view({ actions: fakeDeviceActions({ turnOn: vi.fn(() => Promise.resolve({ ok: false as const, kind: "denied" })) }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    const btn = turnOn();
    expect(btn?.getAttribute("aria-disabled")).toBe("true");
    expect(btn?.getAttribute("disabled") ?? null).toBe(null);
    expect(btn?.getAttribute("aria-describedby")).toBe(screen.getByRole("status").id);
  });

  it("T8: a pending unsubscribe retry shows only Try again, with the idle meta and no hint", async () => {
    const off = vi.fn(() => Promise.resolve({ ok: false as const, kind: "unsubscribe_failed" }));
    const v = view({ state: ON, rows: [webpushDest()], actions: fakeDeviceActions({ turnOff: off }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    await waitFor(() => expect(status()).toBe(WP_UNSUBSCRIBE_FAILED));
    // After a delete that worked and a browser unsubscribe that failed, the real module reports needs_attention.
    v.rerender({ state: attention("turn_off_failed"), rows: [] });
    expect(has(FINISH)).toBe(true);
    expect(turnOn() === null).toBe(true);
    expect(has(RETRY_RELAY)).toBe(false);
    expect(has(TURN_OFF)).toBe(false);
    expect(hasText(WP_IDLE_META)).toBe(true);
    expect(hasText("This device")).toBe(true);
    expect(document.querySelectorAll("p.hint").length).toBe(0);
    expect(screen.getAllByRole("button").length).toBe(1);
    expect(status()).toBe(WP_UNSUBSCRIBE_FAILED);
    v.rerender({ state: NONE, rows: [], relay: "unavailable" });
    expect(has(RETRY_RELAY)).toBe(false);
    expect(has(FINISH)).toBe(true);
  });

  it("T9: says unsupported with no button", () => {
    view({ state: { s: "unsupported" }, relay: "n/a" });
    expect(hasText(WP_NOT_AVAILABLE)).toBe(true);
    expect(screen.queryAllByRole("button").length).toBe(0);
  });

  it("T10: renders no row for a disabled relay with no webpush rows", () => {
    view({ relay: "disabled" });
    expect(screen.queryAllByTestId("this-device").length).toBe(0);
  });

  it("shows the placeholder before the first result, with no controls and no live region", () => {
    view({ state: null });
    expect(hasText(WP_CHECKING)).toBe(true);
    expect(screen.queryAllByRole("button").length).toBe(0);
    expect(screen.queryAllByRole("status").length).toBe(0);
    expect(screen.getByTestId("this-device").className).toBe("devcheck");
  });

  it("shows the could-not-be-checked line after a failed load", () => {
    view({ state: null, loadFailed: true });
    expect(hasText(WP_NOT_CHECKED)).toBe(true);
    expect(screen.queryAllByRole("button").length).toBe(0);
  });

  it("shows the placeholder for a pending relay", () => {
    view({ relay: "pending", state: ON, rows: [webpushDest()] });
    expect(hasText(WP_CHECKING)).toBe(true);
    expect(screen.queryAllByRole("button").length).toBe(0);
  });

  it("relay disabled keeps Turn off on an on row and hides only Turn on", () => {
    view({ relay: "disabled", state: ON, rows: [webpushDest()] });
    expect(turnOn() === null).toBe(true);
    expect(has(TURN_OFF)).toBe(true);
  });

  it("relay disabled on an expired own row keeps Check again and Remove, hides Turn on, and says why", () => {
    view({ relay: "disabled", state: EXPIRED, rows: [webpushDest({ expired: true })] });
    expect(turnOn() === null).toBe(true);
    expect(has("Check again: Chrome on Android")).toBe(true);
    expect(has("Remove destination Chrome on Android")).toBe(true);
    expect(screen.getAllByText(WP_RELAY_DISABLED).length).toBe(1);
  });

  it.each<[NeedsAttentionReason, string, boolean]>([
    ["denied", WP_DENIED, false],
    ["subscription_gone", WP_SUBSCRIPTION_GONE, false],
    ["turn_off_failed", WP_TURN_OFF_FAILED, true],
    ["reconnect_failed", WP_RECONNECT_FAILED, false],
  ])("needs attention (%s): line, no Send test, Remove kept", (reason, line, keepsTurnOff) => {
    view({ state: attention(reason), rows: [webpushDest()] });
    expect(screen.getByText(line).textContent).toBe(line);
    expect(hasText("This device · needs attention")).toBe(true);
    expect(has(/^Send test/)).toBe(false);
    expect(has("Remove destination Chrome on Android")).toBe(true);
    expect(has(TURN_OFF)).toBe(keepsTurnOff);
  });

  it.each<[Relay, string]>([
    ["disabled", WP_RELAY_DISABLED],
    ["unavailable", ""],
  ])("needs attention (subscription_gone) with the relay %s names no Turn on", (relay, hint) => {
    view({ relay, state: attention("subscription_gone"), rows: [webpushDest()] });
    expect(turnOn() === null).toBe(true);
    const hints = [...document.querySelectorAll("p.hint")].map((e) => e.textContent ?? "");
    expect(hints.join("|")).toBe(hint);
    expect(hints.some((h) => h.includes("Tap Turn on"))).toBe(false);
  });

  it("an on row offers Send test and Turn off through the actions", () => {
    const dest = webpushDest();
    const { actions } = view({ state: ON, rows: [dest] });
    fireEvent.click(screen.getByRole("button", { name: "Send test to this device" }));
    expect((actions.sendTest as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    expect((actions.sendTest as ReturnType<typeof vi.fn>).mock.calls[0][0] === dest).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    expect((actions.turnOff as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it("an expired row's Check again and Remove call the actions", () => {
    const { actions } = view({ state: EXPIRED, rows: [webpushDest({ expired: true })] });
    fireEvent.click(screen.getByRole("button", { name: "Check again: Chrome on Android" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove destination Chrome on Android" }));
    expect((actions.checkAgain as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    expect((actions.remove as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it("shows a Send test result and the in-flight label from the actions", () => {
    view({
      state: ON,
      rows: [webpushDest()],
      actions: fakeDeviceActions({ testing: "101", testResult: { id: 101, text: "Test sent.", err: false } }),
    });
    expect(has("Sending…: this device")).toBe(true);
    expect(status()).toBe("Test sent.");
  });
});

describe("ThisDevice expired status and message clearing", () => {
  it("an expired row with nothing held says the full Tap Turn on sentence only when Turn on is shown", () => {
    const rows = [webpushDest({ expired: true })];
    const a = view({ state: EXPIRED, rows });
    expect(status()).toBe(WP_EXPIRED_STATUS);
    a.unmount();
    const b = view({ state: EXPIRED, rows, relay: "disabled" });
    expect(status()).toBe(WP_EXPIRED_STATUS_NO_TURN_ON);
    b.unmount();
    view({ state: EXPIRED, rows, relay: "unavailable" });
    expect(status()).toBe(WP_RETRY);
    expect(hasText("This device · expired, not used")).toBe(true);
  });

  it("a device-state change clears a held message and the own-row test result", async () => {
    const result = { id: 101, text: "Test sent.", err: false };
    const off = vi.fn(() => Promise.resolve({ ok: false as const, kind: "delete_failed" }));
    const v = view({
      state: ON,
      rows: [webpushDest()],
      actions: fakeDeviceActions({ turnOff: off, testResult: result }),
    });
    expect(status()).toBe("Test sent.");
    v.rerender({ state: EXPIRED, rows: [webpushDest({ expired: true })] });
    expect(status()).toBe(WP_EXPIRED_STATUS);
    v.rerender({ state: ON, rows: [webpushDest()] });
    expect(status()).toBe("");
    fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    await waitFor(() => expect(status()).toBe(turnOffFailText("delete_failed")));
    // The operation's post-op window closes with no state change, so a later change is not its own.
    v.rerender({ postOpPending: true });
    v.rerender({ postOpPending: false });
    expect(status()).toBe(turnOffFailText("delete_failed"));
    v.rerender({ state: EXPIRED, rows: [webpushDest({ expired: true })] });
    expect(status()).toBe(WP_EXPIRED_STATUS);
  });

  it("a Turn on sentence survives the state change the operation itself produced", async () => {
    const v = view({ rows: [] });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(WP_TURNED_ON));
    v.rerender({ state: ON, rows: [webpushDest()], postOpPending: true });
    expect(status()).toBe(WP_TURNED_ON);
    v.rerender({ state: ON, rows: [webpushDest()], postOpPending: false });
    expect(status()).toBe(WP_TURNED_ON);
  });

  it("a Turn off sentence survives its own state change when the change lands before the result", async () => {
    let resolve: (v: { ok: true }) => void = () => undefined;
    const off = vi.fn(
      () =>
        new Promise<{ ok: true }>((r) => {
          resolve = r;
        }),
    );
    const v = view({ state: ON, rows: [webpushDest()], actions: fakeDeviceActions({ turnOff: off }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    v.rerender({ state: NONE, rows: [], postOpPending: true });
    resolve({ ok: true });
    await waitFor(() => expect(status()).toBe(WP_TURNED_OFF));
  });

  it("a later state change that the operation did not cause clears its sentence", async () => {
    const v = view({ rows: [] });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(WP_TURNED_ON));
    v.rerender({ state: ON, rows: [webpushDest()] });
    expect(status()).toBe(WP_TURNED_ON);
    v.rerender({ state: EXPIRED, rows: [webpushDest({ expired: true })] });
    expect(status()).toBe(WP_EXPIRED_STATUS);
  });
});

describe("ThisDevice operations", () => {
  it("turns on once for a double activation and never calls the module itself", async () => {
    let resolve: (v: { ok: true; rowId: number }) => void = () => undefined;
    const turn = vi.fn(
      () =>
        new Promise<{ ok: true; rowId: number }>((r) => {
          resolve = r;
        }),
    );
    const { actions, webPush } = view({ actions: fakeDeviceActions({ turnOn: turn }) });
    const button = screen.getByRole("button", { name: TURN_ON });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(turn.mock.calls.length).toBe(1);
    await waitFor(() => expect(has("Turning on…: this device")).toBe(true));
    const busy = screen.getByRole("button", { name: "Turning on…: this device" });
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    expect(busy.getAttribute("aria-busy")).toBe("true");
    resolve({ ok: true, rowId: 101 });
    await waitFor(() => expect(status()).toBe(WP_TURNED_ON));
    expect((webPush.turnOn as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect((webPush.turnOff as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect((actions.turnOn as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it("passes the webpush rows to turnOn", () => {
    const dests = [webpushDest({ id: 7, expired: true })];
    const { actions } = view({ rows: dests });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    expect((actions.turnOn as ReturnType<typeof vi.fn>).mock.calls[0][0] === dests).toBe(true);
  });

  it("dismissed gives the neutral sentence, an enabled Turn on and no .err", async () => {
    view({ actions: fakeDeviceActions({ turnOn: vi.fn(() => Promise.resolve({ ok: false as const, kind: "dismissed" })) }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(WP_DISMISSED));
    expect(screen.getByRole("status").className).toBe("status");
    expect(turnOn()?.getAttribute("aria-disabled") ?? null).toBe(null);
  });

  const failures: [string, string][] = [
    ["needs_tap", WP_NEEDS_TAP],
    ["subscribe_failed", "This browser could not turn on notifications. Try again."],
    ["not_found", "That device changed. Tap Turn on to try again."],
    ["invalid_endpoint", "This browser's push service is not supported."],
    ["webpush_limit", failureText("webpush_limit")],
    ["too_many_destinations", failureText("too_many_destinations")],
    ["invalid_subscription", failureText("invalid_subscription")],
    ["not_webpush", failureText("not_webpush")],
    ["destination_changed", "That device was just replaced. The list below is current."],
    ["something_new", failureText("generic")],
    ["webpush_disabled", WP_RELAY_DISABLED],
    ["webpush_unavailable", WP_RETRY],
    ["sw_unavailable", WP_RETRY],
    ["unavailable", WP_RETRY],
    ["rate_limited", failureText("rate_limited")],
    ["session_expired", failureText("session_expired")],
  ];
  it.each(failures)("Turn on result %s shows its sentence", async (kind, text) => {
    view({ actions: fakeDeviceActions({ turnOn: vi.fn(() => Promise.resolve({ ok: false as const, kind })) }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(text));
  });

  it("busy shows no message", async () => {
    let resolve: (v: { ok: false; kind: string }) => void = () => undefined;
    const turn = vi.fn(
      () =>
        new Promise<{ ok: false; kind: string }>((r) => {
          resolve = r;
        }),
    );
    view({ actions: fakeDeviceActions({ turnOn: turn }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(turnOn()?.getAttribute("aria-busy")).toBe("true"));
    resolve({ ok: false, kind: "busy" });
    await waitFor(() => expect(turnOn()?.getAttribute("aria-busy") ?? null).toBe(null));
    expect(status()).toBe("");
  });

  const offKinds: [string, string][] = [
    ["destination_changed", "That device was just replaced. The list below is current."],
    ["delete_failed", `Couldn't turn off this device. ${failureText("unavailable")}`],
    ["busy", ""],
    ["something_new", `Couldn't turn off this device. ${failureText("generic")}`],
  ];
  it.each(offKinds)("Turn off result %s shows its sentence", async (kind, text) => {
    const off = vi.fn(() => Promise.resolve({ ok: false as const, kind }));
    view({ state: ON, rows: [webpushDest()], actions: fakeDeviceActions({ turnOff: off }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    await waitFor(() => expect(off.mock.calls.length).toBe(1));
    await waitFor(() =>
      expect(document.querySelector('[data-trigger="webpush-turn-off"]')?.getAttribute("aria-busy") ?? null).toBe(null),
    );
    await waitFor(() => expect(status()).toBe(text));
  });

  it("a rejected action shows the generic sentence and frees the control", async () => {
    const turn = vi.fn(() => Promise.reject(new Error("boom")));
    view({ actions: fakeDeviceActions({ turnOn: turn }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(failureText("generic")));
    expect(turnOn()?.getAttribute("aria-busy") ?? null).toBe(null);
  });

  it("session_ended goes to onSessionEnded with no sentence, for every operation", async () => {
    const ended = vi.fn(() => Promise.resolve({ ok: false as const, kind: "session_ended" }));
    const onSessionEnded = vi.fn();
    const actions = fakeDeviceActions({ turnOn: ended, turnOff: ended, retryUnsubscribe: ended });
    const v = view({ actions, onSessionEnded });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(onSessionEnded.mock.calls.length).toBe(1));
    v.rerender({ state: ON, rows: [webpushDest()] });
    fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    await waitFor(() => expect(onSessionEnded.mock.calls.length).toBe(2));
    expect(status()).toBe("");
  });

  it("Turn off success and failure sentences", async () => {
    const off = vi.fn().mockResolvedValueOnce({ ok: false, kind: "unavailable" }).mockResolvedValueOnce({ ok: true });
    view({ state: ON, rows: [webpushDest()], actions: fakeDeviceActions({ turnOff: off }) });
    const click = () => fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    click();
    await waitFor(() => expect(status()).toBe(`Couldn't turn off this device. ${failureText("unavailable")}`));
    click();
    await waitFor(() => expect(status()).toBe(WP_TURNED_OFF));
  });

  it("a failed browser unsubscribe on an on row shows the sentence and no retry until the row is gone", async () => {
    const off = vi.fn(() => Promise.resolve({ ok: false as const, kind: "unsubscribe_failed" }));
    view({ state: ON, rows: [webpushDest()], actions: fakeDeviceActions({ turnOff: off }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    await waitFor(() => expect(status()).toBe(WP_UNSUBSCRIBE_FAILED));
    expect(has(FINISH)).toBe(false);
  });

  it("offers the unsubscribe retry after the failure, which finishes the turn off", async () => {
    const off = vi.fn(() => Promise.resolve({ ok: false as const, kind: "unsubscribe_failed" }));
    const retry = vi.fn(() => Promise.resolve({ ok: true as const }));
    const v = view({
      state: ON,
      rows: [webpushDest()],
      actions: fakeDeviceActions({ turnOff: off, retryUnsubscribe: retry }),
    });
    fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    await waitFor(() => expect(status()).toBe(WP_UNSUBSCRIBE_FAILED));
    v.rerender({ state: NONE, rows: [] });
    fireEvent.click(screen.getByRole("button", { name: FINISH }));
    expect(retry.mock.calls.length).toBe(1);
    await waitFor(() => expect(status()).toBe(WP_TURNED_OFF));
    expect(has(FINISH)).toBe(false);
    expect(turnOn() !== null).toBe(true);
  });

  it("Turn on, Turn off and the unsubscribe retry stay disabled and busy while the post-op marker is set", async () => {
    const off = vi.fn(() => Promise.resolve({ ok: false as const, kind: "unsubscribe_failed" }));
    const a = view({ state: ON, rows: [webpushDest()], actions: fakeDeviceActions({ turnOff: off }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    await waitFor(() => expect(status()).toBe(WP_UNSUBSCRIBE_FAILED));
    a.rerender({ state: NONE, rows: [], postOpPending: true });
    const retry = document.querySelector('[data-trigger="webpush-unsubscribe-retry"]');
    expect(retry?.getAttribute("aria-disabled")).toBe("true");
    expect(retry?.getAttribute("aria-busy")).toBe("true");
    expect(document.querySelector('[data-trigger="webpush-turn-on"]') === null).toBe(true);
    a.rerender({ state: ON, rows: [webpushDest()], postOpPending: true });
    const offBtn = document.querySelector('[data-trigger="webpush-turn-off"]');
    expect(offBtn?.getAttribute("aria-disabled")).toBe("true");
    expect(offBtn?.getAttribute("aria-busy")).toBe("true");
  });

  it("Turn on stays disabled and busy while the post-op marker is set", () => {
    view({ postOpPending: true });
    const el = document.querySelector('[data-trigger="webpush-turn-on"]');
    expect(el?.getAttribute("aria-disabled")).toBe("true");
    expect(el?.getAttribute("aria-busy")).toBe("true");
    expect(el?.getAttribute("disabled") ?? null).toBe(null);
  });

  it("controls are inert while a confirm is open", () => {
    const a = view({ confirmOpen: true });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    expect((a.actions.turnOn as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect(turnOn()?.getAttribute("aria-disabled")).toBe("true");
  });
});

describe("ThisDevice locked", () => {
  it("ignores Turn off, Send test and the relay retry while locked", () => {
    const on = view({ state: ON, rows: [webpushDest()], locked: true });
    fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    fireEvent.click(screen.getByRole("button", { name: "Send test to this device" }));
    expect((on.actions.turnOff as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect((on.actions.sendTest as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    on.unmount();
    const down = view({ relay: "unavailable", locked: true });
    fireEvent.click(screen.getByRole("button", { name: RETRY_RELAY }));
    expect((down.webPush.prepare as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  it("ignores Turn off while a confirm is open", () => {
    const a = view({ state: ON, rows: [webpushDest()], confirmOpen: true });
    fireEvent.click(screen.getByRole("button", { name: TURN_OFF }));
    expect((a.actions.turnOff as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });
});

describe("ThisDevice blocked permission", () => {
  const denied = () => vi.fn(() => Promise.resolve({ ok: false as const, kind: "denied" }));

  it("shows no blocked message on first load, only after a denied tap", async () => {
    view({ actions: fakeDeviceActions({ turnOn: denied() }) });
    expect(status()).toBe("");
    expect(turnOn()?.getAttribute("aria-disabled") ?? null).toBe(null);
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    const btn = turnOn();
    expect(btn?.getAttribute("aria-disabled")).toBe("true");
    expect(btn?.getAttribute("aria-describedby")).toBe(screen.getByRole("status").id);
  });

  it("a denied retry calls turnOn synchronously and a still-denied result keeps the message", async () => {
    const turn = denied();
    const webPush = fakeWebPush();
    view({ webPush, actions: fakeDeviceActions({ turnOn: turn }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    expect(turn.mock.calls.length).toBe(2);
    expect((webPush.reconcile as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    await waitFor(() => expect(status()).toBe(WP_DENIED));
  });

  it("re-announces a second denied result by clearing then setting the message", async () => {
    const events: string[] = [];
    view({ actions: fakeDeviceActions({ turnOn: denied() }) });
    const live = screen.getByRole("status");
    // Each record names the text nodes that left and arrived, so a clear and a set in one tick are both seen.
    const watcher = new MutationObserver((records) => {
      for (const rec of records) {
        rec.removedNodes.forEach((n) => events.push(`-${n.textContent ?? ""}`));
        rec.addedNodes.forEach((n) => events.push(`+${n.textContent ?? ""}`));
      }
    });
    watcher.observe(live, { childList: true });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(events.filter((e) => e === `+${WP_DENIED}`).length).toBe(2));
    expect(events.includes(`-${WP_DENIED}`)).toBe(true);
    watcher.disconnect();
  });

  it("a later non-denied result clears the blocked message", async () => {
    const turn = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, kind: "denied" })
      .mockResolvedValueOnce({ ok: false, kind: "dismissed" });
    view({ actions: fakeDeviceActions({ turnOn: turn }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(WP_DISMISSED));
    expect(turnOn()?.getAttribute("aria-disabled") ?? null).toBe(null);
  });

  it.each<[string, DeviceState]>([
    ["on", ON],
    ["needs_attention", attention("subscription_gone")],
    ["expired", EXPIRED],
  ])("returning to none after %s shows no blocked message", async (_n, mid) => {
    const v = view({ actions: fakeDeviceActions({ turnOn: denied() }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    v.rerender({ state: mid, rows: [webpushDest()] });
    v.rerender({ state: NONE, rows: [] });
    expect(status()).toBe("");
    expect(turnOn()?.getAttribute("aria-disabled") ?? null).toBe(null);
  });

  it("a remount shows no blocked message", async () => {
    const a = view({ actions: fakeDeviceActions({ turnOn: denied() }) });
    fireEvent.click(screen.getByRole("button", { name: TURN_ON }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    a.unmount();
    view();
    expect(status()).toBe("");
  });
});

describe("ThisDevice relay retry", () => {
  it("retries prepare once per click, never automatically, and leaves the unavailable view on success", async () => {
    const prepare = vi.fn<() => Promise<PrepareResult>>(() => Promise.resolve({ ok: true }));
    view({ webPush: fakeWebPush({ prepare }), relay: "unavailable" });
    expect(prepare.mock.calls.length).toBe(0);
    expect(status()).toBe(WP_RETRY);
    expect(turnOn() === null).toBe(true);
    const retry = screen.getByRole("button", { name: RETRY_RELAY });
    expect(retry.getAttribute("data-trigger")).toBe("webpush-retry");
    fireEvent.click(retry);
    expect(prepare.mock.calls.length).toBe(1);
    await waitFor(() => expect(turnOn() !== null).toBe(true));
    expect(has(RETRY_RELAY)).toBe(false);
    expect(status()).toBe("");
    expect(prepare.mock.calls.length).toBe(1);
  });

  it("stays unavailable when sw_unavailable comes back, and retries again on the next click", async () => {
    const prepare = vi.fn<() => Promise<PrepareResult>>(() => Promise.resolve({ ok: false, kind: "sw_unavailable" }));
    view({ webPush: fakeWebPush({ prepare }), relay: "unavailable" });
    fireEvent.click(screen.getByRole("button", { name: RETRY_RELAY }));
    await waitFor(() => expect(prepare.mock.calls.length).toBe(1));
    await waitFor(() => expect(status()).toBe(WP_RETRY));
    fireEvent.click(screen.getByRole("button", { name: RETRY_RELAY }));
    expect(prepare.mock.calls.length).toBe(2);
  });

  it("a newer relay prop wins over the retry result", async () => {
    const v = view({ relay: "unavailable" });
    fireEvent.click(screen.getByRole("button", { name: RETRY_RELAY }));
    await waitFor(() => expect(turnOn() !== null).toBe(true));
    v.rerender({ relay: "disabled", rows: [webpushDest({ id: 9 })] });
    expect(screen.getAllByText(WP_RELAY_DISABLED).length).toBe(1);
  });

  it("reports the new relay value through onRelay, and not for busy or session_ended", async () => {
    const onRelay = vi.fn();
    const onSessionEnded = vi.fn();
    const prepare = vi
      .fn<() => Promise<PrepareResult>>()
      .mockResolvedValueOnce({ ok: false, kind: "busy" })
      .mockResolvedValueOnce({ ok: false, kind: "session_ended" })
      .mockResolvedValueOnce({ ok: true });
    view({ webPush: fakeWebPush({ prepare }), relay: "unavailable", onRelay, onSessionEnded });
    const click = () => fireEvent.click(screen.getByRole("button", { name: RETRY_RELAY }));
    const idle = () => screen.getByRole("button", { name: RETRY_RELAY }).getAttribute("aria-busy") ?? null;
    click();
    await waitFor(() => expect(prepare.mock.calls.length).toBe(1));
    await waitFor(() => expect(idle()).toBe(null));
    click();
    await waitFor(() => expect(onSessionEnded.mock.calls.length).toBe(1));
    await waitFor(() => expect(idle()).toBe(null));
    expect(onRelay.mock.calls.length).toBe(0);
    click();
    await waitFor(() => expect(onRelay.mock.calls.length).toBe(1));
    expect(onRelay.mock.calls[0][0]).toBe("enabled");
  });

  it("an old retry result does not come back when the relay prop returns to its old value", async () => {
    const v = view({ relay: "unavailable" });
    fireEvent.click(screen.getByRole("button", { name: RETRY_RELAY }));
    await waitFor(() => expect(turnOn() !== null).toBe(true));
    v.rerender({ relay: "pending" });
    v.rerender({ relay: "unavailable" });
    expect(turnOn() === null).toBe(true);
    expect(has(RETRY_RELAY)).toBe(true);
  });

  it("an unavailable retry message is cleared when a later retry finds the service disabled", async () => {
    const prepare = vi
      .fn<() => Promise<PrepareResult>>()
      .mockResolvedValueOnce({ ok: false, kind: "sw_unavailable" })
      .mockResolvedValueOnce({ ok: false, kind: "webpush_disabled" });
    view({ webPush: fakeWebPush({ prepare }), relay: "unavailable", rows: [webpushDest({ id: 9 })] });
    fireEvent.click(screen.getByRole("button", { name: RETRY_RELAY }));
    await waitFor(() => expect(prepare.mock.calls.length).toBe(1));
    await waitFor(() => expect(status()).toBe(WP_RETRY));
    fireEvent.click(screen.getByRole("button", { name: RETRY_RELAY }));
    await waitFor(() => expect(status()).toBe(""));
  });

  it("a retry that finds the service disabled shows the disabled view", async () => {
    const prepare = vi.fn<() => Promise<PrepareResult>>(() => Promise.resolve({ ok: false, kind: "webpush_disabled" }));
    view({ webPush: fakeWebPush({ prepare }), relay: "unavailable", rows: [webpushDest({ id: 9 })] });
    fireEvent.click(screen.getByRole("button", { name: RETRY_RELAY }));
    await waitFor(() => expect(screen.getAllByText(WP_RELAY_DISABLED).length).toBe(1));
  });
});

describe("webpushCopy has no Dates or reminder wording", () => {
  const strip = (s: string) => s.split(APP_NAME).join("");
  const leaks = (s: string) => /Dates|reminder/i.test(strip(s));

  it("every exported string, with the app name removed, is free of both words", () => {
    const strings = Object.entries(copy).flatMap(([k, v]): [string, string][] => (typeof v === "string" ? [[k, v]] : []));
    expect(strings.length > 20).toBe(true);
    const bad = strings.filter(([, v]) => leaks(v)).map(([k]) => k);
    expect(bad.join(",")).toBe("");
  });

  it("every needsAttentionText, turnOnFailText and turnOffFailText branch is free of both words", () => {
    const reasons: NeedsAttentionReason[] = ["denied", "subscription_gone", "turn_off_failed", "reconnect_failed"];
    const kinds = [
      "busy",
      "dismissed",
      "denied",
      "needs_tap",
      "subscribe_failed",
      "not_found",
      "invalid_endpoint",
      "webpush_disabled",
      "webpush_unavailable",
      "sw_unavailable",
      "unavailable",
      "destination_changed",
      "webpush_limit",
      "too_many_destinations",
      "invalid_subscription",
      "not_webpush",
      "rate_limited",
      "session_expired",
      "unsubscribe_failed",
      "delete_failed",
      "something_new",
    ];
    const all = [
      ...reasons.map((r) => needsAttentionText(r)),
      ...kinds.map((k) => turnOnFailText(k)),
      ...kinds.map((k) => turnOffFailText(k)),
    ];
    expect(all.filter((s) => leaks(s)).length).toBe(0);
    expect(turnOnFailText("busy")).toBe("");
    expect(turnOffFailText("busy")).toBe("");
    expect(needsAttentionText("something_else" as NeedsAttentionReason)).toBe(failureText("generic"));
  });

  it("the rendered rows are free of both words too", () => {
    const states: [DeviceState, Relay][] = [
      [ON, "enabled"],
      [EXPIRED, "enabled"],
      [EXPIRED, "disabled"],
      [EXPIRED, "unavailable"],
      [attention("subscription_gone"), "enabled"],
      [attention("reconnect_failed"), "enabled"],
      [{ s: "ios_tab" }, "n/a"],
      [NONE, "enabled"],
    ];
    for (const [state, relay] of states) {
      const v = view({ state, relay, rows: [webpushDest({ expired: state.s === "expired" })] });
      const text = screen.getByTestId("this-device").textContent ?? "";
      expect(leaks(text.split("Chrome on Android").join(""))).toBe(false);
      v.unmount();
    }
  });
});
