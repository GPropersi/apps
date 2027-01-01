// Step 6 of the trips-todos plan: the To-dos section, the real checkboxes and the folded Done list. Each test name states
// the event and the behaviour that follows.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Todo } from "./api";
import { failureText, MSG_TRIP_GONE, MSG_VIEW_ONLY } from "./messages";
import { bodyOf, count, deferred, html, json, listOf, mountTrips, planItem, todoFx, trip, viewJson } from "./tripsTestKit";

// "Today" is Dec 27, 2026 (local): yesterday is overdue, today is not.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 27, 12, 0, 0));
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.location.hash = "";
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

const LISBON = trip({ id: 1, name: "Lisbon", start_date: "2027-06-05", end_date: "2027-06-07", time_zone: "Europe/Lisbon", version: 3 });
const VIEW = "GET /api/trips/1/view";
const DONE = (id: number) => `PUT /api/trips/1/todos/${id}/done`;
const BEACH = planItem({ id: 1, title: "Beach", start_date: "2027-06-05" });
const ME = { name: "alex", mine: true };
const ANA = { name: "Ana", mine: false };

type Fx = { todos: Todo[]; role: string; items: ReturnType<typeof planItem>[]; gone?: boolean; denied?: boolean };

// An instant built from local calendar parts, so the local date the row shows never depends on the machine's zone.
const localAt = (day: number, hour = 12, min = 0) => new Date(2026, 11, day, hour, min, 0).toISOString();

function fixture(todos: Todo[], over: Partial<Fx> = {}): Fx {
  return { todos, role: "owner", items: [BEACH], ...over };
}

async function mountTodos(fx: Fx, put: Record<string, () => Response | Promise<Response>> = {}) {
  const view = () =>
    fx.gone === true
      ? json({ error: "trip_not_found" }, 404)
      : fx.denied === true
        ? json({ error: "role_denied" }, 403)
        : viewJson({ trip: { ...LISBON, role: fx.role }, items: fx.items, types: [], ideas: [], choices: [], marks: [], todos: fx.todos });
  const m = mountTrips({ "GET /api/trips": listOf([]), [VIEW]: view, ...put }, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  return m;
}

const box = (title: string) => screen.getByRole("checkbox", { name: `Done: ${title}` }) as HTMLInputElement;
const region = () => Array.from(document.querySelectorAll(".notice p")).map((p) => p.textContent ?? "");
const openTitles = () => Array.from(document.querySelectorAll("ul[data-open-list] .todobody .t")).map((e) => e.textContent ?? "");
const doneTitles = () => Array.from(document.querySelectorAll("details.donebox .todobody .t")).map((e) => e.textContent ?? "");
const metas = () => Array.from(document.querySelectorAll(".todobody .meta")).map((e) => e.textContent ?? "");
const fold = () => document.querySelector("details.donebox") as HTMLDetailsElement;
const focused = () => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? "none";
const answer = (over: Record<string, unknown> = {}) =>
  json({
    todo_id: 1,
    done: true,
    done_by: ME,
    done_at: "2026-12-27T20:00:00Z",
    previous: { done: false, done_by: null, done_at: null },
    applied: true,
    ...over,
  });

describe("To-dos section", () => {
  it("lists open to-dos overdue first, then by end date, then id, with the meta line", async () => {
    await mountTodos(
      fixture([
        todoFx({ id: 1, title: "Later", end_date: "2027-05-01", assignees: [{ ...ME, email: "alex@example.com" }, { ...ANA, email: "ana@example.com" }] }),
        todoFx({ id: 2, title: "Today", end_date: "2026-12-27" }),
        todoFx({ id: 3, title: "Late", end_date: "2026-12-26", item_id: 1 }),
        todoFx({ id: 4, title: "Later too", end_date: "2027-05-01" }),
        todoFx({ id: 5, title: "Far late", end_date: "2026-11-02" }),
      ]),
    );
    expect(openTitles()).toEqual(["Far late", "Late", "Today", "Later", "Later too"]);
    const m = metas();
    expect(m[0]).toBe("Overdue since Nov 2nobody assigned");
    expect(m[1]).toBe("Overdue since Dec 26nobody assignedwith Beach");
    expect(m[2]).toBe("by Dec 27nobody assigned");
    expect(m[3]).toBe("by May 1for you and Ana");
    expect(document.querySelectorAll("ul[data-open-list] .overdue").length).toBe(2);
    expect(screen.getByRole("heading", { level: 3, name: "To-dos" }).getAttribute("tabindex")).toBe("-1");
  });

  it("puts the section after the Anytime ideas, also on an empty trip", async () => {
    await mountTodos(fixture([todoFx({ id: 1, title: "Tickets" })], { items: [] }));
    const heads = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent);
    expect(heads.slice(-2)).toEqual(["Anytime ideas", "To-dos"]);
  });

  it("folds finished to-dos under a closed Done (N), most recent first, naming who finished them", async () => {
    await mountTodos(
      fixture([
        todoFx({ id: 1, title: "A", done: true, done_by: ANA, done_at: localAt(20) }),
        todoFx({ id: 2, title: "B", done: true, done_by: ME, done_at: localAt(25) }),
        todoFx({ id: 3, title: "C", done: true, done_by: { name: "former member", mine: false }, done_at: localAt(25) }),
        todoFx({ id: 4, title: "Open" }),
      ]),
    );
    expect(fold().open).toBe(false);
    expect(screen.getByText("Done (3)") !== null).toBe(true);
    expect(doneTitles()).toEqual(["B", "C", "A"]);
    const m = metas().slice(1);
    expect(m).toEqual(["Done by you, Dec 25", "Done by former member, Dec 25", "Done by Ana, Dec 20"]);
    expect(box("B").checked).toBe(true);
    expect(box("Open").checked).toBe(false);
  });

  it("reads the three empty hints", async () => {
    await mountTodos(fixture([]));
    expect(screen.getByText("Nothing to do yet. Add things to book or buy before the trip.") !== null).toBe(true);
  });

  it("reads the viewer hint", async () => {
    await mountTodos(fixture([], { role: "viewer" }));
    expect(screen.getByText("Nothing to do yet.") !== null).toBe(true);
  });

  it("reads Everything is done when only finished to-dos remain", async () => {
    await mountTodos(fixture([todoFx({ id: 1, title: "A", done: true, done_by: ANA, done_at: "2026-12-20T12:00:00Z" })]));
    expect(screen.getByText("Everything is done.") !== null).toBe(true);
    expect(screen.queryByText("Done (1)") !== null).toBe(true);
  });
});

