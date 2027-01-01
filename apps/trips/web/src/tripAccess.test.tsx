import { act, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Failure, TripRole } from "./api";
import { ApiContext } from "./apiContext";
import type { Api } from "./apiContext";
import { MSG_LOST_REASON, MSG_ROLE_UNCHANGED,MSG_SIGN_IN_AGAIN, MSG_VIEW_ONLY, MSG_VIEW_ONLY_REASON, sessionText } from "./messages";
import { MessageProvider } from "./messageStore";
import { allows } from "./roles";
import type { AccessAction } from "./roles";
import { TripAccessProvider, useTripAccess } from "./tripAccess";
import type { TripAccess } from "./tripAccess";
import { trip, viewJson } from "./tripsTestKit";

afterEach(() => {
  vi.unstubAllGlobals();
});

const ACTIONS: AccessAction[] = ["edit_plan", "edit_trip", "manage_members", "delete_trip", "add_idea", "mark", "tick"];

describe("allows", () => {
  it("owner allows all, editor plans, trip edits, ideas, marks and ticks, viewer only ideas, marks and ticks", () => {
    expect(ACTIONS.map((a) => allows("owner", a))).toEqual([true, true, true, true, true, true, true]);
    expect(ACTIONS.map((a) => allows("editor", a))).toEqual([true, true, false, false, true, true, true]);
    expect(ACTIONS.map((a) => allows("viewer", a))).toEqual([false, false, false, false, true, true, true]);
    expect(allows("viewer", "tick")).toBe(true);
    expect(allows("viewer", "edit_plan")).toBe(false);
  });

  it("denies an unknown role for every action", () => {
    expect(ACTIONS.map((a) => allows("boss" as TripRole, a))).toEqual([false, false, false, false, false, false, false]);
  });
});

describe("sessionText", () => {
  it("names the sign-in-again text for an expired session, the failure text for an unconfirmed one, null otherwise", () => {
    expect(sessionText({ kind: "session_expired" })).toBe(MSG_SIGN_IN_AGAIN);
    expect(sessionText({ kind: "unauthenticated" })).toContain("confirm");
    expect(sessionText({ kind: "generic" })).toBe(null);
    expect(sessionText({ kind: "role_denied" })).toBe(null);
  });
});

function mountProvider(fetchView: () => Response) {
  vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(fetchView())));
  const said: string[] = [];
  const announced: string[] = [];
  const api: Api = { run: (call) => call(), pageDown: false, signInExpired: false, setNotice: (t: string) => void said.push(t), email: null } as Api;
  const box: { a: TripAccess | null } = { a: null };
  function Probe() {
    box.a = useTripAccess();
    return null;
  }
  render(
    <ApiContext.Provider value={api}>
      <MessageProvider setNotice={(t) => void announced.push(String(t))} routeKey="r">
        <TripAccessProvider>
          <Probe />
        </TripAccessProvider>
      </MessageProvider>
    </ApiContext.Provider>,
  );
  const acc = () => box.a as TripAccess;
  return { acc, said, announced };
}

const ctx = { surface: "page", write: "edit" } as const;
const denied: Failure = { kind: "role_denied" };
const viewAs = (role: TripRole) => () => viewJson({ trip: trip({ id: 1, role }), items: [], types: [], members: [] });

