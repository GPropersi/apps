// Ports fastapi-react `test_notify_destinations.py` (itself go-react `notify_destinations_test.go`): personal Discord and
// webhook destinations (create, list, check, test, delete), the cap, the stale logic and the cleanup of a remote
// destination that was never stored.
import { describe, expect, it } from "vitest";

import { NotifsError, NotifsRetryable, NotifsUnconfigured } from "../../appplatform/notifs.js";
import { type ApiHarness, EMAIL } from "./api_harness.js";
import {
  addDest,
  codeOf,
  del,
  destCreate,
  destPath,
  discordUrl,
  hookUrl,
  JSON_HEADERS,
  LIST,
  noNotifierHarness,
  notifsHarness,
  ntfyPost,
  OTHER,
  outcome,
  privateUrl,
  setUp,
  TEST_BODY,
  TEST_COOLDOWN_S,
} from "./notify_helpers.js";

const REJECTED = new NotifsError(422, "personal destination not available for recipient");
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url without padding

function notifier(hn: ApiHarness): NonNullable<ApiHarness["notifier"]> {
  if (hn.notifier === null) throw new Error("no notifier");
  return hn.notifier;
}

function countLookups(hn: ApiHarness): number[] {
  const calls: number[] = [];
  notifier(hn).onLookup = () => calls.push(1);
  return calls;
}

function post(hn: ApiHarness, id: number | string, suffix: string, as?: string): Promise<Response> {
  return ntfyPost(hn, destPath(id, suffix), as === undefined ? {} : { as });
}

interface Created {
  destination: { id: number; kind: string; label: string; hint: string; stale: boolean };
  signing_secret?: string;
  phone?: unknown;
}

