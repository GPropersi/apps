import type { Destination } from "./api";
import { sentDate } from "./IncomingReview";
import { deviceLabel } from "./webpush-util";

const APPLE_SUFFIX = /^.* on (iPhone|iPad)$/;

// The web check for a device name: trimmed, then 1-32 characters counted by code point (the server's rule).
export function checkDeviceName(raw: string): { ok: true; name: string } | { ok: false } {
  const name = raw.trim();
  const length = Array.from(name).length;
  return length >= 1 && length <= 32 ? { ok: true, name } : { ok: false };
}

// The system (iPhone or iPad) of an Apple push device row, or "" for any other row.
export function appleSystem(d: Destination): "iPhone" | "iPad" | "" {
  const m = APPLE_SUFFIX.exec(d.device_type ?? "");
  return m === null ? "" : (m[1] as "iPhone" | "iPad");
}

// The live (not stale, not expired) Home Screen rows of one system.
export function liveAppleRows(rows: Destination[], system: string): Destination[] {
  return rows.filter((d) => appleSystem(d) === system && !d.stale && d.expired !== true);
}

// What kind of device a push row is, in plain words; "" when the server did not record a type. Every iPhone and iPad row
// is a Home Screen app (iOS allows web push nowhere else).
export function typeText(d: Destination): string {
  const type = d.device_type ?? "";
  if (type === "") {
    return "";
  }
  const apple = APPLE_SUFFIX.exec(type);
  if (apple !== null) {
    return `Dates Home Screen app on ${apple[1]}`;
  }
  if (d.standalone === true) {
    const system = type.includes(" on ") ? type.slice(type.lastIndexOf(" on ") + 4) : "";
    if (system === "Android") {
      return "Dates Home Screen app on Android";
    }
    return system === "" ? "Installed Dates app" : `Installed Dates app on ${system}`;
  }
  return type;
}

// "Dec 12", with the year when it is not the current one.
export function dateText(iso: string, now: Date = new Date()): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) {
    return "";
  }
  const base = sentDate(iso);
  return when.getFullYear() === now.getFullYear() ? base : `${base}, ${when.getFullYear()}`;
}

// The grey line under a push device's name as separate parts (type, added date, last sent date, then the short code), so
// a row can keep each part together when the line wraps. A missing part is skipped, so a row with no recorded send has
// no send part.
export function detailsParts(d: Destination, now: Date = new Date()): string[] {
  const parts: string[] = [];
  const type = typeText(d);
  if (type !== "") {
    parts.push(type);
  }
  const added = d.created_at === undefined ? "" : dateText(d.created_at, now);
  if (added !== "") {
    parts.push(`Added ${added}`);
  }
  const sent = d.last_sent_at === undefined || d.last_sent_at === null ? "" : dateText(d.last_sent_at, now);
  if (sent !== "") {
    parts.push(`Last sent ${sent}`);
  }
  if (d.hint !== "") {
    parts.push(d.hint);
  }
  return parts;
}

// The default name of this browser's device ("iPhone", "Windows"): the system part of the automatic text, by the same
// rule as the server.
export function defaultName(ua: string, maxTouchPoints: number): string {
  const label = deviceLabel(ua, maxTouchPoints);
  const at = label.lastIndexOf(" on ");
  return at < 0 ? label : label.slice(at + 4);
}
