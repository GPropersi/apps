import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { OTHER_KINDS_ID } from "./api";
import type { Destination, KindWithCount, NtfyMode, Routing } from "./api";
import { destLabel } from "./format";
import type { KindBusy } from "./kindBusy";
import { failureText } from "./messages";
import { defaultRule, deliverable, effectiveRule, isMute } from "./routing";
import { RuleQueue } from "./ruleQueue";
import type { Overlay } from "./ruleQueue";
import type { RoutingInfo } from "./useRouting";
import { announce, safeHref } from "./util";

// With more cards than this, the first DIRECT_CARDS render directly and the rest go in "More kinds".
const MAX_DIRECT = 4;
const DIRECT_CARDS = 3;

const NTFY_CHOICES: { value: NtfyMode; label: string }[] = [
  { value: "off", label: "No ntfy" },
  { value: "main", label: "Main topic" },
  { value: "own", label: "Own topic" },
];

type Card = { id: number; name: string; tint: number | null };

type Shown = {
  card: Card;
  custom: boolean;
  ntfy: NtfyMode;
  rows: { id: number; dest: Destination | null; ticked: boolean }[];
  note: string | null;
  nowhere: boolean;
};

// Everything one card shows, derived from the two loaded lists (never called with a missing list).
function describe(
  card: Card,
  routing: Routing,
  dests: Destination[],
  hasNtfy: boolean,
  overlay: Overlay | undefined,
): Shown {
  const { rule, custom } =
    overlay === undefined
      ? effectiveRule(card.id, routing, dests)
      : overlay.t === "rule"
        ? { rule: { ntfy: overlay.rule.ntfy, destination_ids: [...overlay.rule.destination_ids] }, custom: true }
        : { rule: defaultRule(dests), custom: false };
  const inRule = new Set(rule.destination_ids);
  const rows: Shown["rows"] = dests.map((d) => ({ id: d.id, dest: d, ticked: custom ? inRule.has(d.id) : !d.stale }));
  const known = new Set(dests.map((d) => d.id));
  for (const id of rule.destination_ids) {
    if (!known.has(id)) {
      rows.push({ id, dest: null, ticked: true });
    }
  }
  let note: string | null = null;
  let nowhere = false;
  if (custom && isMute(rule)) {
    note = `${card.name} reminders are off: nothing is picked. Choose a place or an ntfy option to turn them back on.`;
  } else if (!deliverable(rule, dests, hasNtfy)) {
    nowhere = true;
    note =
      rule.destination_ids.length > 0
        ? `${card.name} reminders have nowhere to go: the places picked were removed or stopped working.`
        : `${card.name} reminders have nowhere to go yet. Add a place above or set up ntfy.`;
  }
  return { card, custom, ntfy: rule.ntfy, rows, note, nowhere };
}

type CardActions = {
  onNtfy: (kindId: number, value: NtfyMode) => void;
  onToggle: (kindId: number, destId: number) => void;
  onReset: (kindId: number) => void;
  onKey: (e: KeyboardEvent<HTMLFieldSetElement>, kindId: number) => void;
};

