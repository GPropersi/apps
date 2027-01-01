// Step 7 of the trips-todos plan: the to-do dialog (add, edit, delete, conflicts, refusals, focus and access). Each test
// name states the event and the behaviour that follows.
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Item, Todo } from "./api";
import {
  alreadyDeletedText,
  deletedText,
  failureText,
  keptText,
  keptTheirsText,
  MSG_LOST_REASON,
  MSG_SIGN_IN_AGAIN,
  MSG_TODO_ANCHOR_GONE,
  MSG_VIEW_ONLY_REASON,
  noLongerMemberText,
} from "./messages";
import { alertLine, bodyOf, btn, count, dialog, dlgBtn, focusName, html, json, maybeBtn, mountTrips, noContent, notice, planItem, setField, todoFx, trip, viewJson } from "./tripsTestKit";
import type { Routes } from "./tripsTestKit";

// "Today" is Dec 27, 2026 (local).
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
const TODOS_POST = "POST /api/trips/1/todos";
const TODO_PUT = (id: number) => `PUT /api/trips/1/todos/${id}`;
const TODO_DELETE = (id: number) => `DELETE /api/trips/1/todos/${id}`;
const BEACH = planItem({ id: 1, title: "Beach", start_date: "2027-06-05" });
const CASTLE = planItem({ id: 2, title: "Castle", start_date: "2027-06-06" });
const MEMBERS = [
  { email: "alex@example.com", name: "alex", role: "owner" },
  { email: "ana@example.com", name: "Ana", role: "editor" },
  { email: "rui@example.com", name: "Rui", role: "viewer" },
];
const ANA = { email: "ana@example.com", name: "Ana", mine: false };
const ME = { email: "alex@example.com", name: "alex", mine: true };
const TICKETS = todoFx({ id: 7, title: "Tickets", version: 3, start_date: "2026-12-20", due_date: null, end_date: "2027-05-01", assignees: [ANA] });

type Role = "owner" | "editor" | "viewer";
type Srv = { todos: Todo[]; role: Role; items: Item[]; members: typeof MEMBERS };

function server(todos: Todo[], over: Partial<Srv> = {}) {
  const s: Srv = { todos: [...todos], role: "owner", items: [BEACH, CASTLE], members: [...MEMBERS], ...over };
  const view = () =>
    viewJson({ trip: { ...LISBON, role: s.role }, items: s.items, types: [], ideas: [], choices: [], marks: [], todos: s.todos, members: s.members });
  return { s, view };
}