describe("create", () => {
  it("returns the signing secret once for a webhook and never for discord", async () => {
    const hn = notifsHarness();
    const hook = await destCreate(hn, "webhook", "  My hook  ", hookUrl());
    expect(hook.status).toBe(201);
    const body = (await hook.json()) as Created;
    expect(SECRET_RE.test(body.signing_secret ?? "")).toBe(true);
    expect(body.destination).toEqual({ id: 1, kind: "webhook", label: "My hook", hint: "xyz", stale: false });
    expect(body.phone).toEqual({ ntfy: false, destinations: 1, stale_destinations: 0 });
    expect(Buffer.from(body.signing_secret ?? "", "base64url").length).toBe(32);
    expect(notifier(hn).createIn).toEqual([
      { label: "My hook", type: "webhook", secrets: { url: hookUrl(), signing_secret: body.signing_secret } },
    ]);

    const discord = await destCreate(hn, "discord", "Chat", discordUrl());
    expect(discord.status).toBe(201);
    const made = (await discord.json()) as Created;
    expect("signing_secret" in made).toBe(false);
    expect(made.destination.hint).toBe("ABC");
    expect(notifier(hn).createIn[1]?.secrets).toEqual({ webhook_url: discordUrl() });
    expect(hn.db.mustDest(2).notifsId).toBe(102); // the hub id is stored, the url is not
    expect(hn.db.dests.every((d) => !JSON.stringify(d).includes(discordUrl()) && !JSON.stringify(d).includes(hookUrl()))).toBe(true);
  });

  it("a secret is new per webhook and never leaks into later responses or logs", async () => {
    const hn = notifsHarness();
    const first = ((await (await destCreate(hn, "webhook", "a", hookUrl())).json()) as Created).signing_secret ?? "";
    const second = ((await (await destCreate(hn, "webhook", "b", hookUrl())).json()) as Created).signing_secret ?? "";
    expect(first).not.toBe(second);
    const later = [await hn.do("GET", LIST), await hn.do("GET", "/api/me"), await post(hn, 1, "/check"), await post(hn, 2, "/test")];
    for (const res of later) {
      const text = await res.text();
      expect(text.includes(first) || text.includes(second) || text.includes(hookUrl()) || text.includes("sekret")).toBe(false);
    }
    const lines = hn.logs.join("\n");
    expect(lines.includes(first) || lines.includes(second) || lines.includes("sekret")).toBe(false);
  });

  const BAD_CREATE: Array<[string, Record<string, unknown>, string]> = [
    ["empty label", { kind: "discord", label: "", url: discordUrl() }, "invalid_label"],
    ["blank label", { kind: "discord", label: " \t ", url: discordUrl() }, "invalid_label"],
    ["long label", { kind: "discord", label: "x".repeat(1000), url: discordUrl() }, "invalid_label"],
    ["control char in label", { kind: "discord", label: "a\u0007b", url: discordUrl() }, "invalid_label"],
    ["private ip", { kind: "webhook", label: "x", url: privateUrl() }, "invalid_url"],
    ["http", { kind: "webhook", label: "x", url: "http://hooks.example.test/x" }, "invalid_url"],
    ["not a discord host", { kind: "discord", label: "x", url: hookUrl() }, "invalid_url"],
    ["unknown kind", { kind: "slack", label: "x", url: hookUrl() }, "invalid_url"],
    ["missing kind", { label: "x", url: hookUrl() }, "invalid_url"],
    ["userinfo", { kind: "webhook", label: "x", url: "https://user:pw@hooks.example.test/x" }, "invalid_url"],
    ["number for label", { kind: "webhook", label: 5, url: hookUrl() }, "invalid_url"],
    ["missing url", { kind: "webhook", label: "x" }, "invalid_url"],
  ];

  it.each(BAD_CREATE)("rejects bad input (%s) without a remote call or a row", async (_name, doc, code) => {
    const hn = notifsHarness();
    const res = await hn.postJson(LIST, JSON.stringify(doc));
    expect(await outcome(res)).toEqual([400, code]);
    expect(notifier(hn).createIn.length === 0 && hn.db.dests.length === 0).toBe(true);
  });

  it.each([
    ["{not json"],
    [""],
    ["[]"],
    ["null"],
    ['"x"'],
    ["5"],
    [new Uint8Array([0xff, 0xfe])],
    ["[".repeat(3000)],
  ])("rejects a malformed body (%j) as invalid_url", async (body) => {
    const hn = notifsHarness();
    const res = await hn.postJson(LIST, body);
    expect(await outcome(res)).toEqual([400, "invalid_url"]);
    expect(notifier(hn).createIn.length === 0 && hn.db.dests.length === 0).toBe(true);
  });

  it("a surrogate in the label becomes the replacement character", async () => {
    const hn = notifsHarness();
    const res = await hn.postJson(LIST, '{"kind":"webhook","label":"a\\ud800b","url":"' + hookUrl() + '"}');
    expect(res.status).toBe(201);
    expect(((await res.json()) as Created).destination.label).toBe("a�b");
  });

  const CREATE_ERRORS: Array<[string, Error, number, string]> = [
    ["public rule", new NotifsError(400, "url must resolve to public addresses"), 400, "url_not_public"],
    ["other 400", new NotifsError(400, "bad url"), 400, "invalid_url"],
    ["503", new NotifsError(503, "down"), 500, "notify_unavailable"],
    ["401", new NotifsError(401, "no"), 500, "notify_unavailable"],
    ["transport", new NotifsRetryable("net"), 500, "notify_unavailable"],
    ["unconfigured", new NotifsUnconfigured("no key"), 500, "notify_unavailable"],
  ];

  it.each(CREATE_ERRORS)("maps the delivery-api error (%s) and stores nothing", async (_name, err, status, code) => {
    const hn = notifsHarness();
    notifier(hn).createErr = err;
    const res = await destCreate(hn, "webhook", "x", hookUrl());
    expect(await outcome(res)).toEqual([status, code]);
    expect(hn.db.dests.length === 0 && notifier(hn).deleted.length === 0).toBe(true);
  });

  it("without a notifier is notify_unavailable", async () => {
    const hn = noNotifierHarness();
    expect(await outcome(await destCreate(hn, "discord", "x", discordUrl()))).toEqual([500, "notify_unavailable"]);
    expect(hn.db.dests.length).toBe(0);
  });

  it("the eleventh destination is 409 and the cap is per person", async () => {
    const hn = notifsHarness();
    for (let i = 0; i < 10; i += 1) await addDest(hn);
    const over = await destCreate(hn, "discord", "x", discordUrl());
    expect(await outcome(over)).toEqual([409, "too_many_destinations"]);
    expect(notifier(hn).createIn.length).toBe(10); // nothing was created remotely for the refused one
    expect((await destCreate(hn, "discord", "x", discordUrl(), { as: OTHER })).status).toBe(201);
    const me = (await (await hn.do("GET", "/api/me")).json()) as { phone: { destinations: number } };
    expect(me.phone.destinations).toBe(10);
  });

  it("twelve concurrent adds leave exactly ten", async () => {
    const hn = notifsHarness();
    const statuses = await Promise.all(Array.from({ length: 12 }, async () => (await destCreate(hn, "discord", "x", discordUrl())).status));
    expect(statuses.sort((a, b) => a - b)).toEqual([...Array<number>(10).fill(201), 409, 409]);
    expect(hn.db.dests.filter((d) => d.email === EMAIL).length).toBe(10);
    expect(notifier(hn).createIn.length).toBe(10);
  });

  it("concurrent adds and removes for one person serialise under the cap", async () => {
    const hn = notifsHarness();
    const ids: number[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await addDest(hn));
    const adds = Array.from({ length: 8 }, async () => (await destCreate(hn, "discord", "x", discordUrl())).status);
    const removes = ids.map(async (id) => (await del(hn, destPath(id))).status);
    const [addStatuses, removeStatuses] = await Promise.all([Promise.all(adds), Promise.all(removes)]);
    expect(removeStatuses).toEqual([200, 200, 200, 200, 200]);
    expect(addStatuses.every((s) => s === 201 || s === 409)).toBe(true);
    expect(hn.db.dests.length).toBeLessThanOrEqual(10);
    expect(hn.db.dests.length).toBe(addStatuses.filter((s) => s === 201).length);
  });

  it("a failed insert deletes the remote destination", async () => {
    const hn = notifsHarness();
    hn.db.failInsertDest = new Error("insert failed");
    const res = await destCreate(hn, "discord", "x", discordUrl());
    expect(await outcome(res)).toEqual([500, "internal"]);
    expect(notifier(hn).deleted).toEqual([101]);
    expect(hn.db.dests.length).toBe(0);
  });

  it("a cleanup failure is still 500 internal and logs without secrets", async () => {
    const hn = notifsHarness();
    hn.db.failInsertDest = new Error(`insert failed for ${EMAIL}`);
    notifier(hn).deleteErr = new NotifsError(500, `upstream ${EMAIL} ${discordUrl()}`);
    const res = await destCreate(hn, "webhook", "x", hookUrl());
    const text = await res.text();
    expect([res.status, (JSON.parse(text) as { error: string }).error]).toEqual([500, "internal"]);
    const lines = hn.logs.join("\n");
    expect(lines.includes("notify cleanup failed")).toBe(true);
    const secret = notifier(hn).createIn[0]?.secrets?.["signing_secret"] ?? "";
    expect(secret.length).toBeGreaterThan(0);
    for (const leak of [EMAIL, discordUrl(), hookUrl(), "sekret", secret]) {
      expect(lines.includes(leak) || text.includes(leak), leak).toBe(false);
    }
  });

  it("a phone read failing after a create keeps the 201", async () => {
    const hn = notifsHarness();
    hn.db.failCounts = new Error("count failed");
    const res = await destCreate(hn, "webhook", "x", hookUrl());
    expect(res.status).toBe(201);
    const body = (await res.json()) as Created;
    expect("phone" in body).toBe(false);
    expect(body.signing_secret).toBeTruthy();
    expect(hn.db.dests.length).toBe(1);
  });
});

