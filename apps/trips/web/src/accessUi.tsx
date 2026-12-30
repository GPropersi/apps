// What every trip dialog shows when the person's access changed under it: the reason Save is off, and how a disabled
// write control says why. The state is derived by the access provider; a dialog never assigns it.
import { MSG_LOST_REASON, MSG_VIEW_ONLY_REASON } from "./messages";
import type { AccessState } from "./tripAccess";

// The reason text for a state that blocks writes; null while the dialog works normally (fail closed: anything else blocks).
export function reasonFor(state: AccessState): string | null {
  if (state === "ok") {
    return null;
  }
  return state === "lost" ? MSG_LOST_REASON : MSG_VIEW_ONLY_REASON;
}

// A plain paragraph above the buttons (not a live region: the dialog's alert slot carries the same text for assistive tech).
export function AccessReason({ text }: { text: string | null }) {
  return text === null ? null : <p className="reason">{text}</p>;
}

// Props for a write control: aria-disabled while blocked (it stays focusable), described by the alert slot when the
// reason is an access change.
export function writeProps(blocked: boolean, reason: string | null, alertId: string) {
  return {
    "aria-disabled": blocked ? ("true" as const) : undefined,
    "aria-describedby": blocked && reason !== null ? alertId : undefined,
  };
}
