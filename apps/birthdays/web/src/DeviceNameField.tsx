import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent, RefObject } from "react";
import { checkDeviceName } from "./deviceText";
import { DEVICE_NAME_ERROR } from "./messages";

// The "Device name" input with its field error, following KindForm: the error is linked by aria-describedby and Enter
// is ignored while an IME composition is open. The parent owns the text.
export function DeviceNameField({
  value,
  onChange,
  error,
  inputRef,
  onEnter,
  onEscape,
}: {
  value: string;
  onChange: (next: string) => void;
  error: string;
  inputRef: RefObject<HTMLInputElement | null>;
  onEnter?: () => void;
  onEscape?: () => void;
}) {
  const uid = useId();
  const errId = `${uid}-err`;

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Escape" && onEscape !== undefined) {
      e.stopPropagation();
      onEscape();
      return;
    }
    if (e.key !== "Enter") {
      return;
    }
    e.preventDefault();
    // Enter confirms an IME composition; it must not submit.
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    onEnter?.();
  }

  return (
    <div className="field devname">
      <label htmlFor={`${uid}-name`}>Device name</label>
      <input
        id={`${uid}-name`}
        ref={inputRef}
        type="text"
        autoComplete="off"
        value={value}
        aria-invalid={error !== "" ? "true" : undefined}
        aria-describedby={errId}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <p className="fielderr" id={errId} aria-live="assertive">
        {error}
      </p>
    </div>
  );
}

// What the Settings controller hands a row: which rename form is open, and the actions on it.
export interface RenameControl {
  // The row whose form is open, else null.
  openId: number | null;
  // Rows with a save in flight (a closed form's save still counts).
  saving: ReadonlySet<number>;
  // The server's `invalid_label` text, and any other save failure, for the open form.
  fieldError: string;
  alertText: string;
  // Rename buttons are unavailable while another operation or confirm is open.
  blocked: boolean;
  start(id: number): void;
  save(id: number, name: string): void;
  cancel(id: number): void;
}

// One row's rename form: replaces that row's buttons, takes focus and selects the text. Enter or Save saves, Escape or
// Cancel closes. The typed text lives here, so a list reload under the form never loses it.
export function RenameForm({ id, initial, control }: { id: number; initial: string; control: RenameControl }) {
  const [text, setText] = useState(initial);
  const [webError, setWebError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const saving = control.saving.has(id);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  // The server's field error puts focus back in the field.
  const serverError = control.fieldError;
  useEffect(() => {
    if (serverError !== "") {
      inputRef.current?.focus();
    }
  }, [serverError]);

  function submit() {
    if (saving) {
      return;
    }
    const checked = checkDeviceName(text);
    if (!checked.ok) {
      setWebError(DEVICE_NAME_ERROR);
      inputRef.current?.focus();
      return;
    }
    setWebError("");
    control.save(id, checked.name);
  }

  return (
    <div className="renameform" role="group" aria-label="Rename device">
      <DeviceNameField
        value={text}
        onChange={(next) => {
          setText(next);
          setWebError("");
        }}
        error={webError !== "" ? webError : control.fieldError}
        inputRef={inputRef}
        onEnter={submit}
        onEscape={() => control.cancel(id)}
      />
      <p className="fielderr" role="alert">
        {control.alertText}
      </p>
      <div className="actions">
        <button type="button" className="primary" aria-disabled={saving ? "true" : undefined} onClick={submit}>
          {saving ? "Saving…" : "Save"}
        </button>
        <button type="button" className="secondary" onClick={() => control.cancel(id)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// The Rename button of one row; its accessible name carries the device's name.
export function RenameButton({ id, name, control }: { id: number; name: string; control: RenameControl }) {
  const unavailable = control.blocked || (control.openId !== null && control.openId !== id);
  return (
    <button
      className="secondary"
      type="button"
      data-rename={id}
      aria-disabled={unavailable ? "true" : undefined}
      aria-label={`Rename ${name}`}
      onClick={() => {
        if (!unavailable) {
          control.start(id);
        }
      }}
    >
      Rename
    </button>
  );
}
