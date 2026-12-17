// Ports the go-react server_test.go names for /api/me, /api/items and the state-change guard (fastapi-react
// `test_items.py`).
import { describe, expect, it } from "vitest";

import { BODY_CAP } from "../../appplatform/guard.js";
import { itemJson, parseText } from "../api.js";
import { ApiHarness, BLANK, EMAIL, errorCode, HOST, JSON_HEADERS } from "./api_harness.js";

const STATE_CHANGING = ["/api/items", "/api/tasks"];
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("items", () => {
  it("me", async () => {
    const res = await new ApiHarness().do("GET", "/api/me");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: EMAIL, notifs: false });
  });

  it("list items newest first and empty is an array", async () => {
    const hn = new ApiHarness();
    const empty = await hn.do("GET", "/api/items");
    expect([empty.status, (await empty.text()).trim()]).toEqual([200, '{"items":[]}']);
    for (const text of ["first", "second"]) {
      expect((await hn.postJson("/api/items", JSON.stringify({ text }))).status).toBe(201);
    }
    const got = ((await (await hn.do("GET", "/api/items")).json()) as { items: Array<Record<string, unknown>> }).items;
    expect(got.map((i) => i["text"])).toEqual(["second", "first"]);
    const top = got[0] ?? {};
    expect([top["created_at"], top["source"], top["created_by"]]).toEqual(["2026-01-02T03:04:05Z", "user", EMAIL]);
    expect(Object.keys(top).sort()).toEqual(["created_at", "created_by", "id", "source", "text"]);
    expect(typeof top["id"]).toBe("number");
  });

  it("list items store failure is 500", async () => {
    const hn = new ApiHarness();
    hn.db.failList = new Error("raw-list-error");
    const res = await hn.do("GET", "/api/items");
    expect([res.status, await errorCode(res)]).toEqual([500, "internal"]);
    expect(hn.logs.some((l) => l.includes("list items failed class=Error"))).toBe(true);
    expect(hn.logs.some((l) => l.includes("raw-list-error"))).toBe(false);
  });

  it("an item id above the safe integer range is a store failure and 2^53-1 is a JSON number", async () => {
    const hn = new ApiHarness();
    hn.db.idStart = 2n ** 53n;
    await hn.postJson("/api/items", '{"text":"big"}');
    const res = await hn.do("GET", "/api/items");
    expect([res.status, await errorCode(res)]).toEqual([500, "internal"]);

    const ok = new ApiHarness();
    ok.db.idStart = 2n ** 53n - 1n;
    const created = await ok.postJson("/api/items", '{"text":"edge"}');
    expect(created.status).toBe(201);
    expect(((await created.json()) as { id: number }).id).toBe(Number.MAX_SAFE_INTEGER);
    expect(itemJson(ok.db.items[0] ?? (undefined as never)).id).toBe(9007199254740991);
  });

  it("create item", async () => {
    const hn = new ApiHarness();
    const res = await hn.postJson("/api/items", '{"text":"  hello  "}');
    expect(res.status).toBe(201);
    const got = (await res.json()) as Record<string, unknown>;
    expect([got["text"], got["created_by"], got["source"]]).toEqual(["hello", EMAIL, "user"]);
    expect(got["id"]).not.toBe(0);
    expect(hn.db.items.length).toBe(1);
  });

  it.each(["a".repeat(200), "é".repeat(200), " x ", "\u{1f600}".repeat(200), "　x　"])(
    "create item text limits accepted %#",
    async (text) => {
      const res = await new ApiHarness().postJson("/api/items", JSON.stringify({ text }));
      expect(res.status).toBe(201);
      expect(((await res.json()) as { text: string }).text).toBe(text.replace(/^[　 ]+|[　 ]+$/g, ""));
    },
  );

  const BAD_BODIES: Record<string, string> = {
    "malformed JSON": '{"text":',
    "empty body": "",
    "missing text": "{}",
    "null text": '{"text":null}',
    "number text": '{"text":5}',
    "object text": '{"text":{"a":1}}',
    "array body": '["x"]',
    "empty text": '{"text":""}',
    "blank text": '{"text":"   \\n\\t "}',
    "201 characters": '{"text":"' + "a".repeat(201) + '"}',
    "201 multibyte": '{"text":"' + "é".repeat(201) + '"}',
    "201 astral": '{"text":"' + "\u{1f600}".repeat(201) + '"}',
    "NUL character": '{"text":"a\\u0000b"}',
    "deeply nested array": "[".repeat(3000),
    "deeply nested object": '{"text":'.repeat(500),
  };

  it.each(Object.keys(BAD_BODIES))("create item text limits rejected: %s", async (name) => {
    const hn = new ApiHarness();
    const res = await hn.postJson("/api/items", BAD_BODIES[name] ?? "");
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe("invalid_text");
    expect(hn.db.items.length).toBe(0);
  });

  it("an astral character counts once", () => {
    expect(parseText(enc(JSON.stringify({ text: "\u{1f600}".repeat(200) })))).not.toBeNull();
    expect(parseText(enc(JSON.stringify({ text: "\u{1f600}".repeat(201) })))).toBeNull();
  });

  it("invalid utf8 and a lone surrogate become the replacement character as in go", async () => {
    const hn = new ApiHarness();
    const bad = new Uint8Array([...enc('{"text":"'), 0xff, 0xfe, ...enc('"}')]);
    expect(((await (await hn.postJson("/api/items", bad)).json()) as { text: string }).text).toBe("��");
    expect(((await (await hn.postJson("/api/items", '{"text":"a\\ud800b"}')).json()) as { text: string }).text).toBe(
      "a�b",
    );
    expect(hn.db.items.length).toBe(2);
  });

  it("the trim set is gos not javascripts", async () => {
    // U+0085 and U+00A0 are trimmed (Go's unicode.IsSpace); U+FEFF is not (String.prototype.trim would trim it).
    const hn = new ApiHarness();
    const a = await hn.postJson("/api/items", '{"text":"\\u0085\\u00a0x\\u00a0\\u0085"}');
    expect(((await a.json()) as { text: string }).text).toBe("x");
    const b = await hn.postJson("/api/items", '{"text":"\\ufeffx\\ufeff"}');
    expect(((await b.json()) as { text: string }).text).toBe("﻿x﻿");
    expect((await hn.postJson("/api/items", '{"text":"\\ufeff"}')).status).toBe(201);
  });

  it("create item store failure is 500", async () => {
    const hn = new ApiHarness();
    hn.db.failItems = new Error("raw-insert-error");
    const res = await hn.postJson("/api/items", '{"text":"x"}');
    expect([res.status, await errorCode(res)]).toEqual([500, "internal"]);
    expect(hn.logs.some((l) => l.includes("create item failed class=Error"))).toBe(true);
    expect(hn.logs.some((l) => l.includes("raw-insert-error"))).toBe(false);
  });

  it("handlers fail closed without an identity", async () => {
    // The verifier accepts an empty token as an empty identity: every handler must still refuse it (Go `s.email`).
    const hn = new ApiHarness();
    expect((await hn.do("GET", "/api/me", { as: BLANK })).status).toBe(401);
    expect((await hn.do("GET", "/api/members?q=ab", { as: BLANK })).status).toBe(401);
    for (const path of STATE_CHANGING) {
      expect((await hn.postJson(path, "{}", { as: BLANK })).status).toBe(401);
    }
    expect(hn.noEffect()).toBe(true);
  });

  it("never answers 502 503 504 when every dependency fails", async () => {
    const hn = new ApiHarness();
    hn.db.checkoutError = new Error("database down");
    hn.enqueuer.error = new Error("redis down");
    const calls: Array<[string, string]> = [
      ["GET", "/api/items"],
      ["POST", "/api/items"],
      ["POST", "/api/tasks"],
      ["GET", "/api/members?q=ab"],
    ];
    for (const [method, path] of calls) {
      const res = await hn.do(method, path, { body: '{"text":"x"}', headers: JSON_HEADERS });
      expect(res.status, `${method} ${path}`).toBe(500);
    }
  });

  it("a pool timeout in a handler is 500 internal and record member swallows it", async () => {
    const hn = new ApiHarness();
    class PoolTimeout extends Error {}
    hn.db.checkoutError = new PoolTimeout("timeout exceeded when trying to connect");
    const listed = await hn.do("GET", "/api/items");
    const created = await hn.postJson("/api/items", '{"text":"x"}');
    const searched = await hn.do("GET", "/api/members?q=ab");
    for (const res of [listed, created, searched]) expect([res.status, await errorCode(res)]).toEqual([500, "internal"]);
    const logs = hn.logs.join("\n");
    expect(logs).toContain("record member failed class=PoolTimeout"); // swallowed, the request still reached its handler
    expect(logs).toContain("list items failed class=PoolTimeout");
    expect(logs).not.toContain(EMAIL);
  });
});

