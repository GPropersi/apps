// Time zone choices for Settings.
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

// The device's zone, or null when Intl gives none.
export function browserZone(): string | null {
  try {
    const z = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof z === "string" && z !== "" ? z : null;
  } catch {
    return null;
  }
}

// The given zones first (the saved zone is always present), then a short common list, then every zone the browser knows.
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
  for (const z of [...COMMON_ZONES, ...all]) {
    if (z !== "" && !seen.has(z)) {
      seen.add(z);
      out.push(z);
    }
  }
  // A required zone outside both lists goes first so it is easy to find.
  const missing = required.filter((z, i) => z !== "" && !seen.has(z) && required.indexOf(z) === i);
  return [...missing, ...out];
}
