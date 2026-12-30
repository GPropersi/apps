import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Destination, Settings } from "./api";
import { SettingsTab } from "./Settings";
import { CacheTrail, EMPTY_TRAIL } from "./taptrail";
import type { TrailAccess } from "./taptrail";
import { fakeWebPush, webpushDest } from "./test-helpers";
import { useRouting } from "./useRouting";
import type { SettingsSaver } from "./useSettingsSaver";
import type { DeviceState, Row } from "./webpush";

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
  ntfy: true,
  destinations: 1,
  stale_destinations: 0,
};
const OWN = webpushDest({ id: 101, label: "This phone", stale: true, expired: true });
const OTHER = webpushDest({ id: 102, label: "Work laptop", hint: "77ab" });
const EXPIRED: DeviceState = { s: "expired", rowId: 101 };

let list: Destination[] = [];
let deleteStatus = 200;
let deleteBody: unknown = null;

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      if (key === "GET /api/notify/destinations") return Promise.resolve(json({ destinations: list }));
      if (key === "GET /api/routing") return Promise.resolve(json({ kind_rules: [], date_rules: [], setup_url: null }));
      if (key.startsWith("DELETE ")) {
        if (deleteBody !== null) return Promise.resolve(json(deleteBody, deleteStatus));
        return Promise.resolve(deleteStatus === 200 ? json({ settings: SETTINGS }) : json({ error: "generic" }, deleteStatus));
      }
      return Promise.resolve(json({ error: "generic" }, 500));
    }),
  );
}

function Harness({ webPush, trail }: { webPush: ReturnType<typeof fakeWebPush>; trail?: TrailAccess }) {
  const routingInfo = useRouting(true, () => false);
  const saver = { applyCounters: vi.fn(), save: vi.fn(), adopt: vi.fn(), latest: () => undefined, status: "", error: false };
  return (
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
      webPush={webPush}
      userTag={null}
      trail={trail}
    />
  );
}

function setup(over: Partial<TrailAccess> = {}) {
  const clear = vi.fn(() => Promise.resolve());
  const trail: TrailAccess = { read: () => Promise.resolve(EMPTY_TRAIL), clear, ...over };
  const wp = fakeWebPush({ reconcile: vi.fn((_rows: Row[]) => Promise.resolve(EXPIRED)) });
  return { trail, clear, wp };
}

const destStatus = () => screen.getByTestId("destinations-status");

async function removeOwn(wp: ReturnType<typeof fakeWebPush>, trail: TrailAccess) {
  const user = userEvent.setup();
  render(<Harness webPush={wp} trail={trail} />);
  await user.click(await screen.findByRole("button", { name: "Remove destination This phone" }));
  await user.click(screen.getByRole("button", { name: "Yes, remove" }));
}

beforeEach(() => {
  list = [OWN];
  deleteStatus = 200;
  deleteBody = null;
  stubFetch();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Settings: tap trail clearing on Remove", () => {
  it("clears the trail after a successful Remove of the own row", async () => {
    const s = setup();
    await removeOwn(s.wp, s.trail);
    await waitFor(() => expect(s.clear.mock.calls.length).toBe(1));
  });

  it("clears nothing after a failed Remove", async () => {
    deleteStatus = 500;
    const s = setup();
    await removeOwn(s.wp, s.trail);
    await waitFor(() => expect(destStatus().textContent ?? "").toContain("Couldn't remove"));
    expect(s.clear.mock.calls.length).toBe(0);
  });

  it("clears the trail when the own row is already gone (not_found)", async () => {
    deleteStatus = 404;
    deleteBody = { error: "not_found" };
    const s = setup();
    await removeOwn(s.wp, s.trail);
    await waitFor(() => expect(destStatus().textContent ?? "").toContain("Removed This phone"));
    expect(s.clear.mock.calls.length).toBe(1);
  });

  it("clears nothing on destination_changed", async () => {
    deleteStatus = 409;
    deleteBody = { error: "destination_changed" };
    const s = setup();
    await removeOwn(s.wp, s.trail);
    await waitFor(() => expect(destStatus().textContent ?? "").toContain("just replaced"));
    expect(s.clear.mock.calls.length).toBe(0);
  });

  it("a throwing cache delete in the real trail does not stop the removal", async () => {
    const throwing = {
      open: async () => ({
        delete: async () => {
          throw new Error("del");
        },
        match: async () => undefined,
      }),
    } as unknown as CacheStorage;
    const s = setup();
    await removeOwn(s.wp, new CacheTrail(throwing));
    await waitFor(() => expect(destStatus().textContent ?? "").toContain("Removed This phone"));
  });

  it("clears nothing when another row is removed", async () => {
    list = [OWN, OTHER];
    const s = setup();
    const user = userEvent.setup();
    render(<Harness webPush={s.wp} trail={s.trail} />);
    await user.click(await screen.findByRole("button", { name: "Remove destination Work laptop" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(destStatus().textContent ?? "").toContain("Removed Work laptop"));
    expect(s.clear.mock.calls.length).toBe(0);
  });

  it("a throwing clear does not stop the removal", async () => {
    const s = setup({
      clear: () => {
        throw new Error("cache");
      },
    });
    await removeOwn(s.wp, s.trail);
    await waitFor(() => expect(destStatus().textContent ?? "").toContain("Removed This phone"));
  });

  it("a throwing caches getter does not break the Settings render", async () => {
    Object.defineProperty(globalThis, "caches", {
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
      configurable: true,
    });
    const wp = fakeWebPush({ reconcile: vi.fn((_rows: Row[]) => Promise.resolve(EXPIRED)) });
    render(<Harness webPush={wp} />);
    expect((await screen.findByTestId("trail-arrived")).textContent).toBe("Nothing recorded yet");
  });

  it("a throwing caches on the trail read leaves the page working and the panel says nothing recorded", async () => {
    const s = setup({ read: () => Promise.reject(new Error("no cache")) });
    render(<Harness webPush={s.wp} trail={s.trail} />);
    expect((await screen.findByTestId("trail-arrived")).textContent).toBe("Nothing recorded yet");
  });
});
