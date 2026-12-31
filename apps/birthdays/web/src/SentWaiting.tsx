import { useEffect, useRef, useState } from "react";
import type { SyntheticEvent } from "react";
import { deleteSentBatch } from "./api";
import type { SentBatch } from "./api";
import { plural } from "./format";
import { sentDate } from "./IncomingReview";
import { failureText } from "./messages";
import { Avatar, ConfirmPrompt } from "./parts";
import { useSent } from "./useSent";

const LOAD_FAILED_TEXT = "Couldn't load what you've sent.";
const EMPTY_TEXT = "Nothing waiting. Dates you send show here until they're added or declined.";

type Confirm = { id: number; n: number };

function summaryText(status: "loading" | "ok" | "failed", n: number): string {
  if (status !== "ok") {
    return "Sent, waiting";
  }
  return `Sent, waiting · ${n === 0 ? "none" : n}`;
}

function rowMeta(row: SentBatch): string {
  return `${plural(row.count, "date")}${row.link ? " · linked" : ""} · sent ${sentDate(row.created_at)}`;
}

function cancelLabel(row: SentBatch): string {
  return `Cancel the send of ${plural(row.count, "date")} to ${row.email}`;
}

function question(row: SentBatch): string {
  return `${cancelLabel(row)}?`;
}

