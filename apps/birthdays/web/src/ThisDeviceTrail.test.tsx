import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ThisDevice } from "./ThisDevice";
import type { DeviceRowActions, Relay } from "./ThisDevice";
import { EMPTY_TRAIL } from "./taptrail";
import type { Trail, TrailAccess } from "./taptrail";
import { fakeDeviceActions, fakeWebPush, webpushDest } from "./test-helpers";
import type { DeviceState } from "./webpush";

const NONE: DeviceState = { s: "none" };
const ON: DeviceState = { s: "on", rowId: 101 };
const A = "2026-12-29T18:00:00.000Z";
const B = "2026-12-29T18:01:05.456Z";

function fakeTrail(trail: Trail = EMPTY_TRAIL, over: Partial<TrailAccess> = {}) {
  const read = vi.fn(() => Promise.resolve(trail));
  const clear = vi.fn(() => Promise.resolve());
  const access: TrailAccess = { read, clear, ...over };
  return { access, read, clear };
}

function view(state: DeviceState, access: TrailAccess, actions: DeviceRowActions = fakeDeviceActions(), relay: Relay = "enabled") {
  return render(tree(state, access, actions, relay));
}

function tree(state: DeviceState, access: TrailAccess, actions: DeviceRowActions = fakeDeviceActions(), relay: Relay = "enabled") {
  return (
    <ul>
      <ThisDevice
        webPush={fakeWebPush()}
        actions={actions}
        rows={[webpushDest()]}
        relay={relay}
        state={state}
        loadFailed={false}
        postOpPending={false}
        locked={false}
        confirmOpen={false}
        trail={access}
      />
    </ul>
  );
}

const statusTone = () => screen.getByRole("status").className.split(" ");
const text = (id: string) => screen.getByTestId(id).textContent ?? "";
const trailArrived = { at: A, kind: "classic", link: "/#/b/12" };

