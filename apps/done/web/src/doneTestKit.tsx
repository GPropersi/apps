// Shared helpers for the Done web tests (not a test file itself). They render the real App against a fetch route table
// keyed "METHOD /path". RULE: assert on strings, booleans and lengths, never on DOM nodes or node lists: a failing
// deepEqual on a node prints the whole cyclic graph (~10 GB) and OOM-kills the host.
import { act, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { UserEvent } from "@testing-library/user-event";
import { vi } from "vitest";
import { App } from "./App";
import type { HomeItem, Settings } from "./api";
import type { RouteTable } from "./route";

export type Handler = (init?: RequestInit) => Response | Promise<Response>;
export type Routes = Record<string, Handler>;

const JSON_CT = { "Content-Type": "application/json" };

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
export function html(status: number): Response {
  return new Response("<html>edge</html>", { status, headers: { "Content-Type": "text/html" } });
}
export function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// Every call made so far ("METHOD /path") and the body of each, in order.
export const rec: { calls: string[]; bodies: Record<string, string[]> } = { calls: [], bodies: {} };
export const count = (key: string) => rec.calls.filter((c) => c === key).length;
export const bodyOf = (key: string, n = 0) => JSON.parse(rec.bodies[key]?.[n] ?? "null") as Record<string, unknown>;

export const ME = { email: "alex@example.com" };

// The settings block of a GET /api/home body: a confirmed (not default) UTC zone unless a test says otherwise.
export const HOME_SETTINGS: Settings = {
  time_zone: "UTC",
  day_ends_at: 0,
  week_start: "monday",
  tap_mode: "tap",
  celebration: "always",
  haptics: true,
  tile_look: "tint",
  scheme: "confetti",
  is_default: false,
};

// One home item as home.go serves it: a once item, not done, no target, alone. `partial` overrides any field.
export function homeItem(partial: Partial<HomeItem> = {}): HomeItem {
  return {
    id: 1,
    name: "Run",
    emoji: "🏃",
    color: 1,
    mode: "once",
    target_kind: "none",
    target_value: null,
    daily_goal: null,
    sharing_mode: "each",
    archived: false,
    has_logs: false,
    members: [],
    today: { done: false, count: 0, day_total: 0, by: [] },
    week: null,
    ...partial,
  };
}

// The body of GET /api/home.
export function homeBody(items: HomeItem[], settings: Partial<Settings> = {}, today = "2027-01-05") {
  return { today, settings: { ...HOME_SETTINGS, ...settings }, items };
}

// A fetch that, like the real one, rejects when the request's signal aborts.
function fakeFetch(table: Routes) {
  return vi.fn((path: string, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${path}`;
    rec.calls.push(key);
    (rec.bodies[key] ??= []).push(String(init?.body ?? ""));
    const handler = table[key];
    const result = Promise.resolve(handler ? handler(init) : html(404));
    const signal = init?.signal;
    if (!signal) {
      return result;
    }
    return new Promise<Response>((resolve, reject) => {
      const abort = () => reject(new DOMException("aborted", "AbortError"));
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
      result.then(resolve, reject);
    });
  });
}

// Mounts the real App at `hash`. `table` is the optional route table handed to App (default: the real ROUTES).
export function mountDone(routes: Routes = {}, hash = "#/", table?: RouteTable): { user: UserEvent } {
  rec.calls = [];
  rec.bodies = {};
  window.history.replaceState(null, "", hash);
  vi.stubGlobal("fetch", fakeFetch({ "GET /api/me": () => json(ME), ...routes }));
  const user = userEvent.setup();
  render(table === undefined ? <App /> : <App routes={table} />);
  return { user };
}

// Moves to `hash` like a tab press or a typed hash would: a pushed entry and a hashchange event.
export function goTo(hash: string): void {
  act(() => {
    window.history.pushState(null, "", hash);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
}

// A short string for the focused element: its aria-label, id for a field, else its text.
export function focusName(): string {
  const a = document.activeElement;
  if (a === null || a === document.body) {
    return "body";
  }
  const label = a.getAttribute("aria-label");
  if (label !== null) {
    return label;
  }
  if (a instanceof HTMLInputElement || a instanceof HTMLSelectElement) {
    return a.id;
  }
  return a.textContent ?? "";
}
