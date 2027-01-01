// Shared test-only helpers. Imported only by *.test.* files, so the production bundle (entered at main.tsx) never includes it.
import { vi } from "vitest";
import type { Destination } from "./api";
import type { DeviceRowActions } from "./ThisDevice";
import type { RoutingInfo } from "./useRouting";
import type { PrepareResult, WebPush } from "./webpush";

// A webpush Destination (32-hex fingerprint). `expired` mirrors `stale`, like the server.
export function webpushDest(over: Partial<Destination> = {}): Destination {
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

// A fake WebPush: every method is a spy. `prepare` resolves ok unless the test sets it.
export function fakeWebPush(over: Partial<WebPush> = {}): WebPush {
  const prepared: PrepareResult = { ok: true };
  return {
    support: vi.fn(() => "supported" as const),
    prepare: vi.fn(() => Promise.resolve(prepared)),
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

// A fake DeviceRowActions: every method is a spy that resolves ok unless the test sets it.
export function fakeDeviceActions(over: Partial<DeviceRowActions> = {}): DeviceRowActions {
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

// Like the server, a detail body for a Notes-on kind carries `notes` (here [] unless the test sets the key, even undefined).
export function withNotes(body: unknown): unknown {
  const d = body as { birthday?: { kind?: { notes?: boolean } }; gifts?: unknown; notes?: unknown } | null;
  if (d !== null && typeof d === "object" && d.birthday?.kind?.notes === true && d.gifts !== undefined && !("notes" in d)) {
    return { ...d, notes: [] };
  }
  return body;
}

type Route = (init?: RequestInit) => Response | Promise<Response>;

// A route table with the Dates tab's two copy lists (incoming and sent) answering empty (the caller's own routes win),
// so a test that mounts the tab does not see failed GETs for them.
export function withEmptyCopyLists(routes: Record<string, Route>): Record<string, Route> {
  const empty = () =>
    new Response(JSON.stringify({ batches: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
  return { "GET /api/birthdays/incoming": empty, "GET /api/birthdays/sent": empty, ...routes };
}

// A RoutingInfo for tests that render a tab directly, not through <App/>. The destination mutators edit the held list
// (the Settings destinations section reads it from here); the routing functions are no-ops.
export function routingStub(dests: Destination[] | null = [], over: Partial<RoutingInfo> = {}): RoutingInfo {
  let held = dests;
  const info: RoutingInfo = {
    status: held === null ? "loading" : "ok",
    routing: { kind_rules: [], date_rules: [], setup_url: null },
    get dests() {
      return held;
    },
    destsStatus: held === null ? "loading" : "ok",
    destsError: "",
    writingKinds: new Set(),
    writingDates: new Set(),
    settling: false,
    reloadDests: () => Promise.resolve(true),
    addDest: (d) => {
      held = held === null || held.some((x) => x.id === d.id) ? held : [...held, d];
    },
    removeDest: (id) => {
      held = held === null ? held : held.filter((x) => x.id !== id);
    },
    replaceDest: (d) => {
      held = held === null ? held : held.map((x) => (x.id === d.id ? d : x));
    },
    renameDest: (d) => {
      held = held === null ? held : held.map((x) => (x.id === d.id ? d : x));
    },
    turnOnPending: false,
    turnOnPendingNow: () => false,
    turnOnPatchingNow: () => false,
    beginTurnOn: () => undefined,
    settleTurnOn: () => undefined,
    isRemoved: () => false,
    refetch: () => Promise.resolve(),
    reloadRouting: () => Promise.resolve(),
    beginWrite: (key) => ({ key, seq: 1 }),
    endWrite: () => undefined,
    adopt: () => undefined,
    dropRule: () => undefined,
    ...over,
  };
  return info;
}
