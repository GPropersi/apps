import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { Birthday, NtfyMode, Settings } from "./api";
import type { KindBusy } from "./kindBusy";
import { effectiveDateRule, inheritedDateRule, ruleSummary } from "./routing";
import { describe, radioKey, RuleCard } from "./RuleCard";
import { dateAdapter, RuleQueue } from "./ruleQueue";
import type { Overlay } from "./ruleQueue";
import type { Track } from "./DetailSections";
import type { RoutingInfo } from "./useRouting";

// The date queue never reads the kind PATCH set; this one is always idle.
const NOT_BUSY: KindBusy = { ids: new Set(), has: () => false, begin: () => undefined, end: () => undefined };

// "{Kind} goes to": where this date's reminders go, plus the disclosure that holds the per-date rule card. Lives inside
// the not-passed branch of Reminders, so a past one-off never renders it.
export function DateRouting({
  b,
  routingInfo,
  linkHeldExtra = false,
  settings,
  disabled,
  track,
  say,
  onGone,
}: {
  b: Birthday;
  routingInfo: RoutingInfo;
  // Detail's own hold while the post re-file routing refetch is pending (`refetch()` does not set `settling`).
  linkHeldExtra?: boolean;
  settings: Settings | null;
  disabled: boolean;
  track: Track;
  say: (message: string) => void;
  // The date no longer exists (not_found on a rule write): Detail shows its not-found panel.
  onGone: () => void;
}) {
  const { status, routing, dests, settling, writingDates, refetch } = routingInfo;
  const hasNtfy = settings?.ntfy === true;
  const [open, setOpen] = useState(false);
  const [overlay, setOverlay] = useState<Overlay | null>(null);
  const [err, setErr] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const focusCard = useRef(false);
  const focusOnOpen = useRef(false);

  const defaultNtfy = settings?.default_ntfy ?? "main";
  const latest = useRef({ routingInfo, disabled, hasNtfy, defaultNtfy, kind: b.kind, say, onGone, track });
  latest.current = { routingInfo, disabled, hasNtfy, defaultNtfy, kind: b.kind, say, onGone, track };

  const [queue] = useState(
    () =>
      new RuleQueue(
        () => {
          const l = latest.current;
          return {
            dests: l.routingInfo.dests,
            routing: l.routingInfo.routing,
            disabled: l.disabled,
            kindBusy: NOT_BUSY,
            writingKinds: l.routingInfo.writingKinds,
            writingDates: l.routingInfo.writingDates,
            passed: false,
            hasNtfy: l.hasNtfy,
            defaultNtfy: l.defaultNtfy,
            // Date cards are not blocked by a default_ntfy PATCH (accepted window).
            defaultWriting: false,
            hook: l.routingInfo,
            kindName: () => l.kind.name,
            // The live saved kind: a re-file changes it while this is mounted.
            dateKind: { id: l.kind.id, name: l.kind.name },
          };
        },
        {
          overlay: (_id, o) => setOverlay(o),
          announce: (message) => latest.current.say(message),
          clearStatus: () => undefined,
          ruleErr: (_id, text) => setErr(text),
          clearAllErrs: () => setErr(""),
          focusCard: () => {
            focusCard.current = true;
          },
          ruleGone: () => latest.current.onGone(),
        },
        {
          ...dateAdapter,
          put: (id, rule) => latest.current.track(() => dateAdapter.put(id, rule)),
          clear: (id) => latest.current.track(() => dateAdapter.clear(id)),
        },
      ),
  );
  useEffect(() => {
    queue.revive();
    return () => queue.dispose();
  }, [queue]);

  // After Open or a Reset: land on the card's checked radio once it has rendered, never pulling focus in from elsewhere.
  useLayoutEffect(() => {
    if (!focusCard.current && !focusOnOpen.current) {
      return;
    }
    focusCard.current = false;
    focusOnOpen.current = false;
    const root = rootRef.current;
    const at = document.activeElement;
    if (root === null || !(at === null || at === document.body || root.contains(at))) {
      return;
    }
    root.querySelector<HTMLInputElement>(`input[name="ntfy-date-${b.id}"]:checked`)?.focus();
  });

  const onNtfy = (value: NtfyMode) => queue.submitRule(b.id, (base) => ({ ntfy: value, destination_ids: base.destination_ids }));
  const onToggle = (destId: number) =>
    queue.submitRule(b.id, (base) => ({
      ntfy: base.ntfy,
      destination_ids: base.destination_ids.includes(destId)
        ? base.destination_ids.filter((x) => x !== destId)
        : [...base.destination_ids, destId],
    }));

  const ready = status === "ok" && routing !== null && dests !== null;
  const shownRule = !ready
    ? null
    : overlay === null
      ? effectiveDateRule(b.id, b.kind.id, routing, dests, defaultNtfy)
      : overlay.t === "rule"
        ? { rule: { ntfy: overlay.rule.ntfy, destination_ids: [...overlay.rule.destination_ids] }, custom: true }
        : { rule: inheritedDateRule(b.kind.id, routing, dests, defaultNtfy), custom: false };
  // The panel never outlives its data: aria-expanded and the panel's presence stay in step.
  useEffect(() => {
    if (!ready) {
      setOpen(false);
    }
  }, [ready]);
  const custom = shownRule !== null && shownRule.custom;
  const titleId = "dt-route-h";

  return (
    <div className="override" role="group" aria-labelledby={titleId} ref={rootRef}>
      <div className="rhead">
        <strong id={titleId}>{custom ? "This date goes to" : `${b.kind.name} goes to`}</strong>
        {ready && <span className="chip">{custom ? "Custom" : "Default"}</span>}
      </div>
      {status === "loading" && <p className="loading">Loading where reminders go&hellip;</p>}
      {status === "failed" && (
        <div role="alert">
          <p>Couldn't load where reminders go.</p>
          <button className="secondary" type="button" onClick={() => void refetch()}>
            Try again
          </button>
        </div>
      )}
      {ready && shownRule !== null && (
        <p className="kindgoes">{ruleSummary(shownRule.rule, dests, hasNtfy, b.kind.name)}</p>
      )}
      {status !== "failed" && (
        <button
          className="secondary"
          type="button"
          disabled={disabled}
          aria-disabled={status === "loading" ? "true" : undefined}
          aria-expanded={open && ready ? "true" : "false"}
          aria-controls="dt-route"
          onClick={() => {
            if (!ready) {
              return;
            }
            focusOnOpen.current = !open;
            setOpen(!open);
          }}
        >
          Choose different places for this date
        </button>
      )}
      {open && ready && shownRule !== null && (
        <div id="dt-route">
          <RuleCard
            name={`ntfy-date-${b.id}`}
            title={<h3>This date</h3>}
            legendSubject="This date"
            topicName={b.kind.name}
            emptyText="No places yet. Add one in Settings under Where reminders go."
            shown={describe(shownRule, dests, hasNtfy, { t: "date" }, true)}
            setupUrl={routing.setup_url}
            linkHeld={settling || linkHeldExtra || writingDates.has(b.id) || overlay?.t === "rule"}
            busy={queue.blocked(b.id)}
            err={err}
            errTestId="routing-err-date"
            onNtfy={onNtfy}
            onToggle={onToggle}
            onReset={() => queue.submitReset(b.id)}
            onKey={(e: KeyboardEvent<HTMLFieldSetElement>) => radioKey(e, () => queue.blocked(b.id), onNtfy)}
          />
        </div>
      )}
    </div>
  );
}
