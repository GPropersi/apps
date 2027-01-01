import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Destination, SessionFail } from "./api";
import { failureText } from "./messages";
import { useRouting } from "./useRouting";
import type { RoutingInfo, WriteTicket } from "./useRouting";

type Answer = Response | Promise<Response>;

const JSON_CT = { "Content-Type": "application/json" };
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
function html(): Response {
  return new Response("<html>edge</html>", { status: 200, headers: { "Content-Type": "text/html" } });
}
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const D1: Destination = { id: 5, kind: "discord", label: "family", hint: "h", stale: false };
const D2: Destination = { id: 6, kind: "webhook", label: "ops", hint: "h", stale: false };
const D9: Destination = { id: 9, kind: "webhook", label: "new", hint: "h", stale: false };

const rule = (kind_id: number, ntfy: "off" | "main" | "own", ids: number[]) => ({ kind_id, ntfy, destination_ids: ids });
function view(kindRules: ReturnType<typeof rule>[] = [], setup: string | null = null) {
  return { kind_rules: kindRules, date_rules: [], setup_url: setup };
}
const dests = (...d: Destination[]) => json({ destinations: d });

// Per-endpoint queues of answers (first call takes the first), then a default.
let routingQ: (() => Answer)[] = [];
let destsQ: (() => Answer)[] = [];
let routingDefault: () => Answer = () => json(view());
let destsDefault: () => Answer = () => dests(D1);
let calls: string[] = [];
const n = (key: string) => calls.filter((c) => c === key).length;
const ROUTING = "GET /api/routing";
const DESTS = "GET /api/notify/destinations";

