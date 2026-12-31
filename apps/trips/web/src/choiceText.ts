// The words around a choice: the fork label and the "who is in" line.

import type { PartOfDay } from "./choices";

const PART_NAMES: Record<PartOfDay, string> = { morning: "Morning", afternoon: "Afternoon", evening: "Evening", any: "Any time" };

export function partName(part: PartOfDay): string {
  return PART_NAMES[part];
}

// "A", "A or B", "A, B or C": the plans' titles as the names of Change and Ungroup read them ("and" in the confirm).
export function joinTitles(titles: string[], word: "or" | "and"): string {
  return titles.length <= 1 ? (titles[0] ?? "") : `${titles.slice(0, -1).join(", ")} ${word} ${titles[titles.length - 1]}`;
}

export function forkLabel(part: PartOfDay): string {
  return `${PART_NAMES[part]} · pick one or split up`;
}

export type Who = { name: string; mine: boolean };

// "Nobody yet", "Ana is in", "You're in", "You and Ana are in", "You, Ana and Leo are in" (up to three are all named),
// and from four people two names and "and N others" ("You, Ana and 2 others are in"). "You" always comes first.
export function whoLine(marks: Who[]): string {
  if (marks.length === 0) {
    return "Nobody yet";
  }
  const mine = marks.some((m) => m.mine);
  const names = [...(mine ? ["You"] : []), ...marks.filter((m) => !m.mine).map((m) => m.name)];
  if (names.length === 1) {
    return mine ? "You're in" : `${names[0]} is in`;
  }
  if (names.length <= 3) {
    return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]} are in`;
  }
  return `${names[0]}, ${names[1]} and ${names.length - 2} others are in`;
}
