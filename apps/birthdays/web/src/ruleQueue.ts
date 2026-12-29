import { deleteDateRouting, deleteKindRouting, putDateRouting, putKindRouting } from "./api";
import type { ApiResult, DefaultNtfy, Destination, Failure, Routing, Rule } from "./api";
import type { KindBusy } from "./kindBusy";
import { failureText } from "./messages";
import { defaultRule, inheritedDateRule, liveIds } from "./routing";
import type { RoutingInfo, RuleKey } from "./useRouting";

// What a card shows while a write for its rule is not settled: the chosen rule, or a Reset not yet answered.
export type Overlay = { t: "rule"; rule: Rule } | { t: "default" };

type Op = { t: "rule"; rule: Rule } | { t: "reset" };

// The latest props and hook state, read at the moment of each decision (never captured earlier).
export type QueueCtx = {
  dests: Destination[] | null;
  routing: Routing | null;
  disabled: boolean;
  kindBusy: KindBusy;
  writingKinds: ReadonlySet<number>;
  writingDates: ReadonlySet<number>;
  // True while the date is a past one-off (its card is gone): date announcements are skipped.
  passed: boolean;
  hasNtfy: boolean;
  // The stored default route's ntfy part, read at decision time (never captured when a write was queued).
  defaultNtfy: DefaultNtfy;
  // True while a default_ntfy PATCH is in flight: blocked() is true for every id, so no rule write decides with the old default.
  defaultWriting: boolean;
  hook: Pick<RoutingInfo, "beginWrite" | "endWrite" | "adopt" | "dropRule">;
  kindName: (kindId: number) => string;
  // The date queue's live saved kind (a re-file changes it while mounted). Unused by the kind scope.
  dateKind?: { id: number; name: string };
};

// What the queue tells the mounted component. Never called after dispose().
export type QueueUi = {
  overlay: (id: number, o: Overlay | null) => void;
  announce: (message: string) => void;
  clearStatus: () => void;
  ruleErr: (id: number, text: string) => void;
  clearAllErrs: () => void;
  focusCard: (id: number) => void;
  // The rule's owner is gone (kind_not_found for a kind, not_found for a date).
  ruleGone: () => void;
};

// Everything that differs between a kind's rule and one date's rule. Every method reads the ctx given at decision time.
export type ScopeAdapter = {
  scope: RuleKey["scope"];
  put: (id: number, rule: Rule) => Promise<ApiResult<Routing>>;
  clear: (id: number) => Promise<ApiResult<undefined>>;
  stored: (id: number, routing: Routing | null) => Rule | null;
  // What the rule falls back to: the base of a change and what a pending Reset shows.
  inherited: (id: number, c: QueueCtx, dests: Destination[]) => Rule;
  // The writing-set term of blocked(): another queue's request for this id (the queue's own never blocks it).
  busy: (id: number, c: QueueCtx, ownInflight: boolean) => boolean;
  // The gate send() keeps (the kind PATCH busy set; dates have none).
  sendGated: (id: number, c: QueueCtx) => boolean;
  // The announcement for a settled write, or null to say nothing.
  said: (id: number, c: QueueCtx, op: Op) => string | null;
  // Whether a failure announces and shows a field error, and which failure kind means the rule's owner is gone.
  goneCode: "kind_not_found" | "not_found";
  goneIsSilent: boolean;
  // Whether a failure is shown at all (a date that turned past shows nothing).
  failureShown: (c: QueueCtx) => boolean;
};

function dfltLive(dests: Destination[], defaultNtfy: DefaultNtfy): Rule {
  const d = defaultRule(dests, defaultNtfy);
  return { ntfy: d.ntfy, destination_ids: liveIds(d, dests) };
}

export const kindAdapter: ScopeAdapter = {
  scope: "kind",
  put: (id, rule) => putKindRouting(id, rule),
  clear: (id) => deleteKindRouting(id),
  stored: (id, routing) => {
    const r = routing?.kind_rules.find((x) => x.kind_id === id);
    return r === undefined ? null : { ntfy: r.ntfy, destination_ids: [...r.destination_ids] };
  },
  inherited: (_id, c, dests) => dfltLive(dests, c.defaultNtfy),
  busy: (id, c, own) => c.kindBusy.has(id) || (c.writingKinds.has(id) && !own),
  sendGated: (id, c) => c.kindBusy.has(id),
  said: (id, c, op) => {
    if (op.t === "reset") {
      return `${c.kindName(id)} is back to default.`;
    }
    if (op.rule.ntfy === "own") {
      return c.hasNtfy
        ? `${c.kindName(id)} now uses its own topic. Subscribe on the setup page.`
        : `${c.kindName(id)} now uses its own topic. It sends nothing until you set up ntfy.`;
    }
    return `${c.kindName(id)} saved.`;
  },
  goneCode: "kind_not_found",
  goneIsSilent: false,
  failureShown: () => true,
};

