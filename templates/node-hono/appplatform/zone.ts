// The platform's schedule time zone (port of zone.go).
//
// SCHEDULE_ZONE is the BACKUP_WINDOW_TZ value and the zone every `schedule:` in app.yaml runs in. An app that decides
// "today" in a daily job must use this zone, not the container's UTC. assertZone() throws when the runtime cannot
// resolve it (an ICU build without zone data), so startup exits instead of running with the wrong zone.

export const SCHEDULE_ZONE = "America/Los_Angeles";

export function assertZone(): void {
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat("en-US", { timeZone: SCHEDULE_ZONE }).resolvedOptions().timeZone;
  } catch {
    throw new Error(`platform: time zone ${SCHEDULE_ZONE} is not available (full ICU data is required)`);
  }
  if (resolved !== SCHEDULE_ZONE) {
    throw new Error(`platform: time zone ${SCHEDULE_ZONE} resolved to a different zone`);
  }
}
