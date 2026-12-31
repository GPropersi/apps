import { useRef } from "react";
import { createIdea, deleteIdea, getTrip, updateIdea } from "./api";
import type { Failure, Idea } from "./api";
import { useApi } from "./apiContext";
import type { IdeaAction, IdeaOutcome } from "./IdeaDialog";
import type { AccessAction } from "./roles";
import { useTripAccess } from "./tripAccess";
import type { AccessCtx, TripAccess } from "./tripAccess";

// What a successful write changed, for the held view: the server's record, or the id (and title) that went away.
export type IdeaPatch = { kind: "saved"; idea: Idea } | { kind: "deleted"; id: number; title: string };

type IdeaWriteOptions = {
  tripId: number;
  // A successful create, edit or delete. The dialog closes itself afterwards (onClose), so this only parks the patch.
  onWritten: (patch: IdeaPatch) => void;
  // A role_denied answer was handled: the page refetches the view so `can_edit` and the Edit buttons are current.
  onRoleDenied: () => void;
};

// The one idea write path of the trip page, through useApi().run. It announces, focuses and closes nothing: the dialog
// decides how it closes and the page acts on that (see TripTimeline.closeIdea). Every action names the access action the
// failure handler checks against: `add_idea` for a new or own idea, `edit_plan` for anyone else's.
export function useIdeaWrites(options: IdeaWriteOptions): { submit: (action: IdeaAction) => Promise<IdeaOutcome> } {
  const { run } = useApi();
  const tripAccess = useTripAccess();
  const optsRef = useRef(options);
  optsRef.current = options;
  const runRef = useRef(run);
  runRef.current = run;
  const accessRef = useRef(tripAccess);
  accessRef.current = tripAccess;

  async function submit(action: IdeaAction): Promise<IdeaOutcome> {
    const { tripId, onWritten, onRoleDenied } = optsRef.current;
    const run = runRef.current;
    const failed = (res: Failure, write: AccessCtx["write"]) => fail(res, accessRef.current, tripId, action.access, write, onRoleDenied);
    switch (action.kind) {
      case "create": {
        const res = await run(() => createIdea(tripId, action.input));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", idea: res.data });
          return { kind: "ok", idea: res.data };
        }
        return failed(res, "edit");
      }
      case "edit": {
        const res = await run(() => updateIdea(tripId, action.idea.id, action.input, action.idea.version));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", idea: res.data });
          return { kind: "ok", idea: res.data };
        }
        return failed(res, "edit");
      }
      case "delete": {
        const res = await run(() => deleteIdea(tripId, action.idea.id, action.idea.version));
        if (res.kind === "ok") {
          onWritten({ kind: "deleted", id: action.idea.id, title: action.idea.title });
          return { kind: "ok", idea: null };
        }
        return failed(res, "delete");
      }
      case "reload": {
        const res = await run(() => getTrip(tripId));
        if (res.kind === "ok") {
          const found = res.data.ideas.find((i) => i.id === action.idea.id);
          return found === undefined ? { kind: "gone" } : { kind: "ok", idea: found };
        }
        return failed(res, "reload");
      }
      default:
        throw new Error("not an idea action");
    }
  }

  return { submit };
}

// Access failures go through the shared handler first: a lost trip, a changed role and a session failure all come back as
// `access_changed` and the dialog stays open with its input. Every other failure is the dialog's own.
async function fail(
  res: Failure,
  access: TripAccess,
  tripId: number,
  action: AccessAction,
  write: AccessCtx["write"],
  onRoleDenied: () => void,
): Promise<IdeaOutcome> {
  const acc = await access.handle(res, tripId, action, { surface: "page", write });
  if (res.kind === "role_denied") {
    onRoleDenied();
  }
  return acc.kind === "access_changed" ? acc : res;
}
