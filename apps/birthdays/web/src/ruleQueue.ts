import { deleteKindRouting, putKindRouting } from "./api";
import type { Destination, Failure, Routing, Rule } from "./api";
import type { KindBusy } from "./kindBusy";
import { failureText } from "./messages";
import { defaultRule, liveIds } from "./routing";
import type { RoutingInfo } from "./useRouting";

// What a card shows while a write for its kind is not settled: the chosen rule, or a Reset not yet answered.
export type Overlay = { t: "rule"; rule: Rule } | { t: "default" };

type Op = { t: "rule"; rule: Rule } | { t: "reset" };

// The latest props and hook state, read at the moment of each decision (never captured earlier).
export type QueueCtx = {
  dests: Destination[] | null;
  routing: Routing | null;
  disabled: boolean;
  kindBusy: KindBusy;
  writingKinds: ReadonlySet<number>;
  hasNtfy: boolean;
  hook: Pick<RoutingInfo, "beginWrite" | "endWrite" | "adopt" | "dropKindRule">;
  kindName: (kindId: number) => string;
};

// What the queue tells the mounted component. Never called after dispose().
export type QueueUi = {
  overlay: (kindId: number, o: Overlay | null) => void;
  announce: (message: string) => void;
  clearStatus: () => void;
  kindErr: (kindId: number, text: string) => void;
  clearAllErrs: () => void;
  focusCard: (kindId: number) => void;
  kindGone: () => void;
};

type KindState = { inflight: boolean; queued: Op | null; overlay: Overlay | null };

function isSession(f: Failure): boolean {
  return f.kind === "session_expired" || f.kind === "unauthenticated";
}

// The one write entry point for rule changes of a card: a per-kind queue (one request in flight, latest wins) kept
// by RoutingSettings. A request already in flight when the component unmounts still settles through the hook.
export class RuleQueue {
  private kinds = new Map<number, KindState>();
  private disposed = false;
  private sessionDead = false;

  constructor(
    private readonly ctx: () => QueueCtx,
    private readonly ui: QueueUi,
  ) {}

  dispose(): void {
    this.disposed = true;
    for (const st of this.kinds.values()) {
      st.queued = null;
      st.overlay = null;
    }
  }

  revive(): void {
    this.disposed = false;
  }

  private st(kindId: number): KindState {
    let s = this.kinds.get(kindId);
    if (s === undefined) {
      s = { inflight: false, queued: null, overlay: null };
      this.kinds.set(kindId, s);
    }
    return s;
  }

  // True when nothing may be sent for the kind: the list is missing (filtering ids against a missing list would erase
  // them on the server), the screen is locked, the kind is busy with another PATCH, or it is busy with a request this
  // queue did not start (one from before a Settings remount).
  blocked(kindId: number): boolean {
    const c = this.ctx();
    return (
      this.sessionDead ||
      c.dests === null ||
      c.disabled ||
      c.kindBusy.has(kindId) ||
      (c.writingKinds.has(kindId) && !this.st(kindId).inflight)
    );
  }

  // The rule a change is applied to: the pending overlay, else the stored rule, else the default.
  base(kindId: number): Rule | null {
    const c = this.ctx();
    if (c.dests === null) {
      return null;
    }
    const o = this.st(kindId).overlay;
    if (o !== null) {
      return o.t === "rule" ? { ntfy: o.rule.ntfy, destination_ids: [...o.rule.destination_ids] } : this.dflt(c.dests);
    }
    const stored = c.routing?.kind_rules.find((r) => r.kind_id === kindId);
    if (stored !== undefined) {
      return { ntfy: stored.ntfy, destination_ids: [...stored.destination_ids] };
    }
    return this.dflt(c.dests);
  }

  private dflt(dests: Destination[]): Rule {
    const d = defaultRule(dests);
    return { ntfy: d.ntfy, destination_ids: liveIds(d, dests) };
  }

  private clean(rule: Rule, dests: Destination[]): Rule {
    const known = new Set(dests.map((d) => d.id));
    return { ntfy: rule.ntfy, destination_ids: [...new Set(rule.destination_ids)].filter((id) => known.has(id)) };
  }