describe("ticking", () => {
  it("lets a viewer tick and sends the wanted state with an operation id, never a toggle", async () => {
    const { user } = await mountTodos(fixture([todoFx({ id: 1, title: "Tickets" })], { role: "viewer" }), { [DONE(1)]: () => answer() });
    expect(box("Tickets").disabled).toBe(false);
    await user.click(box("Tickets"));
    await waitFor(() => expect(region().includes("Marked Tickets done")).toBe(true));
    const body = bodyOf(DONE(1));
    expect(body.done).toBe(true);
    expect(typeof body.op_id === "string" && body.op_id !== "").toBe(true);
    expect(Object.keys(body).sort()).toEqual(["done", "op_id"]);
  });

  it("sends one request when a box is double-tapped and marks it aria-disabled meanwhile", async () => {
    const gate = deferred();
    await mountTodos(fixture([todoFx({ id: 1, title: "Tickets" })]), { [DONE(1)]: () => gate.promise as unknown as Response });
    const b = box("Tickets");
    fireEvent.click(b);
    fireEvent.click(b);
    await waitFor(() => expect(b.getAttribute("aria-disabled")).toBe("true"));
    expect(b.checked).toBe(false);
    gate.resolve(answer());
    await waitFor(() => expect(box("Tickets").checked).toBe(true));
    expect(count(DONE(1))).toBe(1);
  });

  it("says Marked not done after an untick and moves the row back to the open list", async () => {
    const fx = fixture([todoFx({ id: 1, title: "Tickets", done: true, done_by: ME, done_at: "2026-12-26T12:00:00Z" })]);
    const { user } = await mountTodos(fx, {
      [DONE(1)]: () => answer({ done: false, done_by: null, done_at: null, previous: { done: true, done_by: ME, done_at: "2026-12-26T12:00:00Z" } }),
    });
    fold().open = true;
    fireEvent(fold(), new Event("toggle"));
    await user.click(box("Tickets"));
    await waitFor(() => expect(region().includes("Marked Tickets not done")).toBe(true));
    expect(openTitles()).toEqual(["Tickets"]);
    expect(bodyOf(DONE(1)).done).toBe(false);
    expect(focused()).toBe("Done: Tickets");
  });

  // [starts done, answer overrides, message]: one press from the starting state, asking for the opposite.
  it.each([
    ["an open to-do someone else finished", false, { applied: false, done_by: ANA }, "Already done by Ana"],
    ["an open to-do the viewer finished", false, { applied: false, done_by: ME }, "Already done by you"],
    ["an open to-do finished by nobody on record", false, { applied: false, done_by: null, done_at: null }, "Already done"],
    ["an open to-do the server kept open", false, { applied: false, done: false, done_by: null, done_at: null }, "Not changed: Tickets is still not done"],
    ["a done to-do already unticked", true, { applied: false, done: false, done_by: null, done_at: null }, "Already not done"],
    ["a done to-do the server kept done", true, { applied: false, done: true, done_by: ME }, "Not changed: Tickets is still done"],
  ])("states the real outcome for %s", async (_name, startsDone, over, text) => {
    const start = todoFx({ id: 1, title: "Tickets", ...(startsDone ? { done: true, done_by: ME, done_at: "2026-12-26T12:00:00Z" } : {}) });
    const { user } = await mountTodos(fixture([start]), { [DONE(1)]: () => answer(over) });
    if (startsDone) {
      fold().open = true;
    }
    await user.click(box("Tickets"));
    await waitFor(() => expect(region().includes(text)).toBe(true));
  });
});

