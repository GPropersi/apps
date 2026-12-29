import { Fragment, useEffect, useRef } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import type { Kind } from "./api";
import { initials, tintIndex } from "./colors";
import { chipClass, fromText, isPassed, metaText, whenText } from "./format";
import type { Dated } from "./format";
import type { Origin } from "./route";

// `passed` is true only for a passed one-off's row: App then opens the Past section so Back finds the link again.
export type OpenDetail = (e: MouseEvent<HTMLAnchorElement>, id: number, origin: Origin, passed?: boolean) => void;

export function KindBadge({ kind }: { kind: Kind }) {
  return <span className={`chip kind tint${kind.tint}`}>{kind.name}</span>;
}

export function Avatar({ name, big }: { name: string; big?: boolean }) {
  return (
    <span className={`avatar tint${tintIndex(name)}${big ? " big" : ""}`} aria-hidden="true">
      {initials(name)}
    </span>
  );
}

// A " · "-separated line rendered one no-wrap span per phrase (the separator stays on the phrase before it), so a narrow
// screen wraps only between phrases. The text content is unchanged.
export function Phrases({ text }: { text: string }) {
  const parts = text.split(" · ");
  return (
    <>
      {parts.map((p, i) => (
        <Fragment key={i}>
          <span className="nw">{i < parts.length - 1 ? `${p} ·` : p}</span>
          {i < parts.length - 1 ? " " : ""}
        </Fragment>
      ))}
    </>
  );
}

export function Chip({ days }: { days: number }) {
  return <span className={chipClass(days)}>{whenText(days)}</span>;
}

export function Bell() {
  return (
    <>
      <svg
        className="bell"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15L6 16ZM10 21h4" />
      </svg>
      <span className="sr-only">Reminders on</span>
    </>
  );
}

export function Chevron() {
  return (
    <span className="chev" aria-hidden="true">
      &rsaquo;
    </span>
  );
}

// A birthday row: tinted avatar, the name as a real link (its ::after stretches over the whole row), meta line, bell and
// days-until chip. `origin` records which tab the detail was opened from. A passed one-off shows "passed" and no bell;
// a yearly date on a past calendar day (days < 0 but not passed) shows no chip; every other row shows the usual chip.
export function BirthdayRow({
  d,
  origin,
  open,
  select,
}: {
  d: Dated;
  origin: Origin;
  open: OpenDetail;
  select?: { selected: boolean; onToggle: () => void };
}) {
  const from = fromText(d.b);
  const passed = isPassed(d);
  if (select !== undefined) {
    const id = d.b.id;
    return (
      <li className={select.selected ? "selectable on" : "selectable"}>
        <label className="selrow">
          <span className="rowcheck">
            <input
              type="checkbox"
              checked={select.selected}
              onChange={select.onToggle}
              aria-labelledby={`sel-name-${id}`}
              aria-describedby={`sel-meta-${id}`}
            />
          </span>
          <span className="pinfo">
            <span className="name" id={`sel-name-${id}`}>
              {d.b.name}
            </span>
            <span className="meta" id={`sel-meta-${id}`}>
              <KindBadge kind={d.b.kind} /> <Phrases text={metaText(d)} />
            </span>
            {from !== null && <span className="meta">{from}</span>}
          </span>
          {passed ? <span className="chip">passed</span> : d.days >= 0 && <Chip days={d.days} />}
        </label>
      </li>
    );
  }
  return (
    <li>
      <Avatar name={d.b.name} />
      <div className="pinfo">
        <a className="link" href={`#/b/${d.b.id}`} data-bid={d.b.id} onClick={(e) => open(e, d.b.id, origin, passed)}>
          {d.b.name}
        </a>
        <div className="meta">
          <KindBadge kind={d.b.kind} /> <Phrases text={metaText(d)} />
        </div>
        {from !== null && <div className="meta">{from}</div>}
      </div>
      {!passed && d.b.reminder_offsets.length > 0 && <Bell />}
      {passed ? <span className="chip">passed</span> : d.days >= 0 && <Chip days={d.days} />}
      <Chevron />
    </li>
  );
}

export function DatesMark() {
  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5" y="7" width="22" height="20" rx="4" fill="currentColor" fillOpacity=".18" stroke="none" />
      <rect x="5" y="7" width="22" height="20" rx="4" />
      <path d="M5 13h22M11 4v5M21 4v5" />
      <path
        d="m16 15.5 1.4 2.9 3.1.4-2.3 2.2.6 3.1-2.8-1.5-2.8 1.5.6-3.1-2.3-2.2 3.1-.4Z"
        fill="currentColor"
        stroke="none"
      />
    </svg>
  );
}

const ICON_PROPS = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2.2,
  strokeLinecap: "round" as const,
  "aria-hidden": true,
};

export function TabIcon({ tab }: { tab: "add" | "birthdays" | "settings" }) {
  if (tab === "add") {
    return (
      <svg {...ICON_PROPS}>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 8v8M8 12h8" />
      </svg>
    );
  }
  if (tab === "birthdays") {
    return (
      <svg {...ICON_PROPS}>
        <rect x="3" y="5" width="18" height="16" rx="3" />
        <path d="M3 10h18M8 3v4M16 3v4" />
      </svg>
    );
  }
  return (
    <svg {...ICON_PROPS}>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </svg>
  );
}

// The in-page confirm for a destructive action (Delete, Remove from my list, Stop sharing; Settings reuses it). It
// focuses the dismiss button (Cancel, or `cancelLabel`) when it mounts (so a stray Enter cancels) and Escape cancels.
// The owner keeps one confirm state, so mounting a new prompt replaces the old one; give each prompt a distinct `key`
// so focus follows the new dismiss button.
export function ConfirmPrompt({
  question,
  note,
  confirmLabel,
  cancelLabel = "Cancel",
  busy,
  onConfirm,
  onCancel,
  gateBusy = false,
}: {
  question: string;
  note?: string;
  confirmLabel: string;
  // The dismiss button's text; "Cancel" unless the question makes that ambiguous (e.g. "Keep it").
  cancelLabel?: string;
  busy: boolean;
  // Opt-in: while busy the confirm is aria-disabled (still focusable) instead of disabled, and Cancel and Escape do nothing.
  gateBusy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);
  return (
    <div
      className="alert confirm"
      role="group"
      aria-label={question}
      onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          if (!(gateBusy && busy)) {
            onCancel();
          }
        }
      }}
    >
      <strong>{question}</strong>
      {note !== undefined && <span>{note}</span>}
      <div className="row">
        <button
          className="secondary"
          type="button"
          ref={cancelRef}
          onClick={() => {
            if (!(gateBusy && busy)) {
              onCancel();
            }
          }}
        >
          {cancelLabel}
        </button>
        <button
          className="danger"
          type="button"
          disabled={gateBusy ? undefined : busy}
          aria-disabled={gateBusy && busy ? "true" : undefined}
          onClick={() => {
            if (!(gateBusy && busy)) {
              onConfirm();
            }
          }}
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}

// The notice for a reminder with nowhere to go, with a link to Settings.
export function DestinationNotice({ kind }: { kind: "none" | "stale" }) {
  return (
    <p className="hint notice">
      {kind === "stale"
        ? "Your reminder destinations stopped working, so reminders can't be sent. "
        : "Reminders have nowhere to go yet. "}
      <a href="#/settings">{kind === "stale" ? "Check Settings" : "Set up a place to send them in Settings"}</a>.
    </p>
  );
}
