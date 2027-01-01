// The owner's Share dialog: the people on the trip (role select and Remove per person) and an add form. Every member
// write goes through one `exec` that holds the single in-flight request, passes access failures to the shared handler
// and leaves the typed email alone. The alert slot has exactly one writer (the layout effect below).
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, RefObject } from "react";
import { flushSync } from "react-dom";
import { AccessReason, reasonFor, writeProps } from "./accessUi";
import { addMember, getTrip, removeMember, searchMembers, setMemberRole } from "./api";
import type { ApiResult, Failure, Trip, TripMember, TripRole } from "./api";
import { useApi } from "./apiContext";
import { Combobox } from "./Combobox";
import { Dialog } from "./Dialog";
import { DiscardPrompt, useDiscardGuard } from "./editing";
import {
  failureText,
  isSessionFailure,
  memberGoneText,
  MSG_SAVING,
  removedText,
  removeFailedText,
  roleChangedText,
  roleFailedText,
  sessionText,
  shareFieldText,
  sharedText,
} from "./messages";
import { useMessages } from "./messageStore";
import { ConfirmPrompt } from "./parts";
import { isAccessChanged, useTripAccess } from "./tripAccess";
import type { AccessChanged, AccessCtx } from "./tripAccess";

const ACCESS_CTX: AccessCtx = { surface: "page", write: "edit" };

type Plan = {
  call: () => Promise<ApiResult<TripMember[]>>;
  onOk: (list: TripMember[]) => void;
  // A failure the access handler left alone, or null when the access handler took it (its text is already shown).
  onFail: (f: Failure | null) => Promise<void> | void;
};

function roleOf(v: string): TripRole {
  return v === "editor" ? "editor" : "viewer";
}

