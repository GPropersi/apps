/**
 * Cloudflare Access login-token verification (port of fastapi-react appplatform/access.py).
 *
 * `AccessVerifier.verify` accepts only RS256 tokens signed by a key in the team's certs, for this application's
 * audience and issuer, still current, with an email. Every refusal is an `AccessRejected` carrying a `Reason` class,
 * and the class is the only detail ever logged: never the token, a claim value or the email. The certs are fetched
 * lazily, and a refetch for an unknown key id is throttled so a flood of random ids cannot become a flood of requests
 * to Cloudflare.
 *
 * `jose` verifies the signature only. The payload is parsed and every claim is checked by hand, in the order of
 * access.py, so no `jose` message or claim text can pick the Reason.
 */

import { createPublicKey } from "node:crypto";
import type { webcrypto } from "node:crypto";

import { compactVerify, importJWK } from "jose";
import type { CompactJWSHeaderParameters } from "jose";

import { readCapped } from "./body.js";
import { ConfigError } from "./config.js";

export const HEADER = "cf-access-jwt-assertion";
export const UNAUTHENTICATED_BODY = '{"error":"unauthenticated"}';
export const UNAUTHENTICATED_CONTENT_TYPE = "application/json";

export const FETCH_TIMEOUT_MS = 10_000; // bounds a whole certs fetch, body included
export const IAT_LEEWAY_S = 60; // seconds a token's iat may be ahead of this host's clock
export const NBF_LEEWAY_S = 300; // seconds a token's nbf may be ahead (go-oidc's allowance)
export const MIN_REFETCH_S = 30; // seconds between certs requests
const MAX_JWKS_BYTES = 1 << 20;

/** A key `jose` can verify with (the tsconfig lib has no DOM types, so the type comes from node:crypto). */
type SigningKey = webcrypto.CryptoKey;

const TEAM_RE = /^[a-z0-9-]+\.cloudflareaccess\.com$/;

/** Why a request was refused. The value is the log text. */
export const Reason = {
  MISSING: "missing",
  BAD_SIGNATURE: "bad signature",
  EXPIRED: "expired",
  NOT_YET_VALID: "not yet valid",
  WRONG_ISSUER: "wrong iss",
  WRONG_AUDIENCE: "wrong aud",
  NO_EMAIL: "no email",
  KEYS_UNAVAILABLE: "keys unavailable",
  INVALID: "invalid token",
} as const;
export type Reason = (typeof Reason)[keyof typeof Reason];

/** A refused token. `cause` is a fixed word, set only for KEYS_UNAVAILABLE (why the certs could not be had). */
export class AccessRejected extends Error {
  readonly reason: Reason;
  override readonly cause?: string;

  constructor(reason: Reason, cause = "") {
    super("access: " + reason);
    this.name = "AccessRejected";
    this.reason = reason;
    if (cause !== "") this.cause = cause;
  }
}

class FetchFailed extends Error {
  readonly word: string;

  constructor(word: string) {
    super(word);
    this.word = word;
  }
}

/** `jose` error codes on the signature step that are a bad signature; every other code is INVALID (fail closed). */
const SIGNATURE_CODES: ReadonlySet<string> = new Set([
  "ERR_JWS_SIGNATURE_VERIFICATION_FAILED",
  "ERR_JOSE_ALG_NOT_ALLOWED",
  "ERR_JWS_INVALID",
]);

