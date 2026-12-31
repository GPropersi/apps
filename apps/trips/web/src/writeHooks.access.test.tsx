// Per-hook access tests: each write hook passes its failures through the shared handler with the right trip id, action and
// context, returns an access_changed result as is, and keeps its old trip_not_found path when the handler leaves it.
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Failure } from "./api";
import { ApiContext } from "./apiContext";
import type { Api } from "./apiContext";
import { MSG_LOST_REASON, MSG_ROLE_UNCHANGED, MSG_TRIP_REFRESHED } from "./messages";
import { MessageProvider } from "./messageStore";
import type { AccessAction } from "./roles";
import { AccessContext } from "./tripAccess";
import type { AccessCtx, AccessResult, TripAccess } from "./tripAccess";
import { trip } from "./tripsTestKit";
import { useItemWrites } from "./useItemWrites";
import { useTripWrites } from "./useTripWrites";
import { useTypeWrites } from "./useTypeWrites";

afterEach(() => {
  vi.unstubAllGlobals();
});

type Call = { kind: string; tripId: number; action: AccessAction; ctx: AccessCtx };

const CHANGED: AccessResult = { kind: "access_changed", state: "ok", message: MSG_ROLE_UNCHANGED };
const UNHANDLED: AccessResult = { kind: "unhandled" };
const LOST: AccessResult = { kind: "access_changed", state: "lost", message: MSG_LOST_REASON };

function setup(status: number, error: string, result: AccessResult) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(JSON.stringify({ error }), { status, headers: { "Content-Type": "application/json" } })),
  );
  const calls: Call[] = [];
  const access: TripAccess = {
    seed: () => undefined,
    seedList: () => undefined,
    markLost: () => undefined,
    dialogOpened: () => undefined,
    dialogClosed: () => undefined,
    isLost: () => false,
    roleFor: (_id, fallback) => fallback,
    access: (_id, _a, fallback) => ({ state: "ok", role: fallback ?? "viewer" }),
    handle: (f: Failure, tripId, action, ctx) => {
      calls.push({ kind: f.kind, tripId, action, ctx });
      return Promise.resolve(result);
    },
  };
  const api: Api = { run: (call) => call(), pageDown: false, signInExpired: false, setNotice: () => undefined, email: null };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ApiContext.Provider value={api}>
      <MessageProvider setNotice={() => undefined} routeKey="r">
        <AccessContext.Provider value={access}>{children}</AccessContext.Provider>
      </MessageProvider>
    </ApiContext.Provider>
  );
  return { calls, wrapper };
}

const ITEM = { id: 5, title: "Walk", version: 2 } as never;
const TYPE = { id: 4, name: "Spa", version: 1 } as never;
const LISBON = trip({ id: 1, name: "Lisbon", version: 3 });

describe("useItemWrites", () => {
  it.each([
    ["edit", { kind: "edit", item: ITEM, input: {} }, "edit"],
    ["delete", { kind: "delete", item: ITEM }, "delete"],
    ["reload", { kind: "reload", item: ITEM }, "reload"],
  ] as const)("role_denied on %s goes to the handler as edit_plan on the page and its access_changed is returned", async (_n, action, write) => {
    const { calls, wrapper } = setup(403, "role_denied", CHANGED);
    const { result } = renderHook(() => useItemWrites({ tripId: 1, onWritten: () => undefined }), { wrapper });
    expect(await result.current.submit(action as never)).toEqual(CHANGED);
    expect(calls).toEqual([{ kind: "role_denied", tripId: 1, action: "edit_plan", ctx: { surface: "page", write } }]);
  });

  it.each([
    ["edit", { kind: "edit", item: ITEM, input: {} }, "edit"],
    ["delete", { kind: "delete", item: ITEM }, "delete"],
    ["reload", { kind: "reload", item: ITEM }, "reload"],
  ] as const)("trip_not_found on %s is offered to the handler and its lost access_changed is returned as is", async (_n, action, write) => {
    const { calls, wrapper } = setup(404, "trip_not_found", LOST);
    const { result } = renderHook(() => useItemWrites({ tripId: 1, onWritten: () => undefined }), { wrapper });
    expect(await result.current.submit(action as never)).toEqual(LOST);
    expect(calls).toEqual([{ kind: "trip_not_found", tripId: 1, action: "edit_plan", ctx: { surface: "page", write } }]);
  });

  it("an unhandled trip_not_found is returned as the failure, never as a gone outcome", async () => {
    const { wrapper } = setup(404, "trip_not_found", UNHANDLED);
    const { result } = renderHook(() => useItemWrites({ tripId: 1, onWritten: () => undefined }), { wrapper });
    expect((await result.current.submit({ kind: "edit", item: ITEM, input: {} } as never)).kind).toBe("trip_not_found");
  });
});

