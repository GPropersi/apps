import { afterEach, describe, expect, it, vi } from "vitest";

import { asTodo, createTodo, deleteTodo, getTrip, setTodoDone, updateTodo } from "./api";
import type { TodoInput } from "./api";

const JSON_CT = { "Content-Type": "application/json" };
const VIEW_CT = { "Content-Type": "application/json; trips=trip-view" };

function respond(body: string | null, status: number, headers: Record<string, string>) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(body, { status, headers }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const TRIP = {
  id: 3,
  name: "Lisbon",
  start_date: "2027-03-01",
  end_date: "2027-03-08",
  time_zone: "Europe/Lisbon",
  status: "active",
  version: 1,
  role: "owner",
  updated_at: "2026-12-27T10:00:00Z",
};
const TODO = {
  id: 7,
  version: 2,
  title: "Buy train tickets",
  start_date: "2027-02-01",
  due_date: "2027-02-20",
  cadence: "daily",
  item_id: null,
  end_date: "2027-02-20",
  assignees: [{ email: "ana@example.com", name: "Ana", mine: false }],
  done: true,
  done_by: { name: "former member", mine: false },
  done_at: "2027-02-02T10:00:00Z",
};
const VIEW = { trip: TRIP, items: [], types: [] };
const viewWith = (todos: unknown) => JSON.stringify({ ...VIEW, todos });

const INPUT: TodoInput = { title: "Buy", start_date: "2027-02-01", due_date: null, item_id: null, assignees: ["ana@example.com"] };

describe("getTrip todos", () => {
  it("treats an absent list as empty and reads a valid one", async () => {
    respond(JSON.stringify(VIEW), 200, VIEW_CT);
    expect(await getTrip(3)).toMatchObject({ kind: "ok", data: { todos: [] } });
    respond(viewWith([TODO]), 200, VIEW_CT);
    const res = await getTrip(3);
    expect(res.kind).toBe("ok");
    if (res.kind === "ok") {
      expect(res.data.todos.length).toBe(1);
      expect(res.data.todos[0].done_by?.name).toBe("former member");
    }
  });

  it("fails when a present list is malformed", async () => {
    const bad: unknown[] = [
      "no",
      [{ ...TODO, id: "7" }],
      [{ ...TODO, cadence: "hourly" }],
      [{ ...TODO, start_date: "nope" }],
      [{ ...TODO, due_date: 5 }],
      [{ ...TODO, end_date: null }],
      [{ ...TODO, item_id: "x" }],
      [{ ...TODO, done: "yes" }],
      [{ ...TODO, done_at: 5 }],
      [{ ...TODO, done_by: "Ana" }],
      [{ ...TODO, done_by: { name: "Ana" } }],
      [{ ...TODO, assignees: null }],
      [{ ...TODO, assignees: [{ email: "", name: "Ana", mine: false }] }],
      [{ ...TODO, assignees: [{ email: "a@b.c", name: "Ana" }] }],
      [TODO, null],
    ];
    for (const todos of bad) {
      respond(viewWith(todos), 200, VIEW_CT);
      expect(await getTrip(3)).toEqual({ kind: "generic" });
    }
  });
});

describe("todo writes", () => {
  it("createTodo posts the input and reads the wrapped to-do", async () => {
    const f = respond(JSON.stringify({ todo: TODO }), 201, JSON_CT);
    const res = await createTodo(3, INPUT);
    expect(res.kind).toBe("ok");
    expect([f.mock.calls[0][0], f.mock.calls[0][1].method, f.mock.calls[0][1].body]).toEqual([
      "/api/trips/3/todos",
      "POST",
      JSON.stringify(INPUT),
    ]);
  });

  it("updateTodo sends the version and a conflict carries the current to-do", async () => {
    const f = respond(JSON.stringify({ todo: TODO }), 200, JSON_CT);
    expect((await updateTodo(3, 7, INPUT, 2)).kind).toBe("ok");
    expect([f.mock.calls[0][0], f.mock.calls[0][1].method, JSON.parse(f.mock.calls[0][1].body).version]).toEqual(["/api/trips/3/todos/7", "PUT", 2]);
    respond(JSON.stringify({ error: "version_conflict", current: TODO }), 409, JSON_CT);
    const res = await updateTodo(3, 7, INPUT, 1);
    expect(res.kind).toBe("version_conflict");
    if (res.kind === "version_conflict") {
      expect(asTodo(res.current)?.id).toBe(7);
    }
  });

  it("deleteTodo sends the version and reads 204", async () => {
    const f = respond(null, 204, {});
    expect(await deleteTodo(3, 7, 2)).toEqual({ kind: "ok", data: true });
    expect([f.mock.calls[0][0], f.mock.calls[0][1].method, f.mock.calls[0][1].body]).toEqual(["/api/trips/3/todos/7", "DELETE", '{"version":2}']);
  });

  it("setTodoDone sends the wanted state with the operation id and reads the bare answer", async () => {
    const answer = {
      todo_id: 7,
      done: true,
      done_by: { name: "Ana", mine: true },
      done_at: "2027-02-02T10:00:00Z",
      previous: { done: false, done_by: null, done_at: null },
      applied: true,
    };
    const f = respond(JSON.stringify(answer), 200, JSON_CT);
    expect(await setTodoDone(3, 7, true, "op-1")).toEqual({ kind: "ok", data: answer });
    expect([f.mock.calls[0][0], f.mock.calls[0][1].method, f.mock.calls[0][1].body]).toEqual([
      "/api/trips/3/todos/7/done",
      "PUT",
      '{"done":true,"op_id":"op-1"}',
    ]);
  });

  it("setTodoDone fails on a malformed answer", async () => {
    respond(JSON.stringify({ todo_id: 7, done: true, done_by: null, done_at: null, applied: true }), 200, JSON_CT);
    expect(await setTodoDone(3, 7, true, "op-1")).toEqual({ kind: "generic" });
    respond(JSON.stringify({ todo_id: 7, done: true, done_by: null, done_at: null, applied: true, previous: { done: "no" } }), 200, JSON_CT);
    expect(await setTodoDone(3, 7, true, "op-1")).toEqual({ kind: "generic" });
  });
});

describe("todo error codes", () => {
  it.each([
    ["too_many_todos", 409],
    ["due_before_start", 400],
    ["invalid_assignees", 400],
    ["invalid_cadence", 400],
    ["invalid_done", 400],
    ["invalid_op_id", 400],
    ["invalid_version", 400],
    ["invalid_title", 400],
    ["invalid_date", 400],
    ["anchor_gone", 409],
  ])("%s maps to its own kind", async (code, status) => {
    respond(JSON.stringify({ error: code }), status, JSON_CT);
    expect(await createTodo(3, INPUT)).toEqual({ kind: code });
  });

  it("not_member names the emails, and a malformed list is empty", async () => {
    respond(JSON.stringify({ error: "not_member", emails: ["leo@example.com"] }), 409, JSON_CT);
    expect(await createTodo(3, INPUT)).toEqual({ kind: "not_member", emails: ["leo@example.com"] });
    respond(JSON.stringify({ error: "not_member", emails: [5] }), 409, JSON_CT);
    expect(await createTodo(3, INPUT)).toEqual({ kind: "not_member", emails: [] });
    respond(JSON.stringify({ error: "not_member" }), 409, JSON_CT);
    expect(await createTodo(3, INPUT)).toEqual({ kind: "not_member", emails: [] });
  });
});