async function mountDlg(routes: Routes, wait: string | null = "+ Add to-do") {
  const m = mountTrips(routes, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  if (wait !== null) {
    await screen.findByRole("button", { name: wait });
  }
  return m;
}

const todoBody = (t: Todo, status = 200) => json({ todo: t }, status);
const conflict = (current: Todo | null) => json({ error: "version_conflict", current }, 409);
const slot = () => alertLine();
// Lets every pending promise and timer callback of a resolved fetch run.
const flushAll = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const val = (label: string) => (screen.getByLabelText(label) as HTMLInputElement).value;
const editButtons = () => screen.queryAllByRole("button", { name: /^Edit to-do / }).map((b) => b.getAttribute("aria-label") ?? "");
const who = (name: string) => within(screen.getByRole("dialog")).getByRole("checkbox", { name }) as HTMLInputElement;
const fold = () => document.querySelector("details.donebox") as HTMLDetailsElement;
const setFold = (open: boolean) => {
  fold().open = open;
  fireEvent(fold(), new Event("toggle"));
};
const created = (s: Srv, over: Partial<Todo> = {}) => () => {
  const t = todoFx({ id: 20, title: "Tickets", end_date: "2026-12-27", assignees: [ME], ...over });
  s.todos.push(t);
  return todoBody(t, 201);
};

describe("controls", () => {
  it("a viewer sees neither the Add to-do button nor an Edit button", async () => {
    const { view } = server([TICKETS], { role: "viewer" });
    await mountDlg({ [VIEW]: view }, null);
    await screen.findByRole("checkbox", { name: "Done: Tickets" });
    expect(maybeBtn("+ Add to-do") === null).toBe(true);
    expect(editButtons()).toEqual([]);
  });

  it("an editor sees Add to-do and an Edit button on every row, including the folded Done ones", async () => {
    const done = todoFx({ id: 8, title: "Paid", done: true, done_by: ME, done_at: "2026-12-26T12:00:00Z" });
    const { view } = server([TICKETS, done], { role: "editor" });
    await mountDlg({ [VIEW]: view });
    expect(editButtons()).toEqual(["Edit to-do Tickets", "Edit to-do Paid"]);
  });
});

describe("add", () => {
  it("opens with today as the start and only you ticked, and shows no cadence wording", async () => {
    const { view } = server([]);
    const { user } = await mountDlg({ [VIEW]: view });
    await user.click(btn("+ Add to-do"));
    expect(val("Start")).toBe("2026-12-27");
    expect(val("Due (optional)")).toBe("");
    expect(who("You").checked).toBe(true);
    expect(who("Ana").checked).toBe(false);
    expect(who("Rui").checked).toBe(false);
    expect(screen.getByText("Leave everyone unticked for nobody assigned.") !== null).toBe(true);
    expect(/cadence|daily|weekly|every few days/i.test(screen.getByRole("dialog").textContent ?? "")).toBe(false);
    expect(focusName()).toBe("todo-title");
  });

});

describe("add with a handler", () => {
  async function addOne(over: Partial<Todo> = {}) {
    const { s, view } = server([]);
    const m = await mountDlg({ [VIEW]: view, [TODOS_POST]: created(s, over) });
    await m.user.click(btn("+ Add to-do"));
    return { ...m, s };
  }

  it("sends start_date today, no cadence, assignees [me] and a trimmed title, says Added and focuses the new row's Edit button", async () => {
    const { user } = await addOne();
    setField("What needs doing", "  Tickets  ");
    await user.click(dlgBtn("Add to-do"));
    await waitFor(() => expect(notice()).toContain("Added Tickets."));
    const body = bodyOf(TODOS_POST);
    expect(body).toEqual({ title: "Tickets", start_date: "2026-12-27", due_date: null, item_id: null, assignees: ["alex@example.com"] });
    expect(Object.keys(body).includes("cadence")).toBe(false);
    await waitFor(() => expect(focusName()).toBe("Edit to-do Tickets"));
    expect(dialog() === null).toBe(true);
  });

  it("sends the chosen plan, due date and people, and shows the plan's date as a hint", async () => {
    const { user } = await addOne();
    setField("What needs doing", "Book");
    setField("Due (optional)", "2027-01-10");
    expect(screen.getByRole("option", { name: "Beach · Sat, Jun 5" }) !== null).toBe(true);
    setField("For which plan (optional)", "2");
    expect(screen.getByText("Its date sets when this is due: Jun 6.") !== null).toBe(true);
    await user.click(who("Ana"));
    await user.click(who("You"));
    await user.click(dlgBtn("Add to-do"));
    await waitFor(() => expect(count(TODOS_POST)).toBe(1));
    const body = bodyOf(TODOS_POST);
    expect(body.due_date).toBe("2027-01-10");
    expect(body.item_id).toBe(2);
    expect(body.assignees).toEqual(["ana@example.com"]);
  });

  it("sends an empty assignee list when everyone is unticked", async () => {
    const { user } = await addOne();
    setField("What needs doing", "Solo");
    await user.click(who("You"));
    await user.click(dlgBtn("Add to-do"));
    await waitFor(() => expect(count(TODOS_POST)).toBe(1));
    expect(bodyOf(TODOS_POST).assignees).toEqual([]);
  });

  it("a blank title marks the field and sends nothing", async () => {
    const { user } = await addOne();
    setField("What needs doing", "   ");
    await user.click(dlgBtn("Add to-do"));
    expect(screen.getByLabelText("What needs doing").getAttribute("aria-invalid")).toBe("true");
    expect(slot()).toBe(failureText("invalid_title"));
    expect(focusName()).toBe("todo-title");
    expect(count(TODOS_POST)).toBe(0);
  });

  it("a cleared start date shows Enter a start date. on the field before anything is sent", async () => {
    const { user } = await addOne();
    setField("What needs doing", "Tickets");
    setField("Start", "");
    await user.click(dlgBtn("Add to-do"));
    expect(screen.getByLabelText("Start").getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById("todo-start-err")?.textContent).toBe("Enter a start date.");
    expect(focusName()).toBe("todo-start");
    expect(count(TODOS_POST)).toBe(0);
  });

  it("a due date before the start marks the due field and sends nothing", async () => {
    const { user } = await addOne();
    setField("What needs doing", "Tickets");
    setField("Due (optional)", "2026-12-20");
    await user.click(dlgBtn("Add to-do"));
    expect(screen.getByLabelText("Due (optional)").getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById("todo-due-err")?.textContent).toBe(failureText("due_before_start"));
    expect(count(TODOS_POST)).toBe(0);
  });

  it("focus goes to the new row's Edit button from the keyboard alone, and Escape with no changes closes at once", async () => {
    const { user } = await addOne();
    await user.keyboard("{Escape}");
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("+ Add to-do");
    btn("+ Add to-do").focus();
    await user.keyboard("{Enter}");
    expect(focusName()).toBe("todo-title");
    await user.keyboard("Tickets");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(count(TODOS_POST)).toBe(1));
    await waitFor(() => expect(focusName()).toBe("Edit to-do Tickets"));
  });
});

