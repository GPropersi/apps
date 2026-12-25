import type { ChangeEvent, ReactNode, Ref } from "react";
import type { Settings } from "./api";
import { HOURS, hourLabel } from "./format";

// The presentational send-hour picker shared by the Add form and the date page: heading, Default/Custom chip, Reset,
// select with a leading "Follow Settings" placeholder, hint and error. No fetches.
export function HourPicker({
  idPrefix,
  value,
  settings,
  disabled,
  error,
  onPick,
  onReset,
  selectRef,
  children,
}: {
  children?: ReactNode;
  idPrefix: string;
  value: number | null;
  settings: Settings | null;
  disabled: boolean;
  error: string;
  onPick: (hour: number) => void;
  onReset: () => void;
  selectRef?: Ref<HTMLSelectElement>;
}) {
  const settingsHour = settings?.send_hour ?? null;
  const custom = value !== null;
  const settingsText = settingsHour === null ? "" : hourLabel(settingsHour);
  const placeholder = settingsHour === null ? "Follow Settings" : `Follow Settings (${settingsText})`;
  let hint: string;
  if (custom) {
    hint = settingsHour === null ? "Only this date." : `Only this date. Your send hour in Settings is ${settingsText}.`;
  } else {
    hint =
      settingsHour === null
        ? "Default follows your send hour in Settings."
        : `Default follows your send hour in Settings (${settingsText}).`;
  }
  const hid = `${idPrefix}-hour`;

  return (
    <div className="override" role="group" aria-labelledby={`${hid}-h`}>
      <div className="rhead">
        <strong id={`${hid}-h`}>Send hour for this date</strong>
        <span className="chip">{custom ? "Custom" : "Default"}</span>
        {custom && (
          <button type="button" className="secondary" disabled={disabled} onClick={onReset}>
            Reset to default
          </button>
        )}
      </div>
      <label className="sr-only" htmlFor={hid}>
        Send hour for this date
      </label>
      <select
        id={hid}
        ref={selectRef}
        value={value === null ? "" : String(value)}
        disabled={disabled}
        aria-describedby={error !== "" ? `${hid}-hint ${hid}-err` : `${hid}-hint`}
        aria-invalid={error !== "" ? true : undefined}
        onChange={(e: ChangeEvent<HTMLSelectElement>) => {
          if (e.target.value === "") {
            onReset();
          } else {
            onPick(Number(e.target.value));
          }
        }}
      >
        <option value="">{placeholder}</option>
        {HOURS.map((h) => (
          <option key={h} value={String(h)}>
            {hourLabel(h)}
          </option>
        ))}
      </select>
      <p className="hint" id={`${hid}-hint`}>
        {hint}
      </p>
      <p className="fielderr" role="alert" id={`${hid}-err`}>
        {error}
      </p>
      {children}
    </div>
  );
}
