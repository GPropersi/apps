import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { IncomingBatch, IncomingItem } from "./api";
import { MON } from "./dates";
import { plural } from "./format";

// "Dec 24" from an ISO timestamp, in local time.
export function sentDate(createdAt: string): string {
  const d = new Date(createdAt);
  return `${MON[d.getMonth()] ?? ""} ${d.getDate()}`;
}

// The over-cap sentence for a 409 too_many_birthdays; `room` is the server's remaining room, or null when unknown.
export function capText(room: number | null): string {
  if (room === null) {
    return "You don't have room for all of these. Uncheck some, or remove dates first.";
  }
  if (room === 0) {
    return "You have no room for more dates. Remove dates first.";
  }
  return `You have room for ${plural(room, "more date")}. Uncheck some, or remove dates first.`;
}

export function itemDateText(item: IncomingItem): string {
  let text = `${MON[item.month - 1] ?? ""} ${item.day}`;
  if (item.year !== null) {
    text += `, ${item.year}`;
  } else {
    text += " · no year";
  }
  if (!item.yearly) {
    text += " · one-off";
  }
  return text;
}

type Props = {
  batch: IncomingBatch;
  busy: boolean;
  busyText?: string;
  room: number | null;
  capError: boolean;
  errorText: string | null;
  onAdd: (itemIds: number[]) => void;
  onDecline: () => void;
  onClose: () => void;
};

// The inline review checklist for one incoming send. Owns only the checked set; everything else is props.
export function IncomingReview({ batch, busy, busyText = "Adding…", room, capError, errorText, onAdd, onDecline, onClose }: Props) {
  const [checked, setChecked] = useState<ReadonlySet<number>>(() => new Set(batch.items.map((i) => i.id)));
  const headRef = useRef<HTMLHeadingElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const id = batch.id;

  // Focus the heading without the browser's minimal scroll, then bring the whole review to the top of the screen, so the
  // checklist rows sit between its header and the sticky action bar instead of under it.
  useEffect(() => {
    headRef.current?.focus({ preventScroll: true });
    rootRef.current?.scrollIntoView?.({ block: "start" });
  }, []);

  const total = batch.items.length;
  const count = batch.items.filter((i) => checked.has(i.id)).length;
  const overRoom = room !== null && count > room;
  const zero = count === 0;
  // Over the last-known room the reason is always stated, even before another 409 (the cap text wins over errorText).
  const alertText = capError || overRoom ? capText(room) : (errorText ?? "");
  const addBlocked = zero || overRoom || busy;
  const allChecked = count === total;

  const describedBy: string[] = [];
  if (zero) {
    describedBy.push(`review-why-${id}`);
  }
  if (overRoom || alertText !== "") {
    describedBy.push(`review-cap-${id}`);
  }

  function toggle(itemId: number) {
    const next = new Set(checked);
    if (next.has(itemId)) {
      next.delete(itemId);
    } else {
      next.add(itemId);
    }
    setChecked(next);
  }

  function add() {
    if (addBlocked) {
      return;
    }
    onAdd(batch.items.filter((i) => checked.has(i.id)).map((i) => i.id));
  }

  function checkAll() {
    if (!allChecked) {
      setChecked(new Set(batch.items.map((i) => i.id)));
    }
  }

  function uncheckAll() {
    if (!zero) {
      setChecked(new Set());
    }
  }

  function decline() {
    if (!busy) {
      onDecline();
    }
  }

  function close() {
    if (!busy) {
      onClose();
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape" && !busy) {
      onClose();
    }
  }

  const sent = sentDate(batch.created_at);

  return (
    <div className="review" id={`review-${id}`} ref={rootRef} onKeyDown={onKeyDown}>
      <div className="reviewhead">
        <h3 ref={headRef} tabIndex={-1}>
          From {batch.sender_email}
        </h3>
        <p className="hint">
          {batch.link
            ? `Sent ${sent} · linked. Uncheck any you don't want, then add the rest. Notes and gift ideas they mark shared stay visible to both of you.`
            : `Sent ${sent}. Uncheck any you don't want, then add the rest.`}
        </p>
      </div>
      <div className="checkline">
        <span className="count" role="status">
          {count} of {total} checked
        </span>
        <div className="checkbtns">
          <button type="button" className="secondary" aria-disabled={allChecked} onClick={checkAll}>
            Check all
          </button>
          <button type="button" className="secondary" aria-disabled={zero} onClick={uncheckAll}>
            Uncheck all
          </button>
        </div>
      </div>
      <div className="reviewlist">
        <ul className="items selecting">
          {batch.items.map((item) => {
            const on = checked.has(item.id);
            return (
              <li key={item.id} className={on ? "on" : ""}>
                <label className="selrow">
                  <span className="rowcheck">
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() => toggle(item.id)}
                      aria-labelledby={`review-${id}-name-${item.id}`}
                      aria-describedby={`review-${id}-meta-${item.id}`}
                    />
                  </span>
                  <span className="pinfo">
                    <span className="name" id={`review-${id}-name-${item.id}`}>
                      {item.name}
                    </span>
                    <span className="meta" id={`review-${id}-meta-${item.id}`}>
                      <span className="chip kind">{item.kind_name}</span> {itemDateText(item)}
                    </span>
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      </div>
      <div className="reviewbar" role="region" aria-label="Review actions">
        <div role="alert">
          <p className="status err" id={`review-cap-${id}`}>
            {alertText}
          </p>
        </div>
        {zero && (
          <p className="hint" id={`review-why-${id}`}>
            Check at least one date to add.
          </p>
        )}
        <div className="btnline">
          <button type="button" className="secondary" aria-disabled={busy} onClick={decline}>
            Decline all
          </button>
          <button type="button" className="secondary" aria-disabled={busy} onClick={close}>
            Not now
          </button>
        </div>
        <div className="btnline addline">
          <button
            type="button"
            className="primary"
            aria-disabled={addBlocked}
            aria-describedby={describedBy.length > 0 ? describedBy.join(" ") : undefined}
            onClick={add}
          >
            {busy ? busyText : `Add ${count}`}
          </button>
        </div>
      </div>
    </div>
  );
}