function RouteCard({
  shown,
  setupUrl,
  linkHeld,
  busy,
  err,
  act,
}: {
  shown: Shown;
  setupUrl: string | null;
  linkHeld: boolean;
  busy: boolean;
  err: string;
  act: CardActions;
}) {
  const { card, custom, ntfy, rows, note } = shown;
  const ad = busy ? true : undefined;
  const href = setupUrl === null ? null : safeHref(setupUrl);
  return (
    <div className="route">
      <div className="rhead">
        <h3>
          <i className={card.tint === null ? "kdot" : `kdot tint${card.tint}`} aria-hidden="true"></i>
          {card.name}
        </h3>
        <span className="chip">{custom ? "Custom" : "Default"}</span>
        {custom && (
          <button className="secondary" type="button" aria-disabled={ad} onClick={() => act.onReset(card.id)}>
            Reset to default
          </button>
        )}
      </div>
      <fieldset className="seg" role="radiogroup" onKeyDown={(e) => act.onKey(e, card.id)}>
        <legend className="sr-only">{card.name} on ntfy</legend>
        {NTFY_CHOICES.map((c) => (
          <label key={c.value} className={ntfy === c.value ? "on" : undefined}>
            <input
              type="radio"
              name={`ntfy-${card.id}`}
              value={c.value}
              checked={ntfy === c.value}
              aria-disabled={ad}
              onChange={() => act.onNtfy(card.id, c.value)}
            />
            <span>{c.label}</span>
          </label>
        ))}
      </fieldset>
      {ntfy === "own" && (
        <div className="topic">
          <span>
            Own topic: <b>{card.name}</b>
          </span>
          <span className="meta">Subscribe on your phone, or these reminders won't show up there.</span>
          {!linkHeld && href !== null && (
            <a href={href} target="_blank" rel="noopener noreferrer">
              Subscribe on the setup page
            </a>
          )}
          {!linkHeld && setupUrl === null && <p className="offnote">The own topic sends nothing until you set up ntfy.</p>}
        </div>
      )}
      {rows.length === 0 && <p className="meta">No places yet. Add one under Where reminders go.</p>}
      {rows.length > 0 && (
        <fieldset className="rdests">
          <legend className="sr-only">{card.name} destinations</legend>
          {rows.map((r) => (
            <label key={r.id} className="check">
              <input type="checkbox" checked={r.ticked} aria-disabled={ad} onChange={() => act.onToggle(card.id, r.id)} />
              <span>
                {r.dest === null ? "Removed destination" : destLabel(r.dest)}
                {r.dest === null && <span className="meta"> untick to drop it</span>}
                {r.dest !== null && r.dest.stale && <span className="meta"> stopped working</span>}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {note !== null && <p className="offnote">{note}</p>}
      {err !== "" && (
        <p className="fielderr" data-testid={`routing-err-${card.id}`}>
          {err}
        </p>
      )}
    </div>
  );
}

// Settings > Where each kind goes: one routing card per kind plus Other kinds, each editable (writes go through the RuleQueue).
export function RoutingSettings({
  kinds,
  routingInfo,
  hasNtfy,
  loaded,
  kindBusy,
  disabled,
  refetchKinds,
}: {
  kinds: KindWithCount[];
  routingInfo: RoutingInfo;
  hasNtfy: boolean;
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
  const latest = useRef({ routingInfo, cards, kindBusy, disabled, hasNtfy, refetchKinds });
  latest.current = { routingInfo, cards, kindBusy, disabled, hasNtfy, refetchKinds };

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
            hasNtfy: l.hasNtfy,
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
          kindErr: (id, text) => setErrs((e) => (text === "" && e[id] === undefined ? e : { ...e, [id]: text })),
          clearAllErrs: () => setErrs({}),
          focusCard: (id) => {
            focusKind.current = id;
          },
          kindGone: () => {
            void latest.current.refetchKinds();
            rootRef.current?.querySelector<HTMLElement>("#rk-h")?.focus();
          },
        },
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

  const act: CardActions = {
    onNtfy: (id, value) => queue.submitRule(id, (b) => ({ ntfy: value, destination_ids: b.destination_ids })),
    onToggle: (id, destId) =>
      queue.submitRule(id, (b) => ({
        ntfy: b.ntfy,
        destination_ids: b.destination_ids.includes(destId)
          ? b.destination_ids.filter((x) => x !== destId)
          : [...b.destination_ids, destId],
      })),
    onReset: (id) => queue.submitReset(id),
    onKey: (e, id) => {
      const target = e.target as HTMLInputElement;
      if (target.type !== "radio" || e.altKey || e.ctrlKey || e.metaKey) {
        return;
      }
      const at = NTFY_CHOICES.findIndex((c) => c.value === target.value);
      const last = NTFY_CHOICES.length - 1;
      let to: number;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        to = at === last ? 0 : at + 1;
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        to = at === 0 ? last : at - 1;
      } else if (e.key === "Home") {
        to = 0;
      } else if (e.key === "End") {
        to = last;
      } else {
        return;
      }
      e.preventDefault();
      if (at < 0 || queue.blocked(id)) {
        return;
      }
      const choice = NTFY_CHOICES[to];
      e.currentTarget.querySelector<HTMLInputElement>(`input[value="${choice.value}"]`)?.focus();
      act.onNtfy(id, choice.value);
    },
  };

  const ready = loaded && status === "ok" && routing !== null && dests !== null;
  const shown = ready ? cards.map((c) => describe(c, routing, dests, hasNtfy, overlays.get(c.id))) : [];
  const split = shown.length > MAX_DIRECT;
  const direct = split ? shown.slice(0, DIRECT_CARDS) : shown;
  const more = split ? shown.slice(DIRECT_CARDS) : [];
  const moreNowhere = more.some((s) => s.nowhere);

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

  const card = (s: Shown) => (
    <RouteCard
      key={s.card.id}
      shown={s}
      setupUrl={routing === null ? null : routing.setup_url}
      linkHeld={settling || writingKinds.has(s.card.id) || overlays.get(s.card.id)?.t === "rule"}
      busy={queue.blocked(s.card.id)}
      err={errs[s.card.id] ?? ""}
      act={act}
    />
  );

  return (
    <section aria-labelledby="rk-h" ref={rootRef}>
      <h2 id="rk-h" tabIndex={-1}>
        Where each kind goes
      </h2>
      <p className="meta">
        Default sends to every place above and the main ntfy topic. Change a kind to make it Custom. Dates shared with you in
        someone else's own kind use “Other kinds”.
      </p>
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