describe("focus after a tick", () => {
  const three = () =>
    fixture([
      todoFx({ id: 1, title: "One", end_date: "2027-01-01" }),
      todoFx({ id: 2, title: "Two", end_date: "2027-01-02" }),
      todoFx({ id: 3, title: "Three", end_date: "2027-01-03" }),
    ]);
  const tickAnswer = (id: number) => () => answer({ todo_id: id });

  it("goes to the next open to-do's checkbox when the tick lands in the closed Done fold, which stays closed", async () => {
    const { user } = await mountTodos(three(), { [DONE(2)]: tickAnswer(2) });
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    await user.click(box("Two"));
    await waitFor(() => expect(openTitles()).toEqual(["One", "Three"]));
    expect(fold().open).toBe(false);
    expect(focused()).toBe("Done: Three");
    expect(scroll).toHaveBeenCalled();
  });

  it("goes to the Done header when no open to-do follows", async () => {
    const { user } = await mountTodos(three(), { [DONE(3)]: tickAnswer(3) });
    await user.click(box("Three"));
    await waitFor(() => expect(openTitles()).toEqual(["One", "Two"]));
    expect(focused()).toBe("Done (1)");
  });

  it("stays on the same to-do's checkbox when the Done fold is open", async () => {
    const { user } = await mountTodos(three(), { [DONE(1)]: tickAnswer(1), [DONE(2)]: tickAnswer(2) });
    await user.click(box("One"));
    await waitFor(() => expect(document.querySelector("details.donebox") !== null).toBe(true));
    const f = fold();
    f.open = true;
    fireEvent(f, new Event("toggle"));
    await user.click(box("Two"));
    await waitFor(() => expect(doneTitles().includes("Two")).toBe(true));
    expect(f.open).toBe(true);
    expect(focused()).toBe("Done: Two");
  });

  it("leaves focus alone when the person moved it meanwhile", async () => {
    const gate = deferred();
    const { user } = await mountTodos(three(), { [DONE(2)]: () => gate.promise as unknown as Response });
    await user.click(box("Two"));
    box("One").focus();
    gate.resolve(answer({ todo_id: 2 }));
    await waitFor(() => expect(openTitles()).toEqual(["One", "Three"]));
    expect(focused()).toBe("Done: One");
  });
});

describe("tick failures", () => {
  const one = () => fixture([todoFx({ id: 1, title: "Tickets" }), todoFx({ id: 2, title: "Other", end_date: "2027-02-01" })]);

  it("posts This was already deleted on a 410, drops the row and focuses the To-dos heading", async () => {
    const fx = one();
    const { user } = await mountTodos(fx, {
      [DONE(1)]: () => {
        fx.todos = fx.todos.filter((t) => t.id !== 1);
        return json({ error: "item_gone" }, 410);
      },
    });
    await user.click(box("Tickets"));
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "Done: Tickets" }) === null).toBe(true));
    expect(region().includes("This was already deleted.")).toBe(true);
    await waitFor(() => expect(document.activeElement?.id).toBe("todos-heading"));
  });

  it("shows the gone block and posts no message on trip_not_found", async () => {
    const { user } = await mountTodos(one(), { [DONE(1)]: () => json({ error: "trip_not_found" }, 404) });
    await user.click(box("Tickets"));
    await waitFor(() => expect(screen.queryByText(MSG_TRIP_GONE) !== null).toBe(true));
    expect(region().includes(MSG_TRIP_GONE)).toBe(false);
  });

  it("posts nothing on a session failure", async () => {
    const { user } = await mountTodos(one(), { [DONE(1)]: () => json({ error: "unauthenticated" }, 401) });
    await user.click(box("Tickets"));
    await waitFor(() => expect(count(DONE(1))).toBe(1));
    expect(box("Tickets").checked).toBe(false);
    expect(region().filter((t) => t !== "").length).toBe(0);
  });

  it("posts the failure text and refetches on a generic failure, keeping an opened Done fold open", async () => {
    const fx = fixture([todoFx({ id: 1, title: "Tickets" }), todoFx({ id: 2, title: "Old", done: true, done_by: ANA, done_at: "2026-12-20T12:00:00Z" })]);
    const { user } = await mountTodos(fx, { [DONE(1)]: () => json({ error: "boom" }, 400) });
    const f = fold();
    f.open = true;
    fireEvent(f, new Event("toggle"));
    const before = count(VIEW);
    await user.click(box("Tickets"));
    await waitFor(() => expect(region().includes(failureText("generic"))).toBe(true));
    await waitFor(() => expect(count(VIEW)).toBe(before + 1));
    expect(fold().open).toBe(true);
    expect(box("Tickets").checked).toBe(false);
  });

  it("posts the failure text and refetches on an unavailable failure", async () => {
    const { user } = await mountTodos(one(), { [DONE(1)]: () => html(503) });
    const before = count(VIEW);
    await user.click(box("Tickets"));
    await waitFor(() => expect(region().includes(failureText("unavailable"))).toBe(true));
    await waitFor(() => expect(count(VIEW)).toBe(before + 1));
  });

  it("posts a message and refetches on a 403 with the role unchanged", async () => {
    const { user } = await mountTodos(one(), { [DONE(1)]: () => json({ error: "role_denied" }, 403) });
    const before = count(VIEW);
    await user.click(box("Tickets"));
    await waitFor(() => expect(count(VIEW)).toBeGreaterThan(before));
    expect(region().filter((t) => t !== "").length > 0).toBe(true);
  });
});

