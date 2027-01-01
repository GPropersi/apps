import { useEffect, useRef, useState } from "react";
import type { MutableRefObject } from "react";
import { useApi } from "./apiContext";
import { failureText } from "./messages";
import type { ColorScheme, Phone } from "./api";
import { type Fail, PhoneNotifications } from "./PhoneNotifications";
import { ReminderTimeSettings } from "./ReminderTimeSettings";
import type { ReminderTime } from "./ReminderTimeSettings";

// `sw` is the swatch class prefix in styles.css (CSP forbids inline style attributes).
const SCHEMES: { value: ColorScheme; label: string; sw: string }[] = [
  { value: "confetti", label: "Confetti", sw: "sw-cf" },
  { value: "frosting", label: "Frosting", sw: "sw-fr" },
  { value: "candle", label: "Candlelight", sw: "sw-cn" },
];

// Settings holds no scheme state: App owns the visible scheme, the confirmed one, the status text and the save
// bookkeeping, so none of it is re-seeded when this screen remounts on a route change.
export function Settings({
  available,
  scheme,
  status,
  onPick,
  name,
  nameStatus,
  nameInvalid,
  nameSaving,
  onSaveName,
  time,
  phone,
}: {
  // False unless /api/me answered ok: the picker and phone section need it.
  available: boolean;
  scheme: ColorScheme;
  status: string;
  onPick: (next: ColorScheme) => void;
  // The held display name, its status text, whether the server refused the last one, and whether a save is in flight.
  name: string;
  nameStatus: string;
  nameInvalid: boolean;
  nameSaving: boolean;
  // Resolves to the stored name, or null when nothing was saved.
  onSaveName: (sent: string) => Promise<string | null>;
  // The send hour and time zone, held by App like the scheme and name.
  time: ReminderTime;
  // Null when the account has no phone notifications section.
  phone: {
    initialPhone: Phone | null;
    onSessionFailure: Fail;
    resetRef: MutableRefObject<(() => void) | null>;
  } | null;
}) {
  const { pageDown } = useApi();
  // The typed name. `edited` is set by typing and cleared by a successful save of the same text; the draft follows the
  // held name only while it is clear, and Save sends the name only while it is set.
  const [draft, setDraft] = useState(name);
  const [edited, setEdited] = useState(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  useEffect(() => {
    if (!edited) {
      setDraft(name);
    }
  }, [name, edited]);

  async function saveName() {
    if (pageDown || nameSaving || !edited) {
      return;
    }
    const sent = draft;
    const saved = await onSaveName(sent);
    if (saved !== null && draftRef.current === sent) {
      setDraft(saved);
      setEdited(false);
    }
  }

  if (!available) {
    return (
      <section aria-labelledby="settings-h">
        <h2 id="settings-h" data-screen-h tabIndex={-1}>
          Settings
        </h2>
        <p className="status">Settings are unavailable.</p>
      </section>
    );
  }

  return (
    <>
      <section aria-labelledby="settings-h">
        <h2 id="settings-h" data-screen-h tabIndex={-1}>
          Settings
        </h2>
        <fieldset className="spaced">
          <legend>Color scheme</legend>
          <div className="schemes">
            {SCHEMES.map((s) => (
              <label key={s.value} className={scheme === s.value ? "on" : undefined}>
                <input
                  type="radio"
                  name="palette"
                  value={s.value}
                  checked={scheme === s.value}
                  aria-disabled={pageDown ? "true" : undefined}
                  onChange={() => onPick(s.value)}
                />
                <span className="swatch" aria-hidden="true">
                  <i className={`${s.sw}1`} />
                  <i className={`${s.sw}2`} />
                  <i className={`${s.sw}3`} />
                </span>
                {s.label}
              </label>
            ))}
          </div>
          <p className="hint">Light or dark follows your device.</p>
        </fieldset>
        <p className="status" role="status" data-testid="settings-status">
          {status}
        </p>
      </section>
      <section aria-labelledby="name-h">
        <h2 id="name-h">Your name</h2>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void saveName();
          }}
        >
          <div className="field">
            <label htmlFor="display-name">Name</label>
            <input
              id="display-name"
              type="text"
              autoComplete="off"
              value={draft}
              aria-invalid={nameInvalid ? true : undefined}
              aria-describedby={nameInvalid ? "display-name-hint display-name-err" : "display-name-hint"}
              onChange={(e) => {
                setDraft(e.target.value);
                setEdited(true);
              }}
            />
            <p className="hint" id="display-name-hint">
              Shown next to the ideas you add, to people on your trips.
            </p>
            <p className="fielderr" id="display-name-err">
              {nameInvalid ? failureText("invalid_display_name") : ""}
            </p>
          </div>
          <button type="submit" className="secondary" aria-disabled={pageDown || nameSaving ? "true" : undefined}>
            Save
          </button>
        </form>
        <p className="status" role="status" data-testid="name-status">
          {nameStatus}
        </p>
      </section>
      <ReminderTimeSettings time={time} />
      {phone !== null && (
        <PhoneNotifications
          initialPhone={phone.initialPhone}
          pageDown={pageDown}
          onSessionFailure={phone.onSessionFailure}
          resetRef={phone.resetRef}
          refreshWithMe
        />
      )}
    </>
  );
}
