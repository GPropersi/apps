import type { KeyboardEvent, ReactNode } from "react";
import type { Destination, NtfyMode, Rule } from "./api";
import { destLabel } from "./format";
import { deliverable, isMute } from "./routing";
import { safeHref } from "./util";

export const NTFY_CHOICES: { value: NtfyMode; label: string }[] = [
  { value: "off", label: "No ntfy" },
  { value: "main", label: "Main topic" },
  { value: "own", label: "Own topic" },
];

// What a rule card shows: the chip, the ntfy radio, the destination rows and the note.
export type Shown = {
  custom: boolean;
  ntfy: NtfyMode;
  rows: { id: number; dest: Destination | null; ticked: boolean }[];
  note: string | null;
  nowhere: boolean;
};

// Whose rule the card shows: a kind (named in the note copy) or one date.
export type Subject = { t: "kind"; name: string } | { t: "date" };

// Everything one card shows, derived from the rule to show and the loaded destinations (never called with a missing
// list). `ticksFromRule` (dates only) takes the ticks from the shown rule even while the chip says Default.
export function describe(
  shownRule: { rule: Rule; custom: boolean },
  dests: Destination[],
  hasNtfy: boolean,
  subject: Subject,
  ticksFromRule: boolean,
): Shown {
  const { rule, custom } = shownRule;
  const inRule = new Set(rule.destination_ids);
  const fromRule = custom || ticksFromRule;
  const rows: Shown["rows"] = dests.map((d) => ({ id: d.id, dest: d, ticked: fromRule ? inRule.has(d.id) : !d.stale }));
  const known = new Set(dests.map((d) => d.id));
  for (const id of rule.destination_ids) {
    if (!known.has(id)) {
      rows.push({ id, dest: null, ticked: true });
    }
  }
  let note: string | null = null;
  let nowhere = false;
  if (subject.t === "date" ? isMute(rule) : custom && isMute(rule)) {
    note =
      subject.t === "date"
        ? "Reminders for this date are off: nothing is picked. Choose a place or an ntfy option to turn them back on."
        : `${subject.name} reminders are off: nothing is picked. Choose a place or an ntfy option to turn them back on.`;
  } else if (!deliverable(rule, dests, hasNtfy)) {
    nowhere = true;
    if (subject.t === "date") {
      note =
        rule.destination_ids.length > 0
          ? "Reminders for this date have nowhere to go: the places picked were removed or stopped working."
          : "Reminders for this date have nowhere to go yet. Add a place in Settings or set up ntfy.";
    } else {
      note =
        rule.destination_ids.length > 0
          ? `${subject.name} reminders have nowhere to go: the places picked were removed or stopped working.`
          : `${subject.name} reminders have nowhere to go yet. Add a place above or set up ntfy.`;
    }
  }
  return { custom, ntfy: rule.ntfy, rows, note, nowhere };
}

// Arrow/Home/End on the ntfy radiogroup. `blocked` is read at key time; `onNtfy` receives the chosen mode.
export function radioKey(e: KeyboardEvent<HTMLFieldSetElement>, blocked: () => boolean, onNtfy: (v: NtfyMode) => void): void {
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
  if (at < 0 || blocked()) {
    return;
  }
  const choice = NTFY_CHOICES[to];
  e.currentTarget.querySelector<HTMLInputElement>(`input[value="${choice.value}"]`)?.focus();
  onNtfy(choice.value);
}

export function RuleCard({
  name,
  title,
  legendSubject,
  topicName,
  emptyText,
  shown,
  setupUrl,
  linkHeld,
  busy,
  err,
  errTestId,
  onNtfy,
  onToggle,
  onReset,
  onKey,
}: {
  // The radio-group name.
  name: string;
  title: ReactNode;
  // "{kind}" or "This date": the sr-only legends read "<subject> on ntfy" and "<subject> destinations".
  legendSubject: string;
  // The kind name shown in "Own topic: <b>…</b>" (never "This date").
  topicName: string;
  emptyText: string;
  shown: Shown;
  setupUrl: string | null;
  linkHeld: boolean;
  busy: boolean;
  err: string;
  errTestId: string;
  onNtfy: (value: NtfyMode) => void;
  onToggle: (destId: number) => void;
  onReset: () => void;
  onKey: (e: KeyboardEvent<HTMLFieldSetElement>) => void;
}) {
  const { custom, ntfy, rows, note } = shown;
  const allDests = rows.flatMap((r) => (r.dest === null ? [] : [r.dest]));
  const ad = busy ? true : undefined;
  const href = setupUrl === null ? null : safeHref(setupUrl);
  return (
    <div className="route">
      <div className="rhead">
        {title}
        <span className="chip">{custom ? "Custom" : "Default"}</span>
        {custom && (
          <button className="secondary" type="button" aria-disabled={ad} onClick={onReset}>
            Reset to default
          </button>
        )}
      </div>
      <fieldset className="seg" role="radiogroup" onKeyDown={onKey}>
        <legend className="sr-only">{legendSubject} on ntfy</legend>
        {NTFY_CHOICES.map((c) => (
          <label key={c.value} className={ntfy === c.value ? "on" : undefined}>
            <input
              type="radio"
              name={name}
              value={c.value}
              checked={ntfy === c.value}
              aria-disabled={ad}
              onChange={() => onNtfy(c.value)}
            />
            <span>{c.label}</span>
          </label>
        ))}
      </fieldset>
      {ntfy === "own" && (
        <div className="topic">
          <span>
            Own topic: <b>{topicName}</b>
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
      {rows.length === 0 && <p className="meta">{emptyText}</p>}
      {rows.length > 0 && (
        <fieldset className="rdests">
          <legend className="sr-only">{legendSubject} destinations</legend>
          {rows.map((r) => (
            <label key={r.id} className="check">
              <input type="checkbox" checked={r.ticked} aria-disabled={ad} onChange={() => onToggle(r.id)} />
              <span>
                {r.dest === null ? "Removed destination" : destLabel(r.dest, allDests)}
                {r.dest === null && <span className="meta"> untick to drop it</span>}
                {r.dest !== null && r.dest.stale && <span className="meta"> stopped working</span>}
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {note !== null && <p className="offnote">{note}</p>}
      {err !== "" && (
        <p className="fielderr" data-testid={errTestId}>
          {err}
        </p>
      )}
    </div>
  );
}
