import { useEffect, useRef, useState } from "react";
import type { FocusEvent } from "react";
import { deleteLink, putLinkedWith } from "./api";
import type { Failure, LinkedMember } from "./api";
import type { Track } from "./DetailSections";
import { ConfirmPrompt } from "./parts";

const VISIBLE = 5;
const UNLINK_QUESTION = "Unlink this date from everyone?";
const UNLINK_LABEL = "Unlink from everyone";
const UNLINK_CONFIRM = "Yes, unlink everyone";
const UNLINK_EXPLAIN = "Unlink stops sharing with everyone above, all at once.";
const UNLINK_NOTE = "You'll stop seeing their shared notes and gift ideas, and they'll stop seeing yours. You keep your copy.";
export const UNLINK_QUESTION_AND_NOTE = `${UNLINK_QUESTION} ${UNLINK_NOTE}`;
const REASON_TOGGLE = "Finish the sharing change first.";
const REASON_BUSY = "Wait for the delete or stop to finish.";
const UNLINKED_SAY = "Unlinked. You keep your copy, and you no longer see each other's shared notes and gift ideas.";
const NOT_LINKED_SAY = "This date is no longer linked.";
const HINT = "You see each other's shared notes and gift ideas. Turn someone off to stop sharing between you two.";
const META_MINE = "You turned sharing off.";
const META_THEIRS = "Sharing off. It resumes when both of you have it on.";

// Detail's local patch for a member: `iCut` null drops the member; otherwise `sharing` is the guess "not cut".
export function applyMemberCut(list: LinkedMember[], email: string, iCut: boolean | null): LinkedMember[] {
  if (iCut === null) {
    return list.filter((m) => m.email !== email);
  }
  return list.map((m) => (m.email === email ? { ...m, i_cut: iCut, sharing: !iCut } : m));
}

export type LinkedWithProps = {
  id: number;
  members: LinkedMember[];
  disabled: boolean;
  say: (message: string) => void;
  track: Track;
  refresh: () => Promise<void>;
  fail: (f: Failure) => string | null;
  patchMember: (email: string, iCut: boolean | null) => void;
  confirmKey: string | null;
  onAskUnlink: (el: HTMLElement) => void;
  onCancelUnlink: () => void;
  onUnlinked: () => void;
  busy: boolean;
};

function metaText(m: LinkedMember): string {
  if (m.i_cut) {
    return META_MINE;
  }
  return m.sharing ? "" : META_THEIRS;
}

function MemberRow({
  member,
  index,
  on,
  disabled,
  pending,
  onToggle,
  onFocusSwitch,
}: {
  member: LinkedMember;
  index: number;
  on: boolean;
  disabled: boolean;
  pending: boolean;
  onToggle: (m: LinkedMember) => void;
  onFocusSwitch: (el: HTMLElement) => void;
}) {
  const meta = metaText(member);
  const metaId = `lw-d-${index}`;
  return (
    <li>
      <div className="pinfo">
        <span className="email">{member.email}</span>
        {meta !== "" && (
          <span className="meta" id={metaId}>
            {meta}
          </span>
        )}
      </div>
      <button
        type="button"
        role="switch"
        className="switch"
        aria-checked={on}
        aria-label={`Sharing with ${member.email}`}
        aria-describedby={meta !== "" ? metaId : undefined}
        aria-disabled={pending ? "true" : undefined}
        aria-busy={pending ? "true" : undefined}
        disabled={disabled}
        onFocus={(e) => onFocusSwitch(e.currentTarget)}
        onClick={() => onToggle(member)}
      >
        <span className="track" aria-hidden="true">
          <span className="knob" />
        </span>
        <span className="state" aria-hidden="true">
          {on ? "On" : "Off"}
        </span>
      </button>
    </li>
  );
}

