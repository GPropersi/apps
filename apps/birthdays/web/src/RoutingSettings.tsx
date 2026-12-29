import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { OTHER_KINDS_ID } from "./api";
import type { DefaultNtfy, Destination, KindWithCount, NtfyMode, Routing } from "./api";
import type { KindBusy } from "./kindBusy";
import { failureText } from "./messages";
import { defaultRule, effectiveRule } from "./routing";
import { describe, radioKey, RuleCard } from "./RuleCard";
import type { Shown } from "./RuleCard";
import { kindAdapter, RuleQueue } from "./ruleQueue";
import type { Overlay } from "./ruleQueue";
import type { RoutingInfo } from "./useRouting";
import { announce } from "./util";

// With more cards than this, the first DIRECT_CARDS render directly and the rest go in "More kinds".
const MAX_DIRECT = 4;
const DIRECT_CARDS = 3;

type Card = { id: number; name: string; tint: number | null };

// How a default_ntfy write ended (SettingsTab owns the write): busy = another default write is in flight.
export type DefaultWrite = { kind: "ok" } | { kind: "busy" } | { kind: "session" } | { kind: "failed"; text: string };

type CardShown = { card: Card; s: Shown };

// The rule a kind's card shows: the pending overlay, else the stored rule, else the default.
function kindShown(
  card: Card,
  routing: Routing,
  dests: Destination[],
  hasNtfy: boolean,
  overlay: Overlay | undefined,
  defaultNtfy: DefaultNtfy,
): CardShown {
  const base =
    overlay === undefined
      ? effectiveRule(card.id, routing, dests, defaultNtfy)
      : overlay.t === "rule"
        ? { rule: { ntfy: overlay.rule.ntfy, destination_ids: [...overlay.rule.destination_ids] }, custom: true }
        : { rule: defaultRule(dests, defaultNtfy), custom: false };
  return { card, s: describe(base, dests, hasNtfy, { t: "kind", name: card.name }, false) };
}

