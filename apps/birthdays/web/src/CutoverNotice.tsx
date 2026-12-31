import { useRef, useState } from "react";
import type { RefObject } from "react";
import { postDismissCutoverNotice } from "./api";
import type { CutoverKind, Failure } from "./api";
import { failureText } from "./messages";

export type CutoverState = { kind: CutoverKind; dropped: boolean };

const OWNER_TEXT =
  "Dates you shared are now linked copies: the people you shared them with have their own copy, and shared notes and gift ideas still show for both of you.";
const OWNER_DROPPED_TEXT =
  "Sharing now works with linked copies. Anyone you shared with who had signed in has their own copy, and shared notes and gift ideas still show for both of you.";
const DROPPED_SENTENCE = "Some shares were removed because that person had never signed in. Send them a copy once they have.";
const RECIPIENT_TEXT =
  "Dates shared with you are now your own copies, linked with the owner's. You can edit or delete them, and shared notes and gift ideas still show for both of you.";
const BOTH_RECIPIENT_TEXT = "Dates shared with you are now your own copies, linked with the owner's. You can edit or delete them.";
const LINKED_LINE = "A date that is linked shows who with under Linked with.";
const OPEN_LINE = "Open a date and see Linked with to manage who you share with.";

// The paragraphs for one flagged user, in the mock's order.
export function cutoverParagraphs({ kind, dropped }: CutoverState): string[] {
  if (kind === "recipient") {
    return [RECIPIENT_TEXT, OPEN_LINE];
  }
  const out = [dropped ? OWNER_DROPPED_TEXT : OWNER_TEXT];
  if (dropped) {
    out.push(DROPPED_SENTENCE);
  }
  if (kind === "both") {
    out.push(BOTH_RECIPIENT_TEXT);
  }
  out.push(dropped ? LINKED_LINE : OPEN_LINE);
  return out;
}

function isSessionFailure(f: Failure): boolean {
  return f.kind === "session_expired" || f.kind === "unauthenticated";
}

// The one-time notice about the move from live sharing to linked copies. It lives in App's state, so leaving and
// re-entering the tab does not bring it back once dismissed.
export function CutoverNotice({
  state,
  headingRef,
  onDismissed,
  onNotice,
  onSessionFailure,
}: {
  state: CutoverState;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onDismissed: () => void;
  onNotice: (message: string) => void;
  onSessionFailure: (f: Failure) => void;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function dismiss() {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const res = await postDismissCutoverNotice();
    inFlight.current = false;
    setBusy(false);
    if (res.kind === "ok") {
      const active = document.activeElement;
      if (active === document.body || (active !== null && rootRef.current?.contains(active) === true)) {
        headingRef.current?.focus();
      }
      onDismissed();
      requestAnimationFrame(() => onNotice("Notice dismissed."));
    } else if (isSessionFailure(res)) {
      onSessionFailure(res);
    } else {
      setError(failureText(res.kind));
    }
  }

  return (
    <section className="cutover" aria-labelledby="cutover-h" ref={rootRef}>
      <h3 id="cutover-h">Sharing has changed</h3>
      {cutoverParagraphs(state).map((p) => (
        <p key={p}>{p}</p>
      ))}
      {error !== null && (
        <p className="cutover-error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button className="secondary" type="button" aria-disabled={busy ? "true" : undefined} onClick={() => void dismiss()}>
          Got it
        </button>
      </div>
    </section>
  );
}
