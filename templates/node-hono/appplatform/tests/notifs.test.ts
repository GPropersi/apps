// Ports every test in test_notifs.py to notifs.ts, with a fake `fetch` standing in for delivery-api.
//
// Keys, addresses and secrets here are made up; nothing is a real credential.
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DestinationState,
  MAX_BODY_BYTES,
  MAX_ERROR_TEXT,
  NOTIFS_APP_ID_PREFIX,
  NOTIFS_TIMEOUT_MS,
  NOTIFS_SECRETS_DIR,
  NotifsClient,
  NotifsError,
  NotifsRetryable,
  NotifsServerError,
  NotifsUnconfigured,
  deliverable,
  isRetryable,
  notifsAppId,
  type Message,
  type NotifsClientOptions,
} from "../notifs.js";

const KEY = "dak_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const CLIENT_ID = "id-client.access";
const CLIENT_SECRET = "s3cr3t-client-value";
const EMAIL = "person@example.test";
const BASE_URL = "https://notifs-delivery.example.test";
const FIXTURE = resolve(import.meta.dirname, "..", "testdata", "notifs-app-ids.txt");

interface Recorded {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
  redirect: string | undefined;
  hasSignal: boolean;
}

/** Records every request and answers with the current status and body. */
class Hub {
  requests: Recorded[] = [];
  status = 200;
  body = "{}";
  location = "";
  raises: unknown = undefined;

  set(status: number, body: string): void {
    this.status = status;
    this.body = body;
  }

  fetch: typeof fetch = async (input, init) => {
    this.requests.push({
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
      redirect: init?.redirect,
      hasSignal: init?.signal !== undefined && init.signal !== null,
    });
    if (this.raises !== undefined) throw this.raises;
    const headers = this.location === "" ? {} : { Location: this.location };
    return new Response(this.body, { status: this.status, headers });
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "notifs-test-"));
  dirs.push(d);
  return d;
}

function writeFiles(d: string, files: Record<string, string>): void {
  for (const [name, v] of Object.entries(files)) writeFileSync(join(d, name), v);
}

function fullFiles(): Record<string, string> {
  return {
    "notifs-key": KEY + "\n",
    "notifs-access-client-id": CLIENT_ID + "\n",
    "notifs-access-client-secret": CLIENT_SECRET + "\n",
    "notifs-base-url": BASE_URL + "\n",
  };
}

function secretsDir(): string {
  const d = tmp();
  writeFiles(d, fullFiles());
  return d;
}

function makeClient(d: string, hub: Hub, appId = "apps_birthdays", opts: NotifsClientOptions = {}): NotifsClient {
  return new NotifsClient(d, appId, { fetch: hub.fetch, log: () => undefined, ...opts });
}

function basic(extra: Partial<Message> = {}): Message {
  return { channel: "all", idempotencyKey: "k", recipient: EMAIL, ...extra };
}

async function rejection(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error("expected a rejection");
}

