// The item form's rules, mirroring internal/app/item_input.go: the same fields, the same first failure.
// Form-only constants live here, not in caps.ts (the Go caps test counts that file's exports).
import type { Item, ItemInput } from "./api";
import { maxDailyCount, maxDaysTarget, maxEmojiBytes, maxItemNameChars, maxWeeklyTotal, nameChars } from "./caps";
import { TINT_NAMES } from "./colors";
import { emojiBytes, graphemeCount } from "./emoji";

export type ItemField = "name" | "emoji" | "color" | "mode" | "target_kind" | "target_value" | "daily_goal";

/** The server's check order (checkTuple's fields last, in its order). */
export const FIELD_ORDER: readonly ItemField[] = ["name", "emoji", "color", "mode", "target_kind", "target_value", "daily_goal"];

/** Every input as the raw string the person typed or picked. */
export type FormDraft = {
  name: string;
  emoji: string;
  color: string;
  mode: string;
  target_kind: string;
  target_value: string;
  daily_goal: string;
};

export const MSG_NAME = "Give it a name (spaces alone don't count).";
export const MSG_NAME_LONG = `Use ${maxItemNameChars} characters or fewer.`;
export const MSG_EMOJI = "Pick an emoji or type one.";
export const MSG_EMOJI_MANY = "One emoji only.";
export const MSG_EMOJI_LONG = "That emoji is too long.";
export const MSG_TOTAL = `Use a number from 1 to ${maxWeeklyTotal}.`;
export const MSG_DAYS = `Use a number from 1 to ${maxDaysTarget}.`;
export const MSG_GOAL = `Use a number from 1 to ${maxDailyCount}.`;
/** A server refusal of a field with no client message (colour, mode, target kind, or one the form cannot map). */
export const MODE_LABEL = { once: "Once a day", counts: "Counts per day" } as const;
export const MSG_GENERIC = "Done couldn't save that. Check the fields and try again.";

export const EMPTY_DRAFT: FormDraft = { name: "", emoji: "", color: "0", mode: "once", target_kind: "none", target_value: "", daily_goal: "" };

export function draftFromItem(item: Item | null): FormDraft {
  if (item === null) {
    return { ...EMPTY_DRAFT };
  }
  return {
    name: item.name,
    emoji: item.emoji,
    color: String(item.color),
    mode: item.mode,
    target_kind: item.target_kind,
    target_value: item.target_value === null ? "" : String(item.target_value),
    daily_goal: item.daily_goal === null ? "" : String(item.daily_goal),
  };
}

// visibleText mirrors the server: no control character anywhere, and at least one code point that is not a
// separator, control or format character.
function visibleText(s: string): boolean {
  return !/\p{Cc}/u.test(s) && /[^\p{Z}\p{Cc}\p{Cf}]/u.test(s);
}

function wholeNumber(s: string): number | null {
  const t = s.trim();
  return /^\d{1,15}$/.test(t) ? Number(t) : null;
}

function inRange(s: string, hi: number): boolean {
  const n = wholeNumber(s);
  return n !== null && n >= 1 && n <= hi;
}

function nameFailure(d: FormDraft): string | null {
  const name = d.name.trim();
  if (name === "" || !visibleText(name)) {
    return MSG_NAME;
  }
  return nameChars(name) > maxItemNameChars ? MSG_NAME_LONG : null;
}

function emojiFailure(d: FormDraft): string | null {
  const emoji = d.emoji.trim();
  if (emoji === "" || !visibleText(emoji)) {
    return MSG_EMOJI;
  }
  if (graphemeCount(emoji) > 1) {
    return MSG_EMOJI_MANY;
  }
  return emojiBytes(emoji) > maxEmojiBytes ? MSG_EMOJI_LONG : null;
}

function colorFailure(d: FormDraft): string | null {
  const n = wholeNumber(d.color);
  return n !== null && n < TINT_NAMES.confetti.length ? null : MSG_GENERIC;
}

function modeFailure(d: FormDraft): string | null {
  return d.mode === "once" || d.mode === "counts" ? null : MSG_GENERIC;
}

// Unknown kinds fail closed; "total" fits only a counting item.
function kindFailure(d: FormDraft): string | null {
  switch (d.target_kind) {
    case "none":
    case "days":
      return null;
    case "total":
      return d.mode === "counts" ? null : MSG_GENERIC;
    default:
      return MSG_GENERIC;
  }
}

function targetFailure(d: FormDraft): string | null {
  switch (d.target_kind) {
    case "total":
      return inRange(d.target_value, maxWeeklyTotal) ? null : MSG_TOTAL;
    case "days":
      return inRange(d.target_value, maxDaysTarget) ? null : MSG_DAYS;
    default:
      return null;
  }
}

function goalFailure(d: FormDraft): string | null {
  if (d.target_kind === "days" && d.mode === "counts") {
    return inRange(d.daily_goal, maxDailyCount) ? null : MSG_GOAL;
  }
  return null;
}

/** That field's own first failure only (for blur). */
export function validateField(draft: FormDraft, field: ItemField): string | null {
  switch (field) {
    case "name":
      return nameFailure(draft);
    case "emoji":
      return emojiFailure(draft);
    case "color":
      return colorFailure(draft);
    case "mode":
      return modeFailure(draft);
    case "target_kind":
      return kindFailure(draft);
    case "target_value":
      return targetFailure(draft);
    case "daily_goal":
      return goalFailure(draft);
  }
}

/** The first failure in the server's order, or null when the draft would be accepted. */
export function validateDraft(draft: FormDraft): { field: ItemField; message: string } | null {
  for (const field of FIELD_ORDER) {
    const message = validateField(draft, field);
    if (message !== null) {
      return { field, message };
    }
  }
  return null;
}

/** The body to send; call only for a draft validateDraft accepted. The tuple sends null where it requires it. */
export function toInput(draft: FormDraft): ItemInput {
  const mode = draft.mode === "counts" ? "counts" : "once";
  const kind = draft.target_kind === "total" ? "total" : draft.target_kind === "days" ? "days" : "none";
  const hasTarget = kind !== "none";
  const hasGoal = kind === "days" && mode === "counts";
  return {
    name: draft.name.trim(),
    emoji: draft.emoji.trim(),
    color: Number(draft.color.trim()),
    mode,
    target_kind: kind,
    target_value: hasTarget ? Number(draft.target_value.trim()) : null,
    daily_goal: hasGoal ? Number(draft.daily_goal.trim()) : null,
  };
}
