import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getDestinations, getRouting } from "./api";
import type { Destination, Failure, Routing, SessionFail } from "./api";
import { failureText } from "./messages";

export type LoadStatus = "loading" | "ok" | "failed";
export type WriteOutcome = "ok" | "failed" | "session";
// Which rule a write targets: a kind's rule or one date's rule. The two id spaces never share state.
export type RuleKey = { scope: "kind" | "date"; id: number };
// Handed out by beginWrite: the rule key and that key's write sequence number at that moment.
export type WriteTicket = { key: RuleKey; seq: number };

function keyStr(k: RuleKey): string {
  return `${k.scope}:${k.id}`;
}

export type RoutingInfo = {
  status: LoadStatus;
  routing: Routing | null;
  dests: Destination[] | null;
  destsStatus: LoadStatus;
  destsError: string;
  writingKinds: ReadonlySet<number>;
  writingDates: ReadonlySet<number>;
  settling: boolean;
  reloadDests: () => Promise<boolean>;
  addDest: (d: Destination) => void;
  removeDest: (id: number) => void;
  replaceDest: (d: Destination) => void;
  // A saved device name: replaces the row and drops every destinations load still in flight, so an older load cannot
  // bring the old name back.
  renameDest: (d: Destination) => void;
  // The pending Turn on marker. Set by beginTurnOn right after the module succeeds; cleared only when a destinations
  // load that started after settleTurnOn is applied (a failed load leaves it set).
  turnOnPending: boolean;
  turnOnPendingNow: () => boolean;
  // True while the Turn on name PATCH is in flight.
  turnOnPatchingNow: () => boolean;
  beginTurnOn: (patching: boolean) => void;
  settleTurnOn: () => void;
  isRemoved: (id: number) => boolean;
  refetch: () => Promise<void>;
  // Reloads only the routing rules (not the destinations): for a caller that reloads the destinations itself.
  reloadRouting: () => Promise<void>;
  beginWrite: (key: RuleKey) => WriteTicket;
  endWrite: (ticket: WriteTicket, outcome: WriteOutcome, failure?: Failure) => void;
  adopt: (view: Routing, ticket: WriteTicket) => void;
  dropRule: (key: RuleKey, ticket: WriteTicket) => void;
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
  const [writingDates, setWritingDates] = useState<ReadonlySet<number>>(NO_KINDS);
  const [settling, setSettling] = useState(false);

  const routingRef = useRef<Routing | null>(null);
  const destsRef = useRef<Destination[] | null>(null);
  const routingSeq = useRef(0);
  const destsSeq = useRef(0);
  const inflightLoads = useRef(0);
  const settleCount = useRef(0);
  // The routing load started by the most recent last-settle endWrite; only its completion clears `settling`.
  const settleLoad = useRef<number | null>(null);
  // Keyed by "kind:<id>" / "date:<id>": a kind id and a birthday id can be equal and must never share state.
  const keyCounts = useRef(new Map<string, RuleKey & { n: number }>());
  const keySeq = useRef(new Map<string, number>());
  const total = useRef(0);
  // Rows added or removed here, so a destinations load that started earlier cannot undo them.
  const addedRef = useRef<Destination[]>([]);
  // The destinations load sequence number at the moment each row in addedRef was added.
  const addedAt = useRef(new Map<number, number>());
  const removedRef = useRef<Set<number>>(new Set());
  const sessionRef = useRef(onSessionFailure);
  sessionRef.current = onSessionFailure;
  const started = useRef(false);
  // The pending Turn on marker: `pendingRef` is the truth for async readers, `turnOnPending` mirrors it for rendering.
  const [turnOnPending, setTurnOnPending] = useState(false);
  const pendingRef = useRef(false);
  const patchingRef = useRef(false);
  // The destinations load sequence number when the Turn on settled; null while it has not settled.
  const settledSeqRef = useRef<number | null>(null);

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
    inflightLoads.current += 1;
    const res = await getDestinations().finally(() => {
      inflightLoads.current -= 1;
    });
    if (seq !== destsSeq.current) {
      return false;
    }
    if (res.kind === "ok") {
      const rows = res.data.filter((d) => !removedRef.current.has(d.id));
      const extra = addedRef.current.filter((a) => !removedRef.current.has(a.id) && !rows.some((d) => d.id === a.id));
      commitDests([...rows, ...extra]);
      if (pendingRef.current && settledSeqRef.current !== null && seq > settledSeqRef.current) {
        // Same step as the list: a reconcile reading the marker sees the new rows.
        pendingRef.current = false;
        settledSeqRef.current = null;
        setTurnOnPending(false);
      }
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

  const reloadRouting = useCallback(async (): Promise<void> => {
    await loadRouting().done;
  }, [loadRouting]);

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

  const renameDest = useCallback(
    (d: Destination) => {
      replaceDest(d);
      // Loads started before this save settled must not apply: they carry the old name.
      destsSeq.current += 1;
      // A dropped load is replaced, so the list (and a pending Turn on marker) still gets a load that applies.
      if (inflightLoads.current > 0) {
        void reloadDests();
      }
    },
    [replaceDest, reloadDests],
  );

  const turnOnPendingNow = useCallback(() => pendingRef.current, []);
  const turnOnPatchingNow = useCallback(() => patchingRef.current, []);
  const beginTurnOn = useCallback((patching: boolean) => {
    pendingRef.current = true;
    patchingRef.current = patching;
    settledSeqRef.current = null;
    setTurnOnPending(true);
  }, []);
  const settleTurnOn = useCallback(() => {
    patchingRef.current = false;
    settledSeqRef.current = destsSeq.current;
  }, []);

  const isRemoved = useCallback((id: number) => removedRef.current.has(id), []);

  const publishWriting = useCallback(() => {
    const kinds = new Set<number>();
    const dates = new Set<number>();
    for (const e of keyCounts.current.values()) {
      (e.scope === "kind" ? kinds : dates).add(e.id);
    }
    setWritingKinds(kinds.size === 0 ? NO_KINDS : kinds);
    setWritingDates(dates.size === 0 ? NO_KINDS : dates);
  }, []);

  const beginWrite = useCallback(
    (key: RuleKey): WriteTicket => {
      const ks = keyStr(key);
      const seq = (keySeq.current.get(ks) ?? 0) + 1;
      keySeq.current.set(ks, seq);
      keyCounts.current.set(ks, { scope: key.scope, id: key.id, n: (keyCounts.current.get(ks)?.n ?? 0) + 1 });
      total.current += 1;
      settleLoad.current = null;
      publishWriting();
      setSettling(true);
      return { key: { scope: key.scope, id: key.id }, seq };
    },
    [publishWriting],
  );

  const endWrite = useCallback(
    (ticket: WriteTicket, outcome: WriteOutcome, failure?: Failure) => {
      const ks = keyStr(ticket.key);
      const held = keyCounts.current.get(ks);
      if (held === undefined) {
        return;
      }
      const left = held.n - 1;
      if (left <= 0) {
        keyCounts.current.delete(ks);
      } else {
        keyCounts.current.set(ks, { ...held, n: left });
      }
      total.current = Math.max(0, total.current - 1);
      settleCount.current += 1;
      publishWriting();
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
    [loadRouting, reloadDests, publishWriting],
  );

  // Replaces only the ticket's own entry (kind_rules or date_rules), and only while no newer write for that key began.
  const withRule = useCallback(
    (ticket: WriteTicket, next: Routing["kind_rules"][number] | Routing["date_rules"][number] | null) => {
      const cur = routingRef.current;
      if (cur === null || keySeq.current.get(keyStr(ticket.key)) !== ticket.seq) {
        return;
      }
      const id = ticket.key.id;
      if (ticket.key.scope === "kind") {
        const rest = cur.kind_rules.filter((r) => r.kind_id !== id);
        commitRouting({ ...cur, kind_rules: next === null ? rest : [...rest, next as Routing["kind_rules"][number]] });
      } else {
        const rest = cur.date_rules.filter((r) => r.birthday_id !== id);
        commitRouting({ ...cur, date_rules: next === null ? rest : [...rest, next as Routing["date_rules"][number]] });
      }
    },
    [commitRouting],
  );

  const adopt = useCallback(
    (view: Routing, ticket: WriteTicket) => {
      const id = ticket.key.id;
      withRule(
        ticket,
        ticket.key.scope === "kind"
          ? (view.kind_rules.find((r) => r.kind_id === id) ?? null)
          : (view.date_rules.find((r) => r.birthday_id === id) ?? null),
      );
    },
    [withRule],
  );

  const dropRule = useCallback(
    (key: RuleKey, ticket: WriteTicket) => {
      if (key.scope === ticket.key.scope && key.id === ticket.key.id) {
        withRule(ticket, null);
      }
    },
    [withRule],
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
      writingDates,
      settling,
      reloadDests,
      addDest,
      removeDest,
      replaceDest,
      renameDest,
      turnOnPending,
      turnOnPendingNow,
      turnOnPatchingNow,
      beginTurnOn,
      settleTurnOn,
      isRemoved,
      refetch,
      reloadRouting,
      beginWrite,
      endWrite,
      adopt,
      dropRule,
    }),
    [
      status,
      routing,
      dests,
      destsStatus,
      destsError,
      writingKinds,
      writingDates,
      settling,
      reloadDests,
      addDest,
      removeDest,
      replaceDest,
      renameDest,
      turnOnPending,
      turnOnPendingNow,
      turnOnPatchingNow,
      beginTurnOn,
      settleTurnOn,
      isRemoved,
      refetch,
      reloadRouting,
      beginWrite,
      endWrite,
      adopt,
      dropRule,
    ],
  );
}