beforeEach(() => {
  routingQ = [];
  destsQ = [];
  routingDefault = () => json(view());
  destsDefault = () => dests(D1);
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      if (key === ROUTING) {
        return Promise.resolve((routingQ.shift() ?? routingDefault)());
      }
      if (key === DESTS) {
        return Promise.resolve((destsQ.shift() ?? destsDefault)());
      }
      return Promise.resolve(new Response("nope", { status: 404 }));
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function setup(enabled = true) {
  const session = vi.fn<SessionFail>((f) => f.kind === "session_expired");
  const r = renderHook((p: { enabled: boolean }) => useRouting(p.enabled, session), { initialProps: { enabled } });
  return { ...r, session };
}
// beginWrite sets state, so it runs inside act.
function begin(h: { result: { current: RoutingInfo } }, id: number, scope: "kind" | "date" = "kind"): WriteTicket {
  let t!: WriteTicket;
  act(() => {
    t = h.result.current.beginWrite({ scope, id });
  });
  return t;
}
async function loaded(enabled = true) {
  const h = setup(enabled);
  await waitFor(() => expect(h.result.current.status).toBe("ok"));
  return h;
}

describe("useRouting loading", () => {
  it("loads routing and destinations once, only after it is enabled", async () => {
    const h = setup(false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(calls).toEqual([]);
    expect(h.result.current.status).toBe("loading");
    h.rerender({ enabled: true });
    await waitFor(() => expect(h.result.current.status).toBe("ok"));
    h.rerender({ enabled: true });
    expect(n(ROUTING)).toBe(1);
    expect(n(DESTS)).toBe(1);
    expect(h.result.current.dests).toEqual([D1]);
    expect(h.result.current.destsStatus).toBe("ok");
  });

  it("a failed routing load is failed, and a retry from failed shows loading", async () => {
    const retry = deferred();
    routingQ = [() => json({ error: "boom" }, 500), () => retry.promise];
    const h = setup();
    await waitFor(() => expect(h.result.current.status).toBe("failed"));
    expect(h.result.current.routing).toBeNull();
    act(() => {
      void h.result.current.refetch();
    });
    await waitFor(() => expect(h.result.current.status).toBe("loading"));
    await act(async () => {
      retry.resolve(json(view()));
    });
    await waitFor(() => expect(h.result.current.status).toBe("ok"));
  });

  it("a failed destinations load with routing ok is failed, with the destinations message", async () => {
    destsQ = [() => json({ error: "boom" }, 500)];
    const h = setup();
    await waitFor(() => expect(h.result.current.status).toBe("failed"));
    expect(h.result.current.routing).not.toBeNull();
    expect(h.result.current.dests).toBeNull();
    expect(h.result.current.destsStatus).toBe("failed");
    expect(h.result.current.destsError).toBe(failureText("generic"));
    await act(async () => {
      expect(await h.result.current.reloadDests()).toBe(true);
    });
    expect(h.result.current.status).toBe("ok");
    expect(h.result.current.destsError).toBe("");
  });

  it("a session failure on either load reaches sessionFailure and shows no error text", async () => {
    routingQ = [() => html()];
    const a = setup();
    await waitFor(() => expect(a.session).toHaveBeenCalled());
    expect(a.result.current.status).not.toBe("failed");
    destsQ = [() => html()];
    const b = setup();
    await waitFor(() => expect(b.session).toHaveBeenCalled());
    expect(b.result.current.destsError).toBe("");
  });
});

describe("useRouting refetch", () => {
  it("reloads both lists silently: status stays ok while in flight", async () => {
    const h = await loaded();
    const r = deferred();
    const d = deferred();
    routingQ = [() => r.promise];
    destsQ = [() => d.promise];
    act(() => {
      void h.result.current.refetch();
    });
    expect(h.result.current.status).toBe("ok");
    expect(h.result.current.routing).not.toBeNull();
    expect(n(ROUTING)).toBe(2);
    expect(n(DESTS)).toBe(2);
    await act(async () => {
      r.resolve(json(view([rule(1, "off", [])])));
      d.resolve(dests(D1, D2));
    });
    expect(h.result.current.status).toBe("ok");
    expect(h.result.current.routing?.kind_rules).toHaveLength(1);
    expect(h.result.current.dests).toEqual([D1, D2]);
  });

  it("a failing refetch keeps the old data and status ok", async () => {
    const h = await loaded();
    routingQ = [() => json({ error: "boom" }, 500)];
    destsQ = [() => json({ error: "boom" }, 500)];
    await act(async () => {
      await h.result.current.refetch();
    });
    expect(h.result.current.status).toBe("ok");
    expect(h.result.current.dests).toEqual([D1]);
    expect(h.result.current.destsStatus).toBe("ok");
  });

  it("an older in-flight load resolving after a newer refetch never overwrites it", async () => {
    const h = await loaded();
    const older = deferred();
    routingQ = [() => older.promise, () => json(view([rule(2, "main", [])]))];
    act(() => {
      void h.result.current.refetch();
    });
    await act(async () => {
      await h.result.current.refetch();
    });
    expect(h.result.current.routing?.kind_rules.map((r) => r.kind_id)).toEqual([2]);
    await act(async () => {
      older.resolve(json(view([rule(1, "off", [])])));
    });
    expect(h.result.current.routing?.kind_rules.map((r) => r.kind_id)).toEqual([2]);
  });

  it("every function keeps one identity across renders", async () => {
    const h = await loaded();
    const first = h.result.current;
    await act(async () => {
      await h.result.current.refetch();
    });
    const now = h.result.current;
    for (const k of [
      "reloadDests",
      "addDest",
      "removeDest",
      "replaceDest",
      "renameDest",
      "beginTurnOn",
      "settleTurnOn",
      "turnOnPendingNow",
      "turnOnPatchingNow",
      "isRemoved",
      "refetch",
      "beginWrite",
      "endWrite",
      "adopt",
      "dropRule",
    ] as const) {
      expect(now[k] === first[k]).toBe(true);
    }
  });
});

describe("useRouting writes", () => {
  it("adopt replaces only its kind's entry and never setup_url", async () => {
    routingDefault = () => json(view([rule(1, "main", []), rule(2, "own", [5])], "https://setup/old"));
    const h = await loaded();
    const t = begin(h, 1);
    act(() => {
      h.result.current.adopt(
        { kind_rules: [rule(1, "off", [5]), rule(2, "off", [])], date_rules: [], setup_url: "https://setup/new" },
        t,
      );
    });
    const rules = h.result.current.routing?.kind_rules ?? [];
    expect(rules.find((r) => r.kind_id === 1)).toEqual(rule(1, "off", [5]));
    expect(rules.find((r) => r.kind_id === 2)).toEqual(rule(2, "own", [5]));
    expect(h.result.current.routing?.setup_url).toBe("https://setup/old");
  });

  it("adopt and dropRule are dropped when a newer write for that kind began", async () => {
    routingDefault = () => json(view([rule(1, "main", [])]));
    const h = await loaded();
    const older = begin(h, 1);
    begin(h, 1);
    act(() => {
      h.result.current.adopt({ kind_rules: [rule(1, "off", [])], date_rules: [], setup_url: null }, older);
    });
    expect(h.result.current.routing?.kind_rules).toEqual([rule(1, "main", [])]);
    act(() => {
      h.result.current.dropRule({ scope: "kind", id: 1 }, older);
    });
    expect(h.result.current.routing?.kind_rules).toEqual([rule(1, "main", [])]);
  });

  it("dropRule removes the kind's rule for the newest ticket, leaving other kinds and setup_url", async () => {
    routingDefault = () => json(view([rule(1, "main", []), rule(2, "own", [])], "https://setup/x"));
    const h = await loaded();
    const t = begin(h, 1);
    act(() => {
      h.result.current.dropRule({ scope: "kind", id: 1 }, t);
    });
    expect(h.result.current.routing?.kind_rules).toEqual([rule(2, "own", [])]);
    expect(h.result.current.routing?.setup_url).toBe("https://setup/x");
  });

  it("a date ticket and a kind ticket with the same id run independently", async () => {
    routingDefault = () => json(view([rule(3, "main", [])]));
    const h = await loaded();
    const k = begin(h, 3, "kind");
    const d = begin(h, 3, "date");
    await waitFor(() => expect(h.result.current.writingDates).toEqual(new Set([3])));
    expect(h.result.current.writingKinds).toEqual(new Set([3]));
    act(() => h.result.current.endWrite(d, "ok"));
    expect(h.result.current.writingDates.size).toBe(0);
    expect(h.result.current.writingKinds).toEqual(new Set([3]));
    // The date ticket is the newest for its own key only: the kind ticket still adopts.
    act(() => {
      h.result.current.adopt({ kind_rules: [rule(3, "off", [])], date_rules: [], setup_url: null }, k);
    });
    expect(h.result.current.routing?.kind_rules).toEqual([rule(3, "off", [])]);
  });

  it("a stale date ticket is dropped, a newer kind begin with the same id does not invalidate a date ticket, and a date adopt removes an entry the view lacks", async () => {
    const dr = { birthday_id: 3, ntfy: "main" as const, destination_ids: [] };
    routingDefault = () => json({ kind_rules: [], date_rules: [dr], setup_url: null });
    const h = await loaded();
    const older = begin(h, 3, "date");
    begin(h, 3, "kind");
    begin(h, 3, "kind");
    act(() => {
      h.result.current.adopt({ kind_rules: [], date_rules: [{ ...dr, ntfy: "off" }], setup_url: null }, older);
    });
    expect(h.result.current.routing?.date_rules.map((r) => r.ntfy).join(",")).toBe("off");
    begin(h, 3, "date");
    act(() => {
      h.result.current.dropRule({ scope: "date", id: 3 }, older);
    });
    expect(h.result.current.routing?.date_rules.length).toBe(1);
    const newest = begin(h, 3, "date");
    act(() => {
      h.result.current.adopt({ kind_rules: [], date_rules: [], setup_url: null }, newest);
    });
    expect(h.result.current.routing?.date_rules.length).toBe(0);
  });

  it("a date adopt changes only that date_rules entry and dropRule for a date removes only it", async () => {
    const dr = (id: number, ntfy: "off" | "main" | "own", ids: number[]) => ({ birthday_id: id, ntfy, destination_ids: ids });
    routingDefault = () =>
      json({
        kind_rules: [rule(3, "own", [])],
        date_rules: [dr(3, "main", []), dr(4, "own", [])],
        setup_url: "https://setup/old",
      });
    const h = await loaded();
    const t = begin(h, 3, "date");
    act(() => {
      h.result.current.adopt(
        { kind_rules: [], date_rules: [dr(3, "off", [9]), dr(4, "off", [])], setup_url: "https://setup/new" },
        t,
      );
    });
    expect(h.result.current.routing?.date_rules.find((r) => r.birthday_id === 3)).toEqual(dr(3, "off", [9]));
    expect(h.result.current.routing?.date_rules.find((r) => r.birthday_id === 4)).toEqual(dr(4, "own", []));
    expect(h.result.current.routing?.kind_rules).toEqual([rule(3, "own", [])]);
    expect(h.result.current.routing?.setup_url).toBe("https://setup/old");
    const t2 = begin(h, 3, "date");
    act(() => {
      h.result.current.dropRule({ scope: "date", id: 3 }, t2);
    });
    expect(h.result.current.routing?.date_rules).toEqual([dr(4, "own", [])]);
    expect(h.result.current.routing?.kind_rules).toEqual([rule(3, "own", [])]);
  });

  it("beginWrite and endWrite track writingKinds and settling, and the last settle refetches once", async () => {
    const h = await loaded();
    const a = begin(h, 1);
    const b = begin(h, 2);
    await waitFor(() => expect(h.result.current.writingKinds).toEqual(new Set([1, 2])));
    expect(h.result.current.settling).toBe(true);
    act(() => h.result.current.endWrite(a, "ok"));
    expect(h.result.current.writingKinds).toEqual(new Set([2]));
    expect(n(ROUTING)).toBe(1);
    const last = deferred();
    routingQ = [() => last.promise];
    act(() => h.result.current.endWrite(b, "ok"));
    expect(h.result.current.writingKinds.size).toBe(0);
    expect(n(ROUTING)).toBe(2);
    expect(h.result.current.settling).toBe(true);
    await act(async () => {
      last.resolve(json(view()));
    });
    expect(h.result.current.settling).toBe(false);
    expect(n(ROUTING)).toBe(2);
  });

  it("outcome session reaches sessionFailure with no component mounted, starts no refetch and clears settling", async () => {
    const h = await loaded();
    const t = begin(h, 1);
    h.session.mockClear();
    act(() => h.result.current.endWrite(t, "session"));
    expect(h.session).toHaveBeenCalledTimes(1);
    expect(n(ROUTING)).toBe(1);
    expect(h.result.current.settling).toBe(false);
    expect(h.result.current.writingKinds.size).toBe(0);
  });

  it("a failed settle still refetches, and a later successful write refetches again", async () => {
    const h = await loaded();
    act(() => h.result.current.endWrite(h.result.current.beginWrite({ scope: "kind", id: 1 }), "failed"));
    await waitFor(() => expect(n(ROUTING)).toBe(2));
    await waitFor(() => expect(h.result.current.settling).toBe(false));
    const again = begin(h, 1);
    act(() => h.result.current.endWrite(again, "ok"));
    await waitFor(() => expect(n(ROUTING)).toBe(3));
  });

  it("chained writes (flush before end) never reach a total of 0 mid-chain, so one refetch follows", async () => {
    const h = await loaded();
    const first = begin(h, 1);
    const next = begin(h, 1);
    act(() => h.result.current.endWrite(first, "ok"));
    expect(n(ROUTING)).toBe(1);
    expect(h.result.current.writingKinds).toEqual(new Set([1]));
    act(() => h.result.current.endWrite(next, "ok"));
    await waitFor(() => expect(n(ROUTING)).toBe(2));
  });

  it("settling stays true when an older last-settle refetch is superseded or a write began before it answers", async () => {
    const h = await loaded();
    const l1 = deferred();
    const l2 = deferred();
    routingQ = [() => l1.promise, () => l2.promise];
    const a = begin(h, 1);
    act(() => h.result.current.endWrite(a, "ok"));
    const b = begin(h, 1);
    await act(async () => {
      l1.resolve(json(view()));
    });
    expect(h.result.current.settling).toBe(true);
    act(() => h.result.current.endWrite(b, "ok"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(h.result.current.settling).toBe(true);
    await act(async () => {
      l2.resolve(json(view()));
    });
    await waitFor(() => expect(h.result.current.settling).toBe(false));
  });

  it("an older last-settle refetch completing while a newer one is in flight does not clear settling", async () => {
    const h = await loaded();
    const l1 = deferred();
    const l2 = deferred();
    routingQ = [() => l1.promise, () => l2.promise];
    const a = begin(h, 1);
    act(() => h.result.current.endWrite(a, "ok"));
    const b = begin(h, 2);
    act(() => h.result.current.endWrite(b, "ok"));
    await act(async () => {
      l1.resolve(json(view()));
    });
    expect(h.result.current.settling).toBe(true);
    await act(async () => {
      l2.resolve(json(view()));
    });
    await waitFor(() => expect(h.result.current.settling).toBe(false));
  });

  it("settle counter: a refetch started while writes are in flight, answering after one settled, is dropped", async () => {
    const h = await loaded();
    const early = deferred();
    const a = begin(h, 1);
    const b = begin(h, 2);
    routingQ = [() => early.promise];
    act(() => {
      void h.result.current.refetch();
    });
    act(() => {
      h.result.current.adopt({ kind_rules: [rule(1, "own", [5])], date_rules: [], setup_url: null }, a);
    });
    act(() => h.result.current.endWrite(a, "ok"));
    await act(async () => {
      early.resolve(json(view()));
    });
    expect(h.result.current.routing?.kind_rules).toEqual([rule(1, "own", [5])]);
    routingQ = [() => json(view([rule(1, "own", [5]), rule(2, "off", [])]))];
    act(() => h.result.current.endWrite(b, "ok"));
    await waitFor(() => expect(h.result.current.routing?.kind_rules).toHaveLength(2));
  });
});

describe("useRouting destination mutators", () => {
  it("with dests null (load held) addDest and removeDest leave it null, and the next load applies them", async () => {
    const first = deferred();
    destsQ = [() => first.promise];
    const h = setup();
    await waitFor(() => expect(n(DESTS)).toBe(1));
    act(() => {
      h.result.current.addDest(D9);
      h.result.current.removeDest(D1.id);
    });
    expect(h.result.current.dests).toBeNull();
    expect(h.result.current.destsStatus).toBe("loading");
    expect(h.result.current.status).toBe("loading");
    expect(h.result.current.isRemoved(D1.id)).toBe(true);
    await act(async () => {
      first.resolve(dests(D1, D2));
    });
    await waitFor(() => expect(h.result.current.status).toBe("ok"));
    expect(h.result.current.dests).toEqual([D2, D9]);
  });

  it("with dests null after a failed load the mutators leave it null and status failed", async () => {
    destsQ = [() => json({ error: "boom" }, 500)];
    const h = setup();
    await waitFor(() => expect(h.result.current.destsStatus).toBe("failed"));
    act(() => h.result.current.addDest(D9));
    expect(h.result.current.dests).toBeNull();
    expect(h.result.current.destsStatus).toBe("failed");
    await act(async () => {
      await h.result.current.reloadDests();
    });
    expect(h.result.current.dests).toEqual([D1, D9]);
  });

  it("a lagging server answer that still has a just-removed destination does not bring it back; an added row stays", async () => {
    destsDefault = () => dests(D1, D2);
    const h = await loaded();
    act(() => {
      h.result.current.removeDest(D1.id);
      h.result.current.addDest(D9);
    });
    expect(h.result.current.dests).toEqual([D2, D9]);
    destsQ = [() => dests(D1, D2)];
    await act(async () => {
      await h.result.current.refetch();
    });
    expect(h.result.current.dests).toEqual([D2, D9]);
  });

  it("an added destination removed elsewhere disappears after the next reload once the server had caught up", async () => {
    destsDefault = () => dests(D1);
    const h = await loaded();
    act(() => h.result.current.addDest(D9));
    // A reload started after the add that contains it: the server has caught up, so it is no longer pinned here.
    destsQ = [() => dests(D1, D9)];
    await act(async () => {
      await h.result.current.reloadDests();
    });
    expect(h.result.current.dests).toEqual([D1, D9]);
    destsQ = [() => dests(D1)];
    await act(async () => {
      await h.result.current.reloadDests();
    });
    expect(h.result.current.dests).toEqual([D1]);
  });

  it("replaceDest with dests null leaves it null", async () => {
    const first = deferred();
    destsQ = [() => first.promise];
    const h = setup();
    await waitFor(() => expect(n(DESTS)).toBe(1));
    act(() => h.result.current.replaceDest({ ...D1, stale: true }));
    expect(h.result.current.dests).toBeNull();
    await act(async () => {
      first.resolve(dests(D1));
    });
    await waitFor(() => expect(h.result.current.status).toBe("ok"));
  });

  it("a duplicate endWrite for a ticket with nothing in flight is ignored: no refetch", async () => {
    const h = await loaded();
    const t = begin(h, 1);
    act(() => h.result.current.endWrite(t, "ok"));
    await waitFor(() => expect(n(ROUTING)).toBe(2));
    await waitFor(() => expect(h.result.current.settling).toBe(false));
    act(() => h.result.current.endWrite(t, "ok"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(n(ROUTING)).toBe(2);
  });

  it("re-enabling after disabled loads again", async () => {
    const h = await loaded();
    h.rerender({ enabled: false });
    h.rerender({ enabled: true });
    await waitFor(() => expect(n(ROUTING)).toBe(2));
  });

  it("a destinations load that started before a name save never brings the old name back", async () => {
    const h = await loaded();
    const older = deferred();
    // The replacement load (started by the save) answers with the server's new name.
    destsQ = [() => older.promise, () => dests({ ...D1, label: "kitchen" })];
    let applied: boolean | null = null;
    act(() => {
      void h.result.current.reloadDests().then((ok) => {
        applied = ok;
      });
    });
    act(() => h.result.current.renameDest({ ...D1, label: "kitchen" }));
    await act(async () => {
      older.resolve(dests(D1));
    });
    expect(applied).toBe(false);
    expect(n(DESTS)).toBe(3);
    expect(h.result.current.dests).toEqual([{ ...D1, label: "kitchen" }]);
  });

  it("a rename while the post Turn on reload is in flight does not leave the marker stuck", async () => {
    const h = await loaded();
    act(() => h.result.current.beginTurnOn(false));
    act(() => h.result.current.settleTurnOn());
    const first = deferred();
    destsQ = [() => first.promise, () => dests(D1, { ...D2, label: "den" })];
    act(() => {
      void h.result.current.reloadDests();
    });
    act(() => h.result.current.renameDest({ ...D2, label: "den" }));
    await act(async () => {
      first.resolve(dests(D1));
    });
    await waitFor(() => expect(h.result.current.turnOnPending).toBe(false));
  });

  it("the Turn on marker clears only when a load that started after the Turn on settled is applied", async () => {
    const h = await loaded();
    act(() => h.result.current.beginTurnOn(true));
    expect(h.result.current.turnOnPending).toBe(true);
    expect(h.result.current.turnOnPatchingNow()).toBe(true);
    // A load that started before the settle leaves it set.
    const early = deferred();
    destsQ = [() => early.promise];
    act(() => {
      void h.result.current.reloadDests();
    });
    act(() => h.result.current.settleTurnOn());
    expect(h.result.current.turnOnPatchingNow()).toBe(false);
    await act(async () => {
      early.resolve(dests(D1));
    });
    expect(h.result.current.turnOnPendingNow()).toBe(true);
    // A failed load after the settle leaves it set.
    destsQ = [() => json({ error: "generic" }, 500)];
    await act(async () => {
      await h.result.current.reloadDests();
    });
    expect(h.result.current.turnOnPendingNow()).toBe(true);
    await act(async () => {
      await h.result.current.reloadDests();
    });
    expect(h.result.current.turnOnPendingNow()).toBe(false);
    expect(h.result.current.turnOnPending).toBe(false);
  });

  it("replaceDest swaps the row with the same id", async () => {
    const h = await loaded();
    act(() => h.result.current.replaceDest({ ...D1, stale: true }));
    expect(h.result.current.dests).toEqual([{ ...D1, stale: true }]);
  });

  it("a destinations load started before a newer reloadDests and answering later is dropped", async () => {
    const h = await loaded();
    const older = deferred();
    destsQ = [() => older.promise, () => dests(D1, D2)];
    let olderApplied: boolean | null = null;
    act(() => {
      void h.result.current.reloadDests().then((ok) => {
        olderApplied = ok;
      });
    });
    await act(async () => {
      expect(await h.result.current.reloadDests()).toBe(true);
    });
    await act(async () => {
      older.resolve(dests(D1));
    });
    expect(olderApplied).toBe(false);
    expect(h.result.current.dests).toEqual([D1, D2]);
  });

  it("a failed reload keeps the list and stays ok, with the failure text", async () => {
    const h = await loaded();
    destsQ = [() => json({ error: "boom" }, 500)];
    await act(async () => {
      expect(await h.result.current.reloadDests()).toBe(false);
    });
    expect(h.result.current.destsStatus).toBe("ok");
    expect(h.result.current.dests).toEqual([D1]);
    expect(h.result.current.destsError).toBe(failureText("generic"));
  });
});
