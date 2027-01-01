import { describe, expect, it } from "vitest";
import type { Destination } from "./api";
import { dateText, defaultName, detailsParts, typeText } from "./deviceText";

const NOW = new Date(2026, 11, 31, 12, 0, 0);

function push(over: Partial<Destination> = {}): Destination {
  return { id: 1, kind: "webpush", label: "iPhone", hint: "b631", stale: false, ...over };
}

describe("typeText", () => {
  it("calls every iPhone and iPad row a Home Screen app", () => {
    expect(typeText(push({ device_type: "Safari on iPhone" }))).toBe("Dates Home Screen app on iPhone");
    expect(typeText(push({ device_type: "Chrome on iPad" }))).toBe("Dates Home Screen app on iPad");
  });
  it("names a standalone Android and desktop install", () => {
    expect(typeText(push({ device_type: "Chrome on Android", standalone: true }))).toBe("Dates Home Screen app on Android");
    expect(typeText(push({ device_type: "Chrome on Windows", standalone: true }))).toBe("Installed Dates app on Windows");
  });
  it("shows the automatic text for any other row and nothing when unknown", () => {
    expect(typeText(push({ device_type: "Chrome on Windows" }))).toBe("Chrome on Windows");
    expect(typeText(push({ device_type: "Chrome on Android", standalone: false }))).toBe("Chrome on Android");
    expect(typeText(push())).toBe("");
  });
});

describe("dateText", () => {
  it("omits the year in the current year and shows it otherwise", () => {
    expect(dateText(new Date(2026, 11, 12, 9).toISOString(), NOW)).toBe("Dec 12");
    expect(dateText(new Date(2025, 11, 12, 9).toISOString(), NOW)).toBe("Dec 12, 2025");
    expect(dateText("not a date", NOW)).toBe("");
  });
});

describe("detailsParts", () => {
  const detailsLine = (d: Destination, now: Date) => detailsParts(d, now).join(" · ");
  const added = new Date(2026, 11, 12, 9).toISOString();
  const sent = new Date(2025, 11, 30, 9).toISOString();
  it("joins type, added, last sent and the code", () => {
    const d = push({ device_type: "Safari on iPhone", created_at: added, last_sent_at: sent });
    expect(detailsLine(d, NOW)).toBe("Dates Home Screen app on iPhone · Added Dec 12 · Last sent Dec 30, 2025 · b631");
  });
  it("has no send part without a recorded send", () => {
    const d = push({ device_type: "Safari on iPhone", created_at: added, last_sent_at: null });
    expect(detailsLine(d, NOW)).toBe("Dates Home Screen app on iPhone · Added Dec 12 · b631");
  });
  it("is only the code for a row from an older server", () => {
    expect(detailsLine(push(), NOW)).toBe("b631");
  });
});

describe("defaultName", () => {
  it("is the system part of the automatic label", () => {
    const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";
    expect(defaultName(iphone, 5)).toBe("iPhone");
    expect(defaultName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0 Safari/537.36", 0)).toBe("Windows");
  });
});
