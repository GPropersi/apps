import { useRef } from "react";
import { createTrip, deleteTrip, updateTrip } from "./api";
import type { ApiResult, Failure, Trip } from "./api";
import { useApi } from "./apiContext";
import { failureText, MSG_TRIP_REFRESHED } from "./messages";
import type { TripAction } from "./TripDialog";

type WriteOutcome = "saved" | "conflict" | "failed";

// What a caller's onChanged receives. `trip` is the server's trip for a saved create or edit, else the held trip the
// write targeted (null only for a create that returned no trip). `message` is the one announcement for the outcome.
export type WriteResult = { action: TripAction["kind"]; outcome: WriteOutcome; trip: Trip | null; message: string };

type TripWriteOptions = {
  onChanged: (result: WriteResult) => Promise<void>;
  // Trip page only: a trip_not_found from an edit or delete closes the dialog and lands here instead of onChanged.
  onGone?: () => void;
  refreshedMessage?: { edit: string; delete: string };
};

const SAVED_TEXT = { create: "Trip created.", edit: "Trip saved.", delete: "Trip deleted." } as const;

// The one trip write path. Only ok and, for an edit or delete, version_conflict, generic (HTTP 500) and
// trip_not_found close the dialog (the caller does, in onChanged/onGone); every other failure is returned to the
// dialog unchanged and calls nothing. The hook itself announces and focuses nothing.
export function useTripWrites(options: TripWriteOptions): { submit: (action: TripAction) => Promise<Failure | null> } {
  const { run } = useApi();
  const optsRef = useRef(options);
  optsRef.current = options;
  const runRef = useRef(run);
  runRef.current = run;

  function send(action: TripAction): Promise<ApiResult<Trip | true>> {
    const run = runRef.current;
    switch (action.kind) {
      case "create":
        return run<Trip | true>(() => createTrip(action.input));
      case "edit":
        return run<Trip | true>(() => updateTrip(action.trip.id, action.input, action.trip.version));
      case "delete":
        return run<Trip | true>(() => deleteTrip(action.trip.id, action.trip.version));
    }
  }

  async function submit(action: TripAction): Promise<Failure | null> {
    const res = await send(action);
    const opts = optsRef.current;
    if (res.kind !== "ok") {
      if (action.kind === "create") {
        return res;
      }
      if (res.kind === "trip_not_found" && opts.onGone !== undefined) {
        opts.onGone();
        return null;
      }
      if (res.kind === "version_conflict") {
        await opts.onChanged({ action: action.kind, outcome: "conflict", trip: action.trip, message: failureText("version_conflict") });
        return null;
      }
      if (res.kind === "generic" || res.kind === "trip_not_found") {
        const message = opts.refreshedMessage?.[action.kind] ?? MSG_TRIP_REFRESHED;
        await opts.onChanged({ action: action.kind, outcome: "failed", trip: action.trip, message });
        return null;
      }
      return res;
    }
    const data = res.data;
    const trip = action.kind === "delete" ? action.trip : typeof data === "boolean" ? null : data;
    await opts.onChanged({ action: action.kind, outcome: "saved", trip, message: SAVED_TEXT[action.kind] });
    return null;
  }

  return { submit };
}
