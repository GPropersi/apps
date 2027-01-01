// Shared helpers for the trips list and dialog tests (not a test file itself). They render the real App against a
// fetch route table keyed "METHOD /path", and never expose DOM nodes to assertions: only strings, booleans, lengths.
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { UserEvent } from "@testing-library/user-event";
import { vi } from "vitest";
import { App } from "./App";
import type { Choice, CustomType, Idea, Item, Mark, Todo, Trip } from "./api";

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

export const rec: { calls: string[]; bodies: Record<string, string[]> } = { calls: [], bodies: {} };

const ME = {
  email: "alex@example.com",
  notifs: false,
  settings: { color_scheme: "confetti", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" },
};

export function mountTrips(routes: Routes = {}, hash = "#/trips"): { user: UserEvent } {
  rec.calls = [];
  rec.bodies = {};
  window.location.hash = hash;
  const table: Routes = { "GET /api/me": () => json(ME), ...routes };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      rec.calls.push(key);
      (rec.bodies[key] ??= []).push(String(init?.body ?? ""));
      const h = table[key];
      return Promise.resolve(h ? h(init) : html(404));
    }),
  );
  const user = userEvent.setup();
  render(<App />);
  return { user };
}

export function trip(over: Partial<Trip> & { id: number }): Trip {
  return {
    name: `Trip ${over.id}`,
    start_date: "2027-01-03",
    end_date: "2027-01-05",
    time_zone: "America/Los_Angeles",
    status: "active",
    version: 1,
    role: "owner",
    updated_at: "2026-12-01T00:00:00Z",
    ...over,
  };
}

// The aggregate read's success Content-Type carries a trips=trip-view parameter.
export function viewJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; trips=trip-view" } });
}

export function planItem(over: Partial<Item> & { id: number }): Item {
  return {
    type: "activity",
    custom_type_id: null,
    title: `Item ${over.id}`,
    start_date: "2027-01-03",
    start_time: null,
    slot: null,
    time_zone: "America/Los_Angeles",
    end_date: null,
    end_time: null,
    end_time_zone: null,
    confirmation_number: "",
    address: "",
    link: "",
    cost: "",
    notes: "",
    version: 1,
    updated_at: "2026-12-01T00:00:00Z",
    ...over,
  };
}

export function customTypeFx(over: Partial<CustomType> & { id: number }): CustomType {
  return { name: `Type ${over.id}`, icon: "star", tint: 0, version: 1, updated_at: "2026-12-01T00:00:00Z", ...over };
}

export function ideaFx(over: Partial<Idea> & { id: number }): Idea {
  return {
    type: "explore",
    custom_type_id: null,
    title: `Idea ${over.id}`,
    note: "",
    item_id: null,
    day: null,
    author_email: "ana@example.com",
    author_name: null,
    can_edit: true,
    version: 1,
    updated_at: "2026-12-30T10:00:00Z",
    ...over,
  };
}

// A GET /api/trips/<id>/view handler returning the trip, its items, its custom types, its ideas, its choices and marks.
export const viewOf =
  (
    t: Trip,
    items: Item[] = [],
    types: CustomType[] = [],
    ideas: Idea[] = [],
    choices: Choice[] = [],
    marks: Mark[] = [],
    todos: Todo[] = [],
  ) =>
  () =>
    viewJson({ trip: t, items, types, ideas, choices, marks, todos });

export function todoFx(over: Partial<Todo> & { id: number }): Todo {
  return {
    version: 1,
    title: `To-do ${over.id}`,
    start_date: "2027-01-03",
    due_date: null,
    cadence: "daily",
    item_id: null,
    end_date: "2027-01-05",
    assignees: [],
    done: false,
    done_by: null,
    done_at: null,
    ...over,
  };
}

export const listOf = (trips: unknown[]) => () => json({ trips });
export const count = (key: string) => rec.calls.filter((c) => c === key).length;
export const bodyOf = (key: string, n = 0) => JSON.parse(rec.bodies[key]?.[n] ?? "null") as Record<string, unknown>;

export const notice = () => screen.getByTestId("app-notice").textContent ?? "";
export const dialog = () => screen.queryByRole("dialog");
export const btn = (name: string) => screen.getByRole("button", { name });
export const maybeBtn = (name: string) => screen.queryByRole("button", { name });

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

export function setField(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

export function fillTrip(f: { name?: string; start?: string; end?: string; zone?: string }) {
  if (f.name !== undefined) {
    setField("Name", f.name);
  }
  if (f.start !== undefined) {
    setField("Start date", f.start);
  }
  if (f.end !== undefined) {
    setField("End date", f.end);
  }
  if (f.zone !== undefined) {
    setField("Time zone", f.zone);
  }
}

// Item write routes (trip 1 unless given) and the responses the backend sends for them.
export const ITEMS_POST = (tripId = 1) => `POST /api/trips/${tripId}/items`;
export const ITEM_PUT = (id: number, tripId = 1) => `PUT /api/trips/${tripId}/items/${id}`;
export const ITEM_DELETE = (id: number, tripId = 1) => `DELETE /api/trips/${tripId}/items/${id}`;
export const itemBody = (item: Item, status = 200) => json({ item }, status);
export const noContent = () => new Response(null, { status: 204 });
export const itemConflict = (current: Item | null) => json({ error: "version_conflict", current }, 409);
export const itemGone = () => json({ error: "item_gone" }, 410);

export function fillItem(f: { title?: string; date?: string }) {
  if (f.title !== undefined) {
    setField("Title", f.title);
  }
  if (f.date !== undefined) {
    setField("Date", f.date);
  }
}

// A button inside the open dialog (the page behind it is inert but still in the document, so a bare name can be ambiguous).
export const dlgBtn = (name: string) => within(screen.getByRole("dialog")).getByRole("button", { name });

export const alertLine = () => {
  const d = screen.getByRole("dialog");
  return d.querySelector('[role="alert"]')?.textContent ?? "";
};
export const dialogStatus = () => screen.getByRole("dialog").querySelector('p[role="status"]')?.textContent ?? "";