export const dateAdapter: ScopeAdapter = {
  scope: "date",
  put: (id, rule) => putDateRouting(id, rule),
  clear: (id) => deleteDateRouting(id),
  stored: (id, routing) => {
    const r = routing?.date_rules.find((x) => x.birthday_id === id);
    return r === undefined ? null : { ntfy: r.ntfy, destination_ids: [...r.destination_ids] };
  },
  inherited: (_id, c, dests) => {
    const kind = c.dateKind;
    if (c.routing === null || kind === undefined) {
      return dfltLive(dests, c.defaultNtfy);
    }
    return inheritedDateRule(kind.id, c.routing, dests, c.defaultNtfy);
  },
  busy: (id, c, own) => c.writingDates.has(id) && !own,
  sendGated: () => false,
  said: (_id, c, op) => {
    if (c.passed) {
      return null;
    }
    if (op.t === "reset") {
      return "This date is back to default.";
    }
    const kind = c.dateKind?.name ?? "";
    if (op.rule.ntfy === "own") {
      return c.hasNtfy
        ? `This date now uses the ${kind} own topic. Subscribe on the setup page.`
        : `This date now uses the ${kind} own topic. It sends nothing until you set up ntfy.`;
    }
    return "This date saved.";
  },
  goneCode: "not_found",
  goneIsSilent: true,
  failureShown: (c) => !c.passed,
};

type RuleState = { inflight: boolean; queued: Op | null; overlay: Overlay | null };

function isSession(f: Failure): boolean {
  return f.kind === "session_expired" || f.kind === "unauthenticated";
}

// The one write entry point for rule changes of a card: a per-id queue (one request in flight, latest wins) kept by
// RoutingSettings (kind scope) or Detail (date scope). A request already in flight when the component unmounts still
// settles through the hook.
export class RuleQueue {
  private rules = new Map<number, RuleState>();
  private disposed = false;
  private sessionDead = false;

  constructor(
    private readonly ctx: () => QueueCtx,
    private readonly ui: QueueUi,
    private readonly adapter: ScopeAdapter = kindAdapter,
  ) {}

  dispose(): void {
    this.disposed = true;
    for (const st of this.rules.values()) {
      st.queued = null;
      st.overlay = null;
    }
  }

  revive(): void {
    this.disposed = false;
  }

  private st(id: number): RuleState {
    let s = this.rules.get(id);
    if (s === undefined) {
      s = { inflight: false, queued: null, overlay: null };
      this.rules.set(id, s);
    }
    return s;
  }

  private key(id: number): RuleKey {
    return { scope: this.adapter.scope, id };
  }

  // True when nothing may be sent for the id: the list is missing (filtering ids against a missing list would erase
  // them on the server), the screen is locked, the id is busy with another request (a kind's PATCH), or it is busy with
  // a request this queue did not start (one from before a remount).
  blocked(id: number): boolean {
    const c = this.ctx();
    return this.sessionDead || c.defaultWriting || c.dests === null || c.disabled || this.adapter.busy(id, c, this.rules.get(id)?.inflight ?? false);
  }

  // The rule a change is applied to: the pending overlay, else the stored rule, else what the rule inherits.
  base(id: number): Rule | null {
    const c = this.ctx();
    if (c.dests === null) {
      return null;
    }
    const o = this.st(id).overlay;
    if (o !== null) {
      return o.t === "rule"
        ? { ntfy: o.rule.ntfy, destination_ids: [...o.rule.destination_ids] }
        : this.adapter.inherited(id, c, c.dests);
    }
    return this.adapter.stored(id, c.routing) ?? this.adapter.inherited(id, c, c.dests);
  }

  private clean(rule: Rule, dests: Destination[]): Rule {
    const known = new Set(dests.map((d) => d.id));
    return { ntfy: rule.ntfy, destination_ids: [...new Set(rule.destination_ids)].filter((id) => known.has(id)) };
  }

