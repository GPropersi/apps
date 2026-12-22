import { useRef } from "react";
import type { ChangeEvent, MutableRefObject } from "react";
import { DEFAULT_SEND_HOUR } from "./api";
import type { Failure, Settings } from "./api";
import type { Track } from "./DetailSections";
import { HOURS, hourLabel } from "./format";
import { useDateHourWriter } from "./useDateHourWriter";

// The per-date send-hour override: select, Default/Custom chip and Reset. The latest-wins write lives in
// useDateHourWriter.
export function DateHour({
  id,
  sendHour,
  settings,
  disabled,
  passedRef,
  track,
  say,
  fail,
  onSaved,
}: {
  id: number;
  sendHour: number | null;
  settings: Settings | null;
  disabled: boolean;
  passedRef: MutableRefObject<boolean>;
  track: Track;
  say: (message: string) => void;
  fail: (f: Failure) => string | null;
  // Adopt the server-confirmed hour (null = back to default) into the detail and the list row.
  onSaved: (sendHour: number | null) => void;
}) {
  const selectRef = useRef<HTMLSelectElement>(null);
  const { shown, status, alert, submit } = useDateHourWriter({
    id,
    sendHour,
    passedRef,
    track,
    say,
    fail,
    onSaved,
    focusSelect: () => selectRef.current?.focus(),
  });
  const settingsHour = settings?.send_hour ?? null;
  const custom = shown !== null;
  const value = shown ?? settingsHour ?? DEFAULT_SEND_HOUR;
  const settingsText = settingsHour === null ? "" : hourLabel(settingsHour);
  let hint: string;
  if (custom) {
    hint = settingsHour === null ? "Only this date." : `Only this date. Your send hour in Settings is ${settingsText}.`;
  } else {
    hint =
      settingsHour === null
        ? "Default follows your send hour in Settings."
        : `Default follows your send hour in Settings (${settingsText}).`;
  }

  return (
    <div className="override" role="group" aria-labelledby="dt-hour-h">
      <div className="rhead">
        <strong id="dt-hour-h">Send hour for this date</strong>
        <span className="chip">{custom ? "Custom" : "Default"}</span>
        {custom && (
          <button type="button" className="secondary" disabled={disabled} onClick={() => submit(null)}>
            Reset to default
          </button>
        )}
      </div>
      <label className="sr-only" htmlFor="dt-hour">
        Send hour for this date
      </label>
      <select
        id="dt-hour"
        ref={selectRef}
        value={value}
        disabled={disabled}
        aria-describedby={alert !== "" ? "dt-hour-hint dt-hour-err" : "dt-hour-hint"}
        aria-invalid={alert !== "" ? true : undefined}
        onChange={(e: ChangeEvent<HTMLSelectElement>) => submit(Number(e.target.value))}
      >
        {HOURS.map((h) => (
          <option key={h} value={h}>
            {hourLabel(h)}
          </option>
        ))}
      </select>
      <p className="hint" id="dt-hour-hint">
        {hint}
      </p>
      <p className="fielderr" role="alert" id="dt-hour-err">
        {alert}
      </p>
      <p className="status ok" role="status" data-testid="hour-status">
        {status}
      </p>
    </div>
  );
}
