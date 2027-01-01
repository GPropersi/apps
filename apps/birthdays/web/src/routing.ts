import type { Birthday, DefaultNtfy, Destination, Routing, Rule } from "./api";
import { nextOccurrence } from "./dates";
import { destLabel } from "./format";

export type AffectedKind = { kindId: number; name: string; count: number; next: string; stale: boolean };

// The ids of a rule that name an existing, working (not stale) destination.
export function liveIds(rule: Rule, dests: Destination[]): number[] {
  const working = new Set(dests.filter((d) => !d.stale).map((d) => d.id));
  return rule.destination_ids.filter((id) => working.has(id));
}

// The viewer's default rule: the shared topic only when default_ntfy is "main", plus every destination.
export function defaultRule(dests: Destination[], defaultNtfy: DefaultNtfy): Rule {
  return { ntfy: defaultNtfy, destination_ids: dests.map((d) => d.id) };
}

// The stored rule for a kind, else the default (custom false). The default lists every destination id.
export function effectiveRule(
  kindId: number,
  routing: Routing,
  dests: Destination[],
  defaultNtfy: DefaultNtfy,
): { rule: Rule; custom: boolean } {
  const stored = routing.kind_rules.find((r) => r.kind_id === kindId);
  if (stored !== undefined) {
    return { rule: { ntfy: stored.ntfy, destination_ids: [...stored.destination_ids] }, custom: true };
  }
  return { rule: defaultRule(dests, defaultNtfy), custom: false };
}

// The stored per-date rule for a date, else null.
export function dateRule(id: number, routing: Routing): Rule | null {
  const r = routing.date_rules.find((d) => d.birthday_id === id);
  return r === undefined ? null : { ntfy: r.ntfy, destination_ids: [...r.destination_ids] };
}

// What a date with no rule of its own inherits: its kind's stored rule as stored, else the default with live ids only.
export function inheritedDateRule(kindId: number, routing: Routing, dests: Destination[], defaultNtfy: DefaultNtfy): Rule {
  const stored = routing.kind_rules.find((r) => r.kind_id === kindId);
  if (stored !== undefined) {
    return { ntfy: stored.ntfy, destination_ids: [...stored.destination_ids] };
  }
  const d = defaultRule(dests, defaultNtfy);
  return { ntfy: d.ntfy, destination_ids: liveIds(d, dests) };
}

// The rule a date's card shows: its own rule (custom), else the inherited one.
export function effectiveDateRule(
  id: number,
  kindId: number,
  routing: Routing,
  dests: Destination[],
  defaultNtfy: DefaultNtfy,
): { rule: Rule; custom: boolean } {
  const own = dateRule(id, routing);
  return own === null ? { rule: inheritedDateRule(kindId, routing, dests, defaultNtfy), custom: false } : { rule: own, custom: true };
}

// "Main topic, Discord: x" for a rule: the ntfy part (only with ntfy), then each picked live destination in list order.
export function ruleSummary(rule: Rule, dests: Destination[], hasNtfy: boolean, kindName: string): string {
  const parts: string[] = [];
  if (hasNtfy && rule.ntfy === "main") {
    parts.push("Main topic");
  } else if (hasNtfy && rule.ntfy === "own") {
    parts.push(`Own topic (${kindName})`);
  }
  const live = new Set(liveIds(rule, dests));
  for (const d of dests) {
    if (live.has(d.id)) {
      parts.push(destLabel(d, dests));
    }
  }
  if (parts.length === 0) {
    return isMute(rule) ? "Nowhere: reminders for this date are off" : "Nowhere yet";
  }
  return parts.join(", ");
}

// A deliberate mute: No ntfy and nothing picked.
export function isMute(rule: Rule): boolean {
  return rule.ntfy === "off" && rule.destination_ids.length === 0;
}

// Whether a reminder under this rule can reach anyone.
export function deliverable(rule: Rule, dests: Destination[], hasNtfy: boolean): boolean {
  return liveIds(rule, dests).length > 0 || (rule.ntfy !== "off" && hasNtfy);
}

// The rule the server applies to one date: per-date rule, else the rule of the date's viewer-effective kind, else the
// default. The Other kinds rule is stored under OTHER_KINDS_ID, so it only matches dates whose kind is Other kinds.
export function resolveDate(b: Birthday, routing: Routing, dests: Destination[], defaultNtfy: DefaultNtfy): Rule {
  const own = routing.date_rules.find((r) => r.birthday_id === b.id);
  if (own !== undefined) {
    return { ntfy: own.ntfy, destination_ids: [...own.destination_ids] };
  }
  const kind = routing.kind_rules.find((r) => r.kind_id === b.kind.id);
  if (kind !== undefined) {
    return { ntfy: kind.ntfy, destination_ids: [...kind.destination_ids] };
  }
  return defaultRule(dests, defaultNtfy);
}

// The kinds that have dates whose reminders have nowhere to go (a deliberate mute never counts).
export function affectedKinds(
  list: Birthday[],
  routing: Routing,
  dests: Destination[],
  hasNtfy: boolean,
  today: string,
  defaultNtfy: DefaultNtfy,
): AffectedKind[] {
  const staleIds = new Set(dests.filter((d) => d.stale).map((d) => d.id));
  const byKind = new Map<number, AffectedKind>();
  for (const b of list) {
    if (b.reminder_offsets.length === 0) {
      continue;
    }
    const next = nextOccurrence(b.month, b.day, b.year, b.yearly, today);
    if (next === null) {
      continue;
    }
    const rule = resolveDate(b, routing, dests, defaultNtfy);
    if (isMute(rule) || deliverable(rule, dests, hasNtfy)) {
      continue;
    }
    const stale = rule.destination_ids.some((id) => staleIds.has(id));
    const prev = byKind.get(b.kind.id);
    if (prev === undefined) {
      byKind.set(b.kind.id, { kindId: b.kind.id, name: b.kind.name, count: 1, next, stale });
    } else {
      prev.count += 1;
      prev.stale = prev.stale || stale;
      if (next < prev.next) {
        prev.next = next;
      }
    }
  }
  return [...byKind.values()].sort((a, b) => (a.next < b.next ? -1 : a.next > b.next ? 1 : a.name.localeCompare(b.name)));
}