export function ShareDialog({
  trip,
  members: initialMembers,
  onMembers,
  onRemoved,
  onClose,
  fallbackFocus,
  accessFocus,
}: {
  trip: Trip;
  members: TripMember[];
  // Patches the page's held members in place (no refetch).
  onMembers: (members: TripMember[]) => void;
  // After a successful removal only: the page refetches quietly (the dialog stays open).
  onRemoved?: () => void;
  onClose: () => void;
  fallbackFocus?: RefObject<HTMLElement | null>;
  accessFocus?: RefObject<HTMLElement | null>;
}) {
  const { run } = useApi();
  const { setAlert: setSlotAlert } = useMessages();
  const tripAccess = useTripAccess();
  const accessRef = useRef(tripAccess);
  accessRef.current = tripAccess;

  const [members, setMembers] = useState<TripMember[]>(initialMembers);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<TripRole>("viewer");
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The slot's inputs, in precedence order after the access reason: the sign-in text, the add field's error, an outcome
  // text (Saving… included), a Combobox suggestion announcement.
  const [signIn, setSignIn] = useState("");
  const [fieldErr, setFieldErr] = useState("");
  const [outcome, setOutcome] = useState("");
  const [announcement, setAnnouncement] = useState("");

  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);
  const peopleRef = useRef<HTMLHeadingElement>(null);
  const removeRefs = useRef(new Map<string, HTMLButtonElement | null>());
  const selectRefs = useRef(new Map<string, HTMLSelectElement | null>());
  const guard = useDiscardGuard([""], [email], onClose);

  useEffect(() => {
    mountedRef.current = true;
    accessRef.current.dialogOpened(trip.id);
    return () => {
      mountedRef.current = false;
      accessRef.current.dialogClosed(trip.id);
    };
  }, []);

  const access = tripAccess.access(trip.id, "manage_members", trip.role);
  const reason = reasonFor(access.state);
  const lost = access.state === "lost";
  const blocked = access.state !== "ok" || busy;

  const alertText = reason ?? (signIn !== "" ? signIn : fieldErr !== "" ? fieldErr : outcome !== "" ? outcome : announcement);
  // The one writer of the slot. A layout effect, so the text lands in the same paint as the state that caused it.
  useLayoutEffect(() => {
    setSlotAlert(alertText);
  }, [alertText, setSlotAlert]);

  function setList(list: TripMember[]) {
    setMembers(list);
    onMembers(list);
  }

  function takeAccess(f: Failure, acc: AccessChanged) {
    setOutcome("");
    if (isSessionFailure(f)) {
      setSignIn(acc.message);
    } else if (acc.state === "ok") {
      setOutcome(acc.message);
    }
  }

  // One member write at a time. The busy ref is set before the request and cleared after the failure handling too, so an
  // older answer can never overwrite a newer list.
  async function exec(plan: Plan) {
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setOutcome(MSG_SAVING);
    setFieldErr("");
    try {
      let res: ApiResult<TripMember[]>;
      try {
        res = await run(plan.call);
      } catch {
        res = { kind: "generic" };
      }
      if (!mountedRef.current) {
        return;
      }
      if (res.kind === "ok") {
        setSignIn("");
        setOutcome("");
        plan.onOk(res.data);
        return;
      }
      const acc = await tripAccess.handle(res, trip.id, "manage_members", ACCESS_CTX);
      if (!mountedRef.current) {
        return;
      }
      if (isAccessChanged(acc)) {
        takeAccess(res, acc);
        await plan.onFail(null);
        return;
      }
      setOutcome("");
      await plan.onFail(res);
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  function focusRowOrPeople(who: string) {
    const btn = removeRefs.current.get(who);
    if (btn?.isConnected) {
      btn.focus();
    } else {
      peopleRef.current?.focus();
    }
  }

  // The person is not on the trip any more: take the refetched list, say so, and park focus on the People heading.
  async function memberGone(who: string) {
    const res = await run(() => getTrip(trip.id));
    if (!mountedRef.current) {
      return;
    }
    if (res.kind === "ok") {
      flushSync(() => {
        setMembers(res.data.members);
        setConfirm(null);
      });
      onMembers(res.data.members);
      setOutcome(memberGoneText(who));
      peopleRef.current?.focus();
      return;
    }
    focusRowOrPeople(who);
    const acc = await tripAccess.handle(res, trip.id, "manage_members", ACCESS_CTX);
    if (!mountedRef.current) {
      return;
    }
    if (isAccessChanged(acc)) {
      takeAccess(res, acc);
    } else {
      setOutcome(failureText(res.kind));
    }
    focusRowOrPeople(who);
  }

  function submitForm(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    const addr = email.trim();
    void exec({
      call: () => addMember(trip.id, { email: addr, role }),
      onOk: (list) => shareOk(addr, list),
      onFail: (f) => shareFailed(addr, f),
    });
  }

  function shareOk(addr: string, list: TripMember[]) {
    flushSync(() => {
      setMembers(list);
      setEmail((cur) => (cur.trim() === addr ? "" : cur));
    });
    onMembers(list);
    setOutcome(sharedText(addr));
    inputRef.current?.focus();
  }

  function shareFailed(addr: string, f: Failure | null) {
    if (f !== null) {
      const text = shareFieldText(f.kind, addr);
      if (text === null) {
        setOutcome(failureText(f.kind));
      } else {
        setFieldErr(text);
      }
    }
    inputRef.current?.focus();
  }

  function changeRole(m: TripMember, value: string) {
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    const next = roleOf(value);
    void exec({
      call: () => setMemberRole(trip.id, { email: m.email, role: next }),
      onOk: (list) => roleOk(m, next, list),
      onFail: (f) => roleFailed(m, f),
    });
  }

  function roleOk(m: TripMember, next: TripRole, list: TripMember[]) {
    setList(list);
    setOutcome(roleChangedText(m.email, next));
    selectRefs.current.get(m.email)?.focus();
  }

  async function roleFailed(m: TripMember, f: Failure | null) {
    if (f?.kind === "member_not_found") {
      await memberGone(m.email);
      return;
    }
    if (f !== null) {
      setOutcome(roleFailedText(m.email, m.role, failureText(f.kind)));
    }
    selectRefs.current.get(m.email)?.focus();
  }

  function askRemove(who: string) {
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    setOutcome("");
    setConfirm(who);
  }

  function cancelRemove(who: string) {
    if (busyRef.current) {
      return;
    }
    flushSync(() => setConfirm(null));
    removeRefs.current.get(who)?.focus();
  }

  function confirmRemove(who: string) {
    void exec({
      call: () => removeMember(trip.id, who),
      onOk: (list) => removeOk(who, list),
      onFail: (f) => removeFailed(who, f),
    });
  }

  function removeOk(who: string, list: TripMember[]) {
    flushSync(() => {
      setMembers(list);
      setConfirm(null);
    });
    onMembers(list);
    // A removed person's marks go with them on the server; the page refetches quietly so the held view drops them.
    onRemoved?.();
    setOutcome(removedText(who));
    peopleRef.current?.focus();
  }

  async function removeFailed(who: string, f: Failure | null) {
    flushSync(() => setConfirm(null));
    if (f?.kind === "member_not_found") {
      await memberGone(who);
      return;
    }
    if (f !== null) {
      setOutcome(removeFailedText(who, failureText(f.kind)));
    }
    removeRefs.current.get(who)?.focus();
  }

  async function searchFor(q: string): Promise<ApiResult<string[]>> {
    const res = await run(() => searchMembers(q));
    if (res.kind === "ok") {
      setSignIn("");
    }
    return res;
  }

  function onSearchSession(f: Failure) {
    setSignIn(sessionText(f) ?? failureText(f.kind));
  }

  function changeEmail(v: string) {
    setEmail(v);
    setFieldErr("");
  }

  function cancel() {
    if (!busyRef.current) {
      guard.requestClose();
    }
  }

  // Escape is ignored while a request is in flight; a layer inside the dialog (the remove confirm, the suggestion list or
  // its no-match hint, the discard prompt) takes its own Escape first and never reaches here.
  function onEscape() {
    if (busyRef.current) {
      return;
    }
    if (guard.discarding) {
      guard.keepEditing();
    } else {
      guard.requestClose();
    }
  }

  const owner = members.find((m) => m.role === "owner");
  const others = members.filter((m) => m.role !== "owner");
  const described = ["share-hint", fieldErr !== "" ? "share-email-err" : ""].filter((s) => s !== "").join(" ");

  return (
    <Dialog
      labelledBy="share-h"
      initialFocus={inputRef}
      onClose={onEscape}
      alertId="share-alert"
      alertHidden={reason !== null || (signIn === "" && fieldErr !== "")}
      fallbackFocus={access.state === "ok" ? fallbackFocus : (accessFocus ?? fallbackFocus)}
    >
      <h2 id="share-h">{`Share ${trip.name}`}</h2>
      <p className="hint">Viewers can see the trip, add ideas, say they're in and tick to-dos. Editors can also change the plan. Only you can share it or delete it.</p>
      <h3 id="people-h" tabIndex={-1} ref={peopleRef}>
        People on this trip
      </h3>
      {others.length === 0 ? (
        <p className="hint">Only you so far.</p>
      ) : (
        <ul className="items people" aria-labelledby="people-h">
          {owner !== undefined && (
            <li>
              <span className="who">
                {owner.email}
                <span className="hint">You · Owner</span>
              </span>
            </li>
          )}
          {others.map((m) => (
            <Fragment key={m.email}>
              <li>
                <span className="who">{m.email}</span>
                <select
                  className="rolesel"
                  aria-label={`Role for ${m.email}`}
                  {...writeProps(blocked, reason, "share-alert")}
                  value={m.role}
                  ref={(el) => void selectRefs.current.set(m.email, el)}
                  onChange={(e) => changeRole(m, e.target.value)}
                >
                  <option value="viewer">Viewer</option>
                  <option value="editor">Editor</option>
                </select>
                <button
                  className="secondary"
                  type="button"
                  aria-label={`Remove ${m.email}`}
                  {...writeProps(blocked, reason, "share-alert")}
                  ref={(el) => void removeRefs.current.set(m.email, el)}
                  onClick={() => askRemove(m.email)}
                >
                  Remove
                </button>
              </li>
              {confirm === m.email && (
                <li>
                  <ConfirmPrompt
                    question={`Remove ${m.email} from this trip?`}
                    note="They won't see it any more."
                    confirmLabel="Yes, remove"
                    busy={blocked}
                    onConfirm={() => confirmRemove(m.email)}
                    onCancel={() => cancelRemove(m.email)}
                  />
                </li>
              )}
            </Fragment>
          ))}
        </ul>
      )}
      <AccessReason text={reason} />
      <form id="share-form" className="addrow" aria-label="Share this trip" noValidate onSubmit={submitForm}>
        <Combobox
          id="share-email"
          label="Add someone by email"
          value={email}
          onChange={changeEmail}
          search={searchFor}
          inputRef={inputRef}
          describedBy={described}
          invalid={fieldErr !== ""}
          onSessionFailure={onSearchSession}
          announce={setAnnouncement}
          onClose={() => setAnnouncement("")}
        />
        <div className="field">
          <label htmlFor="share-role">Role</label>
          <select id="share-role" value={role} onChange={(e) => setRole(roleOf(e.target.value))}>
            <option value="viewer">Viewer</option>
            <option value="editor">Editor</option>
          </select>
        </div>
      </form>
      <p className="hint" id="share-hint">
        Use the email they sign in with.
      </p>
      <p className="fielderr" id="share-email-err">
        {fieldErr}
      </p>
      <div className="btns">
        <button className="primary" type="submit" form="share-form" {...writeProps(blocked, reason, "share-alert")}>
          Share
        </button>
        <button className="secondary" type="button" aria-disabled={busy ? "true" : undefined} onClick={cancel}>
          {lost ? "Close" : "Done"}
        </button>
      </div>
      {guard.discarding && <DiscardPrompt onKeepEditing={guard.keepEditing} onDiscard={guard.discard} />}
    </Dialog>
  );
}
