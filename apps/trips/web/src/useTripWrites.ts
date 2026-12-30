import { useRef } from "react";
import { asTrip, createTrip, deleteTrip, getTrip, updateTrip } from "./api";
import type { ApiResult, Trip } from "./api";
import { useApi } from "./apiContext";
import { keptText, keptTheirsText, MSG_TRIP_REFRESHED } from "./messages";
import { useMessages } from "./messageStore";
import { useTripAccess } from "./tripAccess";
import type { SubmitResult, TripAction } from "./TripDialog";

type WriteOutcome = "saved" | "failed" | "kept_theirs" | "kept";

// What a caller's onChanged receives. `trip` is the server's trip for a saved create or edit, else the held trip the
// write targeted (null only for a create that returned no trip). `message` is the one announcement for the outcome.
// `dialogKey` is the key of the dialog that started the write, for the page message (null when none was open).
export type WriteResult = {
  action: TripAction["kind"];
  outcome: WriteOutcome;
  trip: Trip | null;
  message: string;
  dialogKey: number | null;
};

type TripWriteOptions = {
  // Which screen the write comes from: the trip page or the trips list (the shared access handler treats them apart).
  surface: "page" | "list";
  onChanged: (result: WriteResult) => Promise<void>;
  refreshedMessage?: { edit: string; delete: string };
};

const SAVED_TEXT = { create: "Trip created.", edit: "Trip saved.", delete: "Trip deleted." } as const;

// The one trip write path. Only ok and, for an edit or delete, generic (HTTP 500) and an unhandled trip_not_found close the
// dialog (the caller does, in onChanged); an access change (lost trip, role change, session failure) comes back as
// `access_changed` and the dialog stays open; a version_conflict is returned to the dialog (its `current` narrowed to a
// Trip) so the dialog can offer keep mine / use theirs; every other failure is returned unchanged and calls nothing.
// use_theirs and keep resolve locally (no request) and close through onChanged. The hook announces and focuses nothing.
export function useTripWrites(options: TripWriteOptions): { submit: (action: TripAction) => Promise<SubmitResult> } {
  const { run } = useApi();
  const { currentDialogKey } = useMessages();
  const optsRef = useRef(options);
  optsRef.current = options;
  const runRef = useRef(run);
  runRef.current = run;
  const tripAccess = useTripAccess();
  const accessRef = useRef(tripAccess);
  accessRef.current = tripAccess;

  function send(action: TripAction): Promise<ApiResult<Trip | true>> {
    const run = runRef.current;
    switch (action.kind) {
      case "create":
        return run<Trip | true>(() => createTrip(action.input));
      case "edit":
        return run<Trip | true>(() => updateTrip(action.trip.id, action.input, action.trip.version));
      case "delete":
        return run<Trip | true>(() => deleteTrip(action.trip.id, action.trip.version));
      default:
        throw new Error("not a network action");
    }
  }

  async function reload(action: Extract<TripAction, { kind: "reload" }>, dialogKey: number | null): Promise<SubmitResult> {
    const res = await runRef.current(() => getTrip(action.trip.id));
    if (res.kind === "ok") {
      return res.data.trip;
    }
    const acc = await accessRef.current.handle(res, action.trip.id, "edit_trip", { surface: optsRef.current.surface, write: "reload" });
    if (acc.kind === "access_changed") {
      return acc;
    }
    if (res.kind === "trip_not_found") {
      await optsRef.current.onChanged({ action: "reload", outcome: "failed", trip: action.trip, message: MSG_TRIP_REFRESHED, dialogKey });
      return null;
    }
    return res;
  }

  async function submit(action: TripAction): Promise<SubmitResult> {
    const dialogKey = currentDialogKey();
    const opts = optsRef.current;
    if (action.kind === "use_theirs") {
      await opts.onChanged({ action: action.kind, outcome: "kept_theirs", trip: action.trip, message: keptTheirsText(action.trip.name), dialogKey });
      return null;
    }
    if (action.kind === "keep") {
      await opts.onChanged({ action: action.kind, outcome: "kept", trip: action.trip, message: keptText(action.trip.name), dialogKey });
      return null;
    }
    if (action.kind === "reload") {
      return reload(action, dialogKey);
    }
    const res = await send(action);
    if (res.kind !== "ok") {
      if (action.kind === "create") {
        return res;
      }
      const needed = action.kind === "delete" ? "delete_trip" : "edit_trip";
      const acc = await accessRef.current.handle(res, action.trip.id, needed, { surface: opts.surface, write: action.kind });
      if (acc.kind === "access_changed") {
        return acc;
      }
      if (res.kind === "version_conflict") {
        return { kind: "version_conflict", current: asTrip(res.current) };
      }
      if (res.kind === "generic" || res.kind === "trip_not_found") {
        const message = opts.refreshedMessage?.[action.kind] ?? MSG_TRIP_REFRESHED;
        await opts.onChanged({ action: action.kind, outcome: "failed", trip: action.trip, message, dialogKey });
        return null;
      }
      return res;
    }
    const data = res.data;
    const trip = action.kind === "delete" ? action.trip : typeof data === "boolean" ? null : data;
    await opts.onChanged({ action: action.kind, outcome: "saved", trip, message: SAVED_TEXT[action.kind], dialogKey });
    return null;
  }

  return { submit };
}
