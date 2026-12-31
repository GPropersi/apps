import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent } from "react";
import { postSend, searchRecipients } from "./api";
import type { Failure } from "./api";
import { Combobox } from "./Combobox";
import { Dialog } from "./Dialog";
import { plural } from "./format";
import { failureText, retryText } from "./messages";

export type SendOutcome =
  | { kind: "sent" | "all_skipped"; email: string; created: number; skipped: number }
  | { kind: "closed_error"; failure: Failure };

const FIELD_KINDS: ReadonlySet<Failure["kind"]> = new Set(["invalid_email", "unknown_recipient", "self_send"]);
const CLOSING_KINDS: ReadonlySet<Failure["kind"]> = new Set(["not_found", "empty", "too_many_ids"]);
const SESSION_KINDS: ReadonlySet<Failure["kind"]> = new Set(["session_expired", "unauthenticated"]);

// The visible/announced text of a finished send, for both entry points. `name` is set for a single date.
export function sendResultText(o: Exclude<SendOutcome, { kind: "closed_error" }>, name?: string): string {
  if (name !== undefined) {
    return o.kind === "sent"
      ? `Sent a copy of ${name} to ${o.email}. They'll review it in Dates.`
      : `Nothing sent: ${name} is already linked with ${o.email}.`;
  }
  if (o.kind === "all_skipped") {
    return `Nothing sent: every date was already linked with ${o.email}.`;
  }
  const review = o.created === 1 ? "They'll review it in Dates." : "They'll review them in Dates.";
  const left =
    o.skipped > 0 ? ` ${plural(o.skipped, "date")} already linked with them ${o.skipped === 1 ? "was" : "were"} not sent again.` : "";
  return `Sent ${plural(o.created, "date")} to ${o.email}. ${review}${left}`;
}

