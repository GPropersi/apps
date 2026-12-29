import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { postAcceptIncoming, postDeclineIncoming } from "./api";
import type { AcceptResult, ApiResult, Failure, IncomingBatch } from "./api";
import { plural } from "./format";
import { capText, IncomingReview, sentDate } from "./IncomingReview";
import { failureText } from "./messages";
import { Avatar } from "./parts";
import { useIncoming } from "./useIncoming";

const LOAD_FAILED_TEXT = "Couldn't check for dates sent to you.";
const MAX_CARDS = 3;

// The open review's per-batch state. Only one batch is in review at a time, so one record keyed by its id holds it.
type ReviewState = { id: number; room: number | null; capError: boolean; errorText: string | null };

function openState(id: number): ReviewState {
  return { id, room: null, capError: false, errorText: null };
}

function acceptedText(batch: IncomingBatch, res: AcceptResult): string {
  let text = `Added ${plural(res.created, "date")} from ${batch.sender_email}.`;
  if (res.unlinked === 1) {
    text += " 1 copy was added unlinked because the sender left the group.";
  } else if (res.unlinked > 1) {
    text += ` ${res.unlinked} copies were added unlinked because the sender left the group.`;
  }
  return text;
}

function declinedText(batch: IncomingBatch): string {
  return `Declined ${plural(batch.items.length, "date")} from ${batch.sender_email}.`;
}

function cardMeta(batch: IncomingBatch): string {
  return `${sentDate(batch.created_at)}${batch.link ? " · linked" : ""} · review before they're added`;
}

// A failure that arrives after the review is gone: the over-cap sentence for a 409, else the failure's own text.
function lateFailureText(f: Failure): string {
  return f.kind === "too_many_birthdays" ? capText(f.room ?? null) : failureText(f.kind);
}

type Props = {
  headingRef: RefObject<HTMLHeadingElement | null>;
  onDatesAdded: () => void;
  onBeforeReview: () => void;
  onReviewOpenChange: (open: boolean) => void;
  onNotice?: (message: string) => void;
};

