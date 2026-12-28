// How an item's type looks: its name, icon and tint (0-5). Built-ins are fixed; a custom type brings its own. An item
// whose custom type is not in the view's types shows as a generic "Custom" item, never an error.
import type { CustomType, Item, ItemType } from "./api";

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

const MISSING: TypeInfo = { name: "Custom", icon: "star", tint: 0 };

export function builtinInfo(type: Builtin): TypeInfo {
  return BUILTIN[type];
}

export function customInfo(t: CustomType): TypeInfo {
  return { name: t.name, icon: t.icon, tint: t.tint >= 0 && t.tint <= 5 ? t.tint : 0 };
}

export function typeInfo(item: Item, types: CustomType[]): TypeInfo {
  if (item.type !== "custom") {
    return BUILTIN[item.type];
  }
  const t = types.find((x) => x.id === item.custom_type_id);
  return t === undefined ? MISSING : customInfo(t);
}
