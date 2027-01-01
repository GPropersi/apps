import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Settings as SettingsData } from "./api";
import { COLOR_SCHEMES } from "./api";
import type { SettingKey, SettingsView } from "./settingsStore";
import { Skeleton } from "./Skeleton";
import { browserZone, zoneOptions } from "./zones";

const DAY_ENDS = [0, 1, 2, 3, 4, 5, 6];
const dayEndsLabel = (n: number): string => (n === 0 ? "Midnight" : `${n}:00 AM`);

const SCHEME_LABELS: Record<SettingsData["scheme"], string> = { confetti: "Confetti", frosting: "Frosting", candle: "Candlelight" };

type Choice<V extends string> = { value: V; label: string };

const WEEK_START: Choice<string>[] = [
  { value: "monday", label: "Monday" },
  { value: "sunday", label: "Sunday" },
];
const TAP_MODES: Choice<SettingsData["tap_mode"]>[] = [
  { value: "tap", label: "Tap, with 5 seconds to undo" },
  { value: "hold", label: "Press and hold" },
];
const CELEBRATIONS: Choice<SettingsData["celebration"]>[] = [
  { value: "always", label: "Always" },
  { value: "goals", label: "Completions + goals" },
  { value: "off", label: "Off" },
];
const SCHEMES: Choice<SettingsData["scheme"]>[] = COLOR_SCHEMES.map((value) => ({ value, label: SCHEME_LABELS[value] }));
const TILE_LOOKS: Choice<SettingsData["tile_look"]>[] = [
  { value: "tint", label: "Soft tint" },
  { value: "strong", label: "Bold fill" },
];

function Status({ ui, id }: { ui: SettingsView; id: "export" | SettingKey }) {
  const line = ui.lines[id];
  return (
    <p className={line?.err === true ? "status err" : "status"} role="status">
      {line?.text ?? ""}
    </p>
  );
}

function Setting({ ui, id, children }: { ui: SettingsView; id: "export" | SettingKey; children: ReactNode }) {
  return (
    <div className="setting">
      {children}
      <Status ui={ui} id={id} />
    </div>
  );
}

type GroupProps<K extends SettingKey> = {
  ui: SettingsView;
  id: K;
  legend: string;
  name: string;
  value: SettingsData[K];
  choices: Choice<Extract<SettingsData[K], string>>[];
  variant: "seg" | "opts";
};

// A native radio group: a fieldset with a legend, one radio per choice.
function RadioGroup<K extends SettingKey>({ ui, id, legend, name, value, choices, variant }: GroupProps<K>) {
  return (
    <Setting ui={ui} id={id}>
      <fieldset>
        <legend>{legend}</legend>
        <div className={variant}>
          {choices.map((c) => (
            <label key={c.value} className={variant === "seg" && c.value === value ? "on" : undefined}>
              <input type="radio" name={name} value={c.value} checked={c.value === value} onChange={() => ui.pick(id, c.value as SettingsData[K])} />
              <span>{c.label}</span>
            </label>
          ))}
        </div>
      </fieldset>
    </Setting>
  );
}

