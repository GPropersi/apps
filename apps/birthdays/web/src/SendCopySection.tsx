import { useEffect, useRef, useState } from "react";
import type { Failure } from "./api";
import { SendDialog, sendResultText } from "./SendDialog";
import type { SendOutcome } from "./SendDialog";

type After = { say: string | null };

// The date's own "Send a copy" entry: a button that opens the one send dialog for this date. The caller's `fail`
// returns null when the banner or the not-found panel already says it, else the text to announce.
export function SendCopySection({
  id,
  name,
  disabled,
  say,
  fail,
  onNotice,
}: {
  id: number;
  name: string;
  disabled: boolean;
  say: (message: string) => void;
  fail: (f: Failure) => string | null;
  onNotice: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState("");
  const buttonRef = useRef<HTMLButtonElement>(null);
  const openRef = useRef(false);
  const afterClose = useRef<After | null>(null);

  function show() {
    if (disabled || openRef.current) {
      return;
    }
    setStatus("");
    openRef.current = true;
    setOpen(true);
  }

  function close(after: After | null) {
    openRef.current = false;
    afterClose.current = after;
    setOpen(false);
  }

  // Runs once the dialog has really unmounted: the Dialog restores focus to its opener in an effect cleanup, and this
  // effect runs after that cleanup in the same commit, so the focus move here is the last word (Safari does not focus
  // a clicked button, so the Dialog's own restore cannot be relied on). The announcement follows the focus.
  useEffect(() => {
    if (open || afterClose.current === null) {
      return;
    }
    const after = afterClose.current;
    afterClose.current = null;
    buttonRef.current?.focus();
    if (after.say !== null) {
      say(after.say);
    }
  }, [open, say]);

  function onResult(r: SendOutcome) {
    if (r.kind === "closed_error") {
      close({ say: fail(r.failure) });
      return;
    }
    const text = sendResultText(r, name);
    setStatus(text);
    close({ say: text });
  }

  function onSessionFailure(f: Failure) {
    if (!openRef.current) {
      return;
    }
    // Closes the dialog without moving focus: the App's Reload focus stands.
    close(null);
    fail(f);
  }

  return (
    <section aria-labelledby="sc-h">
      <h2 id="sc-h">Send a copy</h2>
      <p className="hint">
        They get their own copy of this date to keep. You choose whether your shared notes and gift ideas go with it.
      </p>
      <div className="row">
        <button className="secondary" type="button" ref={buttonRef} disabled={disabled} onClick={show}>
          Send a copy…
        </button>
      </div>
      {status !== "" && <p className="status added sentcopy">{status}</p>}
      {open && (
        <SendDialog
          ids={[id]}
          sharedCount={0}
          name={name}
          onClose={() => close({ say: null })}
          onResult={onResult}
          onSessionFailure={onSessionFailure}
          onLate={(text) => onNotice(text)}
          onLateNotFound={(f) => void fail(f)}
        />
      )}
    </section>
  );
}
