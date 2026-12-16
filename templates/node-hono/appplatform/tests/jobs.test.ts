/** Tests for appplatform/jobs (port of test_jobs.py and jobs_test.go, conformance items 01-06). */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { clip, JobRequest, JobsHandler, MAX_JOB_BODY, NoJobsSecretError } from "../jobs.js";
import type { JobFunc, Reply } from "../jobs.js";

const TEST_SECRET = "s3cret-token";
const BEARER = "Bearer " + TEST_SECRET;
const GOOD_BODY =
  '{"v":1,"run_id":"RUN1","job":"add-note","trigger":"queue","attempt":1,"scheduled_for":null,' +
  '"queue_id":"Q1","enqueued_at":"2026-11-08T00:00:00Z","payload":{"a":1}}';

class FakeJobs {
  effects = new Map<string, number>();
  constructor(private readonly failWith?: unknown) {}

  do: JobFunc = (req) => {
    if (this.failWith !== undefined) throw this.failWith;
    // Dedupes on idempotencyKey, as CONTRACT rule 5 asks of an app.
    if (!this.effects.has(req.idempotencyKey)) this.effects.set(req.idempotencyKey, 1);
  };
}

const noop: JobFunc = () => undefined;

function newHandler(funcs: Record<string, JobFunc | null>, log: (line: string) => void = () => undefined): JobsHandler {
  return new JobsHandler(new TextEncoder().encode(TEST_SECRET), new Map(Object.entries(funcs)), { log });
}

function call(
  h: JobsHandler,
  method: string,
  path: string,
  auth: string | undefined,
  body: string | Uint8Array = "",
): Promise<Reply> {
  const data = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return h.handle(method, path, auth, async (n) => data.subarray(0, n));
}

const text = (r: Reply): string => new TextDecoder().decode(r.body);

