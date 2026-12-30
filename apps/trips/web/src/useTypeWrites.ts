import { useRef } from "react";
import { createType, deleteType, getTrip, updateType } from "./api";
import type { CustomType, Failure } from "./api";
import { useApi } from "./apiContext";
import { useTripAccess } from "./tripAccess";
import type { AccessCtx, TripAccess } from "./tripAccess";
import type { TypeAction, TypeOutcome } from "./TypesDialog";

// What a successful write changed, for the held view: the server's record, or the id (and name) that went away.
export type TypePatch = { kind: "saved"; type: CustomType } | { kind: "deleted"; id: number; name: string };

type TypeWriteOptions = {
  tripId: number;
  // A successful create, edit or delete. The dialog stays open, so this only parks the patch for the page's next step.
  onWritten: (patch: TypePatch) => void;
};

// The one type write path of the trip page, through useApi().run. It announces, focuses and closes nothing.
export function useTypeWrites(options: TypeWriteOptions): { submit: (action: TypeAction) => Promise<TypeOutcome> } {
  const { run } = useApi();
  const tripAccess = useTripAccess();
  const optsRef = useRef(options);
  optsRef.current = options;
  const runRef = useRef(run);
  runRef.current = run;
  const accessRef = useRef(tripAccess);
  accessRef.current = tripAccess;

  async function submit(action: TypeAction): Promise<TypeOutcome> {
    const { tripId, onWritten } = optsRef.current;
    const run = runRef.current;
    const failed = (res: Failure, write: AccessCtx["write"]) => fail(res, accessRef.current, tripId, write);
    switch (action.kind) {
      case "create": {
        const res = await run(() => createType(tripId, action.input));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", type: res.data });
          return { kind: "ok", type: res.data };
        }
        return failed(res, "edit");
      }
      case "edit": {
        const res = await run(() => updateType(tripId, action.type.id, action.input, action.type.version));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", type: res.data });
          return { kind: "ok", type: res.data };
        }
        return failed(res, "edit");
      }
      case "delete": {
        const res = await run(() => deleteType(tripId, action.type.id, action.type.version));
        if (res.kind === "ok") {
          onWritten({ kind: "deleted", id: action.type.id, name: action.type.name });
          return { kind: "ok", type: null };
        }
        return failed(res, "delete");
      }
      case "reload": {
        const res = await run(() => getTrip(tripId));
        if (res.kind === "ok") {
          const found = res.data.types.find((t) => t.id === action.type.id);
          return found === undefined ? { kind: "gone" } : { kind: "ok", type: found };
        }
        return failed(res, "reload");
      }
      default:
        throw new Error("not a type action");
    }
  }

  return { submit };
}

// Access failures go through the shared handler first: a lost trip, a changed role and a session failure all come back as
// `access_changed` and the dialog stays open with its input. Every other failure is the dialog's own.
async function fail(res: Failure, access: TripAccess, tripId: number, write: AccessCtx["write"]): Promise<TypeOutcome> {
  const acc = await access.handle(res, tripId, "edit_plan", { surface: "page", write });
  return acc.kind === "access_changed" ? acc : res;
}
