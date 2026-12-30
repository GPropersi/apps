import { useEffect, useState } from "react";
import { EMPTY_TRAIL, formatTrailTime, tappedRow } from "./taptrail";
import type { Trail, TrailReader } from "./taptrail";

// "Last notification on this device": the tap trail, a diagnostic for the iPhone Home Screen tap investigation that
// the follow-up fix plan reviews. It only reads; ThisDevice clears it (Turn on, Turn off, Remove of the own row). A
// sign-out or an account switch that never goes through those leaves the entries (the cache is per origin, not per
// user); that is accepted for this diagnostic, the next Turn on clears it.
//
// The Tapped row 2 ("Not seen by Dates") means only "the app opened after the last arrival and no tap was recorded":
// the page records `opened` on every boot, so any reload or hand-open after an old notification reads the same until
// the next arrival. The follow-up fix plan must not over-read it. No behaviour change.
export const TRAIL_NOTHING = "Nothing recorded yet";
export const TRAIL_TAP_NONE = "No tap recorded yet";
export const TRAIL_TAP_UNSEEN = "Not seen by Dates (the phone opened the app itself)";
export const TRAIL_NO_RUN = "Dates did not run for this notification";

function linkText(link: string): string {
  return link === "" ? "none" : link;
}

export function arrivedText(t: Trail): string {
  if (t.arrived === null) {
    return TRAIL_NOTHING;
  }
  return `${formatTrailTime(t.arrived.at)} · link ${linkText(t.arrived.link)} · shown by Dates`;
}

export function tappedText(t: Trail): string {
  const row = tappedRow(t);
  if (row.kind === "handled" && t.tapped !== null) {
    return `${formatTrailTime(t.tapped.at)} · Dates handled the tap · opened ${linkText(t.tapped.link)}`;
  }
  return row.kind === "not_seen" ? TRAIL_TAP_UNSEEN : TRAIL_TAP_NONE;
}

export function openedText(t: Trail): string {
  if (t.opened === null) {
    return TRAIL_NOTHING;
  }
  const noDate = t.opened.link.includes("#/b/") ? "" : " (no date in the address)";
  return `${formatTrailTime(t.opened.at)} at ${linkText(t.opened.link)}${noDate}`;
}

export function TapTrail({ reader }: { reader: TrailReader }) {
  const [trail, setTrail] = useState<Trail>(EMPTY_TRAIL);

  useEffect(() => {
    let alive = true;
    function load() {
      reader.read().then(
        (t) => {
          if (alive) {
            setTrail(t);
          }
        },
        () => {},
      );
    }
    function onVisible() {
      if (document.visibilityState === "visible") {
        load();
      }
    }
    load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [reader]);

  const derived = trail.opened !== null && trail.arrived === null;
  return (
    <details className="taptrail" data-testid="taptrail">
      <summary>Last notification on this device</summary>
      <dl>
        <dt>Arrived</dt>
        <dd data-testid="trail-arrived">{arrivedText(trail)}</dd>
        <dt>Tapped</dt>
        <dd data-testid="trail-tapped">{tappedText(trail)}</dd>
        <dt>App opened</dt>
        <dd data-testid="trail-opened">{openedText(trail)}</dd>
      </dl>
      {derived && (
        <p className="hint" data-testid="trail-norun">
          {TRAIL_NO_RUN}
        </p>
      )}
    </details>
  );
}
