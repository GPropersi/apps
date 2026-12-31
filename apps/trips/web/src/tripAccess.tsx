// The one place that decides what a lost or reduced role means. The provider owns each trip's current role and a `lost`
// flag; whether a dialog is blocked is derived from them (access), never stored. Mounted by the trip page and by the
// trips list, each with its own entries.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { getTrip } from "./api";
import type { Failure, Trip, TripRole } from "./api";
import { useApi } from "./apiContext";
import {
  failureText,
  isSessionFailure,
  MSG_LOST_REASON,
  MSG_ROLE_UNCHANGED,
  MSG_VIEW_ONLY,
  MSG_VIEW_ONLY_REASON,
  sessionText,
} from "./messages";
import { useMessages } from "./messageStore";
import { allows } from "./roles";
import type { AccessAction } from "./roles";

export type AccessState = "ok" | "view_only" | "lost";

// What a dialog shows after a write failed because access changed: it stays open, keeps the typed input and shows
// `message` in its alert slot.
export type AccessChanged = { kind: "access_changed"; state: AccessState; message: string };
export type AccessResult = { kind: "unhandled" } | AccessChanged;
export type AccessCtx = { surface: "page" | "list"; write: "edit" | "delete" | "reload" };

// The dialogs test for this before isFailure/takeFailure, so it never reaches the exhaustive BY_KIND path.
export function isAccessChanged(r: unknown): r is AccessChanged {
  return typeof r === "object" && r !== null && "kind" in r && r.kind === "access_changed";
}

type Entries = { roles: Record<number, TripRole>; lost: Record<number, boolean> };
const EMPTY: Entries = { roles: {}, lost: {} };
const UNHANDLED: AccessResult = { kind: "unhandled" };
const ROLE_UNCHANGED: AccessResult = { kind: "access_changed", state: "ok", message: MSG_ROLE_UNCHANGED };

function withoutLost(lost: Record<number, boolean>, tripId: number): Record<number, boolean> {
  const next = { ...lost };
  delete next[tripId];
  return next;
}

// A trip that is gone. On the trip page a write only comes from an open dialog: with one open the dialog keeps its input
// and `lost` is recorded; with none the caller shows the gone block. On the list only an edit records `lost` (a delete or
// reload there keeps its refresh path).
function notFound(markLost: (tripId: number) => void, isOpen: boolean, tripId: number, ctx: AccessCtx): AccessResult {
  if (ctx.surface === "page" ? isOpen : ctx.write === "edit") {
    markLost(tripId);
    return { kind: "access_changed", state: "lost", message: MSG_LOST_REASON };
  }
  return UNHANDLED;
}

// A session failure leaves the dialog open and usable: the slot says to sign in again and Save stays enabled.
function sessionChanged(f: Failure, state: AccessState): AccessResult {
  return { kind: "access_changed", state, message: sessionText(f) ?? failureText(f.kind) };
}

// The role dropped: say so through the message store and give the dialog its Save-disabled reason.
function viewOnly(say: (text: string) => void): AccessResult {
  say(MSG_VIEW_ONLY);
  return { kind: "access_changed", state: "view_only", message: MSG_VIEW_ONLY_REASON };
}

function stateOf(e: Entries, tripId: number, action: AccessAction): AccessState {
  if (e.lost[tripId] === true) {
    return "lost";
  }
  const role = e.roles[tripId];
  return role !== undefined && !allows(role, action) ? "view_only" : "ok";
}

export type TripAccess = {
  // Stores the role only; clears `lost` when no dialog is open for the trip. Never sets or resets a derived state.
  seed: (tripId: number, role: TripRole) => void;
  // A trips-list load: replaces the entries (an id absent from the load is dropped with its `lost`).
  seedList: (trips: Trip[]) => void;
  markLost: (tripId: number) => void;
  // True while the trip is recorded as lost (read synchronously, so a close handler sees it before the next render).
  isLost: (tripId: number) => boolean;
  dialogOpened: (tripId: number) => void;
  dialogClosed: (tripId: number) => void;
  // The trip's current role: the provider's, else `fallback` (the held trip's or the list row's) for an unseeded id.
  roleFor: (tripId: number, fallback: TripRole) => TripRole;
  // The derived state for a dialog's own action. A dialog with no trip id (create) and an unseeded id read `ok`.
  access: (tripId: number | null, action: AccessAction, fallback?: TripRole) => { state: AccessState; role: TripRole };
  handle: (f: Failure, tripId: number, action: AccessAction, ctx: AccessCtx) => Promise<AccessResult>;
};

// Without a provider nothing is stored and every failure is left to the caller (dialogs rendered alone).
const NO_ACCESS: TripAccess = {
  seed: () => undefined,
  seedList: () => undefined,
  markLost: () => undefined,
  isLost: () => false,
  dialogOpened: () => undefined,
  dialogClosed: () => undefined,
  roleFor: (_id, fallback) => fallback,
  access: (_id, _action, fallback) => ({ state: "ok", role: fallback ?? "viewer" }),
  handle: () => Promise.resolve(UNHANDLED),
};

export const AccessContext = createContext<TripAccess>(NO_ACCESS);

export function useTripAccess(): TripAccess {
  return useContext(AccessContext);
}

