import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { deviceView, ThisDevice } from "./ThisDevice";
import type { DeviceRowActions, Relay } from "./ThisDevice";
import { fakeDeviceActions, fakeWebPush, webpushDest } from "./test-helpers";
import type { DeviceState, NeedsAttentionReason, PrepareResult, WebPush } from "./webpush";
import {
  WP_CHECKING,
  WP_DENIED,
  WP_DISMISSED,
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
} from "./webpushCopy";
import { failureText } from "./messages";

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
  rows?: ReturnType<typeof webpushDest>[];
  relay?: Relay;
  state?: DeviceState | null;
  loadFailed?: boolean;
  postOpPending?: boolean;
  locked?: boolean;
  confirmOpen?: boolean;
  onRelay?: (relay: Relay) => void;
  onSessionEnded?: () => void;
  system?: string;
};

function view(over: Over = {}) {
  const webPush = over.webPush ?? fakeWebPush();
  const actions = over.actions ?? fakeDeviceActions();
  const element = (o: Over) => (
    <ul>
      <ThisDevice
        webPush={webPush}
        actions={actions}
        rows={o.rows ?? []}
        relay={o.relay ?? "enabled"}
        state={o.state === undefined ? NONE : o.state}
        loadFailed={o.loadFailed ?? false}
        postOpPending={o.postOpPending ?? false}
        locked={o.locked ?? false}
        confirmOpen={o.confirmOpen ?? false}
        onRelay={o.onRelay}
        onSessionEnded={o.onSessionEnded}
        system={o.system}
      />
    </ul>
  );
  const r = render(element(over));
  return { webPush, actions, rerender: (o: Over) => r.rerender(element({ ...over, ...o })), unmount: r.unmount };
}

const turnOn = () => screen.queryByRole("button", { name: /^Turn on notifications|^Turning on/ });
const status = () => screen.getByRole("status").textContent;
const has = (name: string | RegExp) => screen.queryByRole("button", { name }) !== null;

