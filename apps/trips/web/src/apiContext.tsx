import { createContext, useContext } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { ApiResult, ColorScheme } from "./api";

export type Api = {
  // Awaits an api.ts call. A session failure (session_expired, unauthenticated) is reported to App, which raises the
  // page banner, and is also returned; every other result is returned unchanged.
  // role_denied / trip_not_found handling is added later, here inside run.
  run: <T>(call: () => Promise<ApiResult<T>>) => Promise<ApiResult<T>>;
  // True while the page banner shows (expired or unconfirmed sign-in).
  pageDown: boolean;
  // True only while the expired banner shows (a sign-in that can be renewed in another tab). `pageDown` with this false
  // means the identity is unconfirmed, where nothing may be sent.
  signInExpired: boolean;
  // Setter of the always-rendered app-notice live region; write through announce(setNotice, message).
  setNotice: Dispatch<SetStateAction<string>>;
  // The signed-in email, or null while /api/me is unavailable.
  email: string | null;
};

export const ApiContext = createContext<Api | null>(null);

// The colour scheme the page is drawn in (App owns it). A dialog that names colours reads it here, not through a prop chain.
export const SchemeContext = createContext<ColorScheme>("confetti");

export function useScheme(): ColorScheme {
  return useContext(SchemeContext);
}

export function useApi(): Api {
  const api = useContext(ApiContext);
  if (api === null) {
    throw new Error("useApi outside ApiContext");
  }
  return api;
}
