// Shared test-only helpers. Imported only by *.test.* files, so the production bundle (entered at main.tsx) never includes it.
import type { Destination } from "./api";
import type { RoutingInfo } from "./useRouting";

// Like the server, a detail body for a Notes-on kind carries `notes` (here [] unless the test sets the key, even undefined).
export function withNotes(body: unknown): unknown {
  const d = body as { birthday?: { kind?: { notes?: boolean } }; gifts?: unknown; notes?: unknown } | null;
  if (d !== null && typeof d === "object" && d.birthday?.kind?.notes === true && d.gifts !== undefined && !("notes" in d)) {
    return { ...d, notes: [] };
  }
  return body;
}

type Route = (init?: RequestInit) => Response | Promise<Response>;

// A route table with the Dates tab's two share lists answering empty (the caller's own routes win), so a test that
// mounts the tab does not see failed GETs for them.
export function withEmptyShares(routes: Record<string, Route>): Record<string, Route> {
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
    isRemoved: () => false,
    refetch: () => Promise.resolve(),
    beginWrite: (key) => ({ key, seq: 1 }),
    endWrite: () => undefined,
    adopt: () => undefined,
    dropRule: () => undefined,
    ...over,
  };
  return info;
}
