import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getDestinations, getRouting } from "./api";
import type { Destination, Failure, Routing, SessionFail } from "./api";
import { failureText } from "./messages";

export type LoadStatus = "loading" | "ok" | "failed";
export type WriteOutcome = "ok" | "failed" | "session";
// Handed out by beginWrite: the kind and that kind's write sequence number at that moment.
export type WriteTicket = { kindId: number; seq: number };

export type RoutingInfo = {
  status: LoadStatus;
  routing: Routing | null;
  dests: Destination[] | null;
  destsStatus: LoadStatus;
  destsError: string;
  writingKinds: ReadonlySet<number>;
  settling: boolean;
  reloadDests: () => Promise<boolean>;
  addDest: (d: Destination) => void;
  removeDest: (id: number) => void;
  replaceDest: (d: Destination) => void;
  isRemoved: (id: number) => boolean;
  refetch: () => Promise<void>;
  beginWrite: (kindId: number) => WriteTicket;
  endWrite: (ticket: WriteTicket, outcome: WriteOutcome, failure?: Failure) => void;
  adopt: (view: Routing, ticket: WriteTicket) => void;
  dropKindRule: (kindId: number, ticket: WriteTicket) => void;
};

const NO_KINDS: ReadonlySet<number> = new Set();

// Routing rules and the destinations list, owned once by App. `enabled` turns true when /api/me is ok. Every returned
// function keeps one identity for the life of the hook.
export function useRouting(enabled: boolean, onSessionFailure: SessionFail): RoutingInfo {
  const [routing, setRouting] = useState<Routing | null>(null);
  const [dests, setDests] = useState<Destination[] | null>(null);
  const [routingFailed, setRoutingFailed] = useState(false);
  const [destsStatus, setDestsStatus] = useState<LoadStatus>("loading");
  const [destsError, setDestsError] = useState("");
  const [writingKinds, setWritingKinds] = useState<ReadonlySet<number>>(NO_KINDS);
  const [settling, setSettling] = useState(false);

  const routingRef = useRef<Routing | null>(null);
  const destsRef = useRef<Destination[] | null>(null);
  const routingSeq = useRef(0);
  const destsSeq = useRef(0);
  const settleCount = useRef(0);
  // The routing load started by the most recent last-settle endWrite; only its completion clears `settling`.
  const settleLoad = useRef<number | null>(null);
  const kindCounts = useRef(new Map<number, number>());
  const kindSeq = useRef(new Map<number, number>());
  const total = useRef(0);
  // Rows added or removed here, so a destinations load that started earlier cannot undo them.
  const addedRef = useRef<Destination[]>([]);
  // The destinations load sequence number at the moment each row in addedRef was added.
  const addedAt = useRef(new Map<number, number>());
  const removedRef = useRef<Set<number>>(new Set());
  const sessionRef = useRef(onSessionFailure);
  sessionRef.current = onSessionFailure;
  const started = useRef(false);

  const commitRouting = useCallback((next: Routing) => {
    routingRef.current = next;
    setRouting(next);
  }, []);
  const commitDests = useCallback((next: Destination[]) => {
    destsRef.current = next;
    setDests(next);
  }, []);

  // Resolves true only when it applied the loaded rows; false when superseded or failed.
  const reloadDests = useCallback(async (): Promise<boolean> => {
    destsSeq.current += 1;
    const seq = destsSeq.current;
    setDestsError("");
    if (destsRef.current === null) {
      setDestsStatus("loading");
    }
    const res = await getDestinations();
    if (seq !== destsSeq.current) {
      return false;
    }
    if (res.kind === "ok") {
      const rows = res.data.filter((d) => !removedRef.current.has(d.id));
      const extra = addedRef.current.filter((a) => !removedRef.current.has(a.id) && !rows.some((d) => d.id === a.id));
      commitDests([...rows, ...extra]);
      // The server has caught up with an add this load started after: stop re-appending it, so a later delete elsewhere sticks.
      addedRef.current = addedRef.current.filter(
        (a) => !(seq > (addedAt.current.get(a.id) ?? 0) && res.data.some((d) => d.id === a.id)),
      );
      setDestsStatus("ok");
      return true;
    }
    if (!sessionRef.current(res)) {
      setDestsError(failureText(res.kind));
      if (destsRef.current === null) {
        setDestsStatus("failed");
      }
    }
    return false;
  }, [commitDests]);

  const finishRouting = useCallback((id: number) => {
    if (settleLoad.current === id) {
      settleLoad.current = null;
      if (total.current === 0) {
        setSettling(false);
      }
    }
  }, []);

  // Starts one routing load; resolves when it has finished (applied, dropped or failed).
  const loadRouting = useCallback((): { id: number; done: Promise<void> } => {
    routingSeq.current += 1;
    const id = routingSeq.current;
    const settledAt = settleCount.current;
    if (routingRef.current === null) {
      setRoutingFailed(false);
    }
    const done = (async () => {
      const res = await getRouting();
      if (id === routingSeq.current && settledAt === settleCount.current) {
        if (res.kind === "ok") {
          commitRouting(res.data);
          setRoutingFailed(false);
        } else if (!sessionRef.current(res) && routingRef.current === null) {
          setRoutingFailed(true);
        }
      }
      finishRouting(id);
    })();
    return { id, done };
  }, [commitRouting, finishRouting]);

  const refetch = useCallback(async (): Promise<void> => {
    const r = loadRouting();
    await Promise.all([r.done, reloadDests()]);
  }, [loadRouting, reloadDests]);

  useEffect(() => {
    if (!enabled) {
      started.current = false;
    } else if (!started.current) {
      started.current = true;
      void refetch();
    }
  }, [enabled, refetch]);

  const addDest = useCallback(
    (d: Destination) => {
      addedRef.current = [...addedRef.current.filter((a) => a.id !== d.id), d];
      addedAt.current.set(d.id, destsSeq.current);
      removedRef.current.delete(d.id);
      const held = destsRef.current;
      if (held !== null) {
        commitDests(held.some((x) => x.id === d.id) ? held : [...held, d]);
      }
    },
    [commitDests],
  );

  const removeDest = useCallback(
    (id: number) => {
      removedRef.current.add(id);
      addedRef.current = addedRef.current.filter((a) => a.id !== id);
      const held = destsRef.current;
      if (held !== null) {
        commitDests(held.filter((x) => x.id !== id));
      }
    },
    [commitDests],
  );

  const replaceDest = useCallback(
    (d: Destination) => {
      addedRef.current = addedRef.current.map((a) => (a.id === d.id ? d : a));
      const held = destsRef.current;
      if (held !== null) {
        commitDests(held.map((x) => (x.id === d.id ? d : x)));
      }
    },
    [commitDests],
  );

  const isRemoved = useCallback((id: number) => removedRef.current.has(id), []);

  const beginWrite = useCallback((kindId: number): WriteTicket => {
    const seq = (kindSeq.current.get(kindId) ?? 0) + 1;
    kindSeq.current.set(kindId, seq);
    kindCounts.current.set(kindId, (kindCounts.current.get(kindId) ?? 0) + 1);
    total.current += 1;
    settleLoad.current = null;
    setWritingKinds(new Set(kindCounts.current.keys()));
    setSettling(true);
    return { kindId, seq };
  }, []);

  const endWrite = useCallback(
    (ticket: WriteTicket, outcome: WriteOutcome, failure?: Failure) => {
      const held = kindCounts.current.get(ticket.kindId);
      if (held === undefined) {
        return;
      }
      const left = held - 1;
      if (left <= 0) {
        kindCounts.current.delete(ticket.kindId);
      } else {
        kindCounts.current.set(ticket.kindId, left);
      }
      total.current = Math.max(0, total.current - 1);
      settleCount.current += 1;
      setWritingKinds(kindCounts.current.size === 0 ? NO_KINDS : new Set(kindCounts.current.keys()));
      if (outcome === "session") {
        // The caller passes the real failure (session_expired or unauthenticated) so App shows the right page state.
        sessionRef.current(failure ?? { kind: "session_expired" });
        if (total.current === 0) {
          settleLoad.current = null;
          setSettling(false);
        }
        return;
      }
      if (total.current === 0) {
        settleLoad.current = loadRouting().id;
        void reloadDests();
      }
    },
    [loadRouting, reloadDests],
  );

  const withKind = useCallback(
    (ticket: WriteTicket, next: Routing["kind_rules"][number] | null) => {
      const cur = routingRef.current;
      if (cur === null || kindSeq.current.get(ticket.kindId) !== ticket.seq) {
        return;
      }
      const rest = cur.kind_rules.filter((r) => r.kind_id !== ticket.kindId);
      commitRouting({ ...cur, kind_rules: next === null ? rest : [...rest, next] });
    },
    [commitRouting],
  );

  const adopt = useCallback(
    (view: Routing, ticket: WriteTicket) => {
      withKind(ticket, view.kind_rules.find((r) => r.kind_id === ticket.kindId) ?? null);
    },
    [withKind],
  );

  const dropKindRule = useCallback(
    (kindId: number, ticket: WriteTicket) => {
      if (kindId === ticket.kindId) {
        withKind(ticket, null);
      }
    },
    [withKind],
  );

  const status: LoadStatus =
    routing !== null && dests !== null ? "ok" : routingFailed || destsStatus === "failed" ? "failed" : "loading";

  return useMemo(
    () => ({
      status,
      routing,
      dests,
      destsStatus,
      destsError,
      writingKinds,
      settling,
      reloadDests,
      addDest,
      removeDest,
      replaceDest,
      isRemoved,
      refetch,
      beginWrite,
      endWrite,
      adopt,
      dropKindRule,
    }),
    [
      status,
      routing,
      dests,
      destsStatus,
      destsError,
      writingKinds,
      settling,
      reloadDests,
      addDest,
      removeDest,
      replaceDest,
      isRemoved,
      refetch,
      beginWrite,
      endWrite,
      adopt,
      dropKindRule,
    ],
  );
}