describe("jobs handler", () => {
  it("conformance 01 wrong or missing secret gives 401", async () => {
    const f = new FakeJobs();
    const h = newHandler({ "add-note": f.do });
    const cases: Record<string, string | undefined> = {
      "wrong secret": "Bearer nope",
      "missing header": undefined,
      "empty header": "",
      "no scheme": TEST_SECRET,
      "prefix of the secret": "Bearer s3cret",
    };
    for (const [name, auth] of Object.entries(cases)) {
      expect((await call(h, "POST", "/_jobs/add-note", auth, GOOD_BODY)).status, name).toBe(401);
    }
    expect(f.effects.size).toBe(0);
  });

  it("bearer is checked before the body is read", async () => {
    const h = newHandler({ "add-note": new FakeJobs().do });
    const reads: number[] = [];
    const r = await h.handle("POST", "/_jobs/add-note", undefined, async (n) => {
      reads.push(n);
      return new Uint8Array(0);
    });
    expect(r.status).toBe(401);
    expect(reads).toEqual([]);
  });

  it("body is read at most once with the cap plus one", async () => {
    const h = newHandler({ "add-note": noop });
    const reads: number[] = [];
    const r = await h.handle("POST", "/_jobs/add-note", BEARER, async (n) => {
      reads.push(n);
      return new TextEncoder().encode(GOOD_BODY);
    });
    expect(r.status).toBe(200);
    expect(reads).toEqual([MAX_JOB_BODY + 1]);
  });

  it("conformance 02 unknown job gives 404", async () => {
    const h = newHandler({ "add-note": new FakeJobs().do });
    for (const path of ["/_jobs/other", "/_jobs/", "/_jobs/add-note/x", "/other", "/_jobs", "/_jobs//add-note"]) {
      expect((await call(h, "POST", path, BEARER, GOOD_BODY)).status, path).toBe(404);
    }
  });

  it("non-POST gives 405 with Allow", async () => {
    const h = newHandler({ "add-note": new FakeJobs().do });
    for (const method of ["GET", "PUT", "DELETE", "HEAD", "OPTIONS", "post"]) {
      const r = await call(h, method, "/_jobs/add-note", BEARER);
      expect(r.status, method).toBe(405);
      expect(r.headers["Allow"], method).toBe("POST");
    }
  });

  it("conformance 03 body with v other than one is rejected", async () => {
    const f = new FakeJobs();
    const h = newHandler({ "add-note": f.do });
    const bodies: Record<string, string> = {
      "v 2": GOOD_BODY.replace('"v":1', '"v":2'),
      "v missing": '{"run_id":"RUN1","job":"add-note","attempt":1}',
      "not json": "nope",
      "empty run_id": GOOD_BODY.replace('"RUN1"', '""'),
      "job path mismatch": GOOD_BODY.replace('"job":"add-note"', '"job":"x"'),
      "attempt 0": GOOD_BODY.replace('"attempt":1', '"attempt":0'),
      oversize: '{"v":1,"run_id":"R","job":"add-note","attempt":1,"payload":"' + "a".repeat(MAX_JOB_BODY) + '"}',
    };
    for (const [name, body] of Object.entries(bodies)) {
      expect((await call(h, "POST", "/_jobs/add-note", BEARER, body)).status, name).toBe(400);
    }
    expect(f.effects.size).toBe(0);
  });

  it("conformance 04 duplicate queue id has a single effect", async () => {
    const f = new FakeJobs();
    const h = newHandler({ "add-note": f.do });
    for (let i = 0; i < 2; i++) {
      expect((await call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY)).status, String(i)).toBe(200);
    }
    expect([...f.effects]).toEqual([["Q1", 1]]);
  });

  it("idempotency key falls back to run id", () => {
    const base = { v: 1, runId: "R", job: "j", trigger: "queue", attempt: 1 };
    expect(new JobRequest({ ...base, queueId: "Q9" }).idempotencyKey).toBe("Q9");
    expect(new JobRequest(base).idempotencyKey).toBe("R");
    expect(new JobRequest({ ...base, queueId: "" }).idempotencyKey).toBe("R");
  });

  it("conformance 05 handler failure never answers 2xx", async () => {
    for (const failure of [new Error("db down after partial work"), "db down as a string"]) {
      const h = newHandler({ "add-note": new FakeJobs(failure).do });
      const r = await call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY);
      expect(r.status).toBe(500);
      expect(text(r)).not.toContain("db down");
      expect(text(r)).toBe("job failed\n");
    }
  });

  it("a rejecting async job func gives 500", async () => {
    const h = newHandler({ "add-note": () => Promise.reject(new Error("late failure")) });
    const r = await call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY);
    expect(r.status).toBe(500);
    expect(text(r)).toBe("job failed\n");
  });

  it("null job func answers 200", async () => {
    const h = newHandler({ "add-note": null });
    expect((await call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY)).status).toBe(200);
  });

  it("conformance 06 secret comparison is constant time digest", async () => {
    const h = newHandler({ "add-note": null });
    for (const auth of [BEARER + "x", BEARER.slice(0, -1), "bearer " + TEST_SECRET, "Bearer  " + TEST_SECRET, "Bearer \ud800"]) {
      expect((await call(h, "POST", "/_jobs/add-note", auth, GOOD_BODY)).status, auth).toBe(401);
    }
    expect((await call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY)).status).toBe(200);
  });

  it("conformance 06 source uses constant time compare", () => {
    const src = readFileSync(fileURLToPath(new URL("../jobs.ts", import.meta.url)), "utf8");
    const code = src
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\/?\*)/.test(line))
      .join("\n");
    expect(code).toContain("timingSafeEqual(");
    expect(code).toContain('createHash("sha256")');
    expect(/\b(authorization|secret\w*|got)\s*[!=]==?/i.test(code)).toBe(false);
    expect(/[!=]==?\s*(authorization|this\.#secret\w*|got)\b/i.test(code)).toBe(false);
  });

  it("check order is 404 then 405 then 401 then 404", async () => {
    const h = newHandler({ "add-note": noop });
    expect((await call(h, "POST", "/_jobs/other", undefined, GOOD_BODY)).status, "job names must not leak").toBe(401);
    const r = await call(h, "GET", "/_jobs/add-note", undefined);
    expect([r.status, r.headers["Allow"]]).toEqual([405, "POST"]);
    expect((await call(h, "POST", "/_jobs/a/b", undefined, GOOD_BODY)).status).toBe(404);
    expect((await call(h, "POST", "/_jobs/other", BEARER, GOOD_BODY)).status).toBe(404);
  });

  it("scheduled run dedupes on run id", async () => {
    const f = new FakeJobs();
    const h = newHandler({ "add-note": f.do });
    const body = GOOD_BODY.replace('"queue_id":"Q1"', '"queue_id":null');
    for (let i = 0; i < 2; i++) expect((await call(h, "POST", "/_jobs/add-note", BEARER, body)).status).toBe(200);
    expect([...f.effects]).toEqual([["RUN1", 1]]);
  });

  it("body boundary and odd bodies", async () => {
    const pad = (n: number): string => {
      const base = '{"v":1,"run_id":"R","job":"add-note","attempt":1,"payload":""}';
      return base.replace('""', '"' + "a".repeat(n - base.length) + '"');
    };
    const h = newHandler({ "add-note": noop });
    expect((await call(h, "POST", "/_jobs/add-note", BEARER, pad(MAX_JOB_BODY))).status).toBe(200);
    expect((await call(h, "POST", "/_jobs/add-note", BEARER, pad(MAX_JOB_BODY + 1))).status).toBe(400);
    const odd: Record<string, string | Uint8Array> = {
      "trailing garbage": GOOD_BODY + " x",
      "v as string": GOOD_BODY.replace('"v":1', '"v":"1"'),
      "v too big": GOOD_BODY.replace('"v":1', '"v":9223372036854775808'),
      "attempt too big": GOOD_BODY.replace('"attempt":1', '"attempt":9223372036854775808'),
      "v as bool": GOOD_BODY.replace('"v":1', '"v":true'),
      "v as float": GOOD_BODY.replace('"v":1', '"v":1.0'),
      "utf-8 BOM": new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(GOOD_BODY)]),
      "duplicate v, last is a float": GOOD_BODY.replace('"v":1', '"v":1,"v":1.0'),
      "v as exponent":GOOD_BODY.replace('"v":1', '"v":1e0'),
      "missing job": '{"v":1,"run_id":"R","attempt":1}',
      "attempt string": GOOD_BODY.replace('"attempt":1', '"attempt":"1"'),
      "attempt fraction": GOOD_BODY.replace('"attempt":1', '"attempt":1.5'),
      "queue id number": GOOD_BODY.replace('"Q1"', "5"),
      "not an object": "[1]",
      null: "null",
      empty: "",
      NaN: GOOD_BODY.replace('{"a":1}', "NaN"),
      "invalid utf-8": new Uint8Array([...new TextEncoder().encode('{"v":1,"run_id":"'), 0xff, 0x22, 0x7d]),
      "deep nesting":
        '{"v":1,"run_id":"R","job":"add-note","attempt":1,"payload":' + "[".repeat(100000) + "]".repeat(100000) + "}",
    };
    for (const [name, body] of Object.entries(odd)) {
      expect((await call(h, "POST", "/_jobs/add-note", BEARER, body)).status, name).toBe(400);
    }
  });

  it("int64 boundary and duplicate keys", async () => {
    const h = newHandler({ "add-note": noop });
    const run = async (body: string): Promise<number> => (await call(h, "POST", "/_jobs/add-note", BEARER, body)).status;
    expect(await run(GOOD_BODY.replace('"attempt":1', '"attempt":9223372036854775807'))).toBe(200);
    expect(await run(GOOD_BODY.replace('"attempt":1', '"attempt":9223372036854775808'))).toBe(400);
    expect(await run(GOOD_BODY.replace('"v":1', '"v":1.0,"v":1'))).toBe(200);
  });

  it("a nested v or attempt key does not stand in for the top-level one", async () => {
    const h = newHandler({ "add-note": noop });
    const body = '{"v":1,"run_id":"R","job":"add-note","attempt":1,"payload":{"v":1.0,"attempt":1e0}}';
    expect((await call(h, "POST", "/_jobs/add-note", BEARER, body)).status).toBe(200);
  });

  it("a failing body read is 400", async () => {
    const h = newHandler({ "add-note": noop });
    const r = await h.handle("POST", "/_jobs/add-note", BEARER, async () => {
      throw new Error("client went away");
    });
    expect(r.status).toBe(400);
  });

  it("every reply is fixed plain text and never echoes input", async () => {
    const h = newHandler({ "add-note": noop, fails: new FakeJobs(new Error("secret-detail")).do });
    const failBody = GOOD_BODY.replace('"job":"add-note"', '"job":"fails"');
    const replies: Record<string, Reply> = {
      "401": await call(h, "POST", "/_jobs/add-note", undefined, GOOD_BODY),
      "405": await call(h, "GET", "/_jobs/add-note", BEARER),
      "400": await call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY.replace('"RUN1"', '"RUN1-echo"') + "x"),
      "500": await call(h, "POST", "/_jobs/fails", BEARER, failBody),
      "200": await call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY),
      "404": await call(h, "POST", "/_jobs/<script>", BEARER, GOOD_BODY),
    };
    for (const [name, r] of Object.entries(replies)) {
      expect(r.headers["X-Content-Type-Options"], name).toBe("nosniff");
      expect(r.headers["Content-Type"]?.startsWith("text/plain"), name).toBe(true);
      const t = text(r);
      expect(t.includes("echo") || t.includes("secret-detail") || t.includes("script"), name).toBe(false);
    }
  });

  it("declared and undeclared jobs are indistinguishable without the secret", async () => {
    const h = newHandler({ "add-note": noop });
    const declared = await call(h, "POST", "/_jobs/add-note", undefined, GOOD_BODY);
    const undeclared = await call(h, "POST", "/_jobs/other", undefined, GOOD_BODY);
    expect(declared.status).toBe(401);
    expect(undeclared.status).toBe(401);
    expect(declared.headers).toEqual(undeclared.headers);
    expect(text(declared)).toBe(text(undeclared));
  });

  it("no reply status is a redirect or a gateway or 422", async () => {
    const h = newHandler({ "add-note": noop, fails: new FakeJobs(new Error("x")).do });
    const failing = GOOD_BODY.replace('"job":"add-note"', '"job":"fails"');
    expect((await call(h, "POST", "/_jobs/fails", BEARER, failing)).status).toBe(500);
    for (const method of ["POST", "GET", "PUT"]) {
      for (const path of ["/_jobs/add-note", "/_jobs/", "/_jobs", "/x", "/_jobs/a/b"]) {
        for (const auth of [undefined, BEARER]) {
          for (const body of [GOOD_BODY, "", "{"]) {
            const s = (await call(h, method, path, auth, body)).status;
            const label = `${method} ${path} ${auth ?? "none"} ${body}`;
            expect(s >= 300 && s < 400, label).toBe(false);
            expect([422, 502, 503, 504].includes(s), label).toBe(false);
          }
        }
      }
    }
  });

  it("empty secret is a startup error", () => {
    expect(() => new JobsHandler(new Uint8Array(0), new Map())).toThrow(NoJobsSecretError);
    expect(new JobsHandler(new Uint8Array([120]), new Map())).toBeInstanceOf(JobsHandler);
  });

  it("declared funcs are copied at construction", async () => {
    const funcs = new Map<string, JobFunc | null>([["add-note", noop]]);
    const h = new JobsHandler(new TextEncoder().encode(TEST_SECRET), funcs, { log: () => undefined });
    funcs.set("other", noop);
    expect((await call(h, "POST", "/_jobs/other", BEARER, GOOD_BODY)).status).toBe(404);
  });

  it("logged values are clipped and quoted", async () => {
    const lines: string[] = [];
    const h = newHandler({}, (line) => lines.push(line));
    await call(h, "POST", "/_jobs/" + "a".repeat(500) + "\nforged", BEARER, GOOD_BODY);
    expect(lines.length).toBeGreaterThan(0);
    const line = lines[0] ?? "";
    expect(clip("a".repeat(500)).length).toBe(80);
    expect(line.includes("\n")).toBe(false);
    expect(line.includes("a".repeat(80))).toBe(true);
    expect(line.includes("a".repeat(81))).toBe(false);
  });

  it("a newline inside the clipped window is escaped in the log", async () => {
    const lines: string[] = [];
    const h = newHandler({}, (line) => lines.push(line));
    await call(h, "POST", "/_jobs/a\nforged", BEARER, GOOD_BODY);
    const line = lines[0] ?? "";
    expect(line.includes("\n")).toBe(false);
    expect(line.includes("a\\nforged")).toBe(true);
  });

  it("a throwing log sink does not break the reply", async () => {
    const h = newHandler({ "add-note": noop }, () => {
      throw new Error("sink closed");
    });
    expect((await call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY)).status).toBe(200);
  });

  it("log lines never carry the secret or the bearer", async () => {
    const lines: string[] = [];
    const h = newHandler({ "add-note": noop }, (line) => lines.push(line));
    await call(h, "POST", "/_jobs/add-note", "Bearer wrong", GOOD_BODY);
    await call(h, "POST", "/_jobs/add-note", BEARER, GOOD_BODY);
    expect(lines.some((l) => l.includes(TEST_SECRET) || l.includes("wrong"))).toBe(false);
  });
});