describe("send", () => {
  it("send headers body and result", async () => {
    const hub = new Hub();
    const client = makeClient(secretsDir(), hub);
    hub.set(202, '{"message":{"message_id":"m1"},"duplicate":true}');
    const res = await client.send({
      channel: "all",
      idempotencyKey: "rem-1",
      recipient: EMAIL,
      via: "both",
      personalDestinationIds: [3, 4],
      title: "T",
      body: "B",
    });
    expect([res.status, res.messageId, res.duplicate]).toEqual([202, "m1", true]);
    expect(hub.requests.length).toBe(1);
    const req = hub.requests[0] as Recorded;
    expect(req.method).toBe("POST");
    expect(req.url.pathname).toBe("/v1/messages");
    expect(req.headers.get("CF-Access-Client-Id")).toBe(CLIENT_ID);
    expect(req.headers.get("CF-Access-Client-Secret")).toBe(CLIENT_SECRET);
    expect(req.headers.get("Authorization")).toBe("Bearer " + KEY);
    expect(req.headers.get("Content-Type")).toBe("application/json");
    const body = JSON.parse(req.body);
    expect([body.app_id, body.channel, body.idempotency_key]).toEqual(["apps_birthdays", "all", "rem-1"]);
    expect(body.to).toEqual({ recipient: EMAIL, via: "both", personal_destination_ids: [3, 4] });
    expect(body.display).toEqual({ title: "T", body: "B" });
    expect(body.payload).toEqual({});
  });

  it("send omits via and ids when unset", async () => {
    const hub = new Hub();
    await makeClient(secretsDir(), hub).send(basic());
    expect(JSON.parse((hub.requests[0] as Recorded).body).to).toEqual({ recipient: EMAIL });
  });

  it("request never follows redirects and carries a deadline signal", async () => {
    const hub = new Hub();
    await makeClient(secretsDir(), hub).send(basic());
    expect((hub.requests[0] as Recorded).redirect).toBe("manual");
    expect((hub.requests[0] as Recorded).hasSignal).toBe(true);
  });

  it("log lines carry app and notifs app id", async () => {
    const hub = new Hub();
    const lines: string[] = [];
    hub.set(202, '{"message":{"message_id":"m1"}}');
    const c = makeClient(secretsDir(), hub, "apps_birthdays", { appName: "birthdays", log: (l) => lines.push(l) });
    await c.send(basic());
    // A failed call (unconfigured) logs the same two attributes.
    const bad = makeClient(tmp(), hub, "apps_birthdays", { appName: "birthdays", log: (l) => lines.push(l) });
    expect(await rejection(bad.send(basic()))).toBeInstanceOf(NotifsUnconfigured);
    expect(lines.length).toBe(2);
    for (const line of lines) {
      expect(line.includes("app=birthdays ")).toBe(true);
      expect(line.includes("notifs_app_id=apps_birthdays")).toBe(true);
    }
  });

  it("log line names dash without an app name", async () => {
    const hub = new Hub();
    const lines: string[] = [];
    await makeClient(secretsDir(), hub, "apps_birthdays", { log: (l) => lines.push(l) }).send(basic());
    expect(lines[0]?.includes("app=- ")).toBe(true);
  });

  it("accepted with unreadable body is still success", async () => {
    const hub = new Hub();
    hub.set(202, "not json");
    const res = await makeClient(secretsDir(), hub).send(basic());
    expect([res.status, res.messageId, res.duplicate]).toEqual([202, "", false]);
  });

  it("key is re read on every call", async () => {
    const hub = new Hub();
    const d = secretsDir();
    const client = makeClient(d, hub);
    await client.send(basic());
    writeFiles(d, { "notifs-key": "dak_rotated\n" });
    await client.send(basic());
    expect(hub.requests.map((r) => r.headers.get("Authorization"))).toEqual(["Bearer " + KEY, "Bearer dak_rotated"]);
  });

  it("client secret and base url are re read too", async () => {
    const hub = new Hub();
    const d = secretsDir();
    const client = makeClient(d, hub);
    await client.send(basic());
    writeFiles(d, { "notifs-access-client-secret": "rotated-secret\n", "notifs-base-url": "https://other.example.test/\n" });
    await client.send(basic());
    expect((hub.requests[1] as Recorded).headers.get("CF-Access-Client-Secret")).toBe("rotated-secret");
    expect((hub.requests[1] as Recorded).url.href).toBe("https://other.example.test/v1/messages");
  });
});