describe("ThisDevice views", () => {
  it("shows Turn on with no error when permission is default", () => {
    view();
    expect(turnOn() !== null).toBe(true);
    expect(status()).toBe("");
    expect(screen.getByTestId("this-device").className).toBe("");
  });

  it("shows the placeholder before the first result, with no controls and no live region", () => {
    view({ state: null });
    expect(screen.getByText(WP_CHECKING).textContent).toBe(WP_CHECKING);
    expect(screen.queryAllByRole("button").length).toBe(0);
    expect(screen.queryAllByRole("status").length).toBe(0);
  });

  it("shows the could-not-be-checked line after a failed load", () => {
    view({ state: null, loadFailed: true });
    expect(screen.getByText(WP_NOT_CHECKED).textContent).toBe(WP_NOT_CHECKED);
    expect(screen.queryAllByRole("button").length).toBe(0);
  });

  it("shows the placeholder for a pending relay", () => {
    view({ relay: "pending", state: ON, rows: [webpushDest()] });
    expect(screen.getByText(WP_CHECKING).textContent).toBe(WP_CHECKING);
    expect(screen.queryAllByRole("button").length).toBe(0);
  });

  it("explains the Home Screen on an iOS tab", () => {
    view({ state: { s: "ios_tab" } });
    expect(screen.getByRole("group").textContent?.includes("Add Dates to your Home Screen first")).toBe(true);
    expect(screen.queryAllByRole("button").length).toBe(0);
  });

  describe("Safari tab note", () => {
    const phone = (over: Parameters<typeof webpushDest>[0] = {}) =>
      webpushDest({ id: 7, label: "iPhone", device_type: "Safari on iPhone", ...over });
    const note = () => screen.queryByTestId("ios-tab-note")?.textContent ?? null;
    const heading = () => screen.getByRole("group").textContent ?? "";

    it("is absent with no iPhone row, with only an expired row, and for an iPad when only an iPhone exists", () => {
      view({ state: { s: "ios_tab" }, system: "iPhone", rows: [webpushDest()] });
      expect(note()).toBeNull();
      expect(heading().includes("Add Dates to your Home Screen first")).toBe(true);
      cleanup();
      view({ state: { s: "ios_tab" }, system: "iPhone", rows: [phone({ expired: true })] });
      expect(screen.queryAllByTestId("ios-tab-note").length).toBe(0);
      cleanup();
      view({ state: { s: "ios_tab" }, system: "iPad", rows: [phone()] });
      expect(screen.queryAllByTestId("ios-tab-note").length).toBe(0);
    });

    it("names the phone only when its name differs from the default", () => {
      view({ state: { s: "ios_tab" }, system: "iPhone", rows: [phone()] });
      expect(note()).toBe(
        "Dates is already on an iPhone’s Home Screen. Reminders go to that iPhone. If it is this one, you are all set: open Dates from the Home Screen to manage it.",
      );
      expect(heading().includes("On a different iPhone? Add Dates to its Home Screen")).toBe(true);
      expect(heading().includes("Add Dates to your Home Screen first")).toBe(false);
    });

    it("includes the custom name", () => {
      view({ state: { s: "ios_tab" }, system: "iPhone", rows: [phone({ label: "Mum’s phone" })] });
      expect(note()?.includes("Reminders go to that iPhone, which you called “Mum’s phone”.")).toBe(true);
    });

    it("uses iPad wording throughout", () => {
      view({
        state: { s: "ios_tab" },
        system: "iPad",
        rows: [phone({ label: "Den iPad", device_type: "Safari on iPad" })],
      });
      expect(note()?.startsWith("Dates is already on an iPad’s Home Screen. Reminders go to that iPad, which you called “Den iPad”.")).toBe(true);
      expect(note()?.includes("iPhone")).toBe(false);
      expect(heading().includes("On a different iPad? Add Dates to its Home Screen")).toBe(true);
      expect(heading().includes("iPhone")).toBe(false);
    });

    it("uses the plural wording for several matches", () => {
      view({
        state: { s: "ios_tab" },
        system: "iPhone",
        rows: [phone(), phone({ id: 8, label: "Work" })],
      });
      expect(note()).toBe(
        "Dates is already on the Home Screen of 2 iPhones. Reminders go to them. If one is this iPhone, you are all set: open Dates from the Home Screen to manage it.",
      );
    });

    it("is absent outside the Safari tab view", () => {
      view({ state: ON, system: "iPhone", rows: [phone({ id: 101 })] });
      expect(screen.queryAllByTestId("ios-tab-note").length).toBe(0);
    });
  });

  it("says unsupported with no button", () => {
    view({ state: { s: "unsupported" }, relay: "n/a" });
    expect(screen.getByText(WP_NOT_AVAILABLE).textContent).toBe(WP_NOT_AVAILABLE);
    expect(screen.queryAllByRole("button").length).toBe(0);
  });

  it("renders no row for a disabled relay with no webpush rows", () => {
    view({ relay: "disabled" });
    expect(screen.queryAllByTestId("this-device").length).toBe(0);
  });

  it("replaces Turn on with the disabled text and keeps Turn off on an on row", () => {
    view({ relay: "disabled", state: ON, rows: [webpushDest()] });
    expect(turnOn() === null).toBe(true);
    expect(has("Turn off notifications for this device")).toBe(true);
    const idle = view({ relay: "disabled", state: NONE, rows: [webpushDest({ id: 5 })] });
    expect(screen.getAllByText(WP_RELAY_DISABLED).length).toBe(1);
    idle.unmount();
  });

  it("shows the own-row meta for on and expired", () => {
    const a = view({ state: ON, rows: [webpushDest()] });
    expect(screen.getByText("This device · on").textContent).toBe("This device · on");
    a.unmount();
    view({ state: EXPIRED, rows: [webpushDest({ expired: true })] });
    expect(screen.getByText("This device · expired, not used for reminders").textContent).toBe(
      "This device · expired, not used for reminders",
    );
    expect(has("Check again: Chrome on Android")).toBe(true);
    expect(has("Remove destination Chrome on Android")).toBe(true);
    expect(turnOn() !== null).toBe(true);
  });

  it.each<[NeedsAttentionReason, string, boolean]>([
    ["denied", WP_DENIED, false],
    ["subscription_gone", WP_SUBSCRIPTION_GONE, false],
    ["turn_off_failed", WP_TURN_OFF_FAILED, true],
    ["reconnect_failed", WP_RECONNECT_FAILED, false],
  ])("needs attention (%s): line, no Send test, Remove kept", (reason, line, keepsTurnOff) => {
    view({ state: attention(reason), rows: [webpushDest()] });
    expect(screen.getByText(line).textContent).toBe(line);
    expect(screen.getByText("This device · needs attention").textContent).toBe("This device · needs attention");
    expect(has(/^Send test/)).toBe(false);
    expect(has("Remove destination Chrome on Android")).toBe(true);
    expect(has("Turn off notifications for this device")).toBe(keepsTurnOff);
  });

  it("an on row offers Send test and Turn off through the actions", () => {
    const dest = webpushDest();
    const { actions } = view({ state: ON, rows: [dest] });
    fireEvent.click(screen.getByRole("button", { name: "Send test to this device" }));
    expect((actions.sendTest as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    expect((actions.sendTest as ReturnType<typeof vi.fn>).mock.calls[0][0] === dest).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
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
    const dest = webpushDest();
    const a = view({
      state: ON,
      rows: [dest],
      actions: fakeDeviceActions({ testing: "101", testResult: { id: 101, text: "Test sent.", err: false } }),
    });
    expect(has("Sending…: this device")).toBe(true);
    expect(status()).toBe("Test sent.");
    a.unmount();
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
    const button = screen.getByRole("button", { name: "Turn on notifications for this device" });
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
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    expect((actions.turnOn as ReturnType<typeof vi.fn>).mock.calls[0][0] === dests).toBe(true);
  });

  it("dismissed gives the neutral sentence, an enabled Turn on and no .err", async () => {
    view({ actions: fakeDeviceActions({ turnOn: vi.fn(() => Promise.resolve({ ok: false as const, kind: "dismissed" })) }) });
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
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
  ];
  it.each(failures)("Turn on result %s shows its sentence", async (kind, text) => {
    view({ actions: fakeDeviceActions({ turnOn: vi.fn(() => Promise.resolve({ ok: false as const, kind })) }) });
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(turnOn()?.getAttribute("aria-busy")).toBe("true"));
    resolve({ ok: false, kind: "busy" });
    await waitFor(() => expect(turnOn()?.getAttribute("aria-busy") ?? null).toBe(null));
    expect(status()).toBe("");
  });

  const moreOnKinds: [string, string][] = [
    ["webpush_disabled", WP_RELAY_DISABLED],
    ["webpush_unavailable", WP_RETRY],
    ["sw_unavailable", WP_RETRY],
    ["unavailable", WP_RETRY],
    ["rate_limited", failureText("rate_limited")],
    ["session_expired", failureText("session_expired")],
  ];
  it.each(moreOnKinds)("Turn on result %s shows its sentence", async (kind, text) => {
    view({ actions: fakeDeviceActions({ turnOn: vi.fn(() => Promise.resolve({ ok: false as const, kind })) }) });
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(status()).toBe(text));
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
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(off.mock.calls.length).toBe(1));
    await waitFor(() => expect(document.querySelector('[data-trigger="webpush-turn-off"]')?.getAttribute("aria-busy") ?? null).toBe(null));
    await waitFor(() => expect(status()).toBe(text));
  });

  it("a rejected action shows the generic sentence and frees the control", async () => {
    const turn = vi.fn(() => Promise.reject(new Error("boom")));
    view({ actions: fakeDeviceActions({ turnOn: turn }) });
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(status()).toBe(failureText("generic")));
    expect(turnOn()?.getAttribute("aria-busy") ?? null).toBe(null);
  });

  it("session_ended goes to onSessionEnded with no sentence, for every operation", async () => {
    const ended = vi.fn(() => Promise.resolve({ ok: false as const, kind: "session_ended" }));
    const onSessionEnded = vi.fn();
    const actions = fakeDeviceActions({ turnOn: ended, turnOff: ended, retryUnsubscribe: ended });
    const v = view({ actions, onSessionEnded });
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(onSessionEnded.mock.calls.length).toBe(1));
    v.rerender({ state: ON, rows: [webpushDest()] });
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(onSessionEnded.mock.calls.length).toBe(2));
    expect(status()).toBe("");
  });

  it("Turn off success and failure sentences", async () => {
    const off = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, kind: "unavailable" })
      .mockResolvedValueOnce({ ok: true });
    view({ state: ON, rows: [webpushDest()], actions: fakeDeviceActions({ turnOff: off }) });
    const click = () => fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    click();
    await waitFor(() => expect(status()).toBe(`Couldn't turn off this device. ${failureText("unavailable")}`));
    click();
    await waitFor(() => expect(status()).toBe(WP_TURNED_OFF));
  });

  it("a failed browser unsubscribe offers the retry, which finishes the turn off", async () => {
    const off = vi.fn(() => Promise.resolve({ ok: false as const, kind: "unsubscribe_failed" }));
    const retry = vi.fn(() => Promise.resolve({ ok: true as const }));
    view({
      state: ON,
      rows: [webpushDest()],
      actions: fakeDeviceActions({ turnOff: off, retryUnsubscribe: retry }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(status()).toBe(WP_UNSUBSCRIBE_FAILED));
    expect(has("Finish turning off this browser")).toBe(false); // state is still on: the retry shows once the row is gone
  });

  it("shows the unsubscribe retry on a none row after the failure", async () => {
    const off = vi.fn(() => Promise.resolve({ ok: false as const, kind: "unsubscribe_failed" }));
    const retry = vi.fn(() => Promise.resolve({ ok: true as const }));
    const v = view({
      state: ON,
      rows: [webpushDest()],
      actions: fakeDeviceActions({ turnOff: off, retryUnsubscribe: retry }),
    });
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(status()).toBe(WP_UNSUBSCRIBE_FAILED));
    v.rerender({ state: NONE, rows: [] });
    fireEvent.click(screen.getByRole("button", { name: "Finish turning off this browser" }));
    expect(retry.mock.calls.length).toBe(1);
    await waitFor(() => expect(status()).toBe(WP_TURNED_OFF));
    expect(has("Finish turning off this browser")).toBe(false);
  });

  it("Turn on, Turn off and the unsubscribe retry stay disabled and busy while the post-op marker is set", async () => {
    const off = vi.fn(() => Promise.resolve({ ok: false as const, kind: "unsubscribe_failed" }));
    const a = view({ state: ON, rows: [webpushDest()], actions: fakeDeviceActions({ turnOff: off }) });
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(status()).toBe(WP_UNSUBSCRIBE_FAILED));
    a.rerender({ state: NONE, rows: [], postOpPending: true });
    for (const t of ["webpush-turn-on", "webpush-unsubscribe-retry"]) {
      const el = document.querySelector(`[data-trigger="${t}"]`);
      expect(el?.getAttribute("aria-disabled")).toBe("true");
      expect(el?.getAttribute("aria-busy")).toBe("true");
    }
    a.rerender({ state: ON, rows: [webpushDest()], postOpPending: true });
    const offBtn = document.querySelector('[data-trigger="webpush-turn-off"]');
    expect(offBtn?.getAttribute("aria-disabled")).toBe("true");
    expect(offBtn?.getAttribute("aria-busy")).toBe("true");
  });

  it("controls are inert while locked or a confirm is open", () => {
    const a = view({ confirmOpen: true });
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    expect((a.actions.turnOn as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect(turnOn()?.getAttribute("aria-disabled")).toBe("true");
  });
});

