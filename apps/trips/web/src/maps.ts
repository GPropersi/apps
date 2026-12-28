// The one place a map link is built: Google Maps search, which opens the maps app on phones. It is the only URL
// literal allowed in source (sourceRules.test.ts).
const MAPS_SEARCH = "https://www.google.com/maps/search/?api=1&query=";

export function mapsUrl(address: string): string {
  return MAPS_SEARCH + encodeURIComponent(address.trim());
}