  // Change a kind's rule: `change` receives the base rule and returns the whole new rule.
  submitRule(kindId: number, change: (base: Rule) => Rule): void {
    if (this.disposed || this.sessionDead || this.blocked(kindId)) {
      return;
    }
    const base = this.base(kindId);
    const dests = this.ctx().dests;
    if (base === null || dests === null) {
      return;
    }
    const rule = this.clean(change(base), dests);
    const st = this.st(kindId);
    st.overlay = { t: "rule", rule };
    this.ui.overlay(kindId, st.overlay);
    this.ui.clearStatus();
    this.ui.kindErr(kindId, "");
    if (st.inflight) {
      st.queued = { t: "rule", rule };
      return;
    }
    void this.send(kindId, { t: "rule", rule });
  }

  // Reset to default: drops a queued PUT, shows Default at once and runs the DELETE after an in-flight request.
  submitReset(kindId: number): void {
    if (this.disposed || this.sessionDead || this.blocked(kindId)) {
      return;
    }
    const st = this.st(kindId);
    if (st.overlay !== null && st.overlay.t === "default") {
      return;
    }
    st.overlay = { t: "default" };
    st.queued = null;
    this.ui.overlay(kindId, st.overlay);
    this.ui.focusCard(kindId);
    this.ui.clearStatus();
    this.ui.kindErr(kindId, "");
    if (st.inflight) {
      st.queued = { t: "reset" };
      return;
    }
    void this.send(kindId, { t: "reset" });
  }

  // Sends one op now. Returns false when the gate refused it (the op and the overlay are then discarded, silently).
  private async send(kindId: number, op: Op): Promise<boolean> {
    const st = this.st(kindId);
    const c = this.ctx();
    if (c.dests === null || c.disabled || c.kindBusy.has(kindId) || this.sessionDead) {
      st.queued = null;
      st.overlay = null;
      if (!this.disposed) {
        this.ui.overlay(kindId, null);
      }
      return false;
    }
    const body: Op = op.t === "rule" ? { t: "rule", rule: this.clean(op.rule, c.dests) } : op;
    const ticket = c.hook.beginWrite(kindId);
    st.inflight = true;
    const res = body.t === "rule" ? await putKindRouting(kindId, body.rule) : await deleteKindRouting(kindId);
    st.inflight = false;
    this.settle(kindId, ticket, body, res);
    return true;
  }

  private settle(
    kindId: number,
    ticket: ReturnType<RoutingInfo["beginWrite"]>,
    op: Op,
    res: Awaited<ReturnType<typeof putKindRouting>> | Awaited<ReturnType<typeof deleteKindRouting>>,
  ): void {
    const st = this.st(kindId);
    const hook = this.ctx().hook;
    if (res.kind !== "ok") {
      st.queued = null;
      st.overlay = null;
      if (isSession(res)) {
        this.sessionDead = true;
        for (const s of this.kinds.values()) {
          s.queued = null;
          s.overlay = null;
        }
        hook.endWrite(ticket, "session", res);
        if (!this.disposed) {
          for (const id of this.kinds.keys()) {
            this.ui.overlay(id, null);
          }
          this.ui.clearAllErrs();
        }
        return;
      }
      if (!this.disposed && !this.sessionDead) {
        const text = failureText(res.kind);
        this.ui.overlay(kindId, null);
        this.ui.announce(text);
        this.ui.kindErr(kindId, text);
        if (op.t === "reset") {
          this.ui.focusCard(kindId);
        }
        if (res.kind === "kind_not_found") {
          this.ui.kindGone();
        }
      }
      hook.endWrite(ticket, "failed");
      return;
    }
    if (op.t === "rule") {
      hook.adopt((res as { kind: "ok"; data: Routing }).data, ticket);
    } else {
      hook.dropKindRule(kindId, ticket);
    }
    const next = st.queued;
    st.queued = null;
    if (next !== null && !this.disposed && !this.sessionDead) {
      void this.send(kindId, next);
    }
    // send() runs synchronously up to its first await: it has either started the request (inflight) or refused it.
    const keep = st.inflight;
    hook.endWrite(ticket, "ok");
    if (this.disposed || this.sessionDead) {
      return;
    }
    this.ui.kindErr(kindId, "");
    if (keep) {
      return;
    }
    st.overlay = null;
    this.ui.overlay(kindId, null);
    const c = this.ctx();
    if (op.t === "reset") {
      this.ui.announce(`${c.kindName(kindId)} is back to default.`);
    } else if (op.rule.ntfy === "own") {
      this.ui.announce(
        c.hasNtfy
          ? `${c.kindName(kindId)} now uses its own topic. Subscribe on the setup page.`
          : `${c.kindName(kindId)} now uses its own topic. It sends nothing until you set up ntfy.`,
      );
    } else {
      this.ui.announce(`${c.kindName(kindId)} saved.`);
    }
  }
}