describe("edit", () => {
  async function editTickets(routes: Routes = {}, todos: Todo[] = [TICKETS]) {
    const { s, view } = server(todos);
    const m = await mountDlg({ [VIEW]: view, ...routes });
    await m.user.click(btn("Edit to-do Tickets"));
    return { ...m, s };
  }

  it("opens with the saved values and saves with the opened version, then says Saved and focuses that row's Edit button", async () => {
    const { s, view } = server([{ ...TICKETS, item_id: 1, due_date: "2027-01-02" }]);
    const { user } = await mountDlg({
      [VIEW]: view,
      [TODO_PUT(7)]: () => {
        const t = { ...TICKETS, title: "Train tickets", version: 4 };
        s.todos = [t];
        return todoBody(t);
      },
    });
    await user.click(btn("Edit to-do Tickets"));
    expect(val("What needs doing")).toBe("Tickets");
    expect(val("Start")).toBe("2026-12-20");
    expect(val("Due (optional)")).toBe("2027-01-02");
    expect(val("For which plan (optional)")).toBe("1");
    expect(who("Ana").checked).toBe(true);
    expect(who("You").checked).toBe(false);
    setField("What needs doing", "Train tickets");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toContain("Saved Train tickets."));
    const body = bodyOf(TODO_PUT(7));
    expect(body.version).toBe(3);
    expect(body.assignees).toEqual(["ana@example.com"]);
    expect(Object.keys(body).includes("cadence")).toBe(false);
    await waitFor(() => expect(focusName()).toBe("Edit to-do Train tickets"));
  });

  it("opens, saves and closes from the keyboard alone, with focus back on the Edit button each time", async () => {
    const { s, view } = server([TICKETS]);
    const { user } = await mountDlg({
      [VIEW]: view,
      [TODO_PUT(7)]: () => {
        s.todos = [{ ...TICKETS, title: "Tickets2", version: 4 }];
        return todoBody(s.todos[0] as Todo);
      },
    });
    btn("Edit to-do Tickets").focus();
    await user.keyboard("{Enter}");
    expect(focusName()).toBe("todo-title");
    await user.keyboard("2");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(notice()).toContain("Saved Tickets2."));
    await waitFor(() => expect(focusName()).toBe("Edit to-do Tickets2"));
    await user.keyboard("{Enter}");
    await user.keyboard("{Escape}");
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("Edit to-do Tickets2");
    expect(count(TODO_PUT(7))).toBe(1);
  });

  it("after saving a finished to-do whose fold is closed, focus goes to the Done (N) header", async () => {
    const done = todoFx({ id: 8, title: "Paid", done: true, done_by: ME, done_at: "2026-12-26T12:00:00Z", version: 2 });
    const { s, view } = server([done]);
    const { user } = await mountDlg({
      [VIEW]: view,
      [TODO_PUT(8)]: () => {
        s.todos = [{ ...done, title: "Paid up", version: 3 }];
        return todoBody(s.todos[0] as Todo);
      },
    });
    setFold(true);
    await user.click(btn("Edit to-do Paid"));
    setFold(false);
    setField("What needs doing", "Paid up");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toContain("Saved Paid up."));
    await waitFor(() => expect(focusName()).toBe("Done (1)"));
  });

  it("after saving a finished to-do whose fold is open, focus stays on that row's Edit button", async () => {
    const done = todoFx({ id: 8, title: "Paid", done: true, done_by: ME, done_at: "2026-12-26T12:00:00Z", version: 2 });
    const { s, view } = server([done]);
    const { user } = await mountDlg({
      [VIEW]: view,
      [TODO_PUT(8)]: () => {
        s.todos = [{ ...done, title: "Paid up", version: 3 }];
        return todoBody(s.todos[0] as Todo);
      },
    });
    setFold(true);
    await user.click(btn("Edit to-do Paid"));
    setField("What needs doing", "Paid up");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(focusName()).toBe("Edit to-do Paid up"));
  });

  it("a stale save shows the compare table with changed rows tagged, and Keep mine retries with their version", async () => {
    const theirs = { ...TICKETS, version: 4, due_date: "2026-12-28" };
    let n = 0;
    const { s, user } = await editTickets({
      [TODO_PUT(7)]: () => {
        n += 1;
        if (n === 1) {
          return conflict(theirs);
        }
        return todoBody({ ...theirs, title: "Tickets x", version: 5 });
      },
    });
    setField("What needs doing", "Tickets x");
    await user.click(dlgBtn("Save"));
    await screen.findByRole("heading", { name: "Changed by someone else" });
    const rows = Array.from(document.querySelectorAll("table.compare th[scope=row]")).map((r) => r.textContent ?? "");
    expect(rows).toEqual(["WhatChanged", "Start", "DueChanged", "Plan", "Who"]);
    const cells = Array.from(document.querySelectorAll("table.compare tbody tr")).map((r) => Array.from(r.querySelectorAll("td")).map((c) => c.textContent).join("|"));
    expect(cells).toEqual(["Tickets x|Tickets", "Dec 20|Dec 20", "none|Dec 28", "none|none", "Ana|Ana"]);
    s.todos = [theirs];
    await user.click(dlgBtn("Keep mine"));
    await waitFor(() => expect(count(TODO_PUT(7))).toBe(2));
    expect(bodyOf(TODO_PUT(7), 1).version).toBe(4);
    await waitFor(() => expect(notice()).toContain("Saved Tickets x."));
  });

  it("Use theirs on a conflict closes and says it kept the newer version", async () => {
    const { user } = await editTickets({ [TODO_PUT(7)]: () => conflict({ ...TICKETS, version: 4, title: "Tickets!" }) });
    setField("What needs doing", "Mine");
    await user.click(dlgBtn("Save"));
    await screen.findByRole("heading", { name: "Changed by someone else" });
    await user.click(dlgBtn("Use theirs"));
    await waitFor(() => expect(notice()).toContain(keptTheirsText("Tickets!")));
    expect(dialog() === null).toBe(true);
    expect(count(TODO_PUT(7))).toBe(1);
  });
});

