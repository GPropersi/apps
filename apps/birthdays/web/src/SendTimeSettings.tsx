import { useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_SEND_HOUR, patchSettings } from "./api";
import type { SessionFail, Settings } from "./api";
import { hour12 } from "./format";
import { failureText } from "./messages";
import { MSG_SAVED, MSG_SAVING } from "./useSettingsSaver";
import type { SettingsSaver } from "./useSettingsSaver";

// The common zones, west to east, with friendly labels; shown first. Every other zone follows in "All time zones".
export const TIME_ZONES: { id: string; label: string }[] = [
  { id: "Pacific/Honolulu", label: "Hawaii (Honolulu)" },
  { id: "America/Anchorage", label: "Alaska (Anchorage)" },
  { id: "America/Los_Angeles", label: "Pacific Time (Los Angeles)" },
  { id: "America/Phoenix", label: "Arizona (Phoenix)" },
  { id: "America/Denver", label: "Mountain Time (Denver)" },
  { id: "America/Chicago", label: "Central Time (Chicago)" },
  { id: "America/Mexico_City", label: "Mexico City" },
  { id: "America/New_York", label: "Eastern Time (New York)" },
  { id: "America/Bogota", label: "Bogota" },
  { id: "America/Halifax", label: "Atlantic Time (Halifax)" },
  { id: "America/St_Johns", label: "Newfoundland (St. John's)" },
  { id: "America/Santiago", label: "Santiago" },
  { id: "America/Sao_Paulo", label: "Sao Paulo" },
  { id: "America/Argentina/Buenos_Aires", label: "Buenos Aires" },
  { id: "Atlantic/Reykjavik", label: "Iceland (Reykjavik)" },
  { id: "UTC", label: "UTC" },
  { id: "Europe/London", label: "London" },
  { id: "Europe/Paris", label: "Central European Time (Paris)" },
  { id: "Africa/Lagos", label: "West Africa (Lagos)" },
  { id: "Europe/Athens", label: "Eastern European Time (Athens)" },
  { id: "Africa/Cairo", label: "Cairo" },
  { id: "Africa/Johannesburg", label: "Johannesburg" },
  { id: "Europe/Istanbul", label: "Istanbul" },
  { id: "Europe/Moscow", label: "Moscow" },
  { id: "Africa/Nairobi", label: "Nairobi" },
  { id: "Asia/Dubai", label: "Dubai" },
  { id: "Asia/Karachi", label: "Karachi" },
  { id: "Asia/Kolkata", label: "India (Kolkata)" },
  { id: "Asia/Dhaka", label: "Dhaka" },
  { id: "Asia/Bangkok", label: "Bangkok" },
  { id: "Asia/Singapore", label: "Singapore" },
  { id: "Asia/Shanghai", label: "China (Shanghai)" },
  { id: "Asia/Hong_Kong", label: "Hong Kong" },
  { id: "Asia/Manila", label: "Manila" },
  { id: "Australia/Perth", label: "Western Australia (Perth)" },
  { id: "Asia/Tokyo", label: "Tokyo" },
  { id: "Asia/Seoul", label: "Seoul" },
  { id: "Australia/Adelaide", label: "Adelaide" },
  { id: "Australia/Sydney", label: "Eastern Australia (Sydney)" },
  { id: "Pacific/Auckland", label: "New Zealand (Auckland)" },
];

const NO_BROWSER_ZONE = "Your browser didn't share a time zone. Pick one from the list.";

function hourLabel(h: number): string {
  return `${hour12(h)} ${h < 12 ? "AM" : "PM"}`;
}

const HOURS: number[] = Array.from({ length: 24 }, (_, i) => i);

// The dropdown choices: the major zones, plus the saved zone and the current draft when they are not in that list
// (shown by their IANA name, first), so a select never has a value with no option.
type Zone = { id: string; label: string };

// Every zone the browser knows (one entry per IANA zone), minus the common ones listed above. Browsers without
// Intl.supportedValuesOf get only the common list.
function otherZones(): Zone[] {
  try {
    const fn = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    if (typeof fn !== "function") {
      return [];
    }
    const got = fn.call(Intl, "timeZone");
    if (!Array.isArray(got)) {
      return [];
    }
    return got.filter((id) => !TIME_ZONES.some((z) => z.id === id)).map((id) => ({ id, label: id.replaceAll("_", " ") }));
  } catch {
    return [];
  }
}

const OTHER_ZONES: Zone[] = otherZones();
export const ALL_ZONE_IDS: string[] = [...TIME_ZONES, ...OTHER_ZONES].map((z) => z.id);

// The dropdown choices: the saved zone and the current draft first when neither list has them (an old or unusual saved
// value), so a select never has a value with no option. A person can only pick from the two lists.
function zoneChoices(saved: string, draft: string): Zone[] {
  const extra: Zone[] = [];
  for (const id of [saved.trim(), draft.trim()]) {
    if (id !== "" && !ALL_ZONE_IDS.includes(id) && !extra.some((z) => z.id === id)) {
      extra.push({ id, label: id });
    }
  }
  return extra;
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
// (picked from a dropdown, saved by an explicit button, because the server can reject a zone and the saver has no
// per-field error).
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
  const input = useRef<HTMLSelectElement>(null);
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

  const zones = useMemo(() => zoneChoices(saved, draft), [saved, draft]);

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
        // A zone picked while the request was in flight stays; it is still a pending edit.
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
        <select
          ref={input}
          id="time-zone"
          disabled={disabled}
          value={draft}
          aria-invalid={zoneErr !== "" ? true : undefined}
          aria-describedby="time-zone-err time-zone-hint"
          onChange={(e) => {
            dirty.current = true;
            setDraft(e.target.value);
            setZoneStatus("");
          }}
        >
          {draft === "" && <option value="" />}
          {zones.map((z) => (
            <option key={z.id} value={z.id}>
              {z.label}
            </option>
          ))}
          <optgroup label="Common time zones">
            {TIME_ZONES.map((z) => (
              <option key={z.id} value={z.id}>
                {z.label}
              </option>
            ))}
          </optgroup>
          {OTHER_ZONES.length > 0 && (
            <optgroup label="All time zones">
              {OTHER_ZONES.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.label}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <p className="fielderr" id="time-zone-err">
          {zoneErr}
        </p>
        <p className="hint" id="time-zone-hint">
          Pick the zone you live in, then save it. Your dates are counted in this zone.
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
