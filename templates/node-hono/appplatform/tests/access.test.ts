import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";

import type { AccessOptions } from "../access.js";
import {
  AccessRejected,
  AccessVerifier,
  HEADER,
  Reason,
  UNAUTHENTICATED_BODY,
  UNAUTHENTICATED_CONTENT_TYPE,
  authenticate,
} from "../access.js";
import { ConfigError } from "../config.js";

const run = promisify(execFile);
const pki = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "testdata", "pki");
const CA = fs.readFileSync(path.join(pki, "ca.crt"));
const NOW = 1_700_000_000; // seconds, the injected clock
const TEAM = "test.cloudflareaccess.com";
const AUD = "aud-tag-for-this-app";
const ISS = "https://" + TEAM;
const EMAIL = "Person@Example.COM";

type Json = Record<string, unknown>;

function newKey(): { priv: crypto.KeyObject; jwk: Json } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { priv: privateKey, jwk: publicKey.export({ format: "jwk" }) as Json };
}

const main = newKey();
const second = newKey();
const attacker = newKey();

const b64u = (x: string | Buffer): string => Buffer.from(x).toString("base64url");

interface Spec {
  header?: Json;
  /** An object is JSON-encoded; a string is used raw. */
  payload?: Json | string;
  key?: crypto.KeyObject;
}

function claims(over: Json = {}): Json {
  const c: Json = { iss: ISS, aud: AUD, exp: NOW + 3600, iat: NOW - 10, email: EMAIL, ...over };
  for (const k of Object.keys(c)) if (c[k] === undefined) delete c[k];
  return c;
}

function token(spec: Spec = {}): string {
  const header = b64u(JSON.stringify(spec.header ?? { alg: "RS256", kid: "k1" }));
  const payload = b64u(typeof spec.payload === "string" ? spec.payload : JSON.stringify(spec.payload ?? claims()));
  const input = `${header}.${payload}`;
  const sig = crypto.sign("sha256", Buffer.from(input), spec.key ?? main.priv);
  return `${input}.${b64u(sig)}`;
}

function withClaims(over: Json): string {
  return token({ payload: claims(over) });
}

// JWKS server: in-process node:https on 127.0.0.1 with the committed test PKI.
interface Served {
  status: number;
  body: string | Buffer;
  headers: Record<string, string>;
}
let server: https.Server;
let jwksUrl = "";
let fetches = 0;
let served: Served;

function jwksDoc(...keys: [string, Json][]): string {
  return JSON.stringify({ keys: keys.map(([kid, jwk]) => ({ ...jwk, kid, alg: "RS256", use: "sig" })) });
}

function serve(over: Partial<Served>): void {
  served = { ...served, ...over };
}