function classifyJose(err: unknown): Reason {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === "string" && SIGNATURE_CODES.has(code) ? Reason.BAD_SIGNATURE : Reason.INVALID;
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export interface AccessOptions {
  fetch?: FetchFn;
  /** Seconds since the epoch, as JWT `exp`, `nbf` and `iat` are. */
  clock?: () => number;
  /** Test seams, never fed from the environment. */
  jwksUrl?: string;
  throttleClock?: () => number;
  fetchTimeoutMs?: number;
  keyResolver?: (header: CompactJWSHeaderParameters) => SigningKey | Promise<SigningKey>;
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Validates Cf-Access-Jwt-Assertion values for one Access team domain and application audience tag. */
export class AccessVerifier {
  private readonly aud: string;
  private readonly issuer: string;
  private readonly jwksUrl: string;
  private readonly fetchFn: FetchFn;
  private readonly clock: () => number;
  private readonly throttleClock: () => number;
  private readonly timeoutMs: number;
  private readonly keyResolver: AccessOptions["keyResolver"];
  private keys = new Map<string, SigningKey>();
  private lastFetch: number | null = null;
  private inflight: Promise<void> | null = null;

  /** Construction does no network I/O. */
  constructor(teamDomain: string, aud: string, opts: AccessOptions = {}) {
    const problems: string[] = [];
    if (typeof teamDomain !== "string" || !TEAM_RE.test(teamDomain)) {
      problems.push("ACCESS_TEAM_DOMAIN is missing or invalid");
    }
    if (typeof aud !== "string" || aud === "") problems.push("ACCESS_AUD is missing");
    if (problems.length > 0) throw new ConfigError(problems);
    this.aud = aud;
    this.issuer = "https://" + teamDomain;
    this.jwksUrl = opts.jwksUrl ?? this.issuer + "/cdn-cgi/access/certs";
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.clock = opts.clock ?? (() => Date.now() / 1000);
    this.throttleClock = opts.throttleClock ?? (() => performance.now() / 1000);
    this.timeoutMs = opts.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
    this.keyResolver = opts.keyResolver;
  }

  /** Return the lowercased, trimmed email of a valid token, or throw AccessRejected. */
  async verify(token: string): Promise<string> {
    if (!token) throw new AccessRejected(Reason.MISSING);
    const parts = token.split(".");
    if (parts.length !== 3) throw new AccessRejected(Reason.BAD_SIGNATURE);
    const header = parseSegment(parts[0] ?? "");
    if (header === null) throw new AccessRejected(Reason.BAD_SIGNATURE);
    const kid = header.kid;
    if (header.alg !== "RS256" || typeof kid !== "string" || kid === "") {
      throw new AccessRejected(Reason.BAD_SIGNATURE);
    }

    let key: SigningKey | null;
    try {
      key = await this.keyFor(kid);
    } catch (e) {
      if (e instanceof FetchFailed) throw new AccessRejected(Reason.KEYS_UNAVAILABLE, e.word);
      throw e;
    }
    if (key === null) throw new AccessRejected(Reason.BAD_SIGNATURE);

    let payload: Uint8Array;
    try {
      const resolve = this.keyResolver;
      const result = await compactVerify(token, async (h) => (resolve ? resolve(h) : key), { algorithms: ["RS256"] });
      payload = result.payload;
    } catch (e) {
      throw new AccessRejected(classifyJose(e));
    }

    const claims = decodeObject(payload);
    if (claims === null) throw new AccessRejected(Reason.BAD_SIGNATURE);
    return this.checkClaims(claims);
  }

  private checkClaims(claims: Json): string {
    // Required claims: absent or JSON null both count as missing; the first missing one decides.
    const missing: [string, Reason][] = [
      ["exp", Reason.INVALID],
      ["iat", Reason.NOT_YET_VALID],
      ["iss", Reason.WRONG_ISSUER],
      ["aud", Reason.WRONG_AUDIENCE],
    ];
    for (const [name, reason] of missing) {
      if (claims[name] === undefined || claims[name] === null) throw new AccessRejected(reason);
    }
    if (claims.iss !== this.issuer) throw new AccessRejected(Reason.WRONG_ISSUER);
    const aud = claims.aud;
    const audiences = typeof aud === "string" ? [aud] : Array.isArray(aud) ? aud : null;
    if (audiences === null || !audiences.every((a) => typeof a === "string") || !audiences.includes(this.aud)) {
      throw new AccessRejected(Reason.WRONG_AUDIENCE);
    }

    // Time claims are checked here against the injected clock, with go-oidc's tolerances.
    const { exp, iat, nbf } = claims;
    if (!isNumber(exp) || !isNumber(iat) || (nbf !== undefined && nbf !== null && !isNumber(nbf))) {
      throw new AccessRejected(Reason.INVALID);
    }
    const now = this.clock();
    if (!(now <= exp)) throw new AccessRejected(Reason.EXPIRED);
    if (isNumber(nbf) && !(nbf <= now + NBF_LEEWAY_S)) throw new AccessRejected(Reason.NOT_YET_VALID);
    if (!(iat <= now + IAT_LEEWAY_S)) throw new AccessRejected(Reason.NOT_YET_VALID);

    // Absent counts as empty (NO_EMAIL); a present non-string, JSON null included, is INVALID (access.py:186-188).
    const email = claims.email === undefined ? "" : claims.email;
    if (typeof email !== "string") throw new AccessRejected(Reason.INVALID);
    const clean = email.trim().toLowerCase();
    if (clean === "") throw new AccessRejected(Reason.NO_EMAIL);
    return clean;
  }

  /** The cached key for kid, refetching the certs at most once per 30s. null when kid stays unknown. */
  private async keyFor(kid: string): Promise<SigningKey | null> {
    const cached = this.keys.get(kid);
    if (cached !== undefined) return cached;
    if (this.inflight === null) {
      const now = this.throttleClock();
      if (this.lastFetch !== null && now - this.lastFetch < MIN_REFETCH_S) {
        // With keys cached, a throttled unknown kid is simply an unknown key.
        if (this.keys.size > 0) return null;
        throw new FetchFailed("throttled");
      }
      this.lastFetch = now;
      this.inflight = this.fetchKeys()
        .then((keys) => {
          this.keys = keys;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    await this.inflight;
    return this.keys.get(kid) ?? null;
  }

  /** One certs request, bounded in total (body read included). Failures carry a fixed cause word, never library text. */
  private async fetchKeys(): Promise<Map<string, SigningKey>> {
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort();
        reject(new FetchFailed("timeout"));
      }, this.timeoutMs);
    });
    const work = this.request(ac.signal);
    work.catch(() => undefined);
    try {
      return parseKeys(await Promise.race([work, deadline]));
    } finally {
      clearTimeout(timer);
    }
  }

  private async request(signal: AbortSignal): Promise<Uint8Array> {
    try {
      const resp = await this.fetchFn(this.jwksUrl, {
        method: "GET",
        redirect: "manual",
        signal,
        headers: { Accept: "application/json", "Accept-Encoding": "identity" },
      });
      if (resp.status !== 200) {
        await resp.body?.cancel().catch(() => undefined);
        throw new FetchFailed("fetch failed");
      }
      const { bytes, over } = await readCapped(resp.body, MAX_JWKS_BYTES);
      if (over) throw new FetchFailed("bad response");
      return bytes;
    } catch (e) {
      if (e instanceof FetchFailed) throw e;
      throw new FetchFailed(signal.aborted ? "timeout" : "fetch failed");
    }
  }
}

function b64urlJson(segment: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return undefined;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(segment, "base64url")));
  } catch {
    return undefined;
  }
}

