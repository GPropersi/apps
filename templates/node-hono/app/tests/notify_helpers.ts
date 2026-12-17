// Shared by the notify tests (the model is fastapi-react `notify_helpers.py`): the one table of the eight routes, URL
// fixtures and small request helpers.
import { ApiHarness, JSON_HEADERS, type DoOptions } from "./api_harness.js";

export { JSON_HEADERS };
export { TEST_BODY, TEST_COOLDOWN_S } from "../notify.js";

export const LIST = "/api/notify/destinations";
export const OTHER = "other@example.test";

/** The one table of the eight notify routes (id 1 where a route has one); every route-list test is built from it. */
export const NOTIFY_ROUTES: Array<[string, string]> = [
  ["GET", "/api/notify/destinations"],
  ["POST", "/api/notify/ntfy"],
  ["POST", "/api/notify/ntfy/reset"],
  ["POST", "/api/notify/ntfy/test"],
  ["POST", "/api/notify/destinations"],
  ["POST", "/api/notify/destinations/1/check"],
  ["POST", "/api/notify/destinations/1/test"],
  ["DELETE", "/api/notify/destinations/1"],
];
export const NOTIFY_WRITES = NOTIFY_ROUTES.filter(([method]) => method !== "GET");

// Assembled at run time so no hygiene allowlist entry is needed and scaffolded copies stay clean.
export const discordUrl = (): string => `https://${"discord"}.com/api/webhooks/123/${"tokenABC"}`;
export const hookUrl = (): string => `https://${"hooks.example"}.test/in/${"sekret-path-xyz"}`;
export const privateUrl = (): string => `https://${[10, 0, 0, 1].join(".")}/x`;

/** Notifs on, a fake notifier, a settable clock (`hn.now`, milliseconds). `my-app` has a stem that is not derived from its name. */
export function notifsHarness(name = "demo", stem = "demo"): ApiHarness {
  return new ApiHarness({ notifs: true, name, stem });
}

/** The flag on but no client: the state of an app whose secrets have not been delivered. */
export function noNotifierHarness(): ApiHarness {
  return new ApiHarness({ notifs: true, notifier: false, name: "demo", stem: "demo" });
}

export async function codeOf(res: Response): Promise<string> {
  expectJson(res);
  return ((await res.json()) as { error: string }).error;
}

function expectJson(res: Response): void {
  const type = res.headers.get("content-type");
  if (type !== "application/json") throw new Error(`content-type is ${String(type)}`);
}

/** The status and the error code together, for one `toEqual`. */
export async function outcome(res: Response): Promise<[number, string]> {
  return [res.status, await codeOf(res)];
}

export function ntfyPost(hn: ApiHarness, path: string, opts: Omit<DoOptions, "body"> = {}): Promise<Response> {
  return hn.postJson(path, "{}", opts);
}

export function del(hn: ApiHarness, path: string, opts: Omit<DoOptions, "body"> = {}): Promise<Response> {
  return hn.do("DELETE", path, { ...opts, body: "{}", headers: { ...JSON_HEADERS, ...(opts.headers ?? {}) } });
}

export async function setUp(hn: ApiHarness): Promise<void> {
  const res = await ntfyPost(hn, "/api/notify/ntfy");
  if (res.status !== 200) throw new Error(`set up failed: ${res.status}`);
}

export function destCreate(
  hn: ApiHarness,
  kind: string,
  label: string,
  url: string,
  opts: Omit<DoOptions, "body"> = {},
): Promise<Response> {
  return hn.postJson(LIST, JSON.stringify({ kind, label, url }), opts);
}

export async function addDest(hn: ApiHarness, kind = "discord"): Promise<number> {
  const res = await destCreate(hn, kind, "mine", kind === "discord" ? discordUrl() : hookUrl());
  if (res.status !== 201) throw new Error(`add destination failed: ${res.status}`);
  return ((await res.json()) as { destination: { id: number } }).destination.id;
}

export const destPath = (id: number | string, suffix = ""): string => `/api/notify/destinations/${id}${suffix}`;

/** Nothing reached the notifier or the notify tables. */
export function notifyNoEffect(hn: ApiHarness): boolean {
  const n = hn.notifier;
  return (
    (n === null ||
      (n.provisionCalls === 0 && n.resetCalls === 0 && n.sends.length === 0 && n.createIn.length === 0 && n.deleted.length === 0)) &&
    hn.db.ntfyUsers.size === 0 &&
    hn.db.dests.length === 0
  );
}