describe("tap trail panel", () => {
  it("is closed by default and says nothing recorded yet", async () => {
    const f = fakeTrail();
    view(ON, f.access);
    expect(screen.getByTestId("taptrail").hasAttribute("open")).toBe(false);
    await waitFor(() => expect(f.read.mock.calls.length).toBe(1));
    expect(text("trail-arrived")).toBe("Nothing recorded yet");
    expect(text("trail-tapped")).toBe("No tap recorded yet");
    expect(text("trail-opened")).toBe("Nothing recorded yet");
    expect(screen.queryByTestId("trail-norun")).toBe(null);
  });

  it("shows arrived only", async () => {
    view(ON, fakeTrail({ ...EMPTY_TRAIL, arrived: trailArrived }).access);
    await waitFor(() => expect(text("trail-arrived")).toContain("link /#/b/12 · shown by Dates"));
    expect(text("trail-tapped")).toBe("No tap recorded yet");
  });

  it("shows arrived and tapped, with seconds in the times", async () => {
    const t = { ...EMPTY_TRAIL, arrived: trailArrived, tapped: { at: B, link: "/#/b/12" }, opened: { at: B, link: "/", standalone: true } };
    view(ON, fakeTrail(t).access);
    await waitFor(() => expect(text("trail-tapped")).toContain("Dates handled the tap · opened /#/b/12"));
    for (const id of ["trail-arrived", "trail-tapped", "trail-opened"]) {
      expect(/\d{1,2}:\d{2}:\d{2}/.test(text(id))).toBe(true);
    }
  });

  it("says the phone opened the app itself when opened is newer and no tap", async () => {
    const t = { ...EMPTY_TRAIL, arrived: trailArrived, opened: { at: B, link: "/", standalone: true } };
    view(ON, fakeTrail(t).access);
    await waitFor(() => expect(text("trail-tapped")).toBe("Not seen by Dates (the phone opened the app itself)"));
    expect(text("trail-opened")).toContain("at / (no date in the address)");
  });

  it("does not add the no-date note for an address with a date", async () => {
    const t = { ...EMPTY_TRAIL, opened: { at: B, link: "/#/b/7", standalone: false } };
    view(ON, fakeTrail(t).access);
    await waitFor(() => expect(text("trail-opened")).toContain("at /#/b/7"));
    expect(text("trail-opened").includes("no date")).toBe(false);
  });

  it("reads a tap older than arrived as no tap, and ties as no tap", async () => {
    const old = { ...EMPTY_TRAIL, arrived: { ...trailArrived, at: B }, tapped: { at: A, link: "/" } };
    const a = view(ON, fakeTrail(old).access);
    await waitFor(() => expect(text("trail-arrived")).toContain("shown by Dates"));
    expect(text("trail-tapped")).toBe("No tap recorded yet");
    a.unmount();
    const tie = { ...EMPTY_TRAIL, arrived: trailArrived, tapped: { at: A, link: "/" }, opened: { at: A, link: "/", standalone: true } };
    view(ON, fakeTrail(tie).access);
    await waitFor(() => expect(text("trail-arrived")).toContain("shown by Dates"));
    expect(text("trail-tapped")).toBe("No tap recorded yet");
  });

  it("treats an unparsable time as no tap", async () => {
    const t = { ...EMPTY_TRAIL, arrived: { ...trailArrived, at: "garbage" }, opened: { at: B, link: "/", standalone: true } };
    view(ON, fakeTrail(t).access);
    await waitFor(() => expect(text("trail-arrived")).toContain("shown by Dates"));
    expect(text("trail-tapped")).toBe("No tap recorded yet");
  });

  it("shows the derived line when opened exists and arrived does not", async () => {
    view(ON, fakeTrail({ ...EMPTY_TRAIL, opened: { at: B, link: "/", standalone: true } }).access);
    await waitFor(() => expect(text("trail-norun")).toBe("Dates did not run for this notification"));
  });

  it("re-reads on a visible visibilitychange and stops after unmount", async () => {
    const f = fakeTrail();
    const r = view(ON, f.access);
    await waitFor(() => expect(f.read.mock.calls.length).toBe(1));
    f.read.mockImplementation(() => Promise.resolve({ ...EMPTY_TRAIL, arrived: trailArrived }));
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(text("trail-arrived")).toContain("shown by Dates"));
    expect(f.read.mock.calls.length).toBe(2);
    r.unmount();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(f.read.mock.calls.length).toBe(2);
  });

  it("does not re-read when the page becomes hidden", async () => {
    const f = fakeTrail();
    view(ON, f.access);
    await waitFor(() => expect(f.read.mock.calls.length).toBe(1));
    const spy = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      document.dispatchEvent(new Event("visibilitychange"));
      expect(f.read.mock.calls.length).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("ignores a late read from a replaced reader", async () => {
    let resolveOld: (t: Trail) => void = () => undefined;
    const oldReader = fakeTrail(EMPTY_TRAIL, { read: () => new Promise<Trail>((r) => (resolveOld = r)) });
    const fresh = fakeTrail();
    const r = view(ON, oldReader.access);
    r.rerender(tree(ON, fresh.access));
    await waitFor(() => expect(fresh.read.mock.calls.length).toBe(1));
    resolveOld({ ...EMPTY_TRAIL, arrived: trailArrived });
    await act(async () => {
      await Promise.resolve();
    });
    expect(text("trail-arrived")).toBe("Nothing recorded yet");
  });

  it("leaves the page working when the read rejects, with no unhandled rejection", async () => {
    // vitest fails the run on an unhandled rejection, so reaching the end proves the component caught it.
    const read = vi.fn(() => Promise.reject(new Error("no cache")));
    view(ON, fakeTrail(EMPTY_TRAIL, { read }).access);
    await waitFor(() => expect(read.mock.calls.length).toBe(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(text("trail-arrived")).toBe("Nothing recorded yet");
  });

  it("shows for expired and needs attention, and not for an off device", () => {
    const f = fakeTrail();
    const a = view({ s: "expired", rowId: 101 }, f.access);
    expect(screen.queryByTestId("taptrail") !== null).toBe(true);
    a.unmount();
    const b = view({ s: "needs_attention", rowId: 101, reason: "denied" }, f.access);
    expect(screen.queryByTestId("taptrail") !== null).toBe(true);
    b.unmount();
    view(NONE, f.access);
    expect(screen.queryByTestId("taptrail")).toBe(null);
  });
});

describe("tap trail clearing", () => {
  const okOn = () => Promise.resolve({ ok: true as const, rowId: 101 });
  const okOff = () => Promise.resolve({ ok: true as const });
  const failOn = () => Promise.resolve({ ok: false as const, kind: "generic" });

  it("clears after a successful Turn on", async () => {
    const f = fakeTrail();
    view(NONE, f.access, fakeDeviceActions({ turnOn: vi.fn(okOn) }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(f.clear.mock.calls.length).toBe(1));
  });

  it("clears after a successful Turn off", async () => {
    const f = fakeTrail();
    view(ON, f.access, fakeDeviceActions({ turnOff: vi.fn(okOff) }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(f.clear.mock.calls.length).toBe(1));
  });

  it("clears nothing after a failed Turn on or Turn off", async () => {
    const f = fakeTrail();
    const a = view(NONE, f.access, fakeDeviceActions({ turnOn: vi.fn(failOn) }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(statusTone().includes("err")).toBe(true));
    a.unmount();
    view(ON, f.access, fakeDeviceActions({ turnOff: vi.fn(failOn) }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(statusTone().includes("err")).toBe(true));
    expect(f.clear.mock.calls.length).toBe(0);
  });

  it("a throwing clear does not change the result of Turn on", async () => {
    const clear = vi.fn(() => {
      throw new Error("sync");
    });
    const f = fakeTrail(EMPTY_TRAIL, { clear });
    view(NONE, f.access, fakeDeviceActions({ turnOn: vi.fn(okOn) }));
    fireEvent.click(screen.getByRole("button", { name: "Turn on notifications for this device" }));
    await waitFor(() => expect(statusTone().includes("ok")).toBe(true));
    expect(clear.mock.calls.length).toBe(1);
    expect(statusTone().includes("err")).toBe(false);
  });

  it("a rejecting clear does not change the result of Turn off", async () => {
    const clear = vi.fn(() => Promise.reject(new Error("rej")));
    const f = fakeTrail(EMPTY_TRAIL, { clear });
    view(ON, f.access, fakeDeviceActions({ turnOff: vi.fn(okOff) }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(statusTone().includes("ok")).toBe(true));
    expect(clear.mock.calls.length).toBe(1);
    expect(statusTone().includes("err")).toBe(false);
  });

  it("a throwing clear does not change the result of Turn off", async () => {
    const clear = vi.fn(() => {
      throw new Error("sync");
    });
    const f = fakeTrail(EMPTY_TRAIL, { clear });
    view(ON, f.access, fakeDeviceActions({ turnOff: vi.fn(okOff) }));
    fireEvent.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(statusTone().includes("ok")).toBe(true));
    expect(clear.mock.calls.length).toBe(1);
    expect(statusTone().includes("err")).toBe(false);
  });
});
