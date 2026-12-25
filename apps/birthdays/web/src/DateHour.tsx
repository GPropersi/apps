import { useEffect, useRef, useState } from "react";
import type { ComponentProps, MutableRefObject } from "react";
import type { Failure, Settings } from "./api";
import type { Track } from "./DetailSections";
import { HourPicker } from "./HourPicker";
import { useDateHourWriter } from "./useDateHourWriter";

// The per-date send-hour override: the shared picker plus the latest-wins write (useDateHourWriter).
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
  onAlert,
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
  // Called whenever a write failure is showing, so a collapsed Advanced options can open.
  onAlert?: () => void;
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
  const alertRef = useRef(onAlert);
  alertRef.current = onAlert;
  useEffect(() => {
    if (alert !== "") {
      alertRef.current?.();
    }
  }, [alert]);

  return (
    <HourPicker
      idPrefix="dt"
      value={shown}
      settings={settings}
      disabled={disabled}
      error={alert}
      onPick={(h) => submit(h)}
      onReset={() => submit(null)}
      selectRef={selectRef}
    >
      <p className="status ok" role="status" data-testid="hour-status">
        {status}
      </p>
    </HourPicker>
  );
}

type AdvancedHourProps = Omit<ComponentProps<typeof DateHour>, "onAlert">;

// DateHour under a collapsed "Advanced options" disclosure, open when the date already has a custom hour. The open
// state is seeded once on mount (Detail is keyed per date); a write failure forces it open.
export function AdvancedHour(props: AdvancedHourProps) {
  const [open, setOpen] = useState(props.sendHour !== null);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const focusAfterOpen = useRef(false);

  function onAlert() {
    if (open) {
      return;
    }
    const el = detailsRef.current;
    focusAfterOpen.current = el !== null && el.contains(document.activeElement);
    setOpen(true);
  }

  useEffect(() => {
    if (open && focusAfterOpen.current) {
      focusAfterOpen.current = false;
      detailsRef.current?.querySelector("select")?.focus();
    }
  }, [open]);

  return (
    <details
      className="advanced"
      ref={detailsRef}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>Advanced options</summary>
      <DateHour {...props} onAlert={onAlert} />
    </details>
  );
}
