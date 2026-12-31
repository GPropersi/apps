import { useRef } from "react";
import { createChoice, deleteChoice, getTrip, updateChoice } from "./api";
import type { ApiResult, Choice, Failure } from "./api";
import { useApi } from "./apiContext";
import { useTripAccess } from "./tripAccess";
import type { AccessChanged, AccessCtx, TripAccess } from "./tripAccess";
import type { ChoicePatch } from "./viewPatch";

// What the choice dialog and the Ungroup flow ask of the screen. `update` and `delete` send the version of `choice`;
// `reload` is the lookup of a choice's newest record (a conflict whose body named none).
export type ChoiceAction =
  | { kind: "create"; ids: number[] }
  | { kind: "update"; choice: Choice; ids: number[] }
  | { kind: "delete"; choice: Choice }
  | { kind: "reload"; choice: Choice };

export type ChoiceOutcome = Failure | { kind: "ok"; choice: Choice | null } | { kind: "gone" } | AccessChanged;

type ChoiceWriteOptions = {
  tripId: number;
  // A successful create, change or ungroup: the screen parks the patch and applies it when the flow ends.
  onWritten: (patch: ChoicePatch) => void;
};

// The one choice write path of the trip page, through useApi().run. It announces, focuses and closes nothing.
export function useChoiceWrites(options: ChoiceWriteOptions): { submit: (action: ChoiceAction) => Promise<ChoiceOutcome> } {
  const { run } = useApi();
  const tripAccess = useTripAccess();
  const optsRef = useRef(options);
  optsRef.current = options;
  const runRef = useRef(run);
  runRef.current = run;
  const accessRef = useRef(tripAccess);
  accessRef.current = tripAccess;

  async function submit(action: ChoiceAction): Promise<ChoiceOutcome> {
    const { tripId, onWritten } = optsRef.current;
    const run = runRef.current;
    const failed = (res: Failure, write: AccessCtx["write"]) => fail(res, accessRef.current, tripId, write);
    switch (action.kind) {
      case "create":
        return savedOutcome(await run(() => createChoice(tripId, action.ids)), onWritten, failed);
      case "update":
        return savedOutcome(
          await run(() => updateChoice(tripId, action.choice.id, action.ids, action.choice.version)),
          onWritten,
          failed,
        );
      case "delete": {
        const res = await run(() => deleteChoice(tripId, action.choice.id, action.choice.version));
        if (res.kind === "ok") {
          onWritten({ kind: "deleted", id: action.choice.id });
          return { kind: "ok", choice: null };
        }
        return failed(res, "delete");
      }
      case "reload": {
        const res = await run(() => getTrip(tripId));
        if (res.kind === "ok") {
          const found = res.data.choices.find((c) => c.id === action.choice.id);
          return found === undefined ? { kind: "gone" } : { kind: "ok", choice: found };
        }
        return failed(res, "reload");
      }
    }
  }

  return { submit };
}

// The shared end of a create and a change: park the saved patch on success, else the failure (or the access change).
async function savedOutcome(
  res: ApiResult<Choice>,
  onWritten: (patch: ChoicePatch) => void,
  failed: (res: Failure, write: AccessCtx["write"]) => Promise<ChoiceOutcome>,
): Promise<ChoiceOutcome> {
  if (res.kind === "ok") {
    onWritten({ kind: "saved", choice: res.data });
    return { kind: "ok", choice: res.data };
  }
  return failed(res, "edit");
}

// Access failures go through the shared handler first: a lost trip, a changed role and a session failure come back as
// `access_changed` (the dialog stays open with its input). On the direct Ungroup path no dialog is open, so a lost trip
// stays a plain failure for the screen to show its gone block.
async function fail(res: Failure, access: TripAccess, tripId: number, write: AccessCtx["write"]): Promise<ChoiceOutcome> {
  const acc = await access.handle(res, tripId, "edit_plan", { surface: "page", write });
  return acc.kind === "access_changed" ? acc : res;
}
