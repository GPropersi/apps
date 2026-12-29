// Time zone choices shared by the trip and item dialogs.
const COMMON_ZONES = [
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "America/Anchorage",
  "Pacific/Honolulu",
  "America/Toronto",
  "America/Mexico_City",
  "America/Sao_Paulo",
  "Europe/London",
  "Europe/Lisbon",
  "Europe/Paris",
  "Europe/Berlin",
  "Africa/Cairo",
  "Asia/Dubai",
  "Asia/Kolkata",
  "Asia/Bangkok",
  "Asia/Tokyo",
  "Australia/Sydney",
  "Pacific/Auckland",
  "UTC",
];

export function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

// A short common list first, then every zone the browser knows; the given zones (the browser's, an edited trip's) are
// always present.
export function zoneOptions(...required: string[]): string[] {
  let all: string[] = [];
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  if (typeof intl.supportedValuesOf === "function") {
    try {
      all = intl.supportedValuesOf("timeZone");
    } catch {
      all = [];
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const z of [...required, ...COMMON_ZONES, ...all]) {
    if (z !== "" && !seen.has(z)) {
      seen.add(z);
      out.push(z);
    }
  }
  return out;
}

// True when the browser knows the zone (an invalid IANA name throws).
export function knownZone(zone: string): boolean {
  if (zone === "") {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