describe("deleted record and delete", () => {
  it("Keep mine on a deleted to-do posts a new to-do and says it was added again", async () => {
    const { s, view } = server([TICKETS]);
    const { user } = await mountDlg({
      [VIEW]: view,
      [TODO_PUT(7)]: () => json({ error: "item_gone" }, 410),
      [TODOS_POST]: created(s, { title: "Tickets back" }),
    });
    await user.click(btn("Edit to-do Tickets"));
    setField("What needs doing", "Tickets back");
    await user.click(dlgBtn("Save"));
    await screen.findByRole("heading", { name: "Deleted by someone else" });
    await user.click(dlgBtn("Keep mine"));
    await waitFor(() => expect(notice()).toContain("Added Tickets back again."));
    const body = bodyOf(TODOS_POST);
    expect(body.title).toBe("Tickets back");
    expect(body.start_date).toBe("2026-12-20");
    expect(body.assignees).toEqual(["ana@example.com"]);
  });

  it("Use theirs on a deleted to-do closes and says it was already deleted", async () => {
    const { view } = server([TICKETS]);
    const { user } = await mountDlg({ [VIEW]: view, [TODO_PUT(7)]: () => json({ error: "item_gone" }, 410) });
    await user.click(btn("Edit to-do Tickets"));
    setField("What needs doing", "Other");
    await user.click(dlgBtn("Save"));
    await screen.findByRole("heading", { name: "Deleted by someone else" });
    await user.click(dlgBtn("Use theirs"));
    await waitFor(() => expect(notice()).toContain(alreadyDeletedText("Tickets")));
    expect(dialog() === null).toBe(true);
    expect(count(TODOS_POST)).toBe(0);
  });

  it("Delete to-do asks first, declining sends nothing, confirming sends the held version, removes the row and focuses the To-dos heading", async () => {
    const { s, view } = server([TICKETS]);
    const { user } = await mountDlg({
      [VIEW]: view,
      [TODO_DELETE(7)]: () => {
        s.todos = [];
        return noContent();
      },
    });
    await user.click(btn("Edit to-do Tickets"));
    await user.click(dlgBtn("Delete to-do…"));
    expect(screen.getByRole("heading", { name: "Delete Tickets?" }) !== null).toBe(true);
    expect(focusName()).toBe("Cancel");
    await user.click(dlgBtn("Cancel"));
    expect(count(TODO_DELETE(7))).toBe(0);
    expect(focusName()).toBe("Delete to-do…");
    await user.click(dlgBtn("Delete to-do…"));
    await user.click(dlgBtn("Delete to-do"));
    await waitFor(() => expect(notice()).toContain(deletedText("Tickets")));
    expect(bodyOf(TODO_DELETE(7))).toEqual({ version: 3 });
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "Done: Tickets" }) === null).toBe(true));
    await waitFor(() => expect(focusName()).toBe("To-dos"));
  });

  it("a stale delete shows Delete anyway and Keep it, and Delete anyway deletes the newer version", async () => {
    let n = 0;
    const { s, view } = server([TICKETS]);
    const { user } = await mountDlg({
      [VIEW]: view,
      [TODO_DELETE(7)]: () => {
        n += 1;
        if (n === 1) {
          return conflict({ ...TICKETS, version: 6, title: "Tickets!" });
        }
        s.todos = [];
        return noContent();
      },
    });
    await user.click(btn("Edit to-do Tickets"));
    await user.click(dlgBtn("Delete to-do…"));
    await user.click(dlgBtn("Delete to-do"));
    await screen.findByRole("button", { name: "Delete anyway" });
    expect(screen.getByText('The newer version is "Tickets!".') !== null).toBe(true);
    expect(screen.getByRole("button", { name: "Keep it" }) !== null).toBe(true);
    await user.click(dlgBtn("Delete anyway"));
    await waitFor(() => expect(count(TODO_DELETE(7))).toBe(2));
    expect(bodyOf(TODO_DELETE(7), 1)).toEqual({ version: 6 });
    await waitFor(() => expect(notice()).toContain(deletedText("Tickets!")));
  });

  it("Keep it on a stale delete deletes nothing and says it kept the to-do", async () => {
    const { view } = server([TICKETS]);
    const { user } = await mountDlg({ [VIEW]: view, [TODO_DELETE(7)]: () => conflict({ ...TICKETS, version: 6, title: "Tickets!" }) });
    await user.click(btn("Edit to-do Tickets"));
    await user.click(dlgBtn("Delete to-do…"));
    await user.click(dlgBtn("Delete to-do"));
    await user.click(await screen.findByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(notice()).toContain(keptText("Tickets!")));
    expect(count(TODO_DELETE(7))).toBe(1);
  });

  it("confirming Delete on an already-deleted to-do closes, says This was already deleted., refetches and focuses the To-dos heading", async () => {
    const { s, view } = server([TICKETS]);
    const { user } = await mountDlg({
      [VIEW]: view,
      [TODO_DELETE(7)]: () => {
        s.todos = [];
        return json({ error: "item_gone" }, 410);
      },
    });
    await user.click(btn("Edit to-do Tickets"));
    await user.click(dlgBtn("Delete to-do…"));
    const before = count(VIEW);
    await user.click(dlgBtn("Delete to-do"));
    await waitFor(() => expect(notice()).toContain("This was already deleted."));
    expect(dialog() === null).toBe(true);
    await waitFor(() => expect(count(VIEW) > before).toBe(true));
    await waitFor(() => expect(focusName()).toBe("To-dos"));
  });
});