// "Linked with": one row per other person in the copy's link group, each with a Sharing switch.
export function LinkedWith({
  id,
  members,
  disabled,
  say,
  track,
  refresh,
  fail,
  patchMember,
  confirmKey,
  onAskUnlink,
  onCancelUnlink,
  onUnlinked,
  busy,
}: LinkedWithProps) {
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [unlinkBusy, setUnlinkBusy] = useState(false);
  const unlinkRef = useRef(false);
  const anyToggleBusy = pending.size > 0;
  const [override, setOverride] = useState<Record<string, boolean>>({});
  const [alert, setAlert] = useState("");
  const pendingRef = useRef<Set<string>>(new Set());
  const sectionRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const lastFocused = useRef<HTMLElement | null>(null);

  const crossed = members.length > VISIBLE;
  // Rows move between the first list and the disclosure when the count crosses 5: refocus the heading
  // when the focused switch is gone and focus was lost to the page or the section.
  useEffect(() => {
    const el = lastFocused.current;
    if (el === null || el.isConnected) {
      return;
    }
    lastFocused.current = null;
    const active = document.activeElement;
    const lost = active === null || active === document.body || sectionRef.current?.contains(active) === true;
    if (lost) {
      headingRef.current?.focus();
    }
  }, [members.length, crossed]);

  // A refresh or patch emptied the list while the Unlink confirm was open: close it (its button is already gone).
  const stale = members.length === 0 && confirmKey !== null;
  useEffect(() => {
    if (!stale) {
      return;
    }
    onCancelUnlink();
    const active = document.activeElement;
    if (active === null || active === document.body || sectionRef.current?.contains(active) === true) {
      headingRef.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stale]);

  function setBusyFor(email: string, on: boolean) {
    if (on) {
      pendingRef.current.add(email);
    } else {
      pendingRef.current.delete(email);
    }
    setPending(new Set(pendingRef.current));
  }

  function dropOverride(email: string) {
    setOverride((o) => {
      const copy = { ...o };
      delete copy[email];
      return copy;
    });
  }

  function onFocusSwitch(el: HTMLElement) {
    lastFocused.current = el;
  }

  async function onToggle(m: LinkedMember) {
    const email = m.email;
    if (disabled || unlinkRef.current || pendingRef.current.has(email)) {
      return;
    }
    // A cut switch turns sharing on; an on switch turns it off.
    const nextOn = m.i_cut;
    setAlert("");
    setBusyFor(email, true);
    setOverride((o) => ({ ...o, [email]: nextOn }));
    const res = await track(() => putLinkedWith(id, email, nextOn));
    if (res.kind === "ok") {
      patchMember(email, !nextOn);
      dropOverride(email);
      await refresh();
      setBusyFor(email, false);
      say(
        nextOn
          ? `Sharing with ${email} is on.`
          : `Sharing with ${email} is off. You won't see each other's shared notes and gift ideas.`,
      );
      return;
    }
    if (res.kind === "not_found") {
      dropOverride(email);
      patchMember(email, null);
      await refresh();
      setBusyFor(email, false);
      say(`${email} is no longer linked with this date.`);
      return;
    }
    dropOverride(email);
    setBusyFor(email, false);
    const msg = fail(res.kind === "empty" ? { kind: "generic" } : res);
    if (msg !== null) {
      setAlert(`Couldn't change sharing with ${email}. ${msg}`);
    }
  }

  function blockedReason(): string | null {
    if (unlinkBusy || anyToggleBusy) {
      return REASON_TOGGLE;
    }
    return busy ? REASON_BUSY : null;
  }

  function onAskClick(el: HTMLElement) {
    const reason = blockedReason();
    if (reason !== null) {
      say(reason);
      return;
    }
    onAskUnlink(el);
  }

  async function onConfirmUnlink() {
    if (disabled || unlinkRef.current || anyToggleBusy) {
      return;
    }
    unlinkRef.current = true;
    setUnlinkBusy(true);
    setAlert("");
    const res = await track(() => deleteLink(id));
    if (res.kind === "ok" || res.kind === "not_found") {
      onUnlinked();
      await refresh();
      unlinkRef.current = false;
      setUnlinkBusy(false);
      say(res.kind === "ok" ? UNLINKED_SAY : NOT_LINKED_SAY);
      return;
    }
    unlinkRef.current = false;
    setUnlinkBusy(false);
    const msg = fail(res.kind === "empty" ? { kind: "generic" } : res);
    if (msg !== null) {
      setAlert(msg);
    }
  }

  function onSectionBlur(e: FocusEvent) {
    const next = e.relatedTarget;
    if (next instanceof Node && sectionRef.current?.contains(next) !== true) {
      lastFocused.current = null;
    }
  }

  function renderRows(list: LinkedMember[], offset: number) {
    return list.map((m, i) => (
      <MemberRow
        key={m.email}
        member={m}
        index={offset + i}
        on={override[m.email] ?? !m.i_cut}
        disabled={disabled}
        pending={pending.has(m.email) || unlinkBusy}
        onToggle={onToggle}
        onFocusSwitch={onFocusSwitch}
      />
    ));
  }

  const blocked = blockedReason();
  const confirmBusy = unlinkBusy || anyToggleBusy;
  const first = members.slice(0, VISIBLE);
  const rest = members.slice(VISIBLE);
  return (
    <section aria-labelledby="lw-h" ref={sectionRef} onBlur={onSectionBlur}>
      <h2 id="lw-h" tabIndex={-1} ref={headingRef}>
        Linked with
      </h2>
      {members.length === 0 ? (
        <p className="empty">Not linked with anyone.</p>
      ) : (
        <>
          <p className="hint">{HINT}</p>
          <ul className="items linked" aria-label="People this date is linked with">
            {renderRows(first, 0)}
          </ul>
          {rest.length > 0 && (
            <details className="past linkedmore">
              <summary>{rest.length === 1 ? "1 more person" : `${rest.length} more people`}</summary>
              <ul className="items linked" aria-label="More people this date is linked with">
                {renderRows(rest, VISIBLE)}
              </ul>
            </details>
          )}
        </>
      )}
      {members.length > 0 && (
        <div className="unlinkrow">
          <p className="hint" id="lw-unlink-note">
            {UNLINK_EXPLAIN}
          </p>
          <button
            type="button"
            className="secondary"
            disabled={disabled}
            aria-disabled={blocked !== null ? "true" : undefined}
            aria-describedby={blocked !== null ? "lw-unlink-note lw-unlink-why" : "lw-unlink-note"}
            onClick={(e) => onAskClick(e.currentTarget)}
          >
            {UNLINK_LABEL}
          </button>
          {blocked !== null && (
            <span className="sr-only" id="lw-unlink-why">
              {blocked}
            </span>
          )}
        </div>
      )}
      {confirmKey !== null && members.length > 0 && (
        <div aria-describedby={confirmBusy ? "lw-confirm-why" : undefined}>
          <ConfirmPrompt
            key={confirmKey}
            question={UNLINK_QUESTION}
            note={UNLINK_NOTE}
            confirmLabel={UNLINK_CONFIRM}
            busy={confirmBusy}
            onConfirm={() => void onConfirmUnlink()}
            onCancel={onCancelUnlink}
          />
          {confirmBusy && (
            <span className="sr-only" id="lw-confirm-why" role="status">
              {REASON_TOGGLE}
            </span>
          )}
        </div>
      )}
      <div role="alert">{alert !== "" && <p className="status err">{alert}</p>}</div>
    </section>
  );
}