// The "X sent you N dates" cards on the Dates tab, each opening an inline review. Result and failure texts go through
// `announce`; after the section unmounted they go to `onNotice` instead.
export function IncomingSection({ headingRef, onDatesAdded, onBeforeReview, onReviewOpenChange, onNotice }: Props) {
  const incoming = useIncoming();
  const { batches, remove, refetch } = incoming;
  const [review, setReview] = useState<ReviewState | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [busyText, setBusyText] = useState("Adding…");
  const [expanded, setExpanded] = useState(false);
  const [statusText, setStatusText] = useState("");
  const [nonce, setNonce] = useState(0);
  const reviewIdRef = useRef<number | null>(null);
  const busyRef = useRef<number | null>(null);
  const mountedRef = useRef(false);
  const answered = useRef(new Set<number>());
  const buttons = useRef(new Map<number, HTMLButtonElement>());
  const summaryRef = useRef<HTMLButtonElement>(null);
  const callbacks = useRef({ onReviewOpenChange, onNotice, onDatesAdded });
  callbacks.current = { onReviewOpenChange, onNotice, onDatesAdded };
  const collapsed = batches.length > MAX_CARDS;
  const showCards = !collapsed || expanded;

  useEffect(() => {
    if (!collapsed) {
      setExpanded(false);
    }
  }, [collapsed]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reviewIdRef.current = null;
      callbacks.current.onReviewOpenChange(false);
    };
  }, []);

  function announce(text: string) {
    if (!mountedRef.current) {
      if (text !== "") {
        callbacks.current.onNotice?.(text);
      }
      return;
    }
    setStatusText(text);
    setNonce((n) => n + 1);
  }

  // Focus first, the status one frame later, so the focus change cannot cut the polite announcement off.
  function settle(text: string) {
    if (mountedRef.current) {
      headingRef.current?.focus();
    }
    requestAnimationFrame(() => announce(text));
  }

  function closeReview() {
    if (reviewIdRef.current === null) {
      return;
    }
    reviewIdRef.current = null;
    setReview(null);
    callbacks.current.onReviewOpenChange(false);
  }

  // A review whose batch left the list without this client answering it closes with the heading as focus target.
  useEffect(() => {
    const id = reviewIdRef.current;
    if (id !== null && !showCards) {
      // The summary replaced the cards (the list grew past the limit), so the review is gone with them.
      closeReview();
      summaryRef.current?.focus();
    } else if (id !== null && !batches.some((b) => b.id === id)) {
      const quiet = answered.current.has(id) || busyRef.current === id;
      closeReview();
      if (quiet) {
        // This client answered it, or its request is in flight and reports its own outcome: no announcement.
        headingRef.current?.focus();
      } else {
        settle(failureText("batch_not_found"));
      }
    }
    // An answered id that has left the list needs no further tracking.
    for (const a of Array.from(answered.current)) {
      if (!batches.some((b) => b.id === a)) {
        answered.current.delete(a);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batches, showCards]);

  function openReview(batch: IncomingBatch) {
    if (busyRef.current !== null || reviewIdRef.current === batch.id) {
      return;
    }
    onBeforeReview();
    closeReview();
    reviewIdRef.current = batch.id;
    setReview(openState(batch.id));
    callbacks.current.onReviewOpenChange(true);
  }

  function notNow(id: number) {
    if (busyRef.current !== null) {
      return;
    }
    closeReview();
    buttons.current.get(id)?.focus();
  }

  function toggleSummary() {
    if (busyRef.current !== null) {
      return;
    }
    if (expanded) {
      closeReview();
    }
    setExpanded(!expanded);
  }

  // The batch is answered (accepted, declined or stale): drop it now, close its review, never announce its vanish.
  function retire(id: number) {
    answered.current.add(id);
    remove(id);
    closeReview();
  }

  function begin(id: number, text: string) {
    busyRef.current = id;
    setBusyId(id);
    setBusyText(text);
    if (reviewIdRef.current === id) {
      setReview(openState(id));
    }
    announce(text);
  }

  function finish() {
    busyRef.current = null;
    if (mountedRef.current) {
      setBusyId(null);
    }
  }

  function reconcile() {
    if (mountedRef.current) {
      void refetch();
    }
  }

  function fail(id: number, f: Failure) {
    if (f.kind === "batch_not_found") {
      retire(id);
      settle(failureText("batch_not_found"));
      reconcile();
      return;
    }
    const open = mountedRef.current && reviewIdRef.current === id;
    if (!open) {
      announce(lateFailureText(f));
      return;
    }
    announce("");
    if (f.kind === "too_many_birthdays") {
      setReview({ id, room: f.room ?? null, capError: true, errorText: null });
    } else {
      setReview({ id, room: null, capError: false, errorText: failureText(f.kind) });
    }
  }

  async function accept(batch: IncomingBatch, itemIds: number[]) {
    if (busyRef.current !== null) {
      return;
    }
    begin(batch.id, "Adding…");
    const res: ApiResult<AcceptResult> = await postAcceptIncoming(batch.id, itemIds);
    finish();
    if (res.kind !== "ok") {
      fail(batch.id, res);
      return;
    }
    retire(batch.id);
    callbacks.current.onDatesAdded();
    settle(acceptedText(batch, res.data));
    reconcile();
  }

  async function decline(batch: IncomingBatch) {
    if (busyRef.current !== null) {
      return;
    }
    begin(batch.id, "Declining…");
    const res = await postDeclineIncoming(batch.id);
    finish();
    if (res.kind !== "ok") {
      fail(batch.id, res);
      return;
    }
    retire(batch.id);
    settle(declinedText(batch));
    reconcile();
  }

  const total = batches.reduce((n, b) => n + b.items.length, 0);
  const anyBusy = busyId !== null;

  function card(batch: IncomingBatch) {
    const open = review !== null && review.id === batch.id;
    const n = batch.items.length;
    const label = `Review ${plural(n, "date")} from ${batch.sender_email}`;
    return (
      <div className="incoming" key={batch.id}>
        <div className="cardline">
          <Avatar name={batch.sender_email} />
          <div className="pinfo">
            <span className="name">{`${batch.sender_email} sent you ${plural(n, "date")}`}</span>
            <span className="meta">{cardMeta(batch)}</span>
          </div>
          <button
            type="button"
            className="primary"
            ref={(el) => {
              if (el === null) {
                buttons.current.delete(batch.id);
              } else {
                buttons.current.set(batch.id, el);
              }
            }}
            aria-label={label}
            aria-expanded={open}
            aria-controls={open ? `review-${batch.id}` : undefined}
            aria-disabled={anyBusy && busyId !== batch.id ? true : undefined}
            onClick={() => openReview(batch)}
          >
            Review
          </button>
        </div>
        {open && (
          <IncomingReview
            batch={batch}
            busy={busyId === batch.id}
            busyText={busyText}
            room={review.room}
            capError={review.capError}
            errorText={review.errorText}
            onAdd={(ids) => void accept(batch, ids)}
            onDecline={() => void decline(batch)}
            onClose={() => notNow(batch.id)}
          />
        )}
      </div>
    );
  }

  let content = null;
  if (incoming.status === "failed" && incoming.failure !== null) {
    const f = incoming.failure;
    const session = f.kind === "session_expired" || f.kind === "unauthenticated";
    content = (
      <div className="incoming-failed" data-testid="incoming-failed">
        <p className="hint">{session ? failureText(f.kind) : LOAD_FAILED_TEXT}</p>
        <button type="button" className="secondary" onClick={() => void refetch()}>
          Try again
        </button>
      </div>
    );
  } else if (incoming.status === "ok" && batches.length > 0) {
    content = (
      <>
        {collapsed && (
          <button
            type="button"
            className="incoming-summary"
            ref={summaryRef}
            aria-expanded={expanded}
            aria-disabled={anyBusy ? true : undefined}
            onClick={toggleSummary}
          >
            <span className="avatar tint3" aria-hidden="true">
              {batches.length}
            </span>
            <span className="pinfo">
              <span className="name">{`${batches.length} sends waiting for you`}</span>
              <span className="meta">{`${plural(total, "date")} · review`}</span>
            </span>
            <span className="chev" aria-hidden="true">
              {expanded ? "▴" : "▾"}
            </span>
          </button>
        )}
        {showCards && batches.map(card)}
      </>
    );
  }

  return (
    <div data-testid="incoming-section">
      <p className="status added" role="status" aria-live="polite" data-testid="incoming-status">
        {statusText === "" ? null : <span key={nonce}>{statusText}</span>}
      </p>
      {content}
    </div>
  );
}