describe("TripAccessProvider", () => {
  it("an unseeded id and a create dialog read ok; roleFor falls back", () => {
    const { acc } = mountProvider(viewAs("owner"));
    expect(acc().access(1, "edit_plan").state).toBe("ok");
    expect(acc().access(null, "edit_plan").state).toBe("ok");
    expect(acc().roleFor(1, "editor")).toBe("editor");
  });

  it("seed stores the role only; a lost flag survives a seed while a dialog is open and clears when none is", () => {
    const { acc } = mountProvider(viewAs("owner"));
    act(() => acc().seed(1, "viewer"));
    expect(acc().access(1, "edit_plan").state).toBe("view_only");
    act(() => acc().seed(1, "owner"));
    expect(acc().access(1, "edit_plan").state).toBe("ok");
    act(() => acc().dialogOpened(1));
    act(() => acc().markLost(1));
    act(() => acc().seed(1, "owner"));
    expect(acc().access(1, "edit_plan").state).toBe("lost");
    act(() => acc().dialogClosed(1));
    expect(acc().access(1, "edit_plan").state).toBe("ok");
    act(() => acc().markLost(1));
    act(() => acc().seed(1, "owner"));
    expect(acc().access(1, "edit_plan").state).toBe("ok");
  });

  it("the last of two open dialogs clears lost, not the first", () => {
    const { acc } = mountProvider(viewAs("owner"));
    act(() => acc().dialogOpened(1));
    act(() => acc().dialogOpened(1));
    act(() => acc().markLost(1));
    act(() => acc().dialogClosed(1));
    expect(acc().access(1, "edit_plan").state).toBe("lost");
    act(() => acc().dialogClosed(1));
    expect(acc().access(1, "edit_plan").state).toBe("ok");
  });

  it("seedList replaces the entries and drops an absent id", () => {
    const { acc } = mountProvider(viewAs("owner"));
    act(() => acc().seed(2, "viewer"));
    act(() => acc().seedList([trip({ id: 1, role: "editor" })]));
    expect(acc().roleFor(1, "viewer")).toBe("editor");
    expect(acc().roleFor(2, "owner")).toBe("owner");
  });

  it("role_denied with the role dropped says view only and stores the new role", async () => {
    const { acc } = mountProvider(viewAs("viewer"));
    let r: unknown = null;
    await act(async () => {
      r = await acc().handle(denied, 1, "edit_plan", ctx);
    });
    expect(r).toEqual({ kind: "access_changed", state: "view_only", message: MSG_VIEW_ONLY_REASON });
    expect(acc().roleFor(1, "owner")).toBe("viewer");
    expect(MSG_VIEW_ONLY_REASON.startsWith(MSG_VIEW_ONLY.slice(0, -1))).toBe(true);
  });

  it("role_denied with the role still allowing the action gives the role-unchanged text", async () => {
    const { acc } = mountProvider(viewAs("editor"));
    let r: unknown = null;
    await act(async () => {
      r = await acc().handle(denied, 1, "edit_plan", ctx);
    });
    expect(r).toEqual({ kind: "access_changed", state: "ok", message: MSG_ROLE_UNCHANGED });
  });

  it("an owner downgraded to editor who fails a delete is not told the trip is view only", async () => {
    const { acc } = mountProvider(viewAs("editor"));
    let r: unknown = null;
    await act(async () => {
      r = await acc().handle(denied, 1, "delete_trip", ctx);
    });
    expect(r).toEqual({ kind: "access_changed", state: "ok", message: MSG_ROLE_UNCHANGED });
    expect(acc().access(1, "edit_trip").state).toBe("ok");
  });

  it("a refetch that is itself role_denied is view only, with one fetch", async () => {
    const { acc } = mountProvider(() => new Response('{"error":"role_denied"}', { status: 403, headers: { "Content-Type": "application/json" } }));
    let r: { state?: string } = {};
    await act(async () => {
      r = (await acc().handle(denied, 1, "edit_plan", ctx)) as { state?: string };
    });
    expect(r.state).toBe("view_only");
    expect((fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(1);
  });

  it("a refetch trip_not_found with a dialog open marks the trip lost and returns the lost reason", async () => {
    const gone = mountProvider(() => new Response('{"error":"trip_not_found"}', { status: 404, headers: { "Content-Type": "application/json" } }));
    act(() => gone.acc().dialogOpened(1));
    let r: unknown = null;
    await act(async () => {
      r = await gone.acc().handle(denied, 1, "edit_plan", ctx);
    });
    expect(r).toEqual({ kind: "access_changed", state: "lost", message: MSG_LOST_REASON });
    expect(gone.acc().access(1, "edit_plan").state).toBe("lost");
  });

  it("a refetch trip_not_found with no dialog open is unhandled and records nothing", async () => {
    const gone = mountProvider(() => new Response('{"error":"trip_not_found"}', { status: 404, headers: { "Content-Type": "application/json" } }));
    await act(async () => {
      expect(await gone.acc().handle(denied, 1, "edit_plan", ctx)).toEqual({ kind: "unhandled" });
    });
    expect(gone.acc().access(1, "edit_plan").state).toBe("ok");
  });

  it("trip_not_found: the page marks lost only with a dialog open, the list only for an edit", async () => {
    const { acc } = mountProvider(viewAs("owner"));
    const nf: Failure = { kind: "trip_not_found" };
    const results: unknown[] = [];
    await act(async () => {
      results.push(await acc().handle(nf, 1, "edit_trip", { surface: "list", write: "delete" }));
      results.push(await acc().handle(nf, 2, "edit_trip", { surface: "list", write: "reload" }));
      results.push(await acc().handle(nf, 3, "edit_plan", { surface: "page", write: "delete" }));
    });
    expect(results).toEqual([{ kind: "unhandled" }, { kind: "unhandled" }, { kind: "unhandled" }]);
    expect([1, 2, 3].map((i) => acc().access(i, "edit_trip").state).join()).toBe("ok,ok,ok");
    act(() => acc().dialogOpened(3));
    await act(async () => {
      results.push(await acc().handle(nf, 1, "edit_trip", { surface: "list", write: "edit" }));
      results.push(await acc().handle(nf, 3, "edit_plan", { surface: "page", write: "delete" }));
    });
    expect(results.slice(3)).toEqual([
      { kind: "access_changed", state: "lost", message: MSG_LOST_REASON },
      { kind: "access_changed", state: "lost", message: MSG_LOST_REASON },
    ]);
    expect([acc().access(1, "edit_trip").state, acc().access(3, "edit_plan").state]).toEqual(["lost", "lost"]);
  });

  it("session failures come back as access_changed with the sign-in text and the unchanged state", async () => {
    const { acc } = mountProvider(viewAs("owner"));
    const results: unknown[] = [];
    await act(async () => {
      results.push(await acc().handle({ kind: "session_expired" }, 1, "edit_plan", ctx));
      results.push(await acc().handle({ kind: "unauthenticated" }, 1, "edit_plan", ctx));
    });
    expect(results[0]).toEqual({ kind: "access_changed", state: "ok", message: MSG_SIGN_IN_AGAIN });
    expect((results[1] as { kind: string }).kind).toBe("access_changed");
    expect(acc().isLost(1)).toBe(false);
  });

  it("isLost reads the lost flag synchronously", () => {
    const { acc } = mountProvider(viewAs("owner"));
    expect(acc().isLost(1)).toBe(false);
    act(() => acc().dialogOpened(1));
    act(() => acc().markLost(1));
    expect(acc().isLost(1)).toBe(true);
  });

  it("a role refetch answering after the screen unmounted says nothing", async () => {
    let release!: (r: Response) => void;
    const pending = new Promise<Response>((r) => {
      release = r;
    });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => pending));
    const said: string[] = [];
    const api: Api = { run: (call) => call(), pageDown: false, signInExpired: false, setNotice: () => undefined, email: null } as Api;
    const box: { a: TripAccess | null } = { a: null };
    function Probe() {
      box.a = useTripAccess();
      return null;
    }
    const { unmount } = render(
      <ApiContext.Provider value={api}>
        <MessageProvider setNotice={(t) => void said.push(String(t))} routeKey="r">
          <TripAccessProvider>
            <Probe />
          </TripAccessProvider>
        </MessageProvider>
      </ApiContext.Provider>,
    );
    const handling = (box.a as TripAccess).handle(denied, 1, "edit_plan", ctx);
    unmount();
    release(viewAs("viewer")());
    await act(async () => {
      await handling;
    });
    expect(said.length).toBe(0);
  });

  it("a stored viewer whose refetch failed is view only, and says so once", async () => {
    const { acc, announced } = mountProvider(() => new Response("boom", { status: 500 }));
    act(() => acc().seed(1, "viewer"));
    let r: { kind?: string; state?: string } = {};
    await act(async () => {
      r = (await acc().handle(denied, 1, "edit_plan", ctx)) as { kind?: string; state?: string };
    });
    expect(r.kind).toBe("access_changed");
    expect(r.state).toBe("view_only");
    expect(announced.filter((t) => t === MSG_VIEW_ONLY).length).toBe(1);
  });

  it("another failure is not handled and other refetch failures keep the dialog open with their text", async () => {
    const { acc } = mountProvider(() => new Response("boom", { status: 500 }));
    await act(async () => {
      expect(await acc().handle({ kind: "generic" }, 1, "edit_plan", ctx)).toEqual({ kind: "unhandled" });
    });
    let r: { kind?: string } = {};
    await act(async () => {
      r = (await acc().handle(denied, 1, "edit_plan", ctx)) as { kind?: string };
    });
    expect(r.kind).toBe("access_changed");
  });
});
