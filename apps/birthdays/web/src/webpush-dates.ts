// The Dates adapter for the app-agnostic push module: maps api.ts calls and the real browser globals onto the
// webpush.ts interfaces. Not imported by any component until the Settings screen wires it.

import { deleteDestination, getDestinations, getWebPushKey, postWebPush, type Failure } from "./api";
import { draftTag } from "./draft";
import {
  createWebPush,
  localStorageDeviceStore,
  localStorageOwnerStore,
  type PushEnv,
  type PushRegistrationLike,
  type WebPush,
  type WebPushServer,
} from "./webpush";

export const SERVER_TIMEOUT_MS = 20_000;
export const REGISTRATION_TIMEOUT_MS = 10_000;

const REGISTER_KINDS = new Set([
  "webpush_disabled",
  "webpush_unavailable",
  "invalid_endpoint",
  "invalid_subscription",
  "webpush_limit",
  "too_many_destinations",
  "not_webpush",
  "not_found",
]);
const REMOVE_KINDS = new Set(["not_found", "destination_changed", "notify_unavailable"]);

// A failure kind as the module sees it: the two session failures become one kind, anything unclassified is
// unavailable. `known` is the set of server kinds the call can meaningfully return.
function failKind(f: Failure, known: ReadonlySet<string>): string {
  if (f.kind === "session_expired" || f.kind === "unauthenticated") {
    return "session_ended";
  }
  return known.has(f.kind) ? f.kind : "unavailable";
}

function sessionOrUnavailable(f: Failure): "unavailable" | "session_ended" {
  return f.kind === "session_expired" || f.kind === "unauthenticated" ? "session_ended" : "unavailable";
}

export function datesWebPushServer(timeoutMs: number = SERVER_TIMEOUT_MS): WebPushServer {
  const signal = () => AbortSignal.timeout(timeoutMs);
  return {
    async getKey() {
      const r = await getWebPushKey(signal());
      if (r.kind !== "ok") {
        return { ok: false, kind: sessionOrUnavailable(r) };
      }
      if (r.data.state === "enabled") {
        return { ok: true, publicKey: r.data.public_key };
      }
      return { ok: false, kind: r.data.state === "disabled" ? "webpush_disabled" : "unavailable" };
    },
    async list() {
      const r = await getDestinations(signal());
      if (r.kind !== "ok") {
        return { ok: false, kind: sessionOrUnavailable(r) };
      }
      return {
        ok: true,
        rows: r.data
          .filter((d) => d.kind === "webpush")
          .map((d) => ({ id: d.id, kind: d.kind, label: d.label, fingerprint: d.fingerprint, expired: d.expired })),
      };
    },
    async register(b) {
      const r = await postWebPush(b, signal());
      if (r.kind !== "ok") {
        return { ok: false, kind: failKind(r, REGISTER_KINDS) };
      }
      const d = r.data.destination;
      return {
        ok: true,
        row: { id: d.id, kind: d.kind, label: d.label, fingerprint: d.fingerprint, expired: d.expired },
      };
    },
    async remove(id) {
      const r = await deleteDestination(id, signal());
      return r.kind === "ok" ? { ok: true } : { ok: false, kind: failKind(r, REMOVE_KINDS) };
    },
  };
}

type IosNavigator = Navigator & { standalone?: boolean };

export function datesPushEnv(registrationTimeoutMs: number = REGISTRATION_TIMEOUT_MS): PushEnv {
  return {
    get userAgent() {
      return navigator.userAgent;
    },
    get maxTouchPoints() {
      return navigator.maxTouchPoints;
    },
    get standalone() {
      return (
        (navigator as IosNavigator).standalone === true ||
        (typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches)
      );
    },
    get hasPush() {
      return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    },
    permission: () => Notification.permission,
    requestPermission: () => Notification.requestPermission(),
    async registration(): Promise<PushRegistrationLike> {
      await navigator.serviceWorker.register("/sw.js", { scope: "/" });
      return navigator.serviceWorker.ready;
    },
    now: () => Date.now(),
    registrationTimeoutMs,
  };
}

// The Dates push module for the signed-in person; the device record and owner marker are keyed by `draftTag(email)`.
export function datesWebPush(email: string): WebPush {
  const userKey = draftTag(email);
  return createWebPush({
    server: datesWebPushServer(),
    store: localStorageDeviceStore(userKey),
    owner: localStorageOwnerStore(userKey),
    env: datesPushEnv(),
    userKey,
  });
}