describe("phone read failing after a mutation", () => {
  it.each(["/check", "/test", ""])("keeps the 200 and omits phone (%j)", async (suffix) => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    hn.db.failCounts = new Error("count failed");
    const res = suffix === "" ? await del(hn, destPath(id)) : await post(hn, id, suffix);
    expect(res.status).toBe(200);
    expect("phone" in ((await res.json()) as object)).toBe(false);
  });
});

describe("list", () => {
  it("is own-only with no urls, and an empty list is an array", async () => {
    const hn = notifsHarness();
    const empty = await hn.do("GET", LIST);
    expect([empty.status, await empty.text()]).toEqual([200, '{"destinations":[]}']);
    const mine = await addDest(hn);
    hn.db.addDest(OTHER, 7, "discord", "theirs");
    const res = await hn.do("GET", LIST);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ destinations: [{ id: mine, kind: "discord", label: "mine", hint: "ABC", stale: false }] });
    expect(text.includes("discord.com") || text.includes("tokenABC")).toBe(false);
    const theirs = (await (await hn.do("GET", LIST, { as: "  OTHER@example.test" })).json()) as { destinations: Array<{ label: string }> };
    expect(theirs.destinations[0]?.label).toBe("theirs");
  });

  it("a store failure is 500 internal", async () => {
    const hn = notifsHarness();
    hn.db.checkoutError = new Error("down");
    expect(await outcome(await hn.do("GET", LIST))).toEqual([500, "internal"]);
  });
});

