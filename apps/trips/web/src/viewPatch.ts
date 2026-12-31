// Pure changes to the held trip view: a write's result applied before the silent refetch confirms it.
import type { Idea, Item, Trip, TripView } from "./api";
import type { IdeaPatch } from "./useIdeaWrites";
import type { ItemPatch } from "./useItemWrites";
import type { TypePatch } from "./useTypeWrites";

// The day heading an item sits under: its start date, or "outside" when that is not a day of the trip.
export function dayKey(item: Item, trip: Trip): string {
  return item.start_date >= trip.start_date && item.start_date <= trip.end_date ? item.start_date : "outside";
}

export function applyPatch(view: TripView, patch: ItemPatch): TripView {
  if (patch.kind === "deleted") {
    // The server re-attaches a deleted item's ideas to the item's start day; mirror that so a failed refetch is right.
    const gone = view.items.find((i) => i.id === patch.id);
    const ideas =
      gone === undefined ? view.ideas : view.ideas.map((idea) => (idea.item_id === patch.id ? { ...idea, item_id: null, day: gone.start_date } : idea));
    return { ...view, items: view.items.filter((i) => i.id !== patch.id), ideas };
  }
  const has = view.items.some((i) => i.id === patch.item.id);
  return { ...view, items: has ? view.items.map((i) => (i.id === patch.item.id ? patch.item : i)) : [...view.items, patch.item] };
}

export function applyIdeaPatch(view: TripView, patch: IdeaPatch): TripView {
  if (patch.kind === "deleted") {
    return { ...view, ideas: view.ideas.filter((i) => i.id !== patch.id) };
  }
  const has = view.ideas.some((i) => i.id === patch.idea.id);
  return { ...view, ideas: has ? view.ideas.map((i) => (i.id === patch.idea.id ? patch.idea : i)) : [...view.ideas, patch.idea] };
}

export function applyTypePatch(view: TripView, patch: TypePatch): TripView {
  if (patch.kind === "deleted") {
    return { ...view, types: view.types.filter((t) => t.id !== patch.id) };
  }
  const has = view.types.some((t) => t.id === patch.type.id);
  return { ...view, types: has ? view.types.map((t) => (t.id === patch.type.id ? patch.type : t)) : [...view.types, patch.type] };
}

// An idea became a plan: the new item joins the view and the idea leaves it.
export function convertedView(view: TripView, ideaId: number, item: Item): TripView {
  return applyIdeaPatch(applyPatch(view, { kind: "saved", item }), { kind: "deleted", id: ideaId, title: "" });
}

// An Undo: the plan leaves the view (its ideas move to its day) and the restored idea comes back.
export function restoredView(view: TripView, itemId: number, idea: Idea): TripView {
  return applyIdeaPatch(applyPatch(view, { kind: "deleted", id: itemId, title: "" }), { kind: "saved", idea });
}