// Settings > Where each kind goes: one routing card per kind plus Other kinds, each editable (writes go through the RuleQueue).
export function RoutingSettings({
  kinds,
  routingInfo,
  hasNtfy,
  defaultNtfy,
  defaultWriting,
  onDefaultNtfy,
  loaded,
  kindBusy,
  disabled,
  refetchKinds,
}: {
  kinds: KindWithCount[];
  routingInfo: RoutingInfo;
  hasNtfy: boolean;
  // The stored default route's ntfy part, and whether a write of it is in flight (state owned by SettingsTab).
  defaultNtfy: DefaultNtfy;
  defaultWriting: boolean;
  onDefaultNtfy: (next: DefaultNtfy) => Promise<DefaultWrite>;
  // False while the settings or the kinds are not loaded: no card renders from a guessed ntfy flag or a missing kind list.
  loaded: boolean;
  kindBusy: KindBusy;
  disabled: boolean;
  refetchKinds: () => Promise<void>;
}) {
  const { status, routing, dests, destsError, settling, writingKinds, refetch } = routingInfo;
  const cards: Card[] = [
    ...kinds.map((k) => ({ id: k.id, name: k.name, tint: k.tint })),
    { id: OTHER_KINDS_ID, name: "Other kinds", tint: null },
  ];

  // Per-card state owned by the write queue: the pending overlay and the failure line. Both are discarded on unmount.
  const [overlays, setOverlays] = useState<ReadonlyMap<number, Overlay>>(new Map());
  const [errs, setErrs] = useState<Readonly<Record<number, string>>>({});
  const [statusText, setStatusText] = useState("");
  const rootRef = useRef<HTMLElement>(null);
  const focusKind = useRef<number | null>(null);
  const latest = useRef({ routingInfo, cards, kindBusy, disabled, hasNtfy, defaultNtfy, defaultWriting, refetchKinds });
  latest.current = { routingInfo, cards, kindBusy, disabled, hasNtfy, defaultNtfy, defaultWriting, refetchKinds };

  const [queue] = useState(
    () =>
      new RuleQueue(
        () => {
          const l = latest.current;
          return {
            dests: l.routingInfo.dests,
            routing: l.routingInfo.routing,
            disabled: l.disabled,
            kindBusy: l.kindBusy,
            writingKinds: l.routingInfo.writingKinds,
            writingDates: l.routingInfo.writingDates,
            passed: false,
            hasNtfy: l.hasNtfy,
            defaultNtfy: l.defaultNtfy,
            defaultWriting: l.defaultWriting,
            hook: l.routingInfo,
            kindName: (id) => l.cards.find((c) => c.id === id)?.name ?? "This kind",
          };
        },
        {
          overlay: (id, o) =>
            setOverlays((m) => {
              const next = new Map(m);
              if (o === null) {
                next.delete(id);
              } else {
                next.set(id, o);
              }
              return next;
            }),
          announce: (message) => announce(setStatusText, message),
          clearStatus: () => setStatusText(""),
          ruleErr: (id, text) => setErrs((e) => (text === "" && e[id] === undefined ? e : { ...e, [id]: text })),
          clearAllErrs: () => setErrs({}),
          focusCard: (id) => {
            focusKind.current = id;
          },
          ruleGone: () => {
            void latest.current.refetchKinds();
            rootRef.current?.querySelector<HTMLElement>("#rk-h")?.focus();
          },
        },
        kindAdapter,
      ),
  );
  useEffect(() => {
    queue.revive();
    return () => queue.dispose();
  }, [queue]);
  // A Reset removes its own button from under the focus: land on the card's checked radio once the card has rendered.
  useLayoutEffect(() => {
    const id = focusKind.current;
    if (id !== null) {
      focusKind.current = null;
      rootRef.current?.querySelector<HTMLInputElement>(`input[name="ntfy-${id}"]:checked`)?.focus();
    }
  });

  const onNtfy = (id: number, value: NtfyMode) =>
    queue.submitRule(id, (b) => ({ ntfy: value, destination_ids: b.destination_ids }));
  const onToggle = (id: number, destId: number) =>
    queue.submitRule(id, (b) => ({
      ntfy: b.ntfy,
      destination_ids: b.destination_ids.includes(destId)
        ? b.destination_ids.filter((x) => x !== destId)
        : [...b.destination_ids, destId],
    }));

  // The default checkbox: never optimistic. The shown value is the stored one, so a failed write leaves it as it was.
  const ruleWriting = writingKinds.size > 0 || routingInfo.writingDates.size > 0 || overlays.size > 0;
  const defaultOff = !loaded || disabled || ruleWriting || !hasNtfy;
  const onDefault = async () => {
    if (defaultOff || defaultWriting) {
      return;
    }
    const next: DefaultNtfy = defaultNtfy === "main" ? "off" : "main";
    const res = await onDefaultNtfy(next);
    if (res.kind === "busy") {
      return;
    }
    setStatusText("");
    if (res.kind === "ok") {
      announce(setStatusText, next === "main" ? "Default sends to ntfy again." : "Default no longer sends to ntfy.");
    } else if (res.kind === "failed") {
      announce(setStatusText, res.text);
    }
  };

  const ready = loaded && status === "ok" && routing !== null && dests !== null;
  const shown = ready ? cards.map((c) => kindShown(c, routing, dests, hasNtfy, overlays.get(c.id), defaultNtfy)) : [];
  const split = shown.length > MAX_DIRECT;
  const direct = split ? shown.slice(0, DIRECT_CARDS) : shown;
  const more = split ? shown.slice(DIRECT_CARDS) : [];
  const moreNowhere = more.some((x) => x.s.nowhere);

  // The group's open state is the user's: it starts open when a card inside has the note, opens when one newly gains
  // it, follows the user's own toggles and is never closed from here.
  const [moreOpen, setMoreOpen] = useState(moreNowhere);
  const hadNowhere = useRef(moreNowhere);
  useEffect(() => {
    if (moreNowhere && !hadNowhere.current) {
      setMoreOpen(true);
    }
    hadNowhere.current = moreNowhere;
  }, [moreNowhere]);

  const card = ({ card: c, s }: CardShown) => (
    <RuleCard
      key={c.id}
      name={`ntfy-${c.id}`}
      title={
        <h3>
          <i className={c.tint === null ? "kdot" : `kdot tint${c.tint}`} aria-hidden="true"></i>
          {c.name}
        </h3>
      }
      legendSubject={c.name}
      topicName={c.name}
      emptyText="No places yet. Add one under Where reminders go."
      shown={s}
      setupUrl={routing === null ? null : routing.setup_url}
      linkHeld={settling || writingKinds.has(c.id) || overlays.get(c.id)?.t === "rule"}
      busy={queue.blocked(c.id)}
      err={errs[c.id] ?? ""}
      errTestId={`routing-err-${c.id}`}
      onNtfy={(v) => onNtfy(c.id, v)}
      onToggle={(d) => onToggle(c.id, d)}
      onReset={() => queue.submitReset(c.id)}
      onKey={(e: KeyboardEvent<HTMLFieldSetElement>) =>
        radioKey(
          e,
          () => queue.blocked(c.id),
          (v) => onNtfy(c.id, v),
        )
      }
    />
  );

  return (
    <section aria-labelledby="rk-h" ref={rootRef}>
      <h2 id="rk-h" tabIndex={-1}>
        Where each kind goes
      </h2>
      <p className="meta">
        Default sends to every place above{defaultNtfy === "main" ? " and the main ntfy topic" : ""}. Change a kind to make
        it Custom. Dates shared with you in someone else's own kind use “Other kinds”.
      </p>
      <div className="defntfy">
        <label>
          <input
            type="checkbox"
            checked={defaultNtfy === "main"}
            disabled={defaultOff}
            aria-disabled={defaultWriting ? "true" : undefined}
            aria-busy={defaultWriting ? "true" : undefined}
            aria-describedby={loaded && !hasNtfy ? "defntfy-hint" : undefined}
            onChange={() => void onDefault()}
          />
          Default also sends to the main ntfy topic
        </label>
        {loaded && !hasNtfy && (
          <p className="meta" id="defntfy-hint">
            Set up ntfy to use this.
          </p>
        )}
      </div>
      {loaded && !hasNtfy && (
        <p className="offnote">You haven't set up ntfy, so ntfy options send nothing yet. Use Set up phone above.</p>
      )}
      {status === "loading" && <p className="loading">Loading&hellip;</p>}
      {status === "failed" && (
        <div className="row">
          <p className="status err">{destsError !== "" ? destsError : failureText("generic")}</p>
          <button className="secondary" type="button" onClick={() => void refetch()}>
            Try again
          </button>
        </div>
      )}
      {ready && (
        <div className="routes">
          {direct.map(card)}
          {split && (
            <details className="morekinds" open={moreOpen} onToggle={(e) => setMoreOpen(e.currentTarget.open)}>
              <summary>More kinds ({more.length})</summary>
              <div className="routes">{more.map(card)}</div>
            </details>
          )}
        </div>
      )}
      <p className="status" role="status" data-testid="routing-status">
        {statusText}
      </p>
    </section>
  );
}