// The sender's "Sent, waiting" disclosure: every send nobody has answered yet, each with a confirmed Cancel. Result and
// failure texts go through `announce`; after the section unmounted they go to `onNotice` instead.
export function SentWaiting({ onNotice, refreshKey = 0 }: { onNotice?: (message: string) => void; refreshKey?: number }) {
  const sent = useSent();
  const { rows, remove, refetch } = sent;
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [statusText, setStatusText] = useState("");
  const [statusVisible, setStatusVisible] = useState(true);
  const [nonce, setNonce] = useState(0);
  const confirmRef = useRef<Confirm | null>(null);
  const confirmCount = useRef(0);
  const busyRef = useRef<number | null>(null);
  const mountedRef = useRef(false);
  const answered = useRef(new Set<number>());
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const focusEmpty = useRef(false);
  const rowsRef = useRef<SentBatch[]>(rows);
  rowsRef.current = rows;
  const buttons = useRef(new Map<number, HTMLButtonElement>());
  const summaryRef = useRef<HTMLElement>(null);
  const emptyRef = useRef<HTMLParagraphElement>(null);
  const callbacks = useRef({ onNotice });
  callbacks.current = { onNotice };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // A send just happened: refetch whatever the load state is (the hook's `seq` guard drops an overtaken response).
  const seenKey = useRef(refreshKey);
  useEffect(() => {
    if (seenKey.current === refreshKey) {
      return;
    }
    seenKey.current = refreshKey;
    void refetch();
  }, [refreshKey, refetch]);

  // `visible` false keeps the text for screen readers only (the confirm prompt already shows its own question).
  function announce(text: string, visible = true) {
    // A collapsed disclosure hides the status region, so its text goes to the tab's notice like an unmounted one.
    if (!mountedRef.current || detailsRef.current?.open === false) {
      if (text !== "") {
        callbacks.current.onNotice?.(text);
      }
      return;
    }
    setStatusVisible(visible);
    setStatusText(text);
    setNonce((n) => n + 1);
  }

  // Focus has already moved; the status is written one frame later so the focus change cannot cut it off.
  function announceLater(text: string) {
    requestAnimationFrame(() => announce(text));
  }

  function closeConfirm() {
    confirmRef.current = null;
    setConfirm(null);
  }

  // A confirmed row that left the list without this client answering it: the confirm closes, the summary takes focus.
  useEffect(() => {
    const c = confirmRef.current;
    if (c !== null && !rows.some((r) => r.id === c.id)) {
      const quiet = answered.current.has(c.id) || busyRef.current === c.id;
      closeConfirm();
      summaryRef.current?.focus();
      if (!quiet) {
        announceLater(failureText("batch_not_found"));
      }
    }
    for (const a of Array.from(answered.current)) {
      if (!rows.some((r) => r.id === a)) {
        answered.current.delete(a);
      }
    }
    if (focusEmpty.current && sent.status === "ok") {
      focusEmpty.current = false;
      if (rows.length === 0) {
        emptyRef.current?.focus();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);

  function openConfirm(row: SentBatch) {
    if (busyRef.current !== null || confirmRef.current?.id === row.id) {
      return;
    }
    confirmCount.current += 1;
    const next = { id: row.id, n: confirmCount.current };
    confirmRef.current = next;
    setConfirm(next);
    announce(`${question(row)} Confirm or cancel.`, false);
  }

  function keepIt(id: number) {
    if (busyRef.current !== null) {
      return;
    }
    closeConfirm();
    buttons.current.get(id)?.focus();
  }

  // The row is answered (cancelled or stale): drop it now and close its confirm, never announce its vanish.
  function retire(id: number) {
    answered.current.add(id);
    remove(id);
    closeConfirm();
  }

  // Focus the next row's Cancel, else the previous row's, else the empty text, computed from the list before removal.
  function focusAfter(id: number) {
    const live = rowsRef.current;
    const i = live.findIndex((r) => r.id === id);
    const near = live[i + 1] ?? live[i - 1];
    if (near === undefined) {
      focusEmpty.current = true;
    } else {
      buttons.current.get(near.id)?.focus();
    }
  }

  function reconcile() {
    if (mountedRef.current) {
      void refetch();
    }
  }

  async function cancelSend(row: SentBatch) {
    if (busyRef.current !== null) {
      return;
    }
    busyRef.current = row.id;
    setBusyId(row.id);
    announce("Cancelling…");
    const res = await deleteSentBatch(row.id);
    busyRef.current = null;
    if (mountedRef.current) {
      setBusyId(null);
    }
    if (res.kind === "ok") {
      if (mountedRef.current) {
        focusAfter(row.id);
      }
      retire(row.id);
      announceLater(`Cancelled the send to ${row.email}.`);
      reconcile();
    } else if (res.kind === "batch_not_found") {
      retire(row.id);
      if (mountedRef.current) {
        summaryRef.current?.focus();
      }
      announceLater(failureText("batch_not_found"));
      reconcile();
    } else {
      announce(failureText(res.kind));
    }
  }

  function onToggle(e: SyntheticEvent<HTMLDetailsElement>) {
    if (e.currentTarget.open) {
      void refetch();
    }
  }

  let body = null;
  if (sent.status === "failed" && sent.failure !== null) {
    const f = sent.failure;
    const session = f.kind === "session_expired" || f.kind === "unauthenticated";
    body = (
      <div data-testid="sent-failed">
        <p className="hint">{session ? failureText(f.kind) : LOAD_FAILED_TEXT}</p>
        <button type="button" className="secondary" onClick={() => void refetch()}>
          Try again
        </button>
      </div>
    );
  } else if (sent.status === "ok" && rows.length === 0) {
    body = (
      <p className="hint empty" ref={emptyRef} tabIndex={-1}>
        {EMPTY_TEXT}
      </p>
    );
  } else if (sent.status === "ok") {
    body = (
      <>
        <p className="hint">Dates you sent that nobody has added or declined yet.</p>
        <ul className="items">
          {rows.map((row) => {
            const busy = busyId === row.id;
            return (
              <li key={row.id}>
                <Avatar name={row.email} />
                <div className="pinfo">
                  <span className="name">{row.email}</span>
                  <span className="meta">{rowMeta(row)}</span>
                </div>
                <button
                  type="button"
                  className="secondary"
                  ref={(el) => {
                    if (el === null) {
                      buttons.current.delete(row.id);
                    } else {
                      buttons.current.set(row.id, el);
                    }
                  }}
                  aria-label={cancelLabel(row)}
                  aria-disabled={busyId !== null ? true : undefined}
                  onClick={() => openConfirm(row)}
                >
                  Cancel
                </button>
                {confirm !== null && confirm.id === row.id && (
                  <ConfirmPrompt
                    key={`cancel:${row.id}:${confirm.n}`}
                    question={question(row)}
                    note="They won't see these dates."
                    confirmLabel="Yes, cancel send"
                    cancelLabel="Keep it"
                    gateBusy
                    busy={busy}
                    onConfirm={() => void cancelSend(row)}
                    onCancel={() => keepIt(row.id)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      </>
    );
  }

  return (
    <details className="sent" ref={detailsRef} onToggle={onToggle}>
      <summary ref={summaryRef}>{summaryText(sent.status, rows.length)}</summary>
      {body}
      <p className={statusVisible ? "status" : "status sr-only"} role="status" aria-live="polite" data-testid="sent-status">
        {statusText === "" ? null : <span key={nonce}>{statusText}</span>}
      </p>
    </details>
  );
}
