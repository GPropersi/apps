import { useRef } from "react";
import { createType, deleteType, getTrip, updateType } from "./api";
import type { CustomType, Failure } from "./api";
import { useApi } from "./apiContext";
import type { TypeAction, TypeOutcome } from "./TypesDialog";

// What a successful write changed, for the held view: the server's record, or the id (and name) that went away.
export type TypePatch = { kind: "saved"; type: CustomType } | { kind: "deleted"; id: number; name: string };

type TypeWriteOptions = {
  tripId: number;
  // A successful create, edit or delete. The dialog stays open, so this only parks the patch for the page's next step.
  onWritten: (patch: TypePatch) => void;
  // trip_not_found from a write or from the reload lookup: the trip page shows its gone block and drops the dialog.
  onGone: () => void;
};

// The one type write path of the trip page, through useApi().run. It announces, focuses and closes nothing.
export function useTypeWrites(options: TypeWriteOptions): { submit: (action: TypeAction) => Promise<TypeOutcome> } {
  const { run } = useApi();
  const optsRef = useRef(options);
  optsRef.current = options;
  const runRef = useRef(run);
  runRef.current = run;

  async function submit(action: TypeAction): Promise<TypeOutcome> {
    const { tripId, onWritten, onGone } = optsRef.current;
    const run = runRef.current;
    switch (action.kind) {
      case "create": {
        const res = await run(() => createType(tripId, action.input));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", type: res.data });
          return { kind: "ok", type: res.data };
        }
        return fail(res, onGone);
      }
      case "edit": {
        const res = await run(() => updateType(tripId, action.type.id, action.input, action.type.version));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", type: res.data });
          return { kind: "ok", type: res.data };
        }
        return fail(res, onGone);
      }
      case "delete": {
        const res = await run(() => deleteType(tripId, action.type.id, action.type.version));
        if (res.kind === "ok") {
          onWritten({ kind: "deleted", id: action.type.id, name: action.type.name });
          return { kind: "ok", type: null };
        }
        return fail(res, onGone);
      }
      case "reload": {
        const res = await run(() => getTrip(tripId));
        if (res.kind === "ok") {
          const found = res.data.types.find((t) => t.id === action.type.id);
          return found === undefined ? { kind: "gone" } : { kind: "ok", type: found };
        }
        return fail(res, onGone);
      }
      default:
        throw new Error("not a type action");
    }
  }

  return { submit };
}

function fail(res: Failure, onGone: () => void): TypeOutcome {
  if (res.kind === "trip_not_found") {
    onGone();
    return { kind: "gone" };
  }
  return res;
}