// The one send dialog (bulk from select mode, single from a date). `ids` are the owned ids snapshotted by the caller.
// A result that arrives after unmount never touches local state: it goes to the owner through the late callbacks.
export function SendDialog({
  ids,
  sharedCount,
  name,
  onClose,
  onResult,
  onSessionFailure,
  onLate,
  onLateNotFound,
}: {
  ids: number[];
  sharedCount: number;
  name?: string;
  onClose: () => void;
  onResult: (r: SendOutcome) => void;
  onSessionFailure: (f: Failure) => void;
  onLate: (text: string) => void;
  onLateNotFound: (f: Failure) => void;
}) {
  const uid = useId();
  const titleId = `${uid}-t`;
  const leftId = `${uid}-left`;
  const syncId = `${uid}-sync`;
  const fieldErrId = `${uid}-ferr`;
  const alertId = `${uid}-alert`;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [email, setEmail] = useState("");
  const [link, setLink] = useState(true);
  const [busy, setBusy] = useState(false);
  const [fieldErr, setFieldErr] = useState("");
  const [alertText, setAlertText] = useState("");
  const [nonce, setNonce] = useState(0);
  const [note, setNote] = useState("");
  const busyRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const single = name !== undefined;
  const sortedIds = Array.from(new Set(ids)).sort((a, b) => a - b);
  const n = sortedIds.length;
  const what = single ? name : plural(n, "date");
  const title = single ? `Send a copy of ${name}` : n === 0 ? "Send copies" : `Send copies of ${what}`;
  const sendLabel = single ? "Send copy" : n === 0 ? "Send" : `Send ${what}`;
  const leftOut =
    sharedCount > 0
      ? `${plural(sharedCount, "shared date")} left out: only dates you own can be sent.${n === 0 ? " Select at least one of your own dates." : ""}`
      : "";
  const lead = single ? "They get their own copy." : "They get their own copy of each date.";
  const syncText = link
    ? `${lead} Name and date changes don't sync; notes and gift ideas you mark shared stay visible to both of you.`
    : `${lead} Nothing syncs: not name or date changes, notes or gift ideas.`;
  const reviewText = single || n === 1 ? "They'll review it before it's added." : "They'll review the dates before they're added.";
  const noneOwned = n === 0;
  const sendDescribed = alertText !== "" ? alertId : noneOwned && sharedCount > 0 ? leftId : undefined;

  function close() {
    if (!busyRef.current) {
      onClose();
    }
  }

  function showFieldError(text: string) {
    setFieldErr(text);
    inputRef.current?.focus();
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current || noneOwned) {
      return;
    }
    // Clear first and remount the alert elements, so the same text set again is announced again.
    setFieldErr("");
    setAlertText("");
    setNonce((x) => x + 1);
    // A suggestion note from before the send is stale once it ends: never re-announce it after "Sending...".
    setNote("");
    const sentEmail = email.trim();
    if (sentEmail === "") {
      showFieldError(failureText("invalid_email"));
      return;
    }
    const sentLink = link;
    busyRef.current = true;
    setBusy(true);
    const res = await postSend({ ids: sortedIds, email: sentEmail, link: sentLink });
    busyRef.current = false;
    const mounted = mountedRef.current;
    if (res.kind === "ok") {
      const d = res.data;
      const outcome: SendOutcome = {
        kind: d.batchId === null ? "all_skipped" : "sent",
        email: sentEmail,
        created: d.created,
        skipped: d.skipped,
      };
      if (mounted) {
        setBusy(false);
        onResult(outcome);
      } else {
        onLate(sendResultText(outcome, name));
      }
      return;
    }
    if (SESSION_KINDS.has(res.kind)) {
      if (mounted) {
        setBusy(false);
      }
      onSessionFailure(res);
      return;
    }
    const text = retryText(res);
    if (!mounted) {
      onLate(text);
      if (res.kind === "not_found") {
        onLateNotFound(res);
      }
      return;
    }
    setBusy(false);
    if (CLOSING_KINDS.has(res.kind)) {
      onResult({ kind: "closed_error", failure: res });
    } else if (FIELD_KINDS.has(res.kind)) {
      showFieldError(text);
    } else {
      setAlertText(text);
    }
  }

  return (
    <Dialog labelledBy={titleId} describedBy={sharedCount > 0 ? leftId : undefined} initialFocus={inputRef} onClose={close}>
      <h2 id={titleId}>{title}</h2>
      <form noValidate onSubmit={(e) => void submit(e)}>
        {sharedCount > 0 && (
          <p id={leftId} className="hint">
            {leftOut}
          </p>
        )}
        <div className="field">
          <Combobox
            id="send-email"
            label="Send to (email they sign in with)"
            inputRef={inputRef}
            value={email}
            invalid={fieldErr !== ""}
            describedBy={fieldErr !== "" ? fieldErrId : undefined}
            onChange={(v) => {
              setEmail(v);
              setFieldErr("");
            }}
            search={searchRecipients}
            announce={setNote}
            onSessionFailure={onSessionFailure}
          />
          <p key={`f${nonce}`} className="fielderr" id={fieldErrId} role="alert">
            {fieldErr}
          </p>
        </div>
        <label className="check">
          <input type="checkbox" checked={link} aria-describedby={syncId} onChange={(e) => setLink(e.target.checked)} />
          Also share my notes and gift ideas with them
        </label>
        <p id={syncId} className="hint">
          {syncText}
        </p>
        <p className="hint">{reviewText}</p>
        <p key={`a${nonce}`} className="fielderr" id={alertId} role="alert">
          {alertText}
        </p>
        <p className={busy ? "hint" : "sr-only"} role="status">
          {busy ? `Sending ${what}…` : note}
        </p>
        <div className="btns">
          <button
            type="submit"
            aria-disabled={busy || noneOwned ? "true" : undefined}
            aria-describedby={sendDescribed}
          >
            {busy ? "Sending…" : sendLabel}
          </button>
          <button type="button" className="secondary" aria-disabled={busy ? "true" : undefined} onClick={close}>
            Cancel
          </button>
        </div>
      </form>
    </Dialog>
  );
}