describe("check", () => {
  it("of a non-stale row makes no remote call", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    const lookups = countLookups(hn);
    const res = await post(hn, id, "/check");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Created & { gone?: boolean };
    expect(body.destination).toEqual({ id, kind: "discord", label: "mine", hint: "ABC", stale: false });
    expect("gone" in body || lookups.length > 0).toBe(false);
  });

  it("clears stale only when deliverable", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    hn.db.mustDest(id).stale = true;
    const still = (await (await post(hn, id, "/check")).json()) as { destination: { stale: boolean }; phone: { stale_destinations: number } };
    expect(still.destination.stale).toBe(true); // not deliverable yet: stays stale and still answers 200
    expect(still.phone.stale_destinations).toBe(1);
    expect(hn.db.mustDest(id).stale).toBe(true);
    notifier(hn).lookups.add(hn.db.mustDest(id).notifsId);
    const healed = (await (await post(hn, id, "/check")).json()) as typeof still;
    expect(healed.destination.stale === false && healed.phone.stale_destinations === 0).toBe(true);
    expect(hn.db.mustDest(id).stale).toBe(false);
  });

  it("a lookup error is notify_unavailable and keeps the row stale", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    hn.db.mustDest(id).stale = true;
    notifier(hn).lookupErr = new NotifsError(500, "boom");
    expect(await outcome(await post(hn, id, "/check"))).toEqual([500, "notify_unavailable"]);
    expect(hn.db.mustDest(id).stale).toBe(true);
  });

  it("with no notifier on a stale row is notify_unavailable; a non-stale row needs no notifier", async () => {
    const hn = noNotifierHarness();
    const id = hn.db.addDest(EMAIL, 5);
    hn.db.mustDest(id).stale = true;
    expect(await codeOf(await post(hn, id, "/check"))).toBe("notify_unavailable");
    hn.db.mustDest(id).stale = false;
    expect((await post(hn, id, "/check")).status).toBe(200);
  });

  it("of a gone destination deletes the row and answers gone", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    hn.db.mustDest(id).stale = true;
    notifier(hn).gone.add(hn.db.mustDest(id).notifsId);
    const res = await post(hn, id, "/check");
    const body = (await res.json()) as { gone: boolean; phone: { destinations: number } };
    expect([res.status, body.gone, body.phone.destinations]).toEqual([200, true, 0]);
    expect(hn.db.dests.length).toBe(0);
  });

  it("deleted concurrently (gone) is 404", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    const row = hn.db.mustDest(id);
    row.stale = true;
    notifier(hn).gone.add(row.notifsId);
    notifier(hn).onLookup = () => hn.db.dests.splice(hn.db.dests.indexOf(row), 1); // deleted between the read and the delete
    expect(await outcome(await post(hn, id, "/check"))).toEqual([404, "not_found"]);
  });

  it("clearing stale on a concurrently deleted row is 404", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    const row = hn.db.mustDest(id);
    row.stale = true;
    notifier(hn).lookups.add(row.notifsId);
    notifier(hn).onLookup = () => hn.db.dests.splice(hn.db.dests.indexOf(row), 1);
    expect(await codeOf(await post(hn, id, "/check"))).toBe("not_found");
  });
});

