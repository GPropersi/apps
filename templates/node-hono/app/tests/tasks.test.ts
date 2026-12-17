// Ports the go-react server_test.go names for POST /api/tasks (the guard cases for tasks are in items.test.ts);
// fastapi-react `test_tasks.py`.
import { describe, expect, it } from "vitest";

import { EnvelopeTooLarge, QueueFull, UndeclaredJob } from "../../appplatform/enqueue.js";
import { ApiHarness, EMAIL } from "./api_harness.js";

const BODIES: Record<string, string> = {
  empty: "",
  object: "{}",
  malformed: '{"a":',
  array: "[1,2]",
  string: '"hi"',
  "non-empty object": '{"by":"someone-else","x":1}',
  "not json at all": "<xml/>",
};

describe("tasks", () => {
  it.each(Object.keys(BODIES))("tasks ignore the body: %s", async (name) => {
    const hn = new ApiHarness();
    const res = await hn.postJson("/api/tasks", BODIES[name] ?? "");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ id: "01TESTULID0000000000000000" });
    expect(hn.enqueuer.calls).toEqual([["add-note", { by: EMAIL }]]); // only the viewer, never anything from the body
  });

  it("tasks enqueue with the verified identity", async () => {
    const hn = new ApiHarness();
    expect((await hn.postJson("/api/tasks", "{}", { as: "other@example.test" })).status).toBe(202);
    expect(hn.enqueuer.calls).toEqual([["add-note", { by: "other@example.test" }]]);
  });

  const CASES: Array<[string, Error, number, string]> = [
    ["queue full", new QueueFull("queue is full"), 429, "queue_full"],
    ["redis failure", new Error("raw-redis-error"), 500, "queue_error"],
    ["too large", new EnvelopeTooLarge("raw-redis-error too large"), 500, "queue_error"],
    ["undeclared", new UndeclaredJob("raw-redis-error undeclared"), 500, "queue_error"],
  ];

  it.each(CASES)("tasks queue errors: %s", async (_name, err, status, code) => {
    const hn = new ApiHarness();
    hn.enqueuer.error = err;
    const res = await hn.postJson("/api/tasks", "{}");
    expect(res.status).toBe(status);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.json()).toEqual({ error: code });
    expect(hn.logs.some((l) => l.includes("enqueue failed job=add-note class="))).toBe(status === 500); // a full queue is not logged
    expect(hn.logs.some((l) => l.includes("raw-redis-error"))).toBe(false);
  });

  it("a plain Error from enqueue is 500 queue_error", async () => {
    const hn = new ApiHarness();
    hn.enqueuer.error = new Error("connect ECONNREFUSED");
    const res = await hn.postJson("/api/tasks", "{}");
    expect([res.status, await res.json()]).toEqual([500, { error: "queue_error" }]);
  });

  it("tasks only accept post", async () => {
    const hn = new ApiHarness();
    for (const method of ["GET", "PATCH", "PUT", "DELETE"]) {
      const res = await hn.do(method, "/api/tasks", { body: "{}" });
      expect([res.status, await res.json()], method).toEqual([405, { error: "method_not_allowed" }]);
    }
    expect(hn.enqueuer.calls).toEqual([]);
  });
});