describe("a tick answered after a dialog opened", () => {
  it("posts its message outside the dialog's slot", async () => {
    const gate = deferred();
    const { user } = await mountTodos(fixture([todoFx({ id: 1, title: "Tickets" })]), { [DONE(1)]: () => gate.promise as unknown as Response });
    await user.click(box("Tickets"));
    await user.click(screen.getByRole("button", { name: "Add idea to Anytime" }));
    const dlg = screen.getByRole("dialog");
    gate.resolve(answer());
    await waitFor(() => expect(count(DONE(1))).toBe(1));
    await waitFor(() => expect(box("Tickets").checked).toBe(true));
    expect(within(dlg).queryByText("Marked Tickets done") === null).toBe(true);
    expect(region().includes("Marked Tickets done")).toBe(true);
    expect(document.activeElement !== null && dlg.contains(document.activeElement)).toBe(true);
  });

  it("lets the view-only notice of a refused 403 (role dropped) reach the open dialog, and nothing else from the tick", async () => {
    const gate = deferred();
    const fx = fixture([todoFx({ id: 1, title: "Tickets" })]);
    const { user } = await mountTodos(fx, { [DONE(1)]: () => gate.promise as unknown as Response });
    await user.click(box("Tickets"));
    await user.click(screen.getByRole("button", { name: "Add idea to Anytime" }));
    const dlg = screen.getByRole("dialog");
    // The access refetch is refused too, which the provider reads as the role having dropped to view only.
    fx.denied = true;
    gate.resolve(json({ error: "role_denied" }, 403));
    await waitFor(() => expect(within(dlg).queryByText(MSG_VIEW_ONLY) !== null).toBe(true));
    expect(within(dlg).queryByText(failureText("role_denied")) === null).toBe(true);
    expect(region().includes(failureText("role_denied"))).toBe(false);
  });
});

describe("a tick that loses the trip", () => {
  it("shows the gone block when a 403 finds the person no longer has access", async () => {
    const fx = fixture([todoFx({ id: 1, title: "Tickets" })]);
    const { user } = await mountTodos(fx, {
      [DONE(1)]: () => {
        fx.gone = true;
        return json({ error: "role_denied" }, 403);
      },
    });
    await user.click(box("Tickets"));
    await waitFor(() => expect(screen.queryByText(MSG_TRIP_GONE) !== null).toBe(true));
    expect(screen.queryByRole("checkbox", { name: "Done: Tickets" }) === null).toBe(true);
  });
});

describe("the date of a done row", () => {
  it("is the viewer's local date of the tick, even late in the evening", async () => {
    await mountTodos(fixture([todoFx({ id: 1, title: "Late", done: true, done_by: ANA, done_at: localAt(24, 23, 30) })]));
    expect(metas()).toEqual(["Done by Ana, Dec 24"]);
  });
});

describe("keeping the focused element in view", () => {
  it("scrolls the focused checkbox again after the message grew the region", async () => {
    const { user } = await mountTodos(
      fixture([todoFx({ id: 1, title: "One", end_date: "2027-01-01" }), todoFx({ id: 2, title: "Two", end_date: "2027-01-02" })]),
      { [DONE(1)]: () => answer({ todo_id: 1 }) },
    );
    const hits: string[] = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      hits.push(this.getAttribute("aria-label") ?? this.tagName);
    };
    await user.click(box("One"));
    await waitFor(() => expect(focused()).toBe("Done: Two"));
    // Once from the hook's own focus move and once more from flushRegionScroll, which runs after it.
    expect(hits.filter((h) => h === "Done: Two").length).toBeGreaterThanOrEqual(2);
  });
});