describe("useTypeWrites", () => {
  it.each([
    ["edit", { kind: "edit", type: TYPE, input: {} }, "edit"],
    ["delete", { kind: "delete", type: TYPE }, "delete"],
    ["reload", { kind: "reload", type: TYPE }, "reload"],
  ] as const)("role_denied on %s goes to the handler as edit_plan on the page and its access_changed is returned", async (_n, action, write) => {
    const { calls, wrapper } = setup(403, "role_denied", CHANGED);
    const { result } = renderHook(() => useTypeWrites({ tripId: 1, onWritten: () => undefined }), { wrapper });
    expect(await result.current.submit(action as never)).toEqual(CHANGED);
    expect(calls).toEqual([{ kind: "role_denied", tripId: 1, action: "edit_plan", ctx: { surface: "page", write } }]);
  });

  it.each([
    ["edit", { kind: "edit", type: TYPE, input: {} }, "edit"],
    ["delete", { kind: "delete", type: TYPE }, "delete"],
    ["reload", { kind: "reload", type: TYPE }, "reload"],
  ] as const)("trip_not_found on %s is offered to the handler and its lost access_changed is returned as is", async (_n, action, write) => {
    const { calls, wrapper } = setup(404, "trip_not_found", LOST);
    const { result } = renderHook(() => useTypeWrites({ tripId: 1, onWritten: () => undefined }), { wrapper });
    expect(await result.current.submit(action as never)).toEqual(LOST);
    expect(calls).toEqual([{ kind: "trip_not_found", tripId: 1, action: "edit_plan", ctx: { surface: "page", write } }]);
  });

  it("an unhandled trip_not_found is returned as the failure, never as a gone outcome", async () => {
    const { wrapper } = setup(404, "trip_not_found", UNHANDLED);
    const { result } = renderHook(() => useTypeWrites({ tripId: 1, onWritten: () => undefined }), { wrapper });
    expect((await result.current.submit({ kind: "edit", type: TYPE, input: {} } as never)).kind).toBe("trip_not_found");
  });
});

describe("useTripWrites", () => {
  const actions = [
    ["edit", { kind: "edit", trip: LISBON, input: {} }, "edit_trip"],
    ["delete", { kind: "delete", trip: LISBON }, "delete_trip"],
    ["reload", { kind: "reload", trip: LISBON }, "edit_trip"],
  ] as const;

  it.each(actions)("role_denied on %s (page) asks for the right action and returns access_changed", async (name, action, needed) => {
    const { calls, wrapper } = setup(403, "role_denied", CHANGED);
    const onChanged = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useTripWrites({ surface: "page", onChanged }), { wrapper });
    expect(await result.current.submit(action as never)).toEqual(CHANGED);
    expect(calls).toEqual([{ kind: "role_denied", tripId: 1, action: needed, ctx: { surface: "page", write: name } }]);
    expect(onChanged.mock.calls.length).toBe(0);
  });

  it.each(actions)("trip_not_found on %s (page) is offered to the handler and its lost access_changed is returned, no onChanged", async (name, action, needed) => {
    const { calls, wrapper } = setup(404, "trip_not_found", LOST);
    const onChanged = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useTripWrites({ surface: "page", onChanged }), { wrapper });
    expect(await result.current.submit(action as never)).toEqual(LOST);
    expect(calls).toEqual([{ kind: "trip_not_found", tripId: 1, action: needed, ctx: { surface: "page", write: name } }]);
    expect(onChanged.mock.calls.length).toBe(0);
  });

  it.each(actions)("an unhandled trip_not_found on %s (page) takes the refresh path like the list", async (_name, action) => {
    const { wrapper } = setup(404, "trip_not_found", UNHANDLED);
    const onChanged = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useTripWrites({ surface: "page", onChanged }), { wrapper });
    expect(await result.current.submit(action as never)).toBe(null);
    expect(onChanged.mock.calls.length).toBe(1);
    expect(onChanged.mock.calls[0][0].outcome).toBe("failed");
  });

  it.each(actions)("trip_not_found on %s (list) is offered to the handler with surface list and keeps the refresh path", async (name, action, needed) => {
    const { calls, wrapper } = setup(404, "trip_not_found", UNHANDLED);
    const onChanged = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() => useTripWrites({ surface: "list", onChanged }), { wrapper });
    expect(await result.current.submit(action as never)).toBe(null);
    expect(calls).toEqual([{ kind: "trip_not_found", tripId: 1, action: needed, ctx: { surface: "list", write: name } }]);
    expect(onChanged.mock.calls.length).toBe(1);
    expect(onChanged.mock.calls[0][0].message).toBe(MSG_TRIP_REFRESHED);
    expect(onChanged.mock.calls[0][0].outcome).toBe("failed");
  });
});