describe("delete", () => {
  it("removes the remote destination, then the local row", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    const notifsId = hn.db.mustDest(id).notifsId;
    const res = await del(hn, destPath(id));
    expect([res.status, await res.json()]).toEqual([200, { phone: { ntfy: false, destinations: 0, stale_destinations: 0 } }]);
    expect(notifier(hn).deleted).toEqual([notifsId]);
    expect(hn.db.dests.length).toBe(0);
  });

  it("when the hub already lost it (404) still removes the local row", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    notifier(hn).deleteErr = new NotifsError(404, "no such destination");
    expect((await del(hn, destPath(id))).status).toBe(200);
    expect(hn.db.dests.length).toBe(0);
  });

  it.each([new NotifsError(500, "boom"), new NotifsError(429, "slow"), new NotifsRetryable("net")])(
    "a failed remote delete (%s) keeps the row so the person can retry",
    async (err) => {
      const hn = notifsHarness();
      const id = await addDest(hn);
      notifier(hn).deleteErr = err;
      expect(await outcome(await del(hn, destPath(id)))).toEqual([500, "notify_unavailable"]);
      expect(hn.db.dests.length).toBe(1);
      notifier(hn).deleteErr = null;
      expect((await del(hn, destPath(id))).status).toBe(200);
      expect(hn.db.dests.length).toBe(0);
    },
  );

  it("a failed local delete after the remote one is 500 and the retry succeeds", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    hn.db.failDeleteDest = new Error("delete failed");
    expect(await outcome(await del(hn, destPath(id)))).toEqual([500, "internal"]);
    expect(notifier(hn).deleted).toEqual([hn.db.mustDest(id).notifsId]);
    expect(hn.db.dests.length).toBe(1);
    hn.db.failDeleteDest = null;
    notifier(hn).deleteErr = new NotifsError(404, "already gone"); // the remote one is gone: the retry still succeeds
    expect((await del(hn, destPath(id))).status).toBe(200);
    expect(hn.db.dests.length).toBe(0);
  });

  it("with no notifier keeps the row", async () => {
    const hn = noNotifierHarness();
    const id = hn.db.addDest(EMAIL, 5);
    expect(await codeOf(await del(hn, destPath(id)))).toBe("notify_unavailable");
    expect(hn.db.dests.length).toBe(1);
  });
});

describe("ownership and ids", () => {
  const ID_ROUTES: Array<[string, string]> = [
    ["POST", "/check"],
    ["POST", "/test"],
    ["DELETE", ""],
  ];

  it.each(ID_ROUTES)("a foreign destination on %s %s is 404, never 403, and nothing is touched", async (method, suffix) => {
    const hn = notifsHarness();
    const theirs = hn.db.addDest(OTHER, 7);
    hn.db.mustDest(theirs).stale = true;
    const lookups = countLookups(hn);
    const res = await hn.do(method, destPath(theirs, suffix), { body: "{}", headers: JSON_HEADERS });
    expect(await outcome(res)).toEqual([404, "not_found"]);
    expect(notifier(hn).deleted.length === 0 && notifier(hn).sends.length === 0 && lookups.length === 0).toBe(true);
    expect(hn.db.mustDest(theirs).stale).toBe(true);
  });

  const RAW_IDS = ["abc", "0", "-1", "1.5", "99999999999999999999", "9223372036854775808", "1e2", "999", "9".repeat(5000), "9".repeat(31)];

  for (const [method, suffix] of ID_ROUTES) {
    it.each(RAW_IDS)(`a non-numeric, out-of-range, over-long or missing id on ${method} ${suffix || "(delete)"} is 404: %s`, async (raw) => {
      const hn = notifsHarness();
      await addDest(hn);
      const res = await hn.do(method, destPath(raw, suffix), { body: "{}", headers: JSON_HEADERS });
      expect(await outcome(res)).toEqual([404, "not_found"]);
      expect(hn.db.dests.length === 1 && notifier(hn).deleted.length === 0).toBe(true);
    });
  }

  it("the largest id (2^63-1) parses and is a plain 404 when missing", async () => {
    const hn = notifsHarness();
    expect(await outcome(await post(hn, "9223372036854775807", "/check"))).toEqual([404, "not_found"]);
  });

  it("a plus-signed id parses like Go ParseInt", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    expect((await post(hn, `+${id}`, "/check")).status).toBe(200);
  });
});