describe("refusals", () => {
  async function addWith(routes: Routes, srv = server([])) {
    const m = await mountDlg({ [VIEW]: srv.view, ...routes });
    await m.user.click(btn("+ Add to-do"));
    setField("What needs doing", "Keep me");
    return { ...m, ...srv };
  }

  it("too_many_todos keeps the dialog and the typed input and says why", async () => {
    const { user } = await addWith({ [TODOS_POST]: () => json({ error: "too_many_todos" }, 409) });
    await user.click(dlgBtn("Add to-do"));
    await waitFor(() => expect(slot()).toBe(failureText("too_many_todos")));
    expect(val("What needs doing")).toBe("Keep me");
    expect(dialog() !== null).toBe(true);
  });

  it("a server title refusal marks the title field, keeps the dialog and the typed input", async () => {
    const { user } = await addWith({ [TODOS_POST]: () => json({ error: "invalid_title" }, 400) });
    await user.click(dlgBtn("Add to-do"));
    await waitFor(() => expect(screen.getByLabelText("What needs doing").getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById("todo-title-err")?.textContent).toBe(failureText("invalid_title"));
    expect(val("What needs doing")).toBe("Keep me");
  });

  it("an expired session keeps the dialog and input, and a retry sends a second request", async () => {
    const { user } = await addWith({ [TODOS_POST]: () => html(401) });
    await user.click(dlgBtn("Add to-do"));
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    expect(val("What needs doing")).toBe("Keep me");
    await user.click(dlgBtn("Add to-do"));
    await waitFor(() => expect(count(TODOS_POST)).toBe(2));
  });

  it("not_member unticks the named people, names them, refetches and keeps the typed input", async () => {
    const srv = server([]);
    const { user } = await addWith(
      {
        [TODOS_POST]: () => {
          srv.s.members = MEMBERS.filter((m) => m.email !== "ana@example.com");
          return json({ error: "not_member", emails: ["ana@example.com"] }, 409);
        },
      },
      srv,
    );
    await user.click(who("Ana"));
    expect(who("Ana").checked).toBe(true);
    const before = count(VIEW);
    await user.click(dlgBtn("Add to-do"));
    await waitFor(() => expect(slot()).toBe(noLongerMemberText(["Ana"])));
    expect(slot()).toBe("Ana is no longer on this trip.");
    expect(val("What needs doing")).toBe("Keep me");
    await waitFor(() => expect(count(VIEW) > before).toBe(true));
    await flushAll();
    expect(within(screen.getByRole("dialog")).queryByRole("checkbox", { name: "Ana" }) === null).toBe(true);
    await user.click(dlgBtn("Add to-do"));
    await waitFor(() => expect(count(TODOS_POST)).toBe(2));
    expect(bodyOf(TODOS_POST, 1).assignees).toEqual(["alex@example.com"]);
  });

  it("not_member also clears the dropped person from the dirty baseline, so Cancel after undoing the edit closes without asking", async () => {
    const srv = server([TICKETS]);
    const { user } = await mountDlg({
      [VIEW]: srv.view,
      [TODO_PUT(7)]: () => {
        srv.s.members = MEMBERS.filter((m) => m.email !== "ana@example.com");
        return json({ error: "not_member", emails: ["ana@example.com"] }, 409);
      },
    });
    await user.click(btn("Edit to-do Tickets"));
    setField("What needs doing", "Tickets 2");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe("Ana is no longer on this trip."));
    setField("What needs doing", "Tickets");
    await user.click(dlgBtn("Cancel"));
    expect(maybeBtn("Discard") === null).toBe(true);
    expect(dialog() === null).toBe(true);
  });

  it("anchor_gone says the plan was removed, resets the plan to No plan, refetches and keeps the typed input", async () => {
    const srv = server([]);
    const { user } = await addWith(
      {
        [TODOS_POST]: () => {
          srv.s.items = [CASTLE];
          return json({ error: "anchor_gone" }, 409);
        },
      },
      srv,
    );
    setField("For which plan (optional)", "1");
    const before = count(VIEW);
    await user.click(dlgBtn("Add to-do"));
    await waitFor(() => expect(slot()).toBe(MSG_TODO_ANCHOR_GONE));
    expect(val("For which plan (optional)")).toBe("");
    expect(val("What needs doing")).toBe("Keep me");
    await waitFor(() => expect(count(VIEW) > before).toBe(true));
    await waitFor(() => expect(within(screen.getByRole("dialog")).queryByRole("option", { name: /^Beach/ }) === null).toBe(true));
    await user.click(dlgBtn("Add to-do"));
    await waitFor(() => expect(count(TODOS_POST)).toBe(2));
    expect(bodyOf(TODOS_POST, 1).item_id).toBe(null);
  });

  it("a plan deleted while the dialog is open leaves the select and the saved value, and keeps the typed input", async () => {
    const srv = server([{ ...TICKETS, item_id: 1 }]);
    let n = 0;
    const { user } = await mountDlg({
      [VIEW]: srv.view,
      [TODO_PUT(7)]: () => {
        n += 1;
        if (n === 1) {
          // The refusal asks the page for a fresh view; by then the plan is gone from it.
          srv.s.items = [CASTLE];
          return json({ error: "not_member", emails: ["zed@example.com"] }, 409);
        }
        return todoBody({ ...TICKETS, item_id: null, version: 4, title: "Typed" });
      },
    });
    await user.click(btn("Edit to-do Tickets"));
    expect(val("For which plan (optional)")).toBe("1");
    setField("What needs doing", "Typed");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe("zed is no longer on this trip."));
    await waitFor(() => expect(within(screen.getByRole("dialog")).queryByRole("option", { name: /^Beach/ }) === null).toBe(true));
    expect(val("For which plan (optional)")).toBe("");
    expect(val("What needs doing")).toBe("Typed");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(TODO_PUT(7))).toBe(2));
    expect(bodyOf(TODO_PUT(7), 1).item_id).toBe(null);
    expect(bodyOf(TODO_PUT(7), 1).title).toBe("Typed");
  });
});

