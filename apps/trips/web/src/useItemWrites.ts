import { useRef } from "react";
import { createItem, deleteItem, getTrip, updateItem } from "./api";
import type { Failure, Item } from "./api";
import { useApi } from "./apiContext";
import type { ItemAction, ItemOutcome } from "./ItemDialog";
import { useTripAccess } from "./tripAccess";
import type { AccessCtx, TripAccess } from "./tripAccess";

// What a successful write changed, for the held view: the server's record, or the id (and title) that went away.
export type ItemPatch = { kind: "saved"; item: Item } | { kind: "deleted"; id: number; title: string };

type ItemWriteOptions = {
  tripId: number;
  // A successful create, edit or delete. The dialog closes itself afterwards (onClose), so this only parks the patch.
  onWritten: (patch: ItemPatch) => void;
};

// The one item write path of the trip page, through useApi().run. It announces, focuses and closes nothing: the dialog
// decides how it closes and the page acts on that (see TripTimeline.closeItem).
export function useItemWrites(options: ItemWriteOptions): { submit: (action: ItemAction) => Promise<ItemOutcome> } {
  const { run } = useApi();
  const tripAccess = useTripAccess();
  const optsRef = useRef(options);
  optsRef.current = options;
  const runRef = useRef(run);
  runRef.current = run;
  const accessRef = useRef(tripAccess);
  accessRef.current = tripAccess;

  async function submit(action: ItemAction): Promise<ItemOutcome> {
    const { tripId, onWritten } = optsRef.current;
    const run = runRef.current;
    const failed = (res: Failure, write: AccessCtx["write"]) => fail(res, accessRef.current, tripId, write);
    switch (action.kind) {
      case "create": {
        const res = await run(() => createItem(tripId, action.input));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", item: res.data });
          return { kind: "ok", item: res.data };
        }
        return failed(res, "edit");
      }
      case "edit": {
        const res = await run(() => updateItem(tripId, action.item.id, action.input, action.item.version));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", item: res.data });
          return { kind: "ok", item: res.data };
        }
        return failed(res, "edit");
      }
      case "delete": {
        const res = await run(() => deleteItem(tripId, action.item.id, action.item.version));
        if (res.kind === "ok") {
          onWritten({ kind: "deleted", id: action.item.id, title: action.item.title });
          return { kind: "ok", item: null };
        }
        return failed(res, "delete");
      }
      case "reload": {
        const res = await run(() => getTrip(tripId));
        if (res.kind === "ok") {
          const found = res.data.items.find((i) => i.id === action.item.id);
          return found === undefined ? { kind: "gone" } : { kind: "ok", item: found };
        }
        return failed(res, "reload");
      }
      default:
        throw new Error("not an item action");
    }
  }

  return { submit };
}

// Access failures go through the shared handler first: a lost trip, a changed role and a session failure all come back as
// `access_changed` and the dialog stays open with its input. Every other failure is the dialog's own.
async function fail(res: Failure, access: TripAccess, tripId: number, write: AccessCtx["write"]): Promise<ItemOutcome> {
  const acc = await access.handle(res, tripId, "edit_plan", { surface: "page", write });
  return acc.kind === "access_changed" ? acc : res;
}
