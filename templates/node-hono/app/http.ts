// Request helpers shared by the demo routes and the notification routes (fastapi-react `api.py`): the json guard, the
// counting body read and the identity in the form the notify tables use.
import { readCapped } from "../appplatform/body.js";
import { BODY_CAP, stateChangeRefusal } from "../appplatform/guard.js";
import type { AppContext } from "./main.js";
import { goTrim } from "./members.js";
import { jsonError } from "./replies.js";

/** The json guard (POST, PATCH and DELETE alike): 403 cross_site, 415, a declared Content-Length over the cap 413, a
 *  garbled one 400 `bad_request`. */
export function refuseStateChange(c: AppContext): Response | null {
  const refusal = stateChangeRefusal(c.req.method, c.req.raw.headers, c.req.header("host") ?? "");
  return refusal === null ? null : jsonError(c, refusal.status as 400 | 403 | 413 | 415, refusal.code);
}

/** The body through the counting read: null when it is over the cap (the stream is cancelled). A client that vanishes
 *  mid-body yields an empty body, which the caller's parse rejects. */
export async function readBody(c: AppContext): Promise<Uint8Array | null> {
  try {
    const body = await readCapped(c.req.raw.body, BODY_CAP);
    return body.over ? null : body.bytes;
  } catch {
    return new Uint8Array(0);
  }
}

/** The identity in the form 4irl-notifs and the notify tables use: trimmed (Go's set) and lower-cased. */
export function normalizeNotifyEmail(email: string): string {
  return goTrim(email).toLowerCase();
}