function parseSegment(segment: string): Json | null {
  const v = b64urlJson(segment);
  return isObject(v) ? v : null;
}

function decodeObject(bytes: Uint8Array): Json | null {
  try {
    const v: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

async function parseKeys(body: Uint8Array): Promise<Map<string, SigningKey>> {
  let raw: unknown[];
  try {
    const doc: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    const list = isObject(doc) ? doc.keys : undefined;
    if (!Array.isArray(list)) throw new TypeError("keys");
    raw = list;
  } catch {
    throw new FetchFailed("bad response");
  }
  const keys = new Map<string, SigningKey>();
  for (const jwk of raw) {
    try {
      if (!isObject(jwk) || jwk.kty !== "RSA" || typeof jwk.kid !== "string" || jwk.kid === "") continue;
      if ("d" in jwk) continue; // a certs document carries public keys only
      // importJWK defers some key errors to first use; node:crypto rejects an unusable RSA key here, so it is skipped.
      createPublicKey({ key: jwk as never, format: "jwk" });
      const key: unknown = await importJWK(jwk as never, "RS256");
      if (!(key instanceof Uint8Array)) keys.set(jwk.kid, key as SigningKey);
    } catch {
      continue;
    }
  }
  if (keys.size === 0) throw new FetchFailed("bad response");
  return keys;
}

export type AuthResult = { ok: true; email: string } | { ok: false; reason: Reason };

/**
 * The request-level check, never throwing: the verified email, or the Reason after logging its class. A missing
 * verifier or any unexpected error refuses (fail closed). The token and email are never logged.
 */
export async function authenticate(
  verifier: { verify(token: string): Promise<string> } | null,
  token: string | undefined,
  opts: { log?: (line: string) => void } = {},
): Promise<AuthResult> {
  const log = opts.log ?? ((line: string) => console.warn(line));
  const refuse = (reason: Reason, cause = ""): AuthResult => {
    const suffix = reason === Reason.KEYS_UNAVAILABLE && cause !== "" ? ` cause=${cause}` : "";
    try {
      log(`access: rejected request: reason=${reason}${suffix}`);
    } catch {
      // a failing logger never turns a refusal into an acceptance
    }
    return { ok: false, reason };
  };
  if (verifier === null) return refuse(Reason.INVALID);
  try {
    return { ok: true, email: await verifier.verify(token ?? "") };
  } catch (e) {
    if (e instanceof AccessRejected) return refuse(e.reason, e.cause ?? "");
    return refuse(Reason.INVALID);
  }
}
