import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent, RefObject } from "react";
import type { ApiResult, ColorScheme, KindWithCount, SessionFail } from "./api";
import { failureText } from "./messages";
import { TintPicker } from "./TintPicker";

// The shared name + colour form for a custom kind (Settings add/edit and the Add form's "+ New kind"). All its
// buttons are type="button": it may be mounted inside another <form>. The caller's `request` does the API call and any
// app-state update (so those still happen if the form unmounts mid-request); the form only shows the outcome.
export function KindForm({
  label,
  submitLabel,
  initial,
  scheme,
  disabled,
  onSessionFailure,
  request,
  onSaved,
  onGone,
  onCancel,
  onDirtyChange,
  nameRef,
  autoFocusName = true,
  limitText,
}: {
  label: string; // the group's accessible name
  submitLabel: string;
  initial: { name: string; tint: number } | null; // null when adding
  scheme: ColorScheme;
  disabled: boolean;
  onSessionFailure: SessionFail;
  request: (name: string, tint: number) => Promise<ApiResult<KindWithCount>>;
  onSaved: (kind: KindWithCount) => void;
  onGone?: () => void; // kind_not_found (edit only)
  onCancel: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  nameRef: RefObject<HTMLInputElement | null>;
  autoFocusName?: boolean; // false: open without taking focus (read once, on mount)
  limitText?: string; // set when the person is at the kind limit: shown in the alert, Create is aria-disabled and sends nothing
}) {
  const adding = initial === null;
  const [name, setName] = useState(initial?.name ?? "");
  const [tint, setTint] = useState(initial?.tint ?? 0);
  const [nameErr, setNameErr] = useState("");
  const [alertText, setAlertText] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const uid = useId();
  const errId = `${uid}-err`;

  const focusOnMount = useRef(autoFocusName);
  useEffect(() => {
    if (focusOnMount.current) {
      nameRef.current?.focus();
    }
  }, [nameRef]);

  const dirty = adding ? name !== "" || tint !== 0 : name !== initial.name || tint !== initial.tint;
  const onDirtyRef = useRef(onDirtyChange);
  useEffect(() => {
    onDirtyRef.current = onDirtyChange;
  });
  useEffect(() => {
    onDirtyRef.current?.(dirty);
  }, [dirty]);

  async function submit() {
    if (disabled || busyRef.current || limitText !== undefined) {
      return;
    }
    const trimmed = name.trim();
    setAlertText("");
    if (trimmed === "") {
      setNameErr(failureText("invalid_name", "kind-name"));
      nameRef.current?.focus();
      return;
    }
    setNameErr("");
    busyRef.current = true;
    setBusy(true);
    const res = await request(trimmed, tint);
    busyRef.current = false;
    // The form may have been cancelled or replaced while the request was in flight: the request already updated app
    // state, so a dead form must not close whatever form is open now or move focus.
    if (!mountedRef.current) {
      if (res.kind !== "ok") {
        onSessionFailure(res);
      }
      return;
    }
    setBusy(false);
    if (res.kind === "ok") {
      onSaved(res.data);
      return;
    }
    if (onSessionFailure(res)) {
      return;
    }
    if (res.kind === "kind_not_found" && onGone !== undefined) {
      onGone();
      return;
    }
    if (res.kind === "duplicate_kind" || res.kind === "invalid_name") {
      setNameErr(failureText(res.kind, "kind-name"));
      nameRef.current?.focus();
      return;
    }
    setAlertText(failureText(res.kind));
  }

  function onNameKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter") {
      return;
    }
    e.preventDefault();
    // Enter confirms an IME composition; it must not submit.
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    void submit();
  }

  function onGroupKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape") {
      e.stopPropagation();
      onCancel();
    }
  }

  return (
    <div className="kindform" role="group" aria-label={label} onKeyDown={onGroupKeyDown}>
      <div className="field">
        <label htmlFor={`${uid}-name`}>{adding ? "New kind name" : "Kind name"}</label>
        <input
          id={`${uid}-name`}
          ref={nameRef}
          type="text"
          maxLength={50}
          autoComplete="off"
          value={name}
          aria-invalid={nameErr !== "" ? "true" : undefined}
          aria-describedby={errId}
          onChange={(e) => {
            setName(e.target.value);
            setNameErr("");
          }}
          onKeyDown={onNameKeyDown}
        />
        <p className="fielderr" id={errId}>
          {nameErr}
        </p>
      </div>
      <TintPicker value={tint} onChange={setTint} name={`${uid}-tint`} scheme={scheme} />
      {adding && <p className="hint">New kinds start with Notes on and Gift ideas off.</p>}
      <p className="fielderr" role="alert" id={`${uid}-alert`}>
        {limitText ?? alertText}
      </p>
      <div className="kfbtns">
        <button
          type="button"
          aria-disabled={disabled || busy || limitText !== undefined ? "true" : undefined}
          aria-describedby={limitText !== undefined ? `${uid}-alert` : undefined}
          onClick={() => void submit()}
        >
          {submitLabel}
        </button>
        <button type="button" className="secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
