import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Destination } from "./api";
import { fakeWebPush, webpushDest } from "./test-helpers";
import { useThisDevice } from "./useThisDevice";
import type { RoutingInfo } from "./useRouting";
import type { DeviceRecord, SubscriptionSnapshot, WebPush } from "./webpush";
import type { DeviceReader, SubscriptionReader } from "./webpush-dates";

const FP = "9a1c4e7f0b2d3a5c6e8f1a2b3c4d5e6f";
const OTHER_FP = "ffffffffffffffffffffffffffffffff";
const RECORD: DeviceRecord = { user: "u", rowId: 101, fingerprint: FP };
const SUBSCRIBED: SubscriptionSnapshot = { s: "subscribed", endpoint: "https://push.example/x", fingerprint: FP };

type Perm = "default" | "granted" | "denied";

function readers(record: DeviceRecord | null, sub: SubscriptionSnapshot, permission: Perm = "granted") {
  const device: DeviceReader = { read: () => record };
  const subscription: SubscriptionReader = { read: vi.fn(() => Promise.resolve(sub)), permission: () => permission };
  return { device, subscription };
}

type Props = {
  webPush: WebPush | null;
  device: DeviceReader | null;
  subscription: SubscriptionReader | null;
  routing: Pick<RoutingInfo, "dests" | "destsStatus">;
};

function setup(over: Partial<Props> & { record?: DeviceRecord | null; sub?: SubscriptionSnapshot; perm?: Perm } = {}) {
  const r = readers(over.record === undefined ? RECORD : over.record, over.sub ?? SUBSCRIBED, over.perm);
  const props: Props = {
    webPush: fakeWebPush(),
    device: r.device,
    subscription: r.subscription,
    routing: { dests: [webpushDest()], destsStatus: "ok" },
    ...over,
  };
  const hook = renderHook((p: Props) => useThisDevice(p.webPush, p.device, p.subscription, p.routing), { initialProps: props });
  return { hook, props };
}

