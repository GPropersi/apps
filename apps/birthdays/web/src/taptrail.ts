// Tap trail: an on-device record of the last notification, shown in Settings. A diagnostic for the iPhone Home Screen
// tap investigation, reviewed in the follow-up fix plan. Three records, each in its own Cache Storage entry with exactly
// one writer: `arrived` (sw.js push handler), `tapped` (sw.js notificationclick handler), `opened` (the page at start,
// recordOpened.ts). Times and path+hash only; nothing is sent anywhere.

export const TRAIL_CACHE = "push-taptrail";
// The app-specific name the trail used before it became neutral; the page deletes it once, best effort.
export const LEGACY_TRAIL_CACHE = "dates-taptrail";
export const TRAIL_KEY_PREFIX = "/__taptrail/";
export const TRAIL_NAMES = ["arrived", "tapped", "opened"] as const;
export type TrailName = (typeof TRAIL_NAMES)[number];

export type Arrived = { at: string; kind: string; link: string };
export type Tapped = { at: string; link: string };
export type Opened = { at: string; link: string; standalone: boolean };
export type Trail = { arrived: Arrived | null; tapped: Tapped | null; opened: Opened | null };

export const EMPTY_TRAIL: Trail = { arrived: null, tapped: null, opened: null };

// The reader and the store are interfaces held by the components (a Cache Storage implementation, a fake in tests).
export interface TrailReader {
  read(): Promise<Trail>;
}
export interface TrailStore {
  clear(): Promise<void>;
}

export interface TrailAccess extends TrailReader, TrailStore {}

// Clear through the store; a rejecting or throwing clear never stops the caller or changes its result.
export async function clearTrail(store: TrailStore): Promise<void> {
  try {
    await store.clear();
  } catch {
    // the trail is a diagnostic only
  }
}

export function trailKey(name: TrailName): string {
  return TRAIL_KEY_PREFIX + name;
}

// True only when both records exist and a is strictly later than b. Equal or unparsable times, or a missing record,
// are not newer. Every "newer" in the tap trail goes through this.
export function isNewer(a: { at: string } | null, b: { at: string } | null): boolean {
  if (a === null || b === null) {
    return false;
  }
  const ta = Date.parse(a.at);
  const tb = Date.parse(b.at);
  return !Number.isNaN(ta) && !Number.isNaN(tb) && ta > tb;
}

export type TappedRow = { kind: "handled" | "not_seen" | "none" };

// The three-way Tapped row, a pure function of the three records. Row 2 means only "the app opened after the last
// arrival and no tap was recorded": recordOpened runs on every boot, so a reload or hand-open after an old
// notification reads the same until the next arrival. The follow-up fix plan must not over-read it.
export function tappedRow(t: Trail): TappedRow {
  if (isNewer(t.tapped, t.arrived)) {
    return { kind: "handled" };
  }
  if (t.arrived !== null && isNewer(t.opened, t.arrived)) {
    return { kind: "not_seen" };
  }
  return { kind: "none" };
}

// The one formatter for all three times: date, hours, minutes and seconds in the local zone.
export function formatTrailTime(at: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) {
    return "unknown time";
  }
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function parseArrived(v: unknown): Arrived | null {
  const r = asRecord(v);
  return r === null || typeof r.at !== "string" ? null : { at: r.at, kind: str(r.kind), link: str(r.link) };
}

export function parseTapped(v: unknown): Tapped | null {
  const r = asRecord(v);
  return r === null || typeof r.at !== "string" ? null : { at: r.at, link: str(r.link) };
}

export function parseOpened(v: unknown): Opened | null {
  const r = asRecord(v);
  return r === null || typeof r.at !== "string" ? null : { at: r.at, link: str(r.link), standalone: r.standalone === true };
}

async function readEntry(cache: Cache, name: TrailName): Promise<unknown> {
  try {
    const res = await cache.match(trailKey(name));
    return res === undefined ? null : ((await res.json()) as unknown);
  } catch {
    return null;
  }
}

// The Cache Storage implementation of both interfaces. Every failure is swallowed: reading yields an empty trail,
// clearing quietly does nothing, so the trail can never break the page.
export class CacheTrail implements TrailReader, TrailStore {
  private legacyDeleted = false;

  constructor(private readonly store: CacheStorage | undefined) {}

  // Delete the old cache name once per reader; errors (or a store without delete) are ignored.
  private async deleteLegacy(store: CacheStorage): Promise<void> {
    if (this.legacyDeleted) {
      return;
    }
    this.legacyDeleted = true;
    try {
      await store.delete(LEGACY_TRAIL_CACHE);
    } catch {
      // best effort
    }
  }

  async read(): Promise<Trail> {
    try {
      if (this.store === undefined) {
        return EMPTY_TRAIL;
      }
      await this.deleteLegacy(this.store);
      const cache = await this.store.open(TRAIL_CACHE);
      const [a, t, o] = await Promise.all(TRAIL_NAMES.map((n) => readEntry(cache, n)));
      return { arrived: parseArrived(a), tapped: parseTapped(t), opened: parseOpened(o) };
    } catch {
      return EMPTY_TRAIL;
    }
  }

  async clear(): Promise<void> {
    try {
      if (this.store === undefined) {
        return;
      }
      const cache = await this.store.open(TRAIL_CACHE);
      await Promise.all(
        TRAIL_NAMES.map(async (n) => {
          try {
            await cache.delete(trailKey(n));
          } catch {
            // a throwing delete never stops the operation
          }
        }),
      );
    } catch {
      // storage unavailable: nothing to clear
    }
  }
}

// Reading `caches` can itself throw (a SecurityError when site data is blocked), even under `typeof`. Fail closed:
// no storage, so the trail reads empty and writes nothing.
export function safeCaches(): CacheStorage | undefined {
  try {
    return typeof caches === "undefined" ? undefined : caches;
  } catch {
    return undefined;
  }
}

export function defaultTrail(): CacheTrail {
  return new CacheTrail(safeCaches());
}