  // Change a rule: `change` receives the base rule and returns the whole new rule.
  submitRule(id: number, change: (base: Rule) => Rule): void {
    if (this.disposed || this.sessionDead || this.blocked(id)) {
      return;
    }
    const base = this.base(id);
    const dests = this.ctx().dests;
    if (base === null || dests === null) {
      return;
    }
    const rule = this.clean(change(base), dests);
    const st = this.st(id);
    st.overlay = { t: "rule", rule };
    this.ui.overlay(id, st.overlay);
    this.ui.clearStatus();
    this.ui.ruleErr(id, "");
    if (st.inflight) {
      st.queued = { t: "rule", rule };
      return;
    }
    void this.send(id, { t: "rule", rule });
  }

  // Reset to default: drops a queued PUT, shows Default at once and runs the DELETE after an in-flight request.
  submitReset(id: number): void {
    if (this.disposed || this.sessionDead || this.blocked(id)) {
      return;
    }
    const st = this.st(id);
    if (st.overlay !== null && st.overlay.t === "default") {
      return;
    }
    st.overlay = { t: "default" };
    st.queued = null;
    this.ui.overlay(id, st.overlay);
    this.ui.focusCard(id);
    this.ui.clearStatus();
    this.ui.ruleErr(id, "");
    if (st.inflight) {
      st.queued = { t: "reset" };
      return;
    }
    void this.send(id, { t: "reset" });
  }

  // Sends one op now. Returns false when the gate refused it (the op and the overlay are then discarded, silently).
  // Only the scope's own send gate applies here: settle() starts the queued op before endWrite, so a writing-set check
  // would discard the queued op and break latest-wins.
  private async send(id: number, op: Op): Promise<boolean> {
    const st = this.st(id);
    const c = this.ctx();
    if (c.dests === null || c.disabled || this.adapter.sendGated(id, c) || this.sessionDead) {
      st.queued = null;
      st.overlay = null;
      if (!this.disposed) {
        this.ui.overlay(id, null);
      }
      return false;
    }
    const body: Op = op.t === "rule" ? { t: "rule", rule: this.clean(op.rule, c.dests) } : op;
    const ticket = c.hook.beginWrite(this.key(id));
    st.inflight = true;
    const res = body.t === "rule" ? await this.adapter.put(id, body.rule) : await this.adapter.clear(id);
    st.inflight = false;
    this.settle(id, ticket, body, res);
    return true;
  }

  private settle(
    id: number,
    ticket: ReturnType<RoutingInfo["beginWrite"]>,
    op: Op,
    res: ApiResult<Routing> | ApiResult<undefined>,
  ): void {
    const st = this.st(id);
    const hook = this.ctx().hook;
    if (res.kind !== "ok") {
      st.queued = null;
      st.overlay = null;
      if (isSession(res)) {
        this.sessionDead = true;
        for (const s of this.rules.values()) {
          s.queued = null;
          s.overlay = null;
        }
        hook.endWrite(ticket, "session", res);
        if (!this.disposed) {
          for (const k of this.rules.keys()) {
            this.ui.overlay(k, null);
          }
          this.ui.clearAllErrs();
        }
        return;
      }
      if (!this.disposed && !this.sessionDead) {
        this.ui.overlay(id, null);
        if (res.kind === this.adapter.goneCode && this.adapter.goneIsSilent) {
          // The owner is gone: no announcement, no field error, no focus; the callback routes to the not-found panel.
          hook.endWrite(ticket, "failed");
          this.ui.ruleGone();
          return;
        }
        if (this.adapter.failureShown(this.ctx())) {
          const text = failureText(res.kind);
          this.ui.announce(text);
          this.ui.ruleErr(id, text);
          if (op.t === "reset") {
            this.ui.focusCard(id);
          }
          if (res.kind === this.adapter.goneCode) {
            this.ui.ruleGone();
          }
        }
      }
      hook.endWrite(ticket, "failed");
      return;
    }
    if (op.t === "rule") {
      hook.adopt((res as { kind: "ok"; data: Routing }).data, ticket);
    } else {
      hook.dropRule(this.key(id), ticket);
    }
    const next = st.queued;
    st.queued = null;
    if (next !== null && !this.disposed && !this.sessionDead) {
      void this.send(id, next);
    }
    // send() runs synchronously up to its first await: it has either started the request (inflight) or refused it.
    const keep = st.inflight;
    hook.endWrite(ticket, "ok");
    if (this.disposed || this.sessionDead) {
      return;
    }
    this.ui.ruleErr(id, "");
    if (keep) {
      return;
    }
    st.overlay = null;
    this.ui.overlay(id, null);
    const said = this.adapter.said(id, this.ctx(), op);
    if (said !== null) {
      this.ui.announce(said);
    }
  }
}
