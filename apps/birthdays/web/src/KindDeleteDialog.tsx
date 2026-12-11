import { useEffect, useId, useRef, useState } from "react";
import { BIRTHDAY_KIND_ID, OTHER_KINDS_ID, deleteKind } from "./api";
import type { KindWithCount, KindsInfo, SessionFail } from "./api";
import { Dialog } from "./Dialog";
import type { KindBusy } from "./kindBusy";
import { failureText } from "./messages";

export type DeleteOutcome = { type: "deleted"; text: string } | { type: "gone" };

export function dateCount(n: number): string {
  return `${n} ${n === 1 ? "date" : "dates"}`;
}

// The delete dialog for one custom kind. `kind` is the snapshot taken when it opened; the live list (`kinds`) supplies the
// current date count and the move targets. App-level callbacks (`onKindDeleted`, `refetch`, `kindBusy`) run on the
// response even if the dialog has unmounted; only local state writes are guarded.
export function KindDeleteDialog({
  kind,
  kinds,
  refetch,
  kindBusy,
  onSessionFailure,
  disabled,
  onKindDeleted,
  onDone,
  onCancel,
}: {
  kind: KindWithCount;
  kinds: KindWithCount[];
  refetch: KindsInfo["refetch"];
  kindBusy: KindBusy;
  onSessionFailure: SessionFail;
  disabled: boolean;
  onKindDeleted: (id: number) => void;
  onDone: (outcome: DeleteOutcome) => void;
  onCancel: () => void;
}) {
  const uid = useId();
  const titleId = `${uid}-t`;
  const bodyId = `${uid}-b`;
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const [target, setTarget] = useState(BIRTHDAY_KIND_ID);
  const [forceSelect, setForceSelect] = useState(false); // the server said the kind has dates although the cache said 0
  const [busy, setBusy] = useState(false);
  const [alertText, setAlertText] = useState("");
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const focusSelect = useRef(false);

  const live = kinds.find((k) => k.id === kind.id) ?? kind;
  const count = live.date_count;
  const showSelect = count > 0 || forceSelect;
  const options = kinds.filter((k) => k.id !== kind.id && k.id !== OTHER_KINDS_ID);
  const optionIds = options.map((k) => k.id).join(",");

  // One silent refresh when the dialog opens; the cached list shows meanwhile.
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  });
  useEffect(() => {
    mountedRef.current = true;
    refetchRef.current();
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // A target that vanished from the refreshed list falls back to Birthday.
  useEffect(() => {
    if (options.length > 0 && !options.some((k) => k.id === target)) {
      setTarget(BIRTHDAY_KIND_ID);
    }
  }, [optionIds, target]); // options derives from optionIds

  // The select can disappear (count refreshed to 0): never leave focus on it.
  useEffect(() => {
    if (!showSelect && !(document.activeElement instanceof HTMLElement && document.activeElement.closest(".dialog") !== null)) {
      cancelRef.current?.focus();
    }
  }, [showSelect]);

  // Focus the newly revealed or still-relevant select after a race.
  useEffect(() => {
    if (focusSelect.current && selectRef.current !== null) {
      focusSelect.current = false;
      selectRef.current.focus();
    }
  });

  function close() {
    if (!busyRef.current) {
      onCancel();
    }
  }

  async function confirm() {
    if (disabled || busyRef.current || kindBusy.has(kind.id)) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setAlertText("");
    const sentTarget = showSelect ? target : undefined;
    const targetName = options.find((k) => k.id === sentTarget)?.name ?? "";
    const moved = count;
    kindBusy.begin(kind.id);
    const res = await deleteKind(kind.id, sentTarget);
    kindBusy.end(kind.id);
    busyRef.current = false;
    if (res.kind === "ok") {
      onKindDeleted(kind.id);
      if (mountedRef.current) {
        setBusy(false);
        onDone({
          type: "deleted",
          text:
            sentTarget === undefined
              ? `Deleted ${kind.name}.`
              : moved > 0
                ? `Deleted ${kind.name}. ${dateCount(moved)} moved to ${targetName}.`
                : `Deleted ${kind.name}. Its dates moved to ${targetName}.`,
        });
      }
      return;
    }
    if (res.kind === "kind_not_found" || res.kind === "invalid_kind_target") {
      refetch();
    }
    if (!mountedRef.current) {
      onSessionFailure(res);
      return;
    }
    setBusy(false);
    if (onSessionFailure(res)) {
      return;
    }
    if (res.kind === "kind_not_found") {
      onDone({ type: "gone" });
      return;
    }
    if (res.kind === "invalid_kind_target") {
      focusSelect.current = true;
      if (sentTarget === undefined) {
        setForceSelect(true);
        setAlertText(`${kind.name} now has dates. Pick where they move.`);
      } else {
        setAlertText(failureText("invalid_kind_target", "delete-kind"));
      }
      return;
    }
    setAlertText(failureText(res.kind));
  }

  const guarded = disabled || busy;
  return (
    <Dialog labelledBy={titleId} describedBy={bodyId} initialFocus={cancelRef} onClose={close}>
      <h2 id={titleId}>Delete {kind.name}?</h2>
      <p id={bodyId}>
        {count > 0
          ? `${dateCount(count)} use this kind. Pick where they move, then delete it.`
          : showSelect
            ? "Pick where its dates move, then delete it."
            : "No dates use this kind."}
      </p>
      {showSelect && (
        <div className="field">
          <label htmlFor={`${uid}-target`}>Move its dates to</label>
          <select
            id={`${uid}-target`}
            ref={selectRef}
            value={target}
            onChange={(e) => setTarget(Number(e.target.value))}
          >
            {options.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <p className="fielderr" role="alert">
        {alertText}
      </p>
      <p className="hint" role="status">
        {busy ? `Deleting ${kind.name}…` : ""}
      </p>
      <div className="btns">
        <button
          type="button"
          className="danger"
          aria-disabled={guarded ? "true" : undefined}
          onClick={() => void confirm()}
        >
          {busy ? "Deleting…" : showSelect ? (count > 0 ? `Move ${dateCount(count)} and delete` : "Move dates and delete") : "Delete kind"}
        </button>
        <button
          type="button"
          className="secondary"
          ref={cancelRef}
          aria-disabled={busy ? "true" : undefined}
          onClick={close}
        >
          Cancel
        </button>
      </div>
    </Dialog>
  );
}
