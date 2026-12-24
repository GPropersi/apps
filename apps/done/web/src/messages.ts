import type { Dispatch, SetStateAction } from "react";
import { flushSync } from "react-dom";
import type { Failure } from "./api";

export const MSG_UNAVAILABLE = "Can't reach the app right now. Try again in a minute.";
export const MSG_GENERIC = "Something went wrong on our side. Try again in a minute.";

// Clear, then set, so a repeated identical message is announced again by a screen reader.
export function announce(set: Dispatch<SetStateAction<string>>, message: string): void {
  flushSync(() => set(""));
  set(message);
}

// One user-facing message per server code. The code itself is never shown.
const BY_KIND: Partial<Record<Failure["kind"], string>> = {
  unavailable: MSG_UNAVAILABLE,
  generic: MSG_GENERIC,
  session_expired: "Your sign-in has expired. Reload the page to sign in again.",
  unauthenticated: "We couldn't confirm your sign-in. Reload the page to try again.",
  rate_limited: "Too many tries. Wait a minute and try again.",
};

export function failureText(kind: Failure["kind"]): string {
  return BY_KIND[kind] ?? MSG_GENERIC;
}