export function TripAccessProvider({ children }: { children: ReactNode }) {
  const { run } = useApi();
  const { say } = useMessages();
  const [entries, setEntries] = useState<Entries>(EMPTY);
  const entriesRef = useRef(entries);
  const openRef = useRef(new Map<number, number>());
  const runRef = useRef(run);
  runRef.current = run;
  const sayRef = useRef(say);
  sayRef.current = say;
  // The provider unmounts with the trip screen: a role refetch that answers after that must say nothing.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const sayIfMounted = useCallback((text: string) => {
    if (mountedRef.current) {
      sayRef.current(text);
    }
  }, []);

  // The ref is the synchronous truth (handle reads it right after a refetch); state only triggers the render.
  const update = useCallback((fn: (e: Entries) => Entries) => {
    entriesRef.current = fn(entriesRef.current);
    setEntries(entriesRef.current);
  }, []);

  const isOpen = useCallback((tripId: number) => (openRef.current.get(tripId) ?? 0) > 0, []);

  const seed = useCallback(
    (tripId: number, role: TripRole) => {
      update((e) => ({ roles: { ...e.roles, [tripId]: role }, lost: isOpen(tripId) ? e.lost : withoutLost(e.lost, tripId) }));
    },
    [update, isOpen],
  );

  const seedList = useCallback(
    (trips: Trip[]) => {
      update((e) => {
        const roles: Record<number, TripRole> = {};
        const lost: Record<number, boolean> = {};
        for (const t of trips) {
          roles[t.id] = t.role;
          if (isOpen(t.id) && e.lost[t.id] === true) {
            lost[t.id] = true;
          }
        }
        return { roles, lost };
      });
    },
    [update, isOpen],
  );

  const markLost = useCallback(
    (tripId: number) => {
      update((e) => ({ ...e, lost: { ...e.lost, [tripId]: true } }));
    },
    [update],
  );

  const dialogOpened = useCallback((tripId: number) => {
    openRef.current.set(tripId, (openRef.current.get(tripId) ?? 0) + 1);
  }, []);

  const dialogClosed = useCallback(
    (tripId: number) => {
      const n = (openRef.current.get(tripId) ?? 0) - 1;
      if (n > 0) {
        openRef.current.set(tripId, n);
        return;
      }
      openRef.current.delete(tripId);
      if (entriesRef.current.lost[tripId] === true) {
        update((e) => ({ ...e, lost: withoutLost(e.lost, tripId) }));
      }
    },
    [update],
  );

  const isLost = useCallback((tripId: number) => entriesRef.current.lost[tripId] === true, []);

  const roleFor = useCallback((tripId: number, fallback: TripRole) => entries.roles[tripId] ?? fallback, [entries]);

  const access = useCallback(
    (tripId: number | null, action: AccessAction, fallback?: TripRole) => {
      const role = (tripId === null ? undefined : entries.roles[tripId]) ?? fallback ?? "viewer";
      return { state: tripId === null ? ("ok" as const) : stateOf(entries, tripId, action), role };
    },
    [entries],
  );

  const handle = useCallback(
    async (f: Failure, tripId: number, action: AccessAction, ctx: AccessCtx): Promise<AccessResult> => {
      if (f.kind === "trip_not_found") {
        return notFound(markLost, isOpen(tripId), tripId, ctx);
      }
      if (isSessionFailure(f)) {
        return sessionChanged(f, stateOf(entriesRef.current, tripId, action));
      }
      if (f.kind !== "role_denied") {
        return UNHANDLED;
      }
      // Exactly one refetch per role_denied; its own role_denied is treated as the role dropped, so a failing write can
      // never retrigger a loop.
      const res = await runRef.current(() => getTrip(tripId));
      if (res.kind === "ok") {
        const role = res.data.trip.role;
        update((e) => ({ ...e, roles: { ...e.roles, [tripId]: role } }));
        // View only means the role can no longer edit at all; an editor refused a delete-only action still can edit.
        return allows(role, action) || allows(role, "edit_plan") ? ROLE_UNCHANGED : viewOnly(sayIfMounted);
      }
      if (res.kind === "trip_not_found") {
        return notFound(markLost, isOpen(tripId), tripId, ctx);
      }
      if (res.kind === "role_denied") {
        update((e) => ({ ...e, roles: { ...e.roles, [tripId]: "viewer" } }));
        return viewOnly(sayIfMounted);
      }
      // The refetch itself failed. When the stored role is already a viewer's, the result is `view_only` and the person
      // must still be told once (a caller never posts anything for that state).
      const state = stateOf(entriesRef.current, tripId, action);
      if (state === "view_only") {
        sayIfMounted(MSG_VIEW_ONLY);
      }
      if (isSessionFailure(res)) {
        return sessionChanged(res, state);
      }
      return { kind: "access_changed", state, message: failureText(res.kind) };
    },
    [update, markLost, isOpen, sayIfMounted],
  );

  const value = useMemo<TripAccess>(
    () => ({ seed, seedList, markLost, isLost, dialogOpened, dialogClosed, roleFor, access, handle }),
    [seed, seedList, markLost, isLost, dialogOpened, dialogClosed, roleFor, access, handle],
  );
  return <AccessContext.Provider value={value}>{children}</AccessContext.Provider>;
}