describe("status classification", () => {
  const cases: [number, string, boolean, string][] = [
    [500, '{"error":"boom"}', true, "boom"],
    [503, '{"error":"personal destinations unavailable"}', true, "personal destinations unavailable"],
    [400, '{"error":"invalid JSON body"}', false, "invalid JSON body"],
    [401, '{"error":"unauthorized"}', false, "unauthorized"],
    [403, "<html>access denied</html>", false, ""],
    [404, '{"error":"user does not exist"}', false, "user does not exist"],
    [422, '{"error":"app has no ntfy publisher"}', false, "app has no ntfy publisher"],
    [429, '{"error":"too many password changes"}', false, "too many password changes"],
    [400, '["not","an","object"]', false, ""],
    [400, '{"error":5}', false, ""],
  ];
  for (const [status, body, retryable, message] of cases) {
    it(`status ${status} ${body.slice(0, 24)}`, async () => {
      const hub = new Hub();
      const client = makeClient(secretsDir(), hub);
      hub.set(status, body);
      const err = await rejection(client.send(basic()));
      expect(err).toBeInstanceOf(NotifsError);
      const ne = err as NotifsError;
      expect([ne.status, ne.text]).toEqual([status, message]);
      expect(err instanceof NotifsServerError).toBe(retryable);
      expect(isRetryable(err)).toBe(retryable);
      expect(err instanceof NotifsUnconfigured).toBe(false);
    });
  }

  it("error message is capped", async () => {
    const hub = new Hub();
    const client = makeClient(secretsDir(), hub);
    hub.set(400, '{"error":"' + "x".repeat(1000) + '"}');
    expect(((await rejection(client.send(basic()))) as NotifsError).text.length).toBe(200);
  });

  it("error message cap never splits a character", async () => {
    const hub = new Hub();
    const client = makeClient(secretsDir(), hub);
    hub.set(400, JSON.stringify({ error: "é".repeat(300) }));
    expect(((await rejection(client.send(basic()))) as NotifsError).text).toBe("é".repeat(100));
    // A cut that lands inside a three-byte character drops the whole character.
    hub.set(400, JSON.stringify({ error: "a" + "€".repeat(100) }));
    const text = ((await rejection(client.send(basic()))) as NotifsError).text;
    expect(text).toBe("a" + "€".repeat(66));
  });

  it("a redirect is not followed", async () => {
    const hub = new Hub();
    hub.status = 302;
    hub.location = "https://stolen.example.test/stolen";
    const err = await rejection(makeClient(secretsDir(), hub).send(basic()));
    expect(err).toBeInstanceOf(NotifsError);
    expect((err as NotifsError).status).toBe(302);
    expect(err instanceof NotifsServerError).toBe(false);
    expect(hub.requests.length).toBe(1); // a followed redirect would have been a second request, carrying the credentials
  });

  it("an opaque redirect response is an error too", async () => {
    const opaque = { type: "opaqueredirect", status: 0, body: null } as unknown as Response;
    const client = new NotifsClient(secretsDir(), "apps_birthdays", { fetch: async () => opaque, log: () => undefined });
    const err = await rejection(client.send(basic()));
    expect((err as NotifsError).status).toBe(302);
  });
});

describe("transport failures", () => {
  it("network failure is retryable and names no url", async () => {
    const hub = new Hub();
    const client = makeClient(secretsDir(), hub);
    hub.raises = new TypeError("fetch failed: connection refused: " + BASE_URL, { cause: new Error(BASE_URL) });
    const err = await rejection(client.send(basic()));
    expect(err).toBeInstanceOf(NotifsRetryable);
    const text = (err as Error).message;
    expect(text.includes("example.test") || text.includes("refused")).toBe(false);
    expect(text).toBe("notifs send: network");
    expect((err as Error).cause).toBeUndefined();
    expect(isRetryable(err)).toBe(true);
  });

  it("a fetch error that is not our own deadline is the network", async () => {
    const hub = new Hub();
    const client = makeClient(secretsDir(), hub);
    hub.raises = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    // Not ours to classify by name: only our own deadline is a timeout, anything else is the network.
    expect(((await rejection(client.send(basic()))) as Error).message).toBe("notifs send: network");
  });

  it("a hung fetch hits the whole call deadline", async () => {
    const client = new NotifsClient(secretsDir(), "apps_birthdays", {
      fetch: () => new Promise<Response>(() => undefined),
      log: () => undefined,
      timeoutMs: 30,
    });
    const err = await rejection(client.send(basic()));
    expect(err).toBeInstanceOf(NotifsRetryable);
    expect((err as Error).message).toBe("notifs send: timeout");
  });

  it("a slow drip body hits the whole call deadline", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull: (c) =>
        new Promise<void>((done) => {
          setTimeout(() => {
            if (!cancelled) c.enqueue(new Uint8Array([32])); // the timer already running when the cancel lands
            done();
          }, 5);
        }),
      cancel: () => {
        cancelled = true;
      },
    });
    const client = new NotifsClient(secretsDir(), "apps_birthdays", {
      fetch: async () => new Response(stream, { status: 202 }),
      log: () => undefined,
      timeoutMs: 60,
    });
    const err = await rejection(client.send(basic()));
    expect(err).toBeInstanceOf(NotifsRetryable);
    expect((err as Error).message).toBe("notifs send: timeout");
    await new Promise((r) => setTimeout(r, 20));
    expect(cancelled).toBe(true);
  });

  it("a body that fails mid read on a 2xx is retryable and unreadable", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start: (c) => c.error(new Error("socket hang up " + BASE_URL)),
    });
    const client = new NotifsClient(secretsDir(), "apps_birthdays", {
      fetch: async () => new Response(stream, { status: 202 }),
      log: () => undefined,
    });
    const err = await rejection(client.send(basic()));
    expect(err).toBeInstanceOf(NotifsRetryable);
    expect((err as Error).message).toBe("notifs send: unreadable response");
  });

  it("a body that fails mid read on an error status is still the status error", async () => {
    const stream = new ReadableStream<Uint8Array>({ start: (c) => c.error(new Error("boom")) });
    const client = new NotifsClient(secretsDir(), "apps_birthdays", {
      fetch: async () => new Response(stream, { status: 429 }),
      log: () => undefined,
    });
    const err = await rejection(client.send(basic()));
    expect([(err as NotifsError).status, (err as NotifsError).text]).toEqual([429, ""]);
  });

  it("the body is read only up to 1 MiB", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull: (c) => {
        pulled += 1;
        c.enqueue(new Uint8Array(65536).fill(32));
      },
    });
    const client = new NotifsClient(secretsDir(), "apps_birthdays", {
      fetch: async () => new Response(stream, { status: 202 }),
      log: () => undefined,
    });
    const res = await client.send(basic());
    expect(res.status).toBe(202);
    expect(pulled < 40).toBe(true); // 16 chunks fill the cap; an unbounded read would never end
  });

  it("a non ascii secret is a fixed text error that does not echo it", async () => {
    const hub = new Hub();
    const d = secretsDir();
    writeFiles(d, { "notifs-access-client-secret": "sécret-ünï\n" });
    const lines: string[] = [];
    const c = makeClient(d, hub, "apps_birthdays", { log: (l) => lines.push(l) });
    const err = await rejection(c.send(basic()));
    expect((err as Error).message.includes("cannot build request")).toBe(true);
    expect((err as Error).message.includes("sécret")).toBe(false);
    expect(lines.join("\n").includes("sécret")).toBe(false);
    expect(hub.requests.length).toBe(0);
  });
});