describe("close, access and downgrade", () => {
  it("Escape with unsaved changes shows the discard prompt focused on Keep editing; without changes it closes and focus returns to the opener", async () => {
    const { view } = server([TICKETS]);
    const { user } = await mountDlg({ [VIEW]: view });
    await user.click(btn("Edit to-do Tickets"));
    await user.keyboard("{Escape}");
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("Edit to-do Tickets");
    await user.click(btn("Edit to-do Tickets"));
    setField("What needs doing", "Changed");
    await user.keyboard("{Escape}");
    expect(focusName()).toBe("Keep editing");
    await user.click(btn("Keep editing"));
    expect(val("What needs doing")).toBe("Changed");
    await user.keyboard("{Escape}");
    await user.click(btn("Discard"));
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("Edit to-do Tickets");
  });

  it("unticking and re-ticking a person leaves the same set in another order, which is not a change, so Cancel closes without asking", async () => {
    const { view } = server([{ ...TICKETS, assignees: [ANA, ME] }]);
    const { user } = await mountDlg({ [VIEW]: view });
    await user.click(btn("Edit to-do Tickets"));
    await user.click(who("Ana"));
    await user.click(who("Ana"));
    await user.click(dlgBtn("Cancel"));
    expect(dialog() === null).toBe(true);
  });

  it("lost access keeps the dialog with the lost reason, Save aria-disabled, Cancel reading Close, and closing goes to the trips list", async () => {
    const { view } = server([TICKETS]);
    const { user } = await mountDlg({
      [VIEW]: view,
      [TODO_PUT(7)]: () => json({ error: "trip_not_found" }, 404),
      "GET /api/trips": () => json({ trips: [] }),
    });
    await user.click(btn("Edit to-do Tickets"));
    setField("What needs doing", "Own");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(dlgBtn("Save").getAttribute("aria-disabled")).toBe("true");
    await user.click(dlgBtn("Save"));
    expect(count(TODO_PUT(7))).toBe(1);
    expect(val("What needs doing")).toBe("Own");
    await user.click(dlgBtn("Close"));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
  });

  it("an editor downgraded to viewer with the dialog open: Save and Delete are aria-disabled with the view-only reason, the input stays, and closing leaves no Edit or Add control", async () => {
    const srv = server([TICKETS], { role: "editor" });
    const { user } = await mountDlg({
      [VIEW]: srv.view,
      [TODO_PUT(7)]: () => {
        srv.s.role = "viewer";
        return json({ error: "role_denied" }, 403);
      },
    });
    await user.click(btn("Edit to-do Tickets"));
    setField("What needs doing", "Own");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(VIEW) >= 2).toBe(true));
    await waitFor(() => expect(dlgBtn("Save").getAttribute("aria-disabled")).toBe("true"));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect(dlgBtn("Delete to-do…").getAttribute("aria-disabled")).toBe("true");
    await user.click(dlgBtn("Save"));
    expect(count(TODO_PUT(7))).toBe(1);
    expect(val("What needs doing")).toBe("Own");
    expect(window.location.hash).toBe("#/trips/1");
    await user.click(dlgBtn("Cancel"));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    expect(dialog() === null).toBe(true);
    expect(maybeBtn("+ Add to-do") === null).toBe(true);
    expect(editButtons()).toEqual([]);
    expect(screen.queryByRole("checkbox", { name: "Done: Tickets" })?.hasAttribute("disabled")).toBe(false);
  });
});