describe("destination test send", () => {
  it("sends to the personal id and starts the cooldown", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    const res = await post(hn, id, "/test");
    expect([res.status, await res.json()]).toEqual([200, { phone: { ntfy: false, destinations: 1, stale_destinations: 0 } }]);
    const [sent, ...rest] = notifier(hn).sends;
    expect(rest.length).toBe(0);
    expect(sent?.personalDestinationIds).toEqual([hn.db.mustDest(id).notifsId]);
    expect([sent?.via, sent?.recipient, sent?.title, sent?.body, sent?.channel]).toEqual([
      "personal",
      EMAIL,
      "demo test notification",
      TEST_BODY,
      "all",
    ]);
    expect(sent?.idempotencyKey.startsWith(`test-dst-${id}-`) && !sent.idempotencyKey.includes(EMAIL)).toBe(true);
    const again = await post(hn, id, "/test");
    expect(await outcome(again)).toEqual([429, "rate_limited"]);
    expect(again.headers.get("retry-after")).toBe(String(TEST_COOLDOWN_S));
    const other = await addDest(hn);
    expect((await post(hn, other, "/test")).status).toBe(200); // the cooldown is per destination
    hn.now += TEST_COOLDOWN_S * 1000;
    expect((await post(hn, id, "/test")).status).toBe(200);
  });

  it("a stale row is 409 without a send or a cooldown", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    hn.db.mustDest(id).stale = true;
    expect(await outcome(await post(hn, id, "/test"))).toEqual([409, "destination_stale"]);
    expect(notifier(hn).sends.length).toBe(0);
    hn.db.mustDest(id).stale = false;
    expect((await post(hn, id, "/test")).status).toBe(200); // the 409 started no cooldown
  });

  it("rejected and undeliverable marks the row stale", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    notifier(hn).sendErrs = [REJECTED];
    expect(await outcome(await post(hn, id, "/test"))).toEqual([409, "destination_stale"]);
    expect(hn.db.mustDest(id).stale).toBe(true);
  });

  it("rejected and gone deletes the row and answers 404", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    notifier(hn).gone.add(hn.db.mustDest(id).notifsId);
    notifier(hn).sendErrs = [REJECTED];
    expect(await outcome(await post(hn, id, "/test"))).toEqual([404, "not_found"]);
    expect(hn.db.dests.length).toBe(0);
  });

  it("rejected with a lookup error never deletes or stales", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    notifier(hn).lookupErr = new NotifsError(500, "boom");
    notifier(hn).sendErrs = [REJECTED];
    expect(await outcome(await post(hn, id, "/test"))).toEqual([500, "notify_unavailable"]);
    expect(hn.db.dests.length === 1 && !hn.db.mustDest(id).stale).toBe(true);
  });

  it("rejected but deliverable is 500 and not stale", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    notifier(hn).lookups.add(hn.db.mustDest(id).notifsId);
    notifier(hn).sendErrs = [REJECTED];
    expect(await outcome(await post(hn, id, "/test"))).toEqual([500, "notify_unavailable"]);
    expect(hn.db.mustDest(id).stale).toBe(false);
  });

  it.each<[string, Error]>([
    ["other 422", new NotifsError(422, "invalid body")],
    ["409", new NotifsError(409, "idempotency conflict")],
    ["500", new NotifsError(500, "boom")],
    ["retryable", new NotifsRetryable("net")],
    ["unconfigured", new NotifsUnconfigured("no key")],
  ])("other failures (%s) never stale and count against the cooldown", async (_name, err) => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    notifier(hn).sendErrs = [err];
    expect(await outcome(await post(hn, id, "/test"))).toEqual([500, "notify_unavailable"]);
    expect(!hn.db.mustDest(id).stale && hn.db.dests.length === 1).toBe(true);
    expect((await post(hn, id, "/test")).status).toBe(429);
  });

  it("an upstream 429 is 429 without Retry-After, and a mid-flight delete is 404", async () => {
    const hn = notifsHarness();
    const id = await addDest(hn);
    notifier(hn).sendErrs = [new NotifsError(429, "slow down")];
    const res = await post(hn, id, "/test");
    expect(await outcome(res)).toEqual([429, "rate_limited"]);
    expect(res.headers.has("retry-after")).toBe(false);
    hn.now += 100_000;
    const row = hn.db.mustDest(id);
    notifier(hn).sendErrs = [REJECTED];
    notifier(hn).onLookup = () => hn.db.dests.splice(hn.db.dests.indexOf(row), 1); // deleted while the test was in flight
    expect(await outcome(await post(hn, id, "/test"))).toEqual([404, "not_found"]);
  });

  it("with no notifier is notify_unavailable and starts no cooldown", async () => {
    const hn = noNotifierHarness();
    const id = hn.db.addDest(EMAIL, 5);
    expect(await codeOf(await post(hn, id, "/test"))).toBe("notify_unavailable");
    expect(await codeOf(await post(hn, id, "/test"))).toBe("notify_unavailable"); // never 429
  });

  it("the destination routes use the normalised email", async () => {
    const hn = notifsHarness();
    const mine = await addDest(hn, "webhook");
    const res = await post(hn, mine, "/test", `  ${EMAIL.toUpperCase()} `);
    expect(res.status).toBe(200);
    expect(notifier(hn).sends[0]?.recipient).toBe(EMAIL);
    await setUp(hn);
    const list = (await (await hn.do("GET", LIST, { as: "User@Example.Test" })).json()) as { destinations: Array<{ id: number }> };
    expect(list.destinations[0]?.id).toBe(mine);
  });
});
