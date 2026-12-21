import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { DEFAULT_SEND_HOUR, patchSettings } from "./api";
import type { SessionFail, Settings } from "./api";
import { hour12 } from "./format";
import { failureText } from "./messages";
import { MSG_SAVED, MSG_SAVING } from "./useSettingsSaver";
import type { SettingsSaver } from "./useSettingsSaver";

export const FALLBACK_TIME_ZONES: string[] = [
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "Europe/London",
  "Europe/Paris",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Pacific/Auckland",
  "UTC",
];

const NO_BROWSER_ZONE = "Your browser didn't share a time zone. Type one, like America/New_York.";

function hourLabel(h: number): string {
  return `${hour12(h)} ${h < 12 ? "AM" : "PM"}`;
}

const HOURS: number[] = Array.from({ length: 24 }, (_, i) => i);

function listZones(saved: string): string[] {
  let zones: string[] = FALLBACK_TIME_ZONES;
  try {
    const fn = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    if (typeof fn === "function") {
      const got = fn.call(Intl, "timeZone");
      if (Array.isArray(got) && got.length > 0) {
        zones = got;
      }
    }
  } catch {
    zones = FALLBACK_TIME_ZONES;
  }
  return saved === "" || zones.includes(saved) ? zones : [saved, ...zones];
}

function browserZone(): string {
  try {
    const z = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof z === "string" ? z.trim() : "";
  } catch {
    return "";
  }
}

// The "When reminders are sent" section: the send hour (saved at once through the shared saver) and the time zone
// (saved by an explicit button or Enter, because the server can reject a zone and the saver has no per-field error).
export function SendTimeSettings({
  settings,
  saver,
  disabled,
  onSessionFailure,
  onNotice,
}: {
  settings: Settings | null;
  saver: SettingsSaver;
  disabled: boolean;
  onSessionFailure: SessionFail;
  onNotice: (message: string) => void;
}) {
  const saved = settings?.time_zone ?? "";
  const [draft, setDraft] = useState(saved);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const dirty = useRef(false);
  const busy = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const [zoneErr, setZoneErr] = useState("");
  const [zoneStatus, setZoneStatus] = useState("");
  const [zoneStatusErr, setZoneStatusErr] = useState(false);
  const [browserHint, setBrowserHint] = useState("");

  const [showHourStatus, setShowHourStatus] = useState(false);
  const hourPending = useRef(false);

  useEffect(() => {
    if (!dirty.current) {
      setDraft(saved);
    }
  }, [saved]);

  // The saver has one status for every pref: the line beside the hour belongs to the hour only until another pref's
  // save starts without an hour change since the last settle.
  const { status } = saver;
  useEffect(() => {
    if (status === MSG_SAVING) {
      if (!hourPending.current) {
        setShowHourStatus(false);
      }
    } else {
      hourPending.current = false;
    }
  }, [status]);

  const zones = useMemo(() => listZones(saved), [saved]);

  const setZoneOk = (text: string) => {
    setZoneStatus(text);
    setZoneStatusErr(false);
  };

  const saveZone = async () => {
    if (busy.current || disabled || settings === null) {
      return;
    }
    const value = draft.trim();
    setBrowserHint("");
    if (value === "") {
      setZoneErr(failureText("invalid_zone"));
      setZoneStatus("");
      input.current?.focus();
      return;
    }
    if (value === saved) {
      setZoneErr("");
      setDraft(value);
      dirty.current = false;
      setZoneOk(MSG_SAVED);
      return;
    }
    busy.current = true;
    setZoneStatus("");
    try {
      const res = await patchSettings({ time_zone: value });
      if (res.kind === "ok") {
        saver.adopt({ time_zone: res.data.time_zone });
        // Text typed while the request was in flight stays; it is still a pending edit.
        if (draftRef.current.trim() === value) {
          dirty.current = false;
          setDraft(res.data.time_zone);
        }
        setZoneErr("");
        setZoneOk(MSG_SAVED);
        return;
      }
      if (res.kind === "invalid_zone") {
        setZoneErr(failureText("invalid_zone"));
        input.current?.focus();
        return;
      }
      if (onSessionFailure(res)) {
        return;
      }
      setZoneStatus(failureText(res.kind));
      setZoneStatusErr(true);
    } finally {
      busy.current = false;
    }
  };

  const useBrowserZone = () => {
    const zone = browserZone();
    if (zone === "") {
      setBrowserHint(NO_BROWSER_ZONE);
      onNotice(NO_BROWSER_ZONE);
      return;
    }
    setBrowserHint("");
    setZoneErr("");
    setZoneStatus("");
    if (zone === saved.trim()) {
      dirty.current = false;
      setDraft(saved);
      onNotice(`Your time zone is already ${zone}.`);
      return;
    }
    dirty.current = true;
    setDraft(zone);
    onNotice(`Filled in your browser's time zone, ${zone}. Save to use it.`);
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void saveZone();
    }
  };

  return (
    <section aria-labelledby="st-h">
      <h2 id="st-h">When reminders are sent</h2>
      <div className="field">
        <label htmlFor="send-hour">Send hour</label>
        <select
          id="send-hour"
          disabled={disabled}
          aria-describedby="send-hour-hint"
          value={String(settings?.send_hour ?? DEFAULT_SEND_HOUR)}
          onChange={(e) => {
            hourPending.current = true;
            setShowHourStatus(true);
            saver.save({ send_hour: Number(e.target.value) });
          }}
        >
          {HOURS.map((h) => (
            <option key={h} value={String(h)}>
              {hourLabel(h)}
            </option>
          ))}
        </select>
        <p className="hint" id="send-hour-hint">
          If you pick an hour that has already passed today, today's reminders go out on the next hourly run.
        </p>
        <p className={showHourStatus && saver.error ? "status err" : "status ok"} data-testid="hour-status">
          {showHourStatus ? saver.status : ""}
        </p>
      </div>
      <div className="field">
        <label htmlFor="time-zone">Time zone</label>
        <input
          ref={input}
          type="text"
          id="time-zone"
          list="time-zones"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          disabled={disabled}
          value={draft}
          aria-invalid={zoneErr !== "" ? true : undefined}
          aria-describedby="time-zone-err time-zone-hint"
          onChange={(e) => {
            dirty.current = true;
            setDraft(e.target.value);
            setZoneStatus("");
          }}
          onKeyDown={onKey}
        />
        <datalist id="time-zones">
          {zones.map((z) => (
            <option key={z} value={z} />
          ))}
        </datalist>
        <p className="fielderr" id="time-zone-err">
          {zoneErr}
        </p>
        <p className="hint" id="time-zone-hint">
          A name like America/New_York. Your dates are counted in this zone.
        </p>
      </div>
      <div className="row spaced-top">
        <button type="button" className="primary" disabled={disabled} onClick={() => void saveZone()}>
          Save time zone
        </button>
        <button type="button" className="secondary" disabled={disabled} onClick={useBrowserZone}>
          Use browser zone
        </button>
      </div>
      <p className="hint">{browserHint}</p>
      <p className={zoneStatusErr ? "status err" : "status ok"} role="status" data-testid="sendtime-status">
        {zoneStatus}
      </p>
    </section>
  );
}