describe("configuration", () => {
  for (const missing of ["notifs-key", "notifs-access-client-id", "notifs-access-client-secret", "notifs-base-url"]) {
    it(`missing ${missing} is unconfigured and sends nothing`, async () => {
      const hub = new Hub();
      const d = tmp();
      const files = fullFiles();
      delete files[missing];
      writeFiles(d, files);
      const c = makeClient(d, hub);
      expect(await rejection(c.configured())).toBeInstanceOf(NotifsUnconfigured);
      expect(await rejection(c.send(basic()))).toBeInstanceOf(NotifsUnconfigured);
      expect(await rejection(c.ensurePublisher())).toBeInstanceOf(NotifsUnconfigured);
      expect(hub.requests.length).toBe(0);
    });
  }

  for (const only of ["notifs-access-client-id", "notifs-access-client-secret"]) {
    it(`only ${only} means no request`, async () => {
      const hub = new Hub();
      const d = tmp();
      const files = fullFiles();
      delete files["notifs-access-client-id"];
      delete files["notifs-access-client-secret"];
      files[only] = "present\n";
      writeFiles(d, files);
      expect(await rejection(makeClient(d, hub).provision(EMAIL))).toBeInstanceOf(NotifsUnconfigured);
      expect(hub.requests.length).toBe(0);
    });
  }

  const overrides: [string, Record<string, string>][] = [
    ["empty key", { "notifs-key": "\n" }],
    ["zero-byte key", { "notifs-key": "" }],
    ["base url no scheme", { "notifs-base-url": "notifs-delivery.example.test" }],
    ["base url ftp", { "notifs-base-url": "ftp://x.example.test" }],
    ["base url no host", { "notifs-base-url": "https://" }],
  ];
  for (const [name, override] of overrides) {
    it(`empty file and bad base url are unconfigured: ${name}`, async () => {
      const hub = new Hub();
      const d = tmp();
      writeFiles(d, { ...fullFiles(), ...override });
      expect(await rejection(makeClient(d, hub).configured())).toBeInstanceOf(NotifsUnconfigured);
      expect(hub.requests.length).toBe(0);
    });
  }

  it("a missing secrets directory is unconfigured", async () => {
    const hub = new Hub();
    const c = makeClient(join(tmp(), "absent"), hub);
    expect(await rejection(c.lookupPersonalDestinations(EMAIL, [1]))).toBeInstanceOf(NotifsUnconfigured);
    expect(hub.requests.length).toBe(0);
  });

  it("a directory where a file should be is unconfigured", async () => {
    const hub = new Hub();
    const d = secretsDir();
    rmSync(join(d, "notifs-key"));
    mkdirSync(join(d, "notifs-key"));
    expect(await rejection(makeClient(d, hub).configured())).toBeInstanceOf(NotifsUnconfigured);
  });

  it("non utf8 file is unconfigured", async () => {
    const hub = new Hub();
    const d = secretsDir();
    writeFileSync(join(d, "notifs-key"), Buffer.from([0xff, 0xfe, 0x00, 0x62, 0x61, 0x64]));
    expect(await rejection(makeClient(d, hub).configured())).toBeInstanceOf(NotifsUnconfigured);
  });

  it("configured needs all four and makes no request", async () => {
    const hub = new Hub();
    await makeClient(secretsDir(), hub).configured();
    expect(hub.requests.length).toBe(0);
    // Construction never needs the files either.
    expect(() => new NotifsClient(join(tmp(), "absent"), "apps_birthdays")).not.toThrow();
  });

  it("invalid client app id sends nothing", async () => {
    const hub = new Hub();
    expect(((await rejection(makeClient(secretsDir(), hub, "../evil").ensurePublisher())) as Error).message).toBe(
      "platform: notifs: invalid app id",
    );
    expect(hub.requests.length).toBe(0);
  });

  it("trailing newline app id is refused", async () => {
    const hub = new Hub();
    await rejection(makeClient(secretsDir(), hub, "apps_birthdays\n").ensurePublisher());
    expect(hub.requests.length).toBe(0);
  });

  it("a base url must carry scheme and host in the text itself", async () => {
    for (const url of ["https:foo", "https:///foo", "https://?x"]) {
      const d = tmp();
      writeFiles(d, { ...fullFiles(), "notifs-base-url": url });
      expect(await rejection(makeClient(d, new Hub()).configured()), url).toBeInstanceOf(NotifsUnconfigured);
    }
  });

  it("a byte order mark in a secret file is tolerated, never sent", async () => {
    // JavaScript's trim treats U+FEFF as whitespace (Python's strip does not): the value is used without it.
    const hub = new Hub();
    const d = secretsDir();
    writeFileSync(join(d, "notifs-key"), "﻿" + KEY);
    await makeClient(d, hub).send(basic());
    expect((hub.requests[0] as Recorded).headers.get("Authorization")).toBe("Bearer " + KEY);
  });

  it("the error message names the status and its text names only delivery-api's text", () => {
    const e = new NotifsError(429, "slow");
    expect([e.message, e.text, e.status]).toEqual(["notifs: status 429: slow", "slow", 429]);
  });

  it("module constants", () => {
    expect(NOTIFS_SECRETS_DIR).toBe("/run/platform/secrets");
    expect(NOTIFS_APP_ID_PREFIX).toBe("apps_");
    expect([NOTIFS_TIMEOUT_MS, MAX_BODY_BYTES, MAX_ERROR_TEXT]).toEqual([10_000, 1 << 20, 200]);
  });

  it("the default deadline is 10 seconds and the default fetch and log are wired", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const real = globalThis.fetch;
      const seen: string[] = [];
      let called = false;
      globalThis.fetch = (() => {
        called = true;
        return new Promise<Response>(() => undefined);
      }) as typeof fetch;
      const errors = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
        seen.push(String(line));
      });
      try {
        const c = new NotifsClient(secretsDir(), "apps_birthdays");
        const pending = c.send(basic()).then(
          () => "resolved",
          (e: unknown) => (e as Error).message,
        );
        // The deadline timer starts when fetch is called, after the real file reads; wait for that on the real clock.
        // Bounded by real time (Date is not faked), not by a yield count: file reads can take longer under host load.
        const readyBy = Date.now() + 10_000;
        while (!called && Date.now() < readyBy) await new Promise((r) => setImmediate(r));
        expect(called).toBe(true);
        let settled = false;
        void pending.then(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(9_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await pending).toBe("notifs send: timeout");
        expect(seen.length).toBe(1);
        expect(seen[0]?.includes("class=timeout")).toBe(true);
      } finally {
        globalThis.fetch = real;
        errors.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("calls", () => {
  it("personal destination calls", async () => {
    const hub = new Hub();
    const client = makeClient(secretsDir(), hub);
    hub.set(200, '{"personal_destination":{"id":42}}');
    const destId = await client.createPersonalDestination(EMAIL, {
      label: "Family",
      type: "discord",
      config: { a: "b" },
      secrets: { webhook_url: "https://x.example.test/h" },
    });
    expect(destId).toBe(42);
    hub.set(200, '{"id":42,"deleted":true}');
    await client.deletePersonalDestination(EMAIL, 42);
    hub.set(200, "{}");
    await client.ensurePublisher();

    expect(hub.requests.length).toBe(3);
    const [create, del, publisher] = hub.requests as [Recorded, Recorded, Recorded];
    const body = JSON.parse(create.body);
    expect([create.method, create.url.pathname]).toEqual(["POST", "/v1/apps/apps_birthdays/personal-destinations"]);
    expect([body.email, body.opt_in, body.type, body.label]).toEqual([EMAIL, true, "discord", "Family"]);
    expect(body.config).toEqual({ a: "b" });
    expect(body.secrets).toEqual({ webhook_url: "https://x.example.test/h" });
    expect([del.method, del.url.pathname]).toEqual(["DELETE", "/v1/apps/apps_birthdays/personal-destinations/42"]);
    // The person goes in the JSON body: an empty DELETE body is a 400.
    expect(del.body).toBe('{"email":"' + EMAIL + '"}');
    expect([publisher.method, publisher.url.pathname]).toEqual(["POST", "/v1/apps/apps_birthdays/ntfy-publisher"]);
    expect(publisher.body).toBe("{}");
  });

  for (const answer of ['{"personal_destination":{}}', '{"personal_destination":{"id":0}}', "{}"]) {
    it(`create without an id is an error: ${answer}`, async () => {
      const hub = new Hub();
      hub.set(200, answer);
      expect(await rejection(makeClient(secretsDir(), hub).createPersonalDestination(EMAIL, {}))).toBeInstanceOf(NotifsRetryable);
      // Unset config and secrets go out as {} (never null).
      const raw = (hub.requests[0] as Recorded).body;
      expect(raw.includes('"config":{}') && raw.includes('"secrets":{}')).toBe(true);
    });
  }

  for (const answer of ["not json", '{"personal_destination":{"id":"7"}}', '{"personal_destination":{"id":true}}']) {
    it(`create with an unreadable answer is retryable: ${answer}`, async () => {
      const hub = new Hub();
      hub.set(200, answer);
      expect(await rejection(makeClient(secretsDir(), hub).createPersonalDestination(EMAIL, {}))).toBeInstanceOf(NotifsRetryable);
    });
  }

  it("provision and reset password", async () => {
    const hub = new Hub();
    const client = makeClient(secretsDir(), hub);
    hub.set(
      200,
      '{"user_id":"u_abc","person_hash":"h","topic_pattern":"t","broadcast_topic":"b","token":"tk_secret","password":"aaaa-bbbb-cccc-dddd"}',
    );
    const p = await client.provision(EMAIL);
    expect([p.userId, p.personHash, p.password]).toEqual(["u_abc", "h", "aaaa-bbbb-cccc-dddd"]);
    // The one-time password never reaches a serializer, an inspector or a key listing; the token is never exposed.
    for (const shown of [JSON.stringify(p), inspect(p), Object.keys(p).join(","), String(Object.values(p))]) {
      expect(shown.includes("aaaa-bbbb") || shown.includes("tk_secret")).toBe(false);
    }
    hub.set(200, '{"user_id":"u_abc","app_id":"apps_birthdays"}');
    expect((await client.provision(EMAIL)).password).toBe(""); // a returning person has no password
    hub.set(200, '{"user_id":"u_abc","app_id":"apps_birthdays","password":"eeee-ffff-gggg-hhhh"}');
    const r = await client.resetPassword(EMAIL);
    expect([r.userId, r.password]).toEqual(["u_abc", "eeee-ffff-gggg-hhhh"]);
    expect(JSON.stringify(r).includes("eeee-ffff") || inspect(r).includes("eeee-ffff")).toBe(false);
    hub.set(200, "not json");
    expect(await rejection(client.provision(EMAIL))).toBeInstanceOf(NotifsRetryable);
    hub.set(200, "[]");
    expect(await rejection(client.resetPassword(EMAIL))).toBeInstanceOf(NotifsRetryable);
    hub.set(404, '{"error":"user does not exist"}');
    expect(((await rejection(client.resetPassword(EMAIL))) as NotifsError).status).toBe(404);

    expect(hub.requests.length).toBe(6);
    expect((hub.requests[0] as Recorded).url.pathname).toBe("/v1/apps/apps_birthdays/provision");
    expect((hub.requests[2] as Recorded).url.pathname).toBe("/v1/apps/apps_birthdays/reset-password");
    expect((hub.requests[0] as Recorded).body).toBe('{"email":"' + EMAIL + '"}');
  });

  it("deliverable predicate", () => {
    const D = DestinationState;
    const cases: [string, { id: number; enabled: boolean; optedIn: boolean }[], number[], [number, DestinationState][]][] = [
      ["enabled and opted in", [{ id: 1, enabled: true, optedIn: true }], [1], [[1, D.DELIVERABLE]]],
      ["disabled", [{ id: 1, enabled: false, optedIn: true }], [1], [[1, D.UNDELIVERABLE]]],
      ["not opted in", [{ id: 1, enabled: true, optedIn: false }], [1], [[1, D.UNDELIVERABLE]]],
      ["absent id", [{ id: 2, enabled: true, optedIn: true }], [1], [[1, D.GONE]]],
      ["empty list", [], [1, 2], [[1, D.GONE], [2, D.GONE]]],
      [
        "extra ids ignored",
        [{ id: 1, enabled: true, optedIn: true }, { id: 9, enabled: true, optedIn: true }],
        [1],
        [[1, D.DELIVERABLE]],
      ],
      [
        "mixed",
        [{ id: 1, enabled: true, optedIn: true }, { id: 2, enabled: false, optedIn: false }],
        [1, 2, 3],
        [[1, D.DELIVERABLE], [2, D.UNDELIVERABLE], [3, D.GONE]],
      ],
    ];
    for (const [name, found, ids, want] of cases) {
      expect([name, [...deliverable(found, ids)]]).toEqual([name, want]);
    }
  });

  it("lookup filters the response to the asked ids", async () => {
    const hub = new Hub();
    const client = makeClient(secretsDir(), hub);
    hub.set(
      200,
      '{"person_hash":"h","personal_destinations":[' +
        '{"id":1,"enabled":true,"opted_in":true},{"id":2,"enabled":false,"opted_in":true},' +
        '{"id":3,"enabled":true,"opted_in":false},{"id":9,"enabled":true,"opted_in":true}]}',
    );
    const D = DestinationState;
    const got = await client.lookupPersonalDestinations(EMAIL, [1, 2, 3, 4]);
    expect([...got]).toEqual([[1, D.DELIVERABLE], [2, D.UNDELIVERABLE], [3, D.UNDELIVERABLE], [4, D.GONE]]); // id 9 was not asked about
    expect(hub.requests.length).toBe(1);
    const req = hub.requests[0] as Recorded;
    // The lookup takes only the person.
    expect(req.url.pathname).toBe("/v1/apps/apps_birthdays/personal-destinations/lookup");
    expect(req.body).toBe('{"email":"' + EMAIL + '"}');
    expect((await client.lookupPersonalDestinations(EMAIL, [])).size).toBe(0);
    expect(hub.requests.length).toBe(1); // no ids, no request
    hub.set(200, "not json");
    expect(await rejection(client.lookupPersonalDestinations(EMAIL, [1]))).toBeInstanceOf(NotifsRetryable);
    hub.set(200, '{"personal_destinations":[5]}');
    expect(await rejection(client.lookupPersonalDestinations(EMAIL, [1]))).toBeInstanceOf(NotifsRetryable);
    hub.set(200, '{"personal_destinations":"x"}');
    expect(await rejection(client.lookupPersonalDestinations(EMAIL, [1]))).toBeInstanceOf(NotifsRetryable);
    hub.set(200, '{"personal_destinations":null}');
    expect([...(await client.lookupPersonalDestinations(EMAIL, [1]))]).toEqual([[1, D.GONE]]);
    hub.set(500, '{"error":"boom"}');
    expect(await rejection(client.lookupPersonalDestinations(EMAIL, [1]))).toBeInstanceOf(NotifsServerError);
  });

  it("lookup unconfigured returns no states", async () => {
    const hub = new Hub();
    const c = makeClient(join(tmp(), "absent"), hub);
    expect(await rejection(c.lookupPersonalDestinations(EMAIL, [1]))).toBeInstanceOf(NotifsUnconfigured);
    expect(hub.requests.length).toBe(0);
  });

  it("destination state zero value fails closed", () => {
    const zero = 0 as DestinationState;
    expect(zero).toBe(DestinationState.UNDELIVERABLE);
    expect(zero === DestinationState.GONE || zero === DestinationState.DELIVERABLE).toBe(false);
  });
});

describe("notifsAppId", () => {
  it("fixture", () => {
    const vectors: [string, string][] = [];
    for (const line of readFileSync(FIXTURE, "utf8").split("\n")) {
      if (line.trim() === "" || line.startsWith("#")) continue;
      const tab = line.indexOf("\t");
      expect(tab >= 0, `fixture line ${JSON.stringify(line)} has no tab`).toBe(true);
      vectors.push([line.slice(0, tab), line.slice(tab + 1)]);
    }
    expect(vectors.length >= 10).toBe(true);
    for (const [stem, want] of vectors) {
      if (want === "REFUSED") expect(() => notifsAppId(stem), stem).toThrow();
      else expect(notifsAppId(stem), stem).toBe(want);
    }
  });

  for (const stem of ["abc\n", "abc ", "ünï", "a".repeat(59), "", "-x", "Abc", "a.b"]) {
    it(`refuses ${JSON.stringify(stem)}`, () => {
      expect(() => notifsAppId(stem)).toThrow();
    });
  }
});

describe("secrets and logs", () => {
  it("logs never contain secrets emails or urls", async () => {
    const hub = new Hub();
    const d = secretsDir();
    const lines: string[] = [];
    const c = makeClient(d, hub, "apps_birthdays", { log: (l) => lines.push(l) });
    const calls: Record<string, () => Promise<unknown>> = {
      send: () => c.send(basic()),
      provision: () => c.provision(EMAIL),
      reset: () => c.resetPassword(EMAIL),
      create: () => c.createPersonalDestination(EMAIL, { secrets: { webhook_url: "https://hook.example.test/x" } }),
      delete: () => c.deletePersonalDestination(EMAIL, 7),
      lookup: () => c.lookupPersonalDestinations(EMAIL, [7]),
      publisher: () => c.ensurePublisher(),
    };
    const raised: string[] = [];
    hub.set(200, '{"personal_destination":{"id":7},"personal_destinations":[],"user_id":"u","message":{"message_id":"m"}}');
    for (const call of Object.values(calls)) await call();
    hub.set(500, '{"error":"' + EMAIL + " leaked " + KEY + '"}');
    const statuses = new Set<number>();
    for (const call of Object.values(calls)) {
      const err = await rejection(call());
      statuses.add((err as NotifsError).status);
      expect((err as Error).cause).toBeUndefined();
    }
    hub.raises = new TypeError(`refused ${BASE_URL} ${KEY} ${EMAIL}`);
    for (const call of Object.values(calls)) {
      const err = await rejection(call());
      expect(err).toBeInstanceOf(NotifsRetryable);
      raised.push((err as Error).message);
    }
    hub.raises = undefined;
    await rejection(makeClient(tmp(), hub, "apps_birthdays", { log: (l) => lines.push(l) }).ensurePublisher());
    await rejection(makeClient(d, hub, "../evil", { log: (l) => lines.push(l) }).ensurePublisher());
    const logged = lines.join("\n");
    expect(logged.includes("notifs call")).toBe(true);
    for (const secret of [KEY, CLIENT_SECRET, CLIENT_ID, EMAIL, "example.test", "Bearer", "leaked", "refused"]) {
      expect(logged.includes(secret), `the log contains ${secret}`).toBe(false);
      expect(
        raised.some((r) => r.includes(secret)),
        `an error text contains ${secret}`,
      ).toBe(false);
    }
    expect(logged.includes("status=500") && logged.includes("op=send")).toBe(true);
    // delivery-api's own error text is returned to the caller (the caller's to classify) but never logged.
    expect([...statuses]).toEqual([500]);
  });

  it("a failed call logs its duration from the injected clock", async () => {
    const hub = new Hub();
    hub.set(429, '{"error":"slow"}');
    const lines: string[] = [];
    let t = 1000;
    const c = makeClient(secretsDir(), hub, "apps_birthdays", {
      log: (l) => lines.push(l),
      now: () => {
        t += 50;
        return t;
      },
    });
    await rejection(c.send(basic()));
    expect(lines).toEqual(["notifs call failed app=- notifs_app_id=apps_birthdays op=send status=429 class=status duration_ms=50"]);
  });
});