describe("ThisDevice locked", () => {
  it("ignores Turn off, Send test and the relay retry while locked", () => {
    const on = view({ state: ON, rows: [webpushDest()], locked: true });
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    fireEvent.click(screen.getByRole("button", { name: "Send test to this device" }));
    expect((on.actions.turnOff as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    expect((on.actions.sendTest as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
    on.unmount();
    const down = view({ relay: "unavailable", locked: true });
    fireEvent.click(screen.getByRole("button", { name: "Retry reaching the notification service" }));
    expect((down.webPush.prepare as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });

  it("ignores Turn off while a confirm is open", () => {
    const a = view({ state: ON, rows: [webpushDest()], confirmOpen: true });
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    expect((a.actions.turnOff as ReturnType<typeof vi.fn>).mock.calls.length).toBe(0);
  });
});

describe("ThisDevice blocked permission", () => {
  const denied = () => vi.fn(() => Promise.resolve({ ok: false as const, kind: "denied" }));

  it("shows no blocked message on first load, only after a denied tap", async () => {
    const turn = denied();
    view({ actions: fakeDeviceActions({ turnOn: turn }) });
    expect(status()).toBe("");
    expect(turnOn()?.getAttribute("aria-disabled") ?? null).toBe(null);
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    const btn = turnOn();
    expect(btn?.getAttribute("aria-disabled")).toBe("true");
    const live = screen.getByRole("status");
    expect(btn?.getAttribute("aria-describedby")).toBe(live.id);
  });

  it("a denied retry calls turnOn synchronously and a still-denied result keeps the message", async () => {
    const turn = denied();
    const webPush = fakeWebPush();
    view({ webPush, actions: fakeDeviceActions({ turnOn: turn }) });
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(status()).toBe(WP_DISMISSED));
    expect(turnOn()?.getAttribute("aria-disabled") ?? null).toBe(null);
  });

  it.each<[string, DeviceState, Over]>([
    ["on", ON, { rows: [webpushDest()] }],
    ["needs_attention", attention("subscription_gone"), { rows: [webpushDest()] }],
  ])("returning to none after %s shows no blocked message", async (_n, mid, extra) => {
    const v = view({ actions: fakeDeviceActions({ turnOn: denied() }) });
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    v.rerender({ state: mid, ...extra });
    v.rerender({ state: NONE, rows: [] });
    expect(status()).toBe("");
    expect(turnOn()?.getAttribute("aria-disabled") ?? null).toBe(null);
  });

  it("a remount shows no blocked message", async () => {
    const a = view({ actions: fakeDeviceActions({ turnOn: denied() }) });
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(status()).toBe(WP_DENIED));
    a.unmount();
    view();
    expect(status()).toBe("");
  });
});

describe("ThisDevice relay retry", () => {
  it("retries prepare once per click, never automatically, and leaves the unavailable view on success", async () => {
    const prepare = vi.fn<() => Promise<PrepareResult>>(() => Promise.resolve({ ok: true }));
    const webPush = fakeWebPush({ prepare });
    view({ webPush, relay: "unavailable" });
    expect(prepare.mock.calls.length).toBe(0);
    expect(status()).toBe(WP_RETRY);
    expect(turnOn() === null).toBe(true);
    const retry = screen.getByRole("button", { name: "Retry reaching the notification service" });
    expect(retry.getAttribute("data-trigger")).toBe("webpush-retry");
    fireEvent.click(retry);
    expect(prepare.mock.calls.length).toBe(1);
    await waitFor(() => expect(turnOn() !== null).toBe(true));
    expect(has("Retry reaching the notification service")).toBe(false);
    expect(status()).toBe("");
    expect(prepare.mock.calls.length).toBe(1);
  });

  it("stays unavailable when sw_unavailable comes back, and retries again on the next click", async () => {
    const prepare = vi.fn<() => Promise<PrepareResult>>(() => Promise.resolve({ ok: false, kind: "sw_unavailable" }));
    view({ webPush: fakeWebPush({ prepare }), relay: "unavailable" });
    fireEvent.click(screen.getByRole("button", { name: "Retry reaching the notification service" }));
    await waitFor(() => expect(prepare.mock.calls.length).toBe(1));
    await waitFor(() => expect(status()).toBe(WP_RETRY));
    fireEvent.click(screen.getByRole("button", { name: "Retry reaching the notification service" }));
    expect(prepare.mock.calls.length).toBe(2);
  });

  it("a newer relay prop wins over the retry result", async () => {
    const v = view({ relay: "unavailable" });
    fireEvent.click(screen.getByRole("button", { name: "Retry reaching the notification service" }));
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
    const click = () => fireEvent.click(screen.getByRole("button", { name: "Retry reaching the notification service" }));
    click();
    await waitFor(() => expect(prepare.mock.calls.length).toBe(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry reaching the notification service" }).getAttribute("aria-busy") ?? null).toBe(null));
    click();
    await waitFor(() => expect(onSessionEnded.mock.calls.length).toBe(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry reaching the notification service" }).getAttribute("aria-busy") ?? null).toBe(null));
    expect(onRelay.mock.calls.length).toBe(0);
    click();
    await waitFor(() => expect(onRelay.mock.calls.length).toBe(1));
    expect(onRelay.mock.calls[0][0]).toBe("enabled");
  });

  it("an old retry result does not come back when the relay prop returns to its old value", async () => {
    const v = view({ relay: "unavailable" });
    fireEvent.click(screen.getByRole("button", { name: "Retry reaching the notification service" }));
    await waitFor(() => expect(turnOn() !== null).toBe(true));
    v.rerender({ relay: "pending" });
    v.rerender({ relay: "unavailable" });
    expect(turnOn() === null).toBe(true);
    expect(has("Retry reaching the notification service")).toBe(true);
  });

  it("an unavailable retry message is cleared when a later retry finds the service disabled", async () => {
    const prepare = vi
      .fn<() => Promise<PrepareResult>>()
      .mockResolvedValueOnce({ ok: false, kind: "sw_unavailable" })
      .mockResolvedValueOnce({ ok: false, kind: "webpush_disabled" });
    view({ webPush: fakeWebPush({ prepare }), relay: "unavailable", rows: [webpushDest({ id: 9 })] });
    fireEvent.click(screen.getByRole("button", { name: "Retry reaching the notification service" }));
    await waitFor(() => expect(prepare.mock.calls.length).toBe(1));
    await waitFor(() => expect(status()).toBe(WP_RETRY));
    fireEvent.click(screen.getByRole("button", { name: "Retry reaching the notification service" }));
    await waitFor(() => expect(status()).toBe(""));
  });

  it("a retry that finds the service disabled shows the disabled view", async () => {
    const prepare = vi.fn<() => Promise<PrepareResult>>(() => Promise.resolve({ ok: false, kind: "webpush_disabled" }));
    view({ webPush: fakeWebPush({ prepare }), relay: "unavailable", rows: [webpushDest({ id: 9 })] });
    fireEvent.click(screen.getByRole("button", { name: "Retry reaching the notification service" }));
    await waitFor(() => expect(screen.getAllByText(WP_RELAY_DISABLED).length).toBe(1));
  });
});
