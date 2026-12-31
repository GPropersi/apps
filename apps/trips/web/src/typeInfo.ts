// How an item's type looks: its name, icon and tint (0-5). Built-ins are fixed; a custom type brings its own. An item
// whose custom type is not in the view's types shows as a generic "Custom" item, never an error.
import type { ColorScheme, CustomType, Item, ItemType } from "./api";

export type TypeInfo = { name: string; icon: string; tint: number };

type Builtin = Exclude<ItemType, "custom">;

export const BUILTIN_ORDER: Builtin[] = ["travel", "stay", "food", "activity", "rest", "explore"];

const BUILTIN: Record<Builtin, TypeInfo> = {
  travel: { name: "Travel", icon: "travel", tint: 3 },
  stay: { name: "Stay", icon: "stay", tint: 4 },
  food: { name: "Food", icon: "food", tint: 1 },
  activity: { name: "Activity", icon: "activity", tint: 0 },
  rest: { name: "Rest", icon: "rest", tint: 2 },
  explore: { name: "Explore", icon: "explore", tint: 5 },
};

// Tint names per colour scheme, in tint0 to tint5 order. The stored value is the index; only the name follows the scheme.
export const TINT_NAMES: Record<ColorScheme, readonly string[]> = {
  confetti: ["Peach", "Butter", "Mint", "Sky", "Lavender", "Pink"],
  frosting: ["Lilac", "Rose", "Seafoam", "Periwinkle", "Cream", "Apricot"],
  candle: ["Mist", "Wheat", "Sage", "Heather", "Clay", "Slate"],
};

const MISSING: TypeInfo = { name: "Custom", icon: "star", tint: 0 };

export function builtinInfo(type: Builtin): TypeInfo {
  return BUILTIN[type];
}

export function customInfo(t: CustomType): TypeInfo {
  return { name: t.name, icon: t.icon, tint: t.tint >= 0 && t.tint <= 5 ? t.tint : 0 };
}

export function typeInfo(item: Pick<Item, "type" | "custom_type_id">, types: CustomType[]): TypeInfo {
  if (item.type !== "custom") {
    return BUILTIN[item.type];
  }
  const t = types.find((x) => x.id === item.custom_type_id);
  return t === undefined ? MISSING : customInfo(t);
}