describe("useThisDevice", () => {
  it("is checking, then on for a registered, current device (first screen: snapshot stays unknown)", async () => {
    const wp = fakeWebPush();
    const { hook } = setup({ webPush: wp });
    expect(hook.result.current.state.s).toBe("checking");
    await waitFor(() => expect(hook.result.current.state.s).toBe("on"));
    const st = hook.result.current.state;
    expect(st.s === "on" ? st.rowId : -1).toBe(101);
    expect(wp.snapshot()).toEqual({ s: "unknown" });
  });

  it("never mutates: no reconcile, turnOn, turnOff, forgetRow", async () => {
    const wp = fakeWebPush();
    const { hook } = setup({ webPush: wp });
    await waitFor(() => expect(hook.result.current.state.s).toBe("on"));
    expect(vi.mocked(wp.reconcile).mock.calls.length).toBe(0);
    expect(vi.mocked(wp.turnOn).mock.calls.length).toBe(0);
    expect(vi.mocked(wp.turnOff).mock.calls.length).toBe(0);
    expect(vi.mocked(wp.forgetRow).mock.calls.length).toBe(0);
  });

  it("is checking while dests are loading and check_failed when they failed", () => {
    const loading = setup({ routing: { dests: null, destsStatus: "loading" } });
    expect(loading.hook.result.current.state.s).toBe("checking");
    const failed = setup({ routing: { dests: null, destsStatus: "failed" } });
    expect(failed.hook.result.current.state.s).toBe("check_failed");
  });

  it("maps support ios_tab and unsupported", () => {
    const ios = setup({ webPush: fakeWebPush({ support: () => "ios_tab" }) });
    expect(ios.hook.result.current.state.s).toBe("ios_tab");
    const un = setup({ webPush: fakeWebPush({ support: () => "unsupported" }) });
    expect(un.hook.result.current.state.s).toBe("unsupported");
  });

  it("maps null webPush to off", () => {
    const { hook } = setup({ webPush: null });
    expect(hook.result.current.state.s).toBe("off");
  });

  it("is off with no record and no subscription", async () => {
    const { hook } = setup({ record: null, sub: { s: "none" } });
    await waitFor(() => expect(hook.result.current.state.s).toBe("off"));
  });

  it("is off for a rotated subscription fingerprint", async () => {
    const { hook } = setup({ sub: { ...SUBSCRIBED, fingerprint: OTHER_FP } });
    await waitFor(() => expect(hook.result.current.state.s).toBe("off"));
  });

  it("is off for a pending turn-off, a stale row and a missing row", async () => {
    const pending = setup({ record: { ...RECORD, turnOffPending: true } });
    await waitFor(() => expect(pending.hook.result.current.state.s).toBe("off"));
    const stale = setup({ routing: { dests: [webpushDest({ stale: true })], destsStatus: "ok" } });
    await waitFor(() => expect(stale.hook.result.current.state.s).toBe("off"));
    const missing = setup({ routing: { dests: [webpushDest({ id: 5 })], destsStatus: "ok" } });
    await waitFor(() => expect(missing.hook.result.current.state.s).toBe("off"));
  });

  it("is blocked when permission is denied, with and without a record, never for granted or default", async () => {
    const withRec = setup({ perm: "denied", sub: { s: "none" } });
    await waitFor(() => expect(withRec.hook.result.current.state.s).toBe("blocked"));
    const noRec = setup({ perm: "denied", record: null, sub: { s: "none" } });
    await waitFor(() => expect(noRec.hook.result.current.state.s).toBe("blocked"));
    for (const perm of ["granted", "default"] as const) {
      const h = setup({ perm, record: null, sub: { s: "none" } });
      await waitFor(() => expect(h.hook.result.current.state.s).toBe("off"));
    }
  });

  it("ignores a late read after unmount", async () => {
    let resolve: (s: SubscriptionSnapshot) => void = () => undefined;
    const permission = vi.fn((): Perm => "granted");
    const subscription: SubscriptionReader = {
      read: () => new Promise<SubscriptionSnapshot>((r) => (resolve = r)),
      permission,
    };
    const { hook } = setup({ subscription });
    hook.unmount();
    resolve(SUBSCRIBED);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // The late result is dropped without error and the last rendered state is untouched. (React 18 gives no
    // warning to observe, so the `alive` guard itself is only checked by review.)
    expect(permission.mock.calls.length).toBe(1);
    expect(hook.result.current.state.s).toBe("checking");
  });

  it("fails closed to off when a reader throws", async () => {
    const subscription: SubscriptionReader = {
      read: () => Promise.reject(new Error("boom")),
      permission: () => "granted",
    };
    const { hook } = setup({ subscription });
    await waitFor(() => expect(hook.result.current.state.s).toBe("off"));
  });

  it("is off for a row with another fingerprint or a non-webpush row with the same id", async () => {
    const fp = setup({ routing: { dests: [webpushDest({ fingerprint: OTHER_FP })], destsStatus: "ok" } });
    await waitFor(() => expect(fp.hook.result.current.state.s).toBe("off"));
    const kind = setup({ routing: { dests: [webpushDest({ kind: "discord" })], destsStatus: "ok" } });
    await waitFor(() => expect(kind.hook.result.current.state.s).toBe("off"));
  });

  it("reports checking with the old forDests until the re-read finishes, then forDests equals dests", async () => {
    const first: Destination[] = [webpushDest()];
    const { hook, props } = setup({ routing: { dests: first, destsStatus: "ok" } });
    await waitFor(() => expect(hook.result.current.state.s).toBe("on"));
    expect(hook.result.current.forDests === first).toBe(true);
    let resolve: (s: SubscriptionSnapshot) => void = () => undefined;
    const slow: SubscriptionReader = {
      read: () => new Promise<SubscriptionSnapshot>((r) => (resolve = r)),
      permission: () => "granted",
    };
    const next: Destination[] = [webpushDest()];
    hook.rerender({ ...props, subscription: slow, routing: { dests: next, destsStatus: "ok" } });
    expect(hook.result.current.state.s).toBe("checking");
    expect(hook.result.current.forDests === first).toBe(true);
    resolve(SUBSCRIBED);
    await waitFor(() => expect(hook.result.current.forDests === next).toBe(true));
    expect(hook.result.current.state.s).toBe("on");
  });

  it("goes on, then off when the row turns stale or is removed; a same-content new array stays on", async () => {
    const { hook, props } = setup();
    await waitFor(() => expect(hook.result.current.state.s).toBe("on"));
    hook.rerender({ ...props, routing: { dests: [webpushDest()], destsStatus: "ok" } });
    await waitFor(() => expect(hook.result.current.state.s).toBe("on"));
    hook.rerender({ ...props, routing: { dests: [webpushDest({ stale: true })], destsStatus: "ok" } });
    await waitFor(() => expect(hook.result.current.state.s).toBe("off"));
    hook.rerender({ ...props, routing: { dests: [webpushDest()], destsStatus: "ok" } });
    await waitFor(() => expect(hook.result.current.state.s).toBe("on"));
    hook.rerender({ ...props, routing: { dests: [], destsStatus: "ok" } });
    await waitFor(() => expect(hook.result.current.state.s).toBe("off"));
  });

  it("check_failed followed by a successful reload reaches on", async () => {
    const { hook, props } = setup({ routing: { dests: null, destsStatus: "failed" } });
    expect(hook.result.current.state.s).toBe("check_failed");
    hook.rerender({ ...props, routing: { dests: [webpushDest()], destsStatus: "ok" } });
    await waitFor(() => expect(hook.result.current.state.s).toBe("on"));
  });
});
