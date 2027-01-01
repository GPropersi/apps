import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { useApi } from "./apiContext";
import { HOURS, hourLabel } from "./hours";
import { announceStatus, MSG_SETTINGS_ZONE_FIELD, NO_STATUS } from "./messages";
import type { Status } from "./messages";
import { ZoneOptions } from "./ZoneOptions";
import { zoneLabel, zoneOptions } from "./zones";

// What the mounted select holds, reported to App so an arriving zone answer is judged against what is on screen now.
export type ZoneDraft = { zone: string; edited: boolean };

export type ReminderTime = {
  sendHour: number;
  hourStatus: Status;
  onPickHour: (h: number) => void;
  timeZone: string;
  zoneStatus: Status;
  zoneInvalid: boolean;
  zoneSaving: boolean;
  // Resolves to the stored zone, or null when nothing was saved.
  onSaveZone: (sent: string) => Promise<string | null>;
  // Clears App's zone field error and status (a zone edit, or leaving Settings).
  onZoneEdit: () => void;
  draftRef: MutableRefObject<ZoneDraft | null>;
};

// The browser's own zone, empty when it gives none (unlike browserZone(), whose "UTC" fallback is for the dialogs).
function rawBrowserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

function statusClass(s: Status): string {
  return s.tone === "" ? "status" : `status ${s.tone}`;
}

export function ReminderTimeSettings({ time }: { time: ReminderTime }) {
  const { pageDown } = useApi();
  const { sendHour, timeZone, zoneSaving, zoneInvalid, onZoneEdit, draftRef } = time;
  // The zone draft follows the saved zone until the person edits it, so a save that resolves after a remount moves
  // the select to the stored zone.
  const [draft, setDraft] = useState(timeZone);
  const [edited, setEdited] = useState(false);
  const [note, setNote] = useState<Status>(NO_STATUS);
  const draftNow = useRef(draft);
  draftNow.current = draft;
  const selectRef = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    if (!edited) {
      setDraft(timeZone);
    }
  }, [timeZone, edited]);

  useLayoutEffect(() => {
    draftRef.current = { zone: draft, edited };
  });

  // Leaving Settings drops the draft report and any message already shown.
  useEffect(() => {
    return () => {
      draftRef.current = null;
      onZoneEdit();
    };
  }, [draftRef, onZoneEdit]);

  useEffect(() => {
    if (zoneInvalid) {
      selectRef.current?.focus();
    }
  }, [zoneInvalid]);

  // While a zone save is in flight a pick or fill always stays an unsaved edit; otherwise only a zone other than the
  // saved one is.
  function edit(zone: string) {
    setDraft(zone);
    setEdited(zoneSaving || zone !== timeZone);
    onZoneEdit();
  }

  function pickZone(zone: string) {
    if (pageDown) {
      return;
    }
    setNote(NO_STATUS);
    edit(zone);
  }

  function fillBrowserZone() {
    if (pageDown) {
      return;
    }
    const raw = rawBrowserZone();
    if (raw === "") {
      announceStatus(setNote, { text: "Your browser didn't share a time zone. Pick one from the list.", tone: "err" });
      return;
    }
    edit(raw);
    const text =
      !zoneSaving && raw === timeZone
        ? `Your time zone is already ${zoneLabel(raw)}.`
        : `Filled in your browser's time zone, ${zoneLabel(raw)}. Save to use it.`;
    announceStatus(setNote, { text, tone: "ok" });
  }

  async function saveZone() {
    if (pageDown || zoneSaving) {
      return;
    }
    if (!edited || draft === timeZone) {
      setEdited(false);
      // A refusal message stays: Save never claims the refused zone was saved.
      if (!time.zoneStatus.refusal) {
        announceStatus(setNote, { text: "Saved.", tone: "ok" });
      }
      return;
    }
    setNote(NO_STATUS);
    const sent = draft;
    const saved = await time.onSaveZone(sent);
    if (saved !== null && draftNow.current === sent) {
      setEdited(false);
    }
  }

  const zones = zoneOptions(timeZone, draft);
  const zoneShown = time.zoneStatus.text !== "" ? time.zoneStatus : note;

  return (
    <section aria-labelledby="rem-h">
      <h2 id="rem-h">When reminders are sent</h2>
      <p className="offnote">Reminders start working in a later update.</p>
      <div className="field">
        <label htmlFor="send-hour">Send hour</label>
        <select
          id="send-hour"
          value={sendHour}
          aria-describedby="send-hour-hint"
          aria-disabled={pageDown ? "true" : undefined}
          onChange={(e) => time.onPickHour(Number(e.target.value))}
        >
          {HOURS.map((h) => (
            <option key={h} value={h}>
              {hourLabel(h)}
            </option>
          ))}
        </select>
        <p className="hint" id="send-hour-hint">
          To-do reminders are sent at this hour, on the days they're due.
        </p>
      </div>
      <p className={statusClass(time.hourStatus)} role="status" data-testid="hour-status">
        {time.hourStatus.text}
      </p>
      <div className="field">
        <label htmlFor="time-zone">Time zone</label>
        <select
          id="time-zone"
          ref={selectRef}
          value={draft}
          aria-invalid={zoneInvalid ? true : undefined}
          aria-describedby="time-zone-err time-zone-hint"
          aria-disabled={pageDown ? "true" : undefined}
          onChange={(e) => pickZone(e.target.value)}
        >
          <ZoneOptions zones={zones} />
        </select>
        <p className="fielderr" id="time-zone-err">
          {zoneInvalid ? MSG_SETTINGS_ZONE_FIELD : ""}
        </p>
        <p className="hint" id="time-zone-hint">
          Pick the zone you live in, then save it. The send hour is counted in this zone.
        </p>
      </div>
      <div className="row spaced-top zonebtns">
        <button
          type="button"
          className="primary"
          aria-disabled={pageDown || zoneSaving ? "true" : undefined}
          onClick={() => void saveZone()}
        >
          Save time zone
        </button>
        <button type="button" className="secondary" aria-disabled={pageDown ? "true" : undefined} onClick={fillBrowserZone}>
          Use browser zone
        </button>
      </div>
      <p className={statusClass(zoneShown)} role="status" data-testid="zone-status">
        {zoneShown.text}
      </p>
    </section>
  );
}
