import { useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { OTHER_KINDS_ID, deleteBirthdayKind, getBirthday, putBirthdayKind } from "./api";
import type { Birthday, Failure, KindsInfo } from "./api";
import type { Track } from "./DetailSections";
import { kindMatch, ownerName } from "./format";
import { KindsFailedAlert, useFailedKindsUi } from "./KindsFailed";
import { failureText } from "./messages";

// The recipient's per-viewer kind: name-match marker, a Default/Custom chip, "Re-file" and "Match the owner's kind".
// Detail owns the merge and the announcement (`apply`); this block owns the draft pick, the busy flag and the errors.
export function Refile({
  b,
  kinds,
  disabled,
  passedRef,
  track,
  fail,
  apply,
}: {
  b: Birthday;
  kinds: KindsInfo;
  disabled: boolean;
  passedRef: MutableRefObject<boolean>;
  track: Track;
  fail: (f: Failure) => string | null;
  apply: (next: Birthday, announcement: string) => void;
}) {
  const [pick, setPick] = useState(b.kind.id);
  const [seen, setSeen] = useState(`${b.kind.id}:${b.kind_source}`);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const selectRef = useRef<HTMLSelectElement>(null);
  const focusSelect = useRef(false);
  const failedUi = useFailedKindsUi(kinds.status);

  // The draft always shows the saved kind after any saved-kind change (own write, Reload, refresh, owner-side move).
  const key = `${b.kind.id}:${b.kind_source}`;
  if (seen !== key) {
    setSeen(key);
    setPick(b.kind.id);
  }

  useEffect(() => {
    if (focusSelect.current) {
      focusSelect.current = false;
      selectRef.current?.focus();
    }
  });

  const match = kindMatch(b);
  const refiled = b.kind_source === "refiled";
  const choices = kinds.kinds.filter((k) => k.id !== OTHER_KINDS_ID);
  const otherSelected = pick === OTHER_KINDS_ID;

  function failed(res: Failure) {
    if (res.kind === "invalid_kind_target") {
      setPick(b.kind.id);
      kinds.refetch();
    } else if (res.kind === "kind_not_found") {
      kinds.refetch();
    }
    const msg = res.kind === "invalid_kind_target" || res.kind === "kind_not_found" ? failureText(res.kind) : fail(res);
    // A failure that settles after the date turned past is silent (the block is gone).
    if (msg !== null && !passedRef.current) {
      setErr(msg);
    }
  }

  async function onRefile() {
    if (disabled || busyRef.current || otherSelected) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setErr("");
    const res = await track(() => putBirthdayKind(b.id, pick));
    busyRef.current = false;
    setBusy(false);
    if (res.kind === "ok") {
      setPick(res.data.kind.id);
      apply(res.data, `Filed under ${res.data.kind.name} for you.`);
      return;
    }
    failed(res);
  }

  async function onMatch() {
    if (disabled || busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setErr("");
    const res = await track(async () => {
      const del = await deleteBirthdayKind(b.id);
      if (del.kind !== "ok") {
        return del;
      }
      return getBirthday(b.id);
    });
    busyRef.current = false;
    setBusy(false);
    if (res.kind === "ok") {
      const fresh = res.data.birthday;
      setPick(fresh.kind.id);
      focusSelect.current = true;
      apply(fresh, `Back to the owner's kind: ${fresh.kind.name}.`);
      return;
    }
    failed(res);
  }

  return (
    <div className="refile">
      {match === "name" && (
        <p className="offnote">
          Filed under your <strong>{b.kind.name}</strong> kind because {ownerName(b)} calls it {b.owner_kind_name}. If
          they rename or delete that kind, it may move.
        </p>
      )}
      {match === "other" && (
        <p className="offnote">
          Filed under Other kinds: you have no kind named <strong>{b.owner_kind_name}</strong>. Pick one of yours below
          to file it there instead.
        </p>
      )}
      <div className="rhead">
        <strong>Your kind for this date</strong>
        <span className="chip">{refiled ? "Custom" : "Default"}</span>
      </div>
      <div className="field">
        <label className="sr-only" htmlFor="dt-kind">
          Your kind for this date
        </label>
        <select
          id="dt-kind"
          ref={selectRef}
          value={pick}
          disabled={disabled || (kinds.status === "loading" && !failedUi)}
          onChange={(e) => setPick(Number(e.target.value))}
        >
          {kinds.status === "ok" ? (
            <>
              {choices.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name}
                </option>
              ))}
              {b.kind.id === OTHER_KINDS_ID ? (
                <option value={OTHER_KINDS_ID} disabled>
                  {b.kind.name}
                </option>
              ) : (
                !choices.some((k) => k.id === b.kind.id) && <option value={b.kind.id}>{b.kind.name}</option>
              )}
            </>
          ) : (
            <option value={b.kind.id}>{b.kind.name}</option>
          )}
        </select>
        {failedUi && <KindsFailedAlert onRetry={kinds.refetch} />}
      </div>
      <div className="row">
        <button
          className="secondary"
          type="button"
          disabled={disabled}
          aria-disabled={busy || otherSelected ? "true" : undefined}
          onClick={() => void onRefile()}
        >
          Re-file
        </button>
        {refiled && (
          <button
            className="secondary"
            type="button"
            disabled={disabled}
            aria-disabled={busy ? "true" : undefined}
            onClick={() => void onMatch()}
          >
            Match the owner's kind
          </button>
        )}
      </div>
      {refiled && (
        <p className="hint">
          {ownerName(b)} files it as {b.owner_kind_name}. Only your list changes.
        </p>
      )}
      <p className="fielderr" role="alert">
        {err}
      </p>
    </div>
  );
}