export function Settings({ ui }: { ui: SettingsView }) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const zoneRef = useRef<HTMLSelectElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const [dismissed, setDismissed] = useState(false);
  const { open, close } = ui;

  // Outcomes shown are cleared on leaving; one that arrived while this screen was closed shows now.
  useEffect(() => {
    open();
    return () => close();
  }, []);

  const failed = ui.load === "failed";
  useEffect(() => {
    if (failed) {
      alertRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [failed]);

  const v = ui.values;
  const device = browserZone();
  const offer = v !== null && ui.isDefault && device !== null && !dismissed;

  function tryAgain() {
    headingRef.current?.focus();
    ui.retry();
  }

  function applyDevice(zone: string) {
    ui.useZone(zone);
    zoneRef.current?.focus();
  }

  function notNow() {
    setDismissed(true);
    zoneRef.current?.focus();
  }

  return (
    <div className="stack">
      <h2 id="screen-h" data-screen-h tabIndex={-1} ref={headingRef}>
        Settings
      </h2>
      {v === null && !failed && <Skeleton />}
      {v === null && failed && (
        <div className="alert" ref={alertRef}>
          <p role="alert">Couldn't load your settings.</p>
          <div className="actions">
            <button className="secondary" type="button" onClick={tryAgain}>
              Try again
            </button>
          </div>
        </div>
      )}
      {v !== null && (
        <>
          <section className="stack" aria-labelledby="h-days">
            <h3 id="h-days">Days</h3>
            {offer && (
              <div className="banner offer">
                <p>
                  Your device is set to <strong>{device}</strong>. Use it for Done?
                </p>
                <div className="actions">
                  <button className="primary" type="button" onClick={() => applyDevice(device)}>
                    Use {device}
                  </button>
                  <button className="secondary" type="button" onClick={notNow}>
                    Not now
                  </button>
                </div>
              </div>
            )}
            <Setting ui={ui} id="time_zone">
              <div className="field">
                <label htmlFor="tz">Time zone</label>
                <select id="tz" ref={zoneRef} value={v.time_zone} onChange={(e) => ui.pick("time_zone", e.target.value)}>
                  {zoneOptions(v.time_zone).map((z) => (
                    <option key={z} value={z}>
                      {z}
                    </option>
                  ))}
                </select>
              </div>
            </Setting>
            <Setting ui={ui} id="day_ends_at">
              <div className="field">
                <label htmlFor="de">Day ends at</label>
                <select id="de" aria-describedby="de-h" value={v.day_ends_at} onChange={(e) => ui.pick("day_ends_at", Number(e.target.value))}>
                  {DAY_ENDS.map((n) => (
                    <option key={n} value={n}>
                      {dayEndsLabel(n)}
                    </option>
                  ))}
                </select>
                <p className="hint" id="de-h">
                  Anything logged before this time counts for the day before.
                </p>
              </div>
            </Setting>
            <RadioGroup ui={ui} id="week_start" legend="Week starts on" name="ws" value={v.week_start} choices={WEEK_START} variant="seg" />
          </section>

          <section className="stack" aria-labelledby="h-tap">
            <h3 id="h-tap">Tapping</h3>
            <RadioGroup ui={ui} id="tap_mode" legend="How a tap logs" name="tm" value={v.tap_mode} choices={TAP_MODES} variant="opts" />
            <RadioGroup ui={ui} id="celebration" legend="Celebration" name="ce" value={v.celebration} choices={CELEBRATIONS} variant="opts" />
            <Setting ui={ui} id="haptics">
              <label className="check-row">
                <input type="checkbox" checked={v.haptics} aria-describedby="hp-h" onChange={(e) => ui.pick("haptics", e.target.checked)} /> Haptics
              </label>
              <p className="hint" id="hp-h">
                A small buzz on devices that support it.
              </p>
            </Setting>
          </section>

          <section className="stack" aria-labelledby="h-look">
            <h3 id="h-look">Look</h3>
            <RadioGroup ui={ui} id="scheme" legend="Colour scheme" name="sc" value={v.scheme} choices={SCHEMES} variant="seg" />
            <RadioGroup ui={ui} id="tile_look" legend="Done tiles" name="tl" value={v.tile_look} choices={TILE_LOOKS} variant="seg" />
          </section>

          <section className="stack" aria-labelledby="h-data">
            <h3 id="h-data">Your data</h3>
            <p className="hint">Download every log you made as a spreadsheet file (CSV).</p>
            <Setting ui={ui} id="export">
              <p>
                <button className="secondary" type="button" aria-disabled={ui.exportBusy ? "true" : undefined} onClick={() => !ui.exportBusy && ui.download()}>
                  Download CSV
                </button>
              </p>
            </Setting>
          </section>
        </>
      )}
    </div>
  );
}
