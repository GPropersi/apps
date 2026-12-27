import type { MutableRefObject } from "react";
import { useApi } from "./apiContext";
import type { ColorScheme, Phone } from "./api";
import { type Fail, PhoneNotifications } from "./PhoneNotifications";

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
  phone,
}: {
  // False unless /api/me answered ok: the picker and phone section need it.
  available: boolean;
  scheme: ColorScheme;
  status: string;
  onPick: (next: ColorScheme) => void;
  // Null when the account has no phone notifications section.
  phone: {
    initialPhone: Phone | null;
    onSessionFailure: Fail;
    resetRef: MutableRefObject<(() => void) | null>;
  } | null;
}) {
  const { pageDown } = useApi();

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
