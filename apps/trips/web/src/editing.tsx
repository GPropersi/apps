import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { ConfirmPrompt } from "./parts";

// The slot instruction for each choice view. The heading names the situation, the slot carries the instruction, so the
// two never repeat each other. The type and item dialogs reuse these texts ("it" names the record).
export const CONFLICT_HEADING = "Changed by someone else";
export const DELETED_HEADING = "Deleted by someone else";
export const CONFLICT_INSTRUCTION =
  "Your changes are kept. Choose Keep mine to save them over theirs, or Use theirs to drop them.";
export const DELETED_INSTRUCTION = "Your changes are kept. Choose Keep mine to add it again, or Use theirs to leave it deleted.";
export const DELETE_CONFLICT_INSTRUCTION = "Choose Delete anyway to delete the newer version, or Keep it.";

// "Dirty" is any field differing from the value the dialog opened with (exact string compare, position by position), so
// returning a field to its original value makes the dialog clean again.
export function isDirty(initial: readonly string[], current: readonly string[]): boolean {
  return initial.length !== current.length || initial.some((v, i) => v !== current[i]);
}

export type DiscardGuard = {
  dirty: boolean;
  // True while the discard prompt is up.
  discarding: boolean;
  // Closes at once when clean, else switches to the discard view remembering what asked.
  requestClose: () => void;
  // "Keep editing" / Escape in the prompt: back to the form, focus on the element that asked to close.
  keepEditing: () => void;
  // "Discard": closes.
  discard: () => void;
  // Forgets a pending prompt without moving focus (the dialog is leaving the guarded view).
  reset: () => void;
};

export function useDiscardGuard(initial: readonly string[], current: readonly string[], onClose: () => void): DiscardGuard {
  const dirty = isDirty(initial, current);
  const [discarding, setDiscarding] = useState(false);
  const askerRef = useRef<HTMLElement | null>(null);

  function requestClose() {
    if (discarding) {
      return;
    }
    if (!dirty) {
      onClose();
      return;
    }
    askerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDiscarding(true);
  }

  function keepEditing() {
    flushSync(() => setDiscarding(false));
    const asker = askerRef.current;
    askerRef.current = null;
    if (asker !== null && asker.isConnected) {
      asker.focus();
    }
  }

  function reset() {
    askerRef.current = null;
    setDiscarding(false);
  }

  return { dirty, discarding, requestClose, keepEditing, discard: onClose, reset };
}

export function DiscardPrompt({ onKeepEditing, onDiscard }: { onKeepEditing: () => void; onDiscard: () => void }) {
  return (
    <ConfirmPrompt
      question="Discard changes?"
      note="Your edits haven't been saved."
      confirmLabel="Discard"
      cancelLabel="Keep editing"
      busy={false}
      onConfirm={onDiscard}
      onCancel={onKeepEditing}
    />
  );
}

export type CompareRow = { label: string; yours: string; theirs: string };

// The choice view: a heading that takes focus when the view appears, an optional comparison table and two buttons.
// Escape does nothing here (both choices stay visible and typed input is never discarded silently). It renders as direct
// children of the dialog so the `.alertfirst` ordering puts the slot text right under the heading.
export function ConflictView({
  heading,
  rows,
  note,
  primaryLabel,
  primaryClass,
  secondaryLabel,
  blocked,
  secondaryBlocked,
  describedBy,
  onPrimary,
  onSecondary,
  status,
}: {
  heading: string;
  rows: CompareRow[] | null;
  note?: string;
  primaryLabel: string;
  primaryClass: "primary" | "danger";
  secondaryLabel: string;
  blocked: boolean;
  // The second button sends no request (it only drops the person's own edit), so access changes never disable it: only
  // a request in flight does. Defaults to `blocked`.
  secondaryBlocked?: boolean;
  // The alert slot's id, named by the disabled primary button when the reason is an access change.
  describedBy?: string;
  onPrimary: () => void;
  onSecondary: () => void;
  // The busy status line and Reload button, rendered before the buttons.
  status?: ReactNode;
}) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);
  return (
    <>
      <h3 tabIndex={-1} ref={headingRef}>
        {heading}
      </h3>
      {note !== undefined && <p className="hint">{note}</p>}
      {rows !== null && (
        <table className="compare">
          <caption className="sr-only">Your version and the newer saved version</caption>
          <thead>
            <tr>
              <th scope="col">Field</th>
              <th scope="col">Yours</th>
              <th scope="col">Saved by someone else</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const changed = r.yours !== r.theirs;
              return (
                <tr key={r.label} className={changed ? "diff" : undefined}>
                  <th scope="row">
                    {r.label}
                    {changed && <span className="tag">Changed</span>}
                  </th>
                  <td data-label="Yours">{r.yours}</td>
                  <td data-label="Saved by someone else">{r.theirs}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {status}
      <div className="btns">
        <button
          className={primaryClass}
          type="button"
          aria-disabled={blocked ? "true" : undefined}
          aria-describedby={blocked ? describedBy : undefined}
          onClick={onPrimary}
        >
          {primaryLabel}
        </button>
        <button className="secondary" type="button" aria-disabled={(secondaryBlocked ?? blocked) ? "true" : undefined} onClick={onSecondary}>
          {secondaryLabel}
        </button>
      </div>
    </>
  );
}
