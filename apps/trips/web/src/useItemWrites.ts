import { useRef } from "react";
import { createItem, deleteItem, getTrip, updateItem } from "./api";
import type { Failure, Item } from "./api";
import { useApi } from "./apiContext";
import type { ItemAction, ItemOutcome } from "./ItemDialog";

// What a successful write changed, for the held view: the server's record, or the id (and title) that went away.
export type ItemPatch = { kind: "saved"; item: Item } | { kind: "deleted"; id: number; title: string };

type ItemWriteOptions = {
  tripId: number;
  // A successful create, edit or delete. The dialog closes itself afterwards (onClose), so this only parks the patch.
  onWritten: (patch: ItemPatch) => void;
  // trip_not_found from a write or from the reload lookup: the trip page shows its gone block and drops the dialog.
  onGone: () => void;
};

// The one item write path of the trip page, through useApi().run. It announces, focuses and closes nothing: the dialog
// decides how it closes and the page acts on that (see TripTimeline.closeItem).
export function useItemWrites(options: ItemWriteOptions): { submit: (action: ItemAction) => Promise<ItemOutcome> } {
  const { run } = useApi();
  const optsRef = useRef(options);
  optsRef.current = options;
  const runRef = useRef(run);
  runRef.current = run;

  async function submit(action: ItemAction): Promise<ItemOutcome> {
    const { tripId, onWritten, onGone } = optsRef.current;
    const run = runRef.current;
    switch (action.kind) {
      case "create": {
        const res = await run(() => createItem(tripId, action.input));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", item: res.data });
          return { kind: "ok", item: res.data };
        }
        return fail(res, onGone);
      }
      case "edit": {
        const res = await run(() => updateItem(tripId, action.item.id, action.input, action.item.version));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", item: res.data });
          return { kind: "ok", item: res.data };
        }
        return fail(res, onGone);
      }
      case "delete": {
        const res = await run(() => deleteItem(tripId, action.item.id, action.item.version));
        if (res.kind === "ok") {
          onWritten({ kind: "deleted", id: action.item.id, title: action.item.title });
          return { kind: "ok", item: null };
        }
        return fail(res, onGone);
      }
      case "reload": {
        const res = await run(() => getTrip(tripId));
        if (res.kind === "ok") {
          const found = res.data.items.find((i) => i.id === action.item.id);
          return found === undefined ? { kind: "gone" } : { kind: "ok", item: found };
        }
        return fail(res, onGone);
      }
      default:
        throw new Error("not an item action");
    }
  }

  return { submit };
}

function fail(res: Failure, onGone: () => void): ItemOutcome {
  if (res.kind === "trip_not_found") {
    onGone();
    return { kind: "gone" };
  }
  return res;
}
