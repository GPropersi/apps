import { useRef } from "react";
import { createTodo, deleteTodo, getTrip, updateTodo } from "./api";
import type { Failure, Todo, TodoInput } from "./api";
import { useApi } from "./apiContext";
import type { AccessAction } from "./roles";
import { useTripAccess } from "./tripAccess";
import type { AccessChanged, AccessCtx, TripAccess } from "./tripAccess";
import type { TodoPatch } from "./viewPatch";

// What the dialog asks the screen to do. Every action names the access action its failures are checked against.
export type TodoAction =
  | { kind: "create"; input: TodoInput; access: AccessAction }
  | { kind: "edit"; todo: Todo; input: TodoInput; access: AccessAction }
  | { kind: "delete"; todo: Todo; access: AccessAction }
  | { kind: "reload"; todo: Todo; access: AccessAction };

export type TodoOutcome = Failure | { kind: "ok"; todo: Todo | null } | { kind: "gone" } | AccessChanged;

type TodoWriteOptions = {
  tripId: number;
  // A successful create, edit or delete. The dialog closes itself afterwards, so this only parks the patch.
  onWritten: (patch: TodoPatch) => void;
  // A role_denied answer was handled: the page refetches the view so the Edit buttons are current.
  onRoleDenied: () => void;
};

// The one to-do write path of the trip page, through useApi().run. It announces, focuses and closes nothing: the dialog
// decides how it closes and the page acts on that (see TripTimeline.closeTodo).
export function useTodoWrites(options: TodoWriteOptions): { submit: (action: TodoAction) => Promise<TodoOutcome> } {
  const { run } = useApi();
  const tripAccess = useTripAccess();
  const optsRef = useRef(options);
  optsRef.current = options;
  const runRef = useRef(run);
  runRef.current = run;
  const accessRef = useRef(tripAccess);
  accessRef.current = tripAccess;

  async function submit(action: TodoAction): Promise<TodoOutcome> {
    const { tripId, onWritten, onRoleDenied } = optsRef.current;
    const run = runRef.current;
    const failed = (res: Failure, write: AccessCtx["write"]) => fail(res, accessRef.current, tripId, action.access, write, onRoleDenied);
    switch (action.kind) {
      case "create": {
        const res = await run(() => createTodo(tripId, action.input));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", todo: res.data });
          return { kind: "ok", todo: res.data };
        }
        return failed(res, "edit");
      }
      case "edit": {
        const res = await run(() => updateTodo(tripId, action.todo.id, action.input, action.todo.version));
        if (res.kind === "ok") {
          onWritten({ kind: "saved", todo: res.data });
          return { kind: "ok", todo: res.data };
        }
        return failed(res, "edit");
      }
      case "delete": {
        const res = await run(() => deleteTodo(tripId, action.todo.id, action.todo.version));
        if (res.kind === "ok") {
          onWritten({ kind: "deleted", id: action.todo.id });
          return { kind: "ok", todo: null };
        }
        return failed(res, "delete");
      }
      case "reload": {
        const res = await run(() => getTrip(tripId));
        if (res.kind === "ok") {
          const found = res.data.todos.find((t) => t.id === action.todo.id);
          return found === undefined ? { kind: "gone" } : { kind: "ok", todo: found };
        }
        return failed(res, "reload");
      }
      default:
        throw new Error("not a to-do action");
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
): Promise<TodoOutcome> {
  const acc = await access.handle(res, tripId, action, { surface: "page", write });
  if (res.kind === "role_denied") {
    onRoleDenied();
  }
  return acc.kind === "access_changed" ? acc : res;
}