const CROSS_SITE: Record<string, Record<string, string>> = {
  "foreign origin": { Origin: "https://evil.example" },
  "null origin": { Origin: "null" },
  "origin other port": { Origin: `https://${HOST}:8443` },
  "fetch cross-site": { "Sec-Fetch-Site": "cross-site" },
  "origin and fetch": { Origin: `https://${HOST}`, "Sec-Fetch-Site": "cross-site" },
  "origin as subdomain": { Origin: `https://x.${HOST}` },
};

describe("state-change guard", () => {
  for (const path of STATE_CHANGING) {
    it.each(Object.keys(CROSS_SITE))(`cross-site state changes are refused on ${path}: %s`, async (name) => {
      const hn = new ApiHarness();
      const res = await hn.postJson(path, '{"text":"x"}', { headers: CROSS_SITE[name] ?? {} });
      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe("cross_site");
      expect(hn.noEffect()).toBe(true); // the member row may exist: record-member runs before the guard
    });
  }

  const SAME_ORIGIN: Record<string, Record<string, string>> = {
    "origin matches host": { Origin: `https://${HOST}` },
    "same-origin fetch": { Origin: `https://${HOST}`, "Sec-Fetch-Site": "same-origin" },
    "no origin": {},
  };

  it.each(Object.keys(SAME_ORIGIN))("same-origin state changes pass: %s", async (name) => {
    const res = await new ApiHarness().postJson("/api/items", '{"text":"x"}', { headers: SAME_ORIGIN[name] ?? {} });
    expect(res.status).toBe(201);
  });

  for (const path of STATE_CHANGING) {
    it.each(["", "text/plain", "application/x-www-form-urlencoded", "application/jsonx", "multipart/form-data; boundary=x"])(
      `state changes need a json content type on ${path}: %j`,
      async (contentType) => {
        const hn = new ApiHarness();
        const res = await hn.do("POST", path, {
          body: '{"text":"x"}',
          headers: contentType === "" ? { "Content-Type": "" } : { "Content-Type": contentType },
        });
        expect(res.status).toBe(415);
        expect(await errorCode(res)).toBe("unsupported_media_type");
        expect(hn.noEffect()).toBe(true);
      },
    );
  }

  it("json with a charset is accepted", async () => {
    const res = await new ApiHarness().do("POST", "/api/items", {
      body: '{"text":"x"}',
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
    expect(res.status).toBe(201);
  });

  const bigBody = (): string => '{"text":"x","pad":"' + "p".repeat(BODY_CAP) + '"}';

  for (const path of STATE_CHANGING) {
    it(`bodies over 4 KiB are 413 by known length on ${path}`, async () => {
      const hn = new ApiHarness();
      const body = bigBody();
      const res = await hn.postJson(path, body, { headers: { "Content-Length": String(body.length) } });
      expect([res.status, await errorCode(res)]).toEqual([413, "too_large"]);
      expect(hn.noEffect()).toBe(true);
    });

    it(`bodies over 4 KiB are 413 when chunked on ${path}`, async () => {
      // No Content-Length: only the counting read can refuse it, and it stops pulling at the cap.
      const hn = new ApiHarness();
      const raw = enc(bigBody());
      const parts: Uint8Array[] = [];
      for (let i = 0; i < raw.length; i += 1000) parts.push(raw.subarray(i, i + 1000));
      const res = await hn.drive(path, parts);
      expect([res.status, await res.json()]).toEqual([413, { error: "too_large" }]);
      expect(hn.noEffect()).toBe(true);
    });
  }

  it("the counting read stops pulling at the cap", async () => {
    const hn = new ApiHarness();
    const part = new Uint8Array(BODY_CAP / 2 + 400).fill(0x70);
    const parts = [part, part, part, part, part, part]; // the second part passes the cap; four more are never requested
    const res = await hn.drive("/api/items", parts);
    expect(res.status).toBe(413);
    expect(hn.pulled).toBeLessThanOrEqual(3); // the cap is passed by the second part
  });

  it("a body of exactly the cap still passes known and chunked", async () => {
    const hn = new ApiHarness();
    const head = '{"text":"x","pad":"';
    const exact = head + "p".repeat(BODY_CAP - head.length - 2) + '"}';
    expect(exact.length).toBe(BODY_CAP);
    expect((await hn.postJson("/api/items", exact)).status).toBe(201);
    const raw = enc(exact);
    const res = await hn.drive("/api/items", [raw.subarray(0, 2000), raw.subarray(2000)]);
    expect(res.status).toBe(201);
    expect(hn.db.items.length).toBe(2);
  });

  it("unsupported media type wins over too large", async () => {
    const res = await new ApiHarness().do("POST", "/api/items", {
      body: "p".repeat(BODY_CAP + 1000),
      headers: { "Content-Type": "text/plain" },
    });
    expect(res.status).toBe(415); // the content-type gate runs before the body cap
  });

  it("unsupported media type wins over too large on tasks too", async () => {
    const hn = new ApiHarness();
    const res = await hn.do("POST", "/api/tasks", { body: "p".repeat(BODY_CAP + 1000), headers: { "Content-Type": "text/plain" } });
    expect(res.status).toBe(415);
    expect(hn.noEffect()).toBe(true);
  });

  it("404 and 401 replies on /api are JSON", async () => {
    const hn = new ApiHarness();
    expect(await errorCode(await hn.do("GET", "/api/nope"))).toBe("not_found");
    expect(await errorCode(await hn.do("GET", "/api/nope", { as: null }))).toBe("unauthenticated");
  });

  it("an oversized json body is 413", async () => {
    const res = await new ApiHarness().postJson("/api/items", "p".repeat(BODY_CAP + 1000));
    expect(res.status).toBe(413);
  });

  for (const path of STATE_CHANGING) {
    it.each(["abc", "-1", "1e3", "+5", "1 2"])(`a garbled content length is 400 bad_request on ${path}: %j`, async (length) => {
      // The guard maps it and the app never reads the body.
      const hn = new ApiHarness();
      const res = await hn.postJson(path, '{"text":"x"}', { headers: { "Content-Length": length } });
      expect([res.status, await res.json()]).toEqual([400, { error: "bad_request" }]);
      expect(hn.noEffect()).toBe(true);
    });
  }

  it("unauthenticated state changes have no effect", async () => {
    const hn = new ApiHarness();
    for (const path of STATE_CHANGING) {
      expect((await hn.postJson(path, '{"text":"x"}', { as: null })).status).toBe(401);
    }
    expect(hn.noEffect() && hn.db.members.size === 0).toBe(true);
  });
});
