// Time zone choices shared by the trip and item dialogs, named like Dates' send-time picker.
export type Zone = { id: string; label: string };
export type ZoneLists = { common: Zone[]; other: Zone[] };

export const COMMON_ZONES: Zone[] = [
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

export function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

// "America/Los_Angeles" reads as "America/Los Angeles" outside the common list.
function plainLabel(id: string): string {
  return id.replace(/_/g, " ");
}

// The friendly name of a zone: the common label, else the id with underscores replaced by spaces.
export function zoneLabel(id: string): string {
  return COMMON_ZONES.find((z) => z.id === id)?.label ?? plainLabel(id);
}

// The common list and every other zone the browser knows, read from Intl.supportedValuesOf when called. Browsers
// without it (or where it throws) get only the common list.
export function buildZoneLists(): ZoneLists {
  const common = COMMON_ZONES.slice();
  let got: unknown = [];
  try {
    const fn = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
    if (typeof fn === "function") {
      got = fn.call(Intl, "timeZone");
    }
  } catch {
    got = [];
  }
  const known = new Set(common.map((z) => z.id));
  const other: Zone[] = [];
  if (Array.isArray(got)) {
    for (const id of got) {
      if (typeof id === "string" && id !== "" && !known.has(id)) {
        known.add(id);
        other.push({ id, label: plainLabel(id) });
      }
    }
  }
  return { common, other };
}

const ZONE_LISTS = buildZoneLists();

// The two lists for a dropdown; a given zone (the browser's, an edited trip's) missing from both is added once at the
// top of the common list, so a saved value is always selectable.
export function zoneOptions(...required: string[]): ZoneLists {
  const known = new Set([...ZONE_LISTS.common, ...ZONE_LISTS.other].map((z) => z.id));
  const extra: Zone[] = [];
  for (const id of required) {
    if (id !== "" && !known.has(id)) {
      known.add(id);
      extra.push({ id, label: zoneLabel(id) });
    }
  }
  return { common: [...extra, ...ZONE_LISTS.common], other: ZONE_LISTS.other };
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