beforeAll(async () => {
  server = https.createServer(
    { key: fs.readFileSync(path.join(pki, "leaf.key")), cert: fs.readFileSync(path.join(pki, "leaf.crt")) },
    (_req, res) => {
      fetches++;
      res.writeHead(served.status, served.headers);
      res.end(served.body);
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  jwksUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}/cdn-cgi/access/certs`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

let throttleNow = 0;

beforeEach(() => {
  fetches = 0;
  throttleNow = 1000;
  served = { status: 200, body: jwksDoc(["k1", main.jwk]), headers: { "content-type": "application/json" } };
});

/** A fetch over node:https that trusts the test CA, without following redirects. */
function httpsFetch(url: string, init?: RequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { ca: CA, method: "GET", signal: init?.signal ?? undefined }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0 })));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

function verifier(over: AccessOptions = {}): AccessVerifier {
  return new AccessVerifier(TEAM, AUD, {
    fetch: httpsFetch,
    clock: () => NOW,
    jwksUrl,
    throttleClock: () => throttleNow,
    ...over,
  });
}

/** `ok:<email>`, `<reason>` or `<reason>/<cause>`. */
async function outcome(v: AccessVerifier, tok: string): Promise<string> {
  try {
    return "ok:" + (await v.verify(tok));
  } catch (e) {
    if (!(e instanceof AccessRejected)) throw e;
    return e.cause ? `${e.reason}/${e.cause}` : e.reason;
  }
}

describe("a valid token", () => {
  it("returns the lowercased, trimmed email", async () => {
    expect(await outcome(verifier(), withClaims({ email: "  " + EMAIL + " " }))).toBe("ok:person@example.com");
  });

  it("accepts an aud array containing the tag and a present nbf and iat inside the leeways", async () => {
    expect(await outcome(verifier(), withClaims({ aud: ["other", AUD], nbf: NOW - 5 }))).toBe("ok:person@example.com");
  });

  it("exports the header name and the 401 body as exactly the JSON, with a JSON content type", () => {
    expect(HEADER).toBe("cf-access-jwt-assertion");
    expect(UNAUTHENTICATED_BODY).toBe('{"error":"unauthenticated"}');
    expect(JSON.parse(UNAUTHENTICATED_BODY)).toEqual({ error: "unauthenticated" });
    expect(UNAUTHENTICATED_CONTENT_TYPE).toBe("application/json");
  });
});

describe("the header and the signature", () => {
  it("refuses a missing token as MISSING", async () => {
    const v = verifier();
    expect(await outcome(v, "")).toBe(Reason.MISSING);
    expect(fetches).toBe(0);
  });

  it("ignores a cookie alone: only the header carries the token", async () => {
    const headers = new Headers({ cookie: "CF_Authorization=" + token() });
    expect(headers.get(HEADER)).toBeNull();
    const r = await authenticate(verifier(), headers.get(HEADER) ?? undefined, { log: () => undefined });
    expect(r).toEqual({ ok: false, reason: Reason.MISSING });
    expect(fetches).toBe(0);
  });

  it.each([
    ["garbage", "garbage"],
    ["two segments", "a.b"],
    ["four segments", "a.b.c.d"],
    ["bad base64 header", "!!!.e30.sig"],
    ["header not JSON", `${b64u("not json")}.e30.sig`],
    ["header a JSON array", `${b64u("[1]")}.e30.sig`],
    ["header a JSON string", `${b64u('"x"')}.e30.sig`],
  ])("refuses an unparseable header (%s) with no fetch", async (_name, tok) => {
    expect(await outcome(verifier(), tok)).toBe(Reason.BAD_SIGNATURE);
    expect(fetches).toBe(0);
  });

  it.each([
    ["alg none", { alg: "none", kid: "k1" }],
    ["RS384", { alg: "RS384", kid: "k1" }],
    ["no alg", { kid: "k1" }],
    ["no kid", { alg: "RS256" }],
    ["empty kid", { alg: "RS256", kid: "" }],
    ["numeric kid", { alg: "RS256", kid: 7 }],
  ])("refuses a header with %s and fetches nothing", async (_name, header) => {
    expect(await outcome(verifier(), token({ header }))).toBe(Reason.BAD_SIGNATURE);
    expect(fetches).toBe(0);
  });

  it("refuses an alg none token with an empty signature", async () => {
    const input = `${b64u(JSON.stringify({ alg: "none", kid: "k1" }))}.${b64u(JSON.stringify(claims()))}`;
    expect(await outcome(verifier(), input + ".")).toBe(Reason.BAD_SIGNATURE);
    expect(fetches).toBe(0);
  });

  it("refuses an HS256 token signed with the JWKS public key bytes as the secret (alg confusion)", async () => {
    const secret = crypto.createPublicKey(main.priv).export({ type: "spki", format: "pem" });
    const input = `${b64u(JSON.stringify({ alg: "HS256", kid: "k1" }))}.${b64u(JSON.stringify(claims()))}`;
    const sig = crypto.createHmac("sha256", secret).update(input).digest();
    expect(await outcome(verifier(), `${input}.${b64u(sig)}`)).toBe(Reason.BAD_SIGNATURE);
    expect(fetches).toBe(0);
  });

  it("refuses a token signed by an unknown key that claims a known kid", async () => {
    expect(await outcome(verifier(), token({ key: attacker.priv }))).toBe(Reason.BAD_SIGNATURE);
  });

  it("refuses a tampered payload", async () => {
    const parts = token().split(".");
    parts[1] = b64u(JSON.stringify(claims({ email: "admin@example.com" })));
    expect(await outcome(verifier(), parts.join("."))).toBe(Reason.BAD_SIGNATURE);
  });

  it("refuses a signature that is not base64url", async () => {
    const parts = token().split(".");
    parts[2] = "***";
    expect(await outcome(verifier(), parts.join("."))).toBe(Reason.BAD_SIGNATURE);
  });

  it("maps an unmapped jose error code on the signature step to INVALID, never to acceptance", async () => {
    const keyResolver = (): never => {
      throw Object.assign(new Error("boom"), { code: "ERR_NOT_IN_THE_TABLE" });
    };
    expect(await outcome(verifier({ keyResolver }), token())).toBe(Reason.INVALID);
  });

  it("maps a malformed-token jose code to BAD_SIGNATURE", async () => {
    const keyResolver = (): never => {
      throw Object.assign(new Error("boom"), { code: "ERR_JWS_INVALID" });
    };
    expect(await outcome(verifier({ keyResolver }), token())).toBe(Reason.BAD_SIGNATURE);
  });

  it("maps a resolver error with no code to INVALID", async () => {
    const keyResolver = (): never => {
      throw new Error("plain");
    };
    expect(await outcome(verifier({ keyResolver }), token())).toBe(Reason.INVALID);
  });
});

describe("the check order (Contracts: Access check order)", () => {
  it.each([
    ["a payload that is not JSON", "not json", Reason.BAD_SIGNATURE],
    ["a payload that is a JSON array", "[1,2]", Reason.BAD_SIGNATURE],
    ["a payload that is a JSON string", '"x"', Reason.BAD_SIGNATURE],
    ["a payload that is JSON null", "null", Reason.BAD_SIGNATURE],
  ])("%s is BAD_SIGNATURE after a good signature", async (_name, payload, reason) => {
    expect(await outcome(verifier(), token({ payload }))).toBe(reason);
  });

  it.each([
    ["exp absent", { exp: undefined }, Reason.INVALID],
    ["iat absent", { iat: undefined }, Reason.NOT_YET_VALID],
    ["iss absent", { iss: undefined }, Reason.WRONG_ISSUER],
    ["aud absent", { aud: undefined }, Reason.WRONG_AUDIENCE],
    ["exp null", { exp: null }, Reason.INVALID],
    ["iat null", { iat: null }, Reason.NOT_YET_VALID],
    ["iss null", { iss: null }, Reason.WRONG_ISSUER],
    ["aud null", { aud: null }, Reason.WRONG_AUDIENCE],
    ["exp and iat both absent: exp is first", { exp: undefined, iat: undefined }, Reason.INVALID],
    ["iat and iss both absent: iat is first", { iat: undefined, iss: undefined }, Reason.NOT_YET_VALID],
    ["iss and aud both absent: iss is first", { iss: undefined, aud: undefined }, Reason.WRONG_ISSUER],
  ])("a required claim: %s", async (_name, over, reason) => {
    expect(await outcome(verifier(), withClaims(over))).toBe(reason);
  });

  it.each([
    ["a wrong iss", { iss: "https://evil.cloudflareaccess.com" }, Reason.WRONG_ISSUER],
    ["a non-string iss", { iss: 5 }, Reason.WRONG_ISSUER],
    ["an iss with a trailing slash", { iss: ISS + "/" }, Reason.WRONG_ISSUER],
    ["both a wrong iss and a wrong aud", { iss: "x", aud: "y" }, Reason.WRONG_ISSUER],
    ["a wrong aud", { aud: "other" }, Reason.WRONG_AUDIENCE],
    ["an aud array without the tag", { aud: ["a", "b"] }, Reason.WRONG_AUDIENCE],
    ["an aud array with a non-string member alongside the tag", { aud: [AUD, 5] }, Reason.WRONG_AUDIENCE],
    ["a numeric aud", { aud: 5 }, Reason.WRONG_AUDIENCE],
    ["an object aud", { aud: { x: AUD } }, Reason.WRONG_AUDIENCE],
    ["an empty string aud", { aud: "" }, Reason.WRONG_AUDIENCE],
    ["an empty array aud", { aud: [] }, Reason.WRONG_AUDIENCE],
    ["expired and of the wrong audience (claims run before the time checks)", { aud: "other", exp: NOW - 100 }, Reason.WRONG_AUDIENCE],
    ["a non-numeric exp", { exp: "123" }, Reason.INVALID],
    ["a boolean exp", { exp: true }, Reason.INVALID],
    ["a non-numeric iat", { iat: "1" }, Reason.INVALID],
    ["a boolean iat", { iat: false }, Reason.INVALID],
    ["a non-numeric nbf", { nbf: "1" }, Reason.INVALID],
    ["a boolean nbf", { nbf: true }, Reason.INVALID],
    ["exp one second past", { exp: NOW - 1 }, Reason.EXPIRED],
    ["expired with the email missing", { exp: NOW - 1, email: undefined }, Reason.EXPIRED],
    ["nbf at now + 301s", { nbf: NOW + 301 }, Reason.NOT_YET_VALID],
    ["iat at now + 61s", { iat: NOW + 61 }, Reason.NOT_YET_VALID],
    ["no email", { email: undefined }, Reason.NO_EMAIL],
    ["an empty email", { email: "" }, Reason.NO_EMAIL],
    ["a blank email", { email: "  \t " }, Reason.NO_EMAIL],
    ["a numeric email", { email: 5 }, Reason.INVALID],
    ["a null email (present, not a string)", { email: null }, Reason.INVALID],
  ])("%s", async (_name, over, reason) => {
    expect(await outcome(verifier(), withClaims(over))).toBe(reason);
  });

  it.each([
    ["exp equal to now", { exp: NOW }],
    ["nbf at now + 300s", { nbf: NOW + 300 }],
    ["iat at now + 60s", { iat: NOW + 60 }],
    ["a null nbf", { nbf: null }],
    ["a fractional exp", { exp: NOW + 0.5 }],
  ])("passes %s", async (_name, over) => {
    expect(await outcome(verifier(), withClaims(over))).toBe("ok:person@example.com");
  });

  it("decides on the injected clock with zero leeway on exp", async () => {
    let now = NOW;
    const v = verifier({ clock: () => now });
    const tok = withClaims({ exp: NOW + 10 });
    expect(await outcome(v, tok)).toBe("ok:person@example.com");
    now = NOW + 10;
    expect(await outcome(v, tok)).toBe("ok:person@example.com");
    now = NOW + 11;
    expect(await outcome(v, tok)).toBe(Reason.EXPIRED);
  });
});

describe("the signing keys", () => {
  it("does no network I/O on construction", () => {
    let calls = 0;
    new AccessVerifier(TEAM, AUD, {
      fetch: () => {
        calls++;
        return Promise.reject(new Error("no"));
      },
    });
    expect(calls).toBe(0);
    expect(fetches).toBe(0);
  });

  it("fetches once and caches", async () => {
    const v = verifier();
    await v.verify(token());
    await v.verify(token());
    expect(fetches).toBe(1);
  });

  it("shares one fetch between concurrent verifies", async () => {
    const v = verifier();
    const results = await Promise.all([v.verify(token()), v.verify(token()), v.verify(token())]);
    expect(results.length).toBe(3);
    expect(fetches).toBe(1);
  });

  it("refreshes on an unknown kid once the throttle has passed", async () => {
    const v = verifier();
    expect(await outcome(v, token())).toBe("ok:person@example.com");
    serve({ body: jwksDoc(["k1", main.jwk], ["k2", second.jwk]) });
    const tok2 = token({ header: { alg: "RS256", kid: "k2" }, key: second.priv });
    expect(await outcome(v, tok2)).toBe(Reason.BAD_SIGNATURE); // still throttled, no extra fetch
    expect(fetches).toBe(1);
    throttleNow += 31;
    expect(await outcome(v, tok2)).toBe("ok:person@example.com");
    expect(fetches).toBe(2);
  });

  it("throttles a flood of distinct unknown kids to at most one extra fetch", async () => {
    const v = verifier();
    await v.verify(token());
    for (let i = 0; i < 10; i++) {
      const tok = token({ header: { alg: "RS256", kid: "unknown-" + i } });
      expect(await outcome(v, tok)).toBe(Reason.BAD_SIGNATURE);
    }
    expect(fetches).toBeLessThanOrEqual(2);
    expect(fetches).toBe(1);
  });

  it("reports an unknown kid that is still absent after a successful fetch as BAD_SIGNATURE", async () => {
    const v = verifier();
    expect(await outcome(v, token({ header: { alg: "RS256", kid: "nope" } }))).toBe(Reason.BAD_SIGNATURE);
    expect(fetches).toBe(1);
  });

  it("reports an unknown kid inside the throttle with no keys cached as KEYS_UNAVAILABLE (throttled)", async () => {
    serve({ status: 500, body: "x" });
    const v = verifier();
    expect(await outcome(v, token())).toBe(`${Reason.KEYS_UNAVAILABLE}/fetch failed`);
    expect(await outcome(v, token())).toBe(`${Reason.KEYS_UNAVAILABLE}/throttled`);
    expect(fetches).toBe(1);
  });

  it("recovers after the throttle once the certs come back", async () => {
    serve({ status: 500, body: "x" });
    const v = verifier();
    expect(await outcome(v, token())).toBe(`${Reason.KEYS_UNAVAILABLE}/fetch failed`);
    serve({ status: 200, body: jwksDoc(["k1", main.jwk]) });
    throttleNow += 31;
    expect(await outcome(v, token())).toBe("ok:person@example.com");
  });

  it("fails lazily and reports keys unavailable when the JWKS is unreachable", async () => {
    const v = verifier({ fetch: () => Promise.reject(new TypeError("connect ECONNREFUSED secret-detail")) });
    expect(await outcome(v, token())).toBe(`${Reason.KEYS_UNAVAILABLE}/fetch failed`);
  });

  it("bounds a hung certs fetch by the timeout", async () => {
    const v = verifier({ fetch: () => new Promise<Response>(() => undefined), fetchTimeoutMs: 40 });
    expect(await outcome(v, token())).toBe(`${Reason.KEYS_UNAVAILABLE}/timeout`);
  });

  it("bounds a body that never ends by the same timeout (the deadline covers the body read)", async () => {
    const hang = (): Promise<Response> =>
      Promise.resolve(new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined) }), { status: 200 }));
    const v = verifier({ fetch: hang, fetchTimeoutMs: 40 });
    expect(await outcome(v, token())).toBe(`${Reason.KEYS_UNAVAILABLE}/timeout`);
  });

  it("passes the abort signal and redirect: manual to fetch", async () => {
    let seen: RequestInit | undefined;
    const v = verifier({
      fetch: (url, init) => {
        seen = init;
        return httpsFetch(url, init);
      },
    });
    await v.verify(token());
    expect(seen?.redirect).toBe("manual");
    expect(seen?.signal instanceof AbortSignal).toBe(true);
  });

  it("treats a redirect from the certs URL as a failure", async () => {
    serve({ status: 302, body: jwksDoc(["k1", main.jwk]), headers: { location: "https://example.invalid/certs" } });
    expect(await outcome(verifier(), token())).toBe(`${Reason.KEYS_UNAVAILABLE}/fetch failed`);
    expect(fetches).toBe(1);
  });

  it("treats a non-200 response as a failure", async () => {
    serve({ status: 503, body: "busy" });
    expect(await outcome(verifier(), token())).toBe(`${Reason.KEYS_UNAVAILABLE}/fetch failed`);
  });

  it("treats a body over 1 MiB as a bad response", async () => {
    serve({ body: "x".repeat((1 << 20) + 1) });
    expect(await outcome(verifier(), token())).toBe(`${Reason.KEYS_UNAVAILABLE}/bad response`);
  });

  it.each([
    ["not JSON", "nope"],
    ["JSON without keys", "{}"],
    ["keys not a list", '{"keys":{}}'],
    ["an empty key list", '{"keys":[]}'],
    ["only a non-RSA key", '{"keys":[{"kty":"EC","kid":"k1","crv":"P-256","x":"a","y":"b"}]}'],
    ["only an RSA key with no kid", JSON.stringify({ keys: [main.jwk] })],
    ["only an RSA key with an empty kid", JSON.stringify({ keys: [{ ...main.jwk, kid: "" }] })],
    ["only an unusable RSA key", '{"keys":[{"kty":"RSA","kid":"k1","e":"AQAB"}]}'],
  ])("treats a certs body that is %s as a bad response", async (_name, body) => {
    serve({ body });
    expect(await outcome(verifier(), token())).toBe(`${Reason.KEYS_UNAVAILABLE}/bad response`);
  });

  it("skips a JWK that carries private members and keeps a valid public one", async () => {
    const priv = main.priv.export({ format: "jwk" }) as Json;
    serve({ body: JSON.stringify({ keys: [{ ...priv, kid: "k1" }, { ...second.jwk, kid: "k2" }] }) });
    const v = verifier();
    expect(await outcome(v, token())).toBe(Reason.BAD_SIGNATURE);
    expect(await outcome(v, token({ header: { alg: "RS256", kid: "k2" }, key: second.priv }))).toBe("ok:person@example.com");
  });

  it("keeps the usable RSA keys and skips the rest", async () => {
    serve({ body: JSON.stringify({ keys: [{ kty: "EC", kid: "e1" }, { ...main.jwk, kid: "k1" }, { ...main.jwk }] }) });
    expect(await outcome(verifier(), token())).toBe("ok:person@example.com");
  });
});

describe("constructor input", () => {
  it.each([
    ["a team domain off the cloudflareaccess.com suffix", "evil.example.com", AUD, "ACCESS_TEAM_DOMAIN"],
    ["an empty team domain", "", AUD, "ACCESS_TEAM_DOMAIN"],
    ["a team domain with a scheme", "https://" + TEAM, AUD, "ACCESS_TEAM_DOMAIN"],
    ["an uppercase team domain", "TEST.cloudflareaccess.com", AUD, "ACCESS_TEAM_DOMAIN"],
    ["an empty aud", TEAM, "", "ACCESS_AUD"],
  ])("refuses %s", (_name, team, aud, key) => {
    let err: unknown;
    try {
      new AccessVerifier(team, aud);
    } catch (e) {
      err = e;
    }
    expect(err instanceof ConfigError).toBe(true);
    expect((err as ConfigError).problems.some((p) => p.startsWith(key))).toBe(true);
  });

  it("names both problems when both are bad", () => {
    let err: unknown;
    try {
      new AccessVerifier("", "");
    } catch (e) {
      err = e;
    }
    expect((err as ConfigError).problems.length).toBe(2);
  });

  it("refuses non-string input", () => {
    expect(() => new AccessVerifier(undefined as unknown as string, 5 as unknown as string)).toThrow(ConfigError);
  });
});

describe("authenticate", () => {
  function capture(): { lines: string[]; log: (line: string) => void } {
    const lines: string[] = [];
    return { lines, log: (l) => lines.push(l) };
  }

  it("returns the email for a valid token and logs nothing", async () => {
    const c = capture();
    expect(await authenticate(verifier(), token(), { log: c.log })).toEqual({ ok: true, email: "person@example.com" });
    expect(c.lines).toEqual([]);
  });

  it("fails closed on a null verifier", async () => {
    const c = capture();
    expect(await authenticate(null, token(), { log: c.log })).toEqual({ ok: false, reason: Reason.INVALID });
    expect(c.lines).toEqual(["access: rejected request: reason=invalid token"]);
  });

  it("maps a verifier that throws a plain Error to INVALID", async () => {
    const c = capture();
    const bad = {
      verify: (): Promise<string> => {
        throw new Error("secret " + token());
      },
    };
    expect(await authenticate(bad, token(), { log: c.log })).toEqual({ ok: false, reason: Reason.INVALID });
    expect(c.lines).toEqual(["access: rejected request: reason=invalid token"]);
  });

  it("maps a verifier that rejects with a non-Error to INVALID", async () => {
    const bad = { verify: (): Promise<string> => Promise.reject("nope") };
    expect(await authenticate(bad, "t", { log: () => undefined })).toEqual({ ok: false, reason: Reason.INVALID });
  });

  it("keeps an AccessRejected's own reason", async () => {
    const v = { verify: (): Promise<string> => Promise.reject(new AccessRejected(Reason.EXPIRED)) };
    expect(await authenticate(v, "t", { log: () => undefined })).toEqual({ ok: false, reason: Reason.EXPIRED });
  });

  it("treats an absent token as MISSING", async () => {
    const c = capture();
    expect(await authenticate(verifier(), undefined, { log: c.log })).toEqual({ ok: false, reason: Reason.MISSING });
    expect(c.lines).toEqual(["access: rejected request: reason=missing"]);
  });

  it("logs the cause word for KEYS_UNAVAILABLE only", async () => {
    serve({ status: 500, body: "x" });
    const c = capture();
    await authenticate(verifier(), token(), { log: c.log });
    expect(c.lines).toEqual(["access: rejected request: reason=keys unavailable cause=fetch failed"]);
    const d = capture();
    const other = { verify: (): Promise<string> => Promise.reject(new AccessRejected(Reason.EXPIRED, "ignored")) };
    await authenticate(other, "t", { log: d.log });
    expect(d.lines).toEqual(["access: rejected request: reason=expired"]);
  });

  it("never logs the token, the email or a claim value", async () => {
    const c = capture();
    const secret = "very-secret-claim-value";
    const tok = withClaims({ email: "leaky@example.com", exp: NOW - 5, extra: secret });
    expect(await authenticate(verifier(), tok, { log: c.log })).toEqual({ ok: false, reason: Reason.EXPIRED });
    const text = c.lines.join("\n");
    expect(text.includes(tok)).toBe(false);
    expect(text.includes("leaky")).toBe(false);
    expect(text.includes(secret)).toBe(false);
    expect(text.includes(tok.split(".")[1] ?? "x")).toBe(false);
  });

  it("is not spoofed by crafted claims: the reason class comes from the check, not from claim text", async () => {
    const c = capture();
    const crafted = withClaims({ iss: "reason=expired\naccess: rejected request: reason=missing" });
    await authenticate(verifier(), crafted, { log: c.log });
    expect(c.lines).toEqual(["access: rejected request: reason=wrong iss"]);
  });

  it("still refuses when the logger throws", async () => {
    const r = await authenticate(null, "t", {
      log: () => {
        throw new Error("logger down");
      },
    });
    expect(r).toEqual({ ok: false, reason: Reason.INVALID });
  });

  it("defaults the logger to the console without throwing", async () => {
    const r = await authenticate(null, "t");
    expect(r.ok).toBe(false);
  });
});

describe("trust through NODE_EXTRA_CA_CERTS (compiled child entry)", () => {
  const child = (): string => {
    const p = inject("childEntries")["appplatform/tests/access_child.ts"];
    if (p === undefined) throw new Error("the access child was not compiled");
    return p;
  };

  function liveToken(): string {
    const nowS = Math.floor(Date.now() / 1000);
    return token({ payload: claims({ aud: "test-aud", exp: nowS + 3600, iat: nowS - 10 }) });
  }

  async function runChild(ca: string): Promise<string> {
    const { stdout } = await run(process.execPath, [child(), jwksUrl, liveToken()], {
      cwd: path.dirname(child()),
      env: { NODE_EXTRA_CA_CERTS: path.join(pki, ca), PATH: process.env.PATH ?? "" },
      timeout: 30_000,
    });
    return stdout.trim();
  }

  it("verifies against the https JWKS when the test CA is trusted", async () => {
    expect(await runChild("ca.crt")).toBe("ok person@example.com");
  });

  it("reports KEYS_UNAVAILABLE when an unrelated CA is trusted instead", async () => {
    expect(await runChild("other-ca.crt")).toBe(`rejected ${Reason.KEYS_UNAVAILABLE} fetch failed`);
  });
});
