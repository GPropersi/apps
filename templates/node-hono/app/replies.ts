// Reply helpers shared by the app layers. Every JSON error is `{"error": "<code>"}` as application/json; the plain
// fixed replies are text/plain.
import { RequestError } from "@hono/node-server";
import type { Context } from "hono";
import type { StatusCode } from "hono/utils/http-status";

import { SECURITY_HEADERS } from "../appplatform/headers.js";

export function isApiPath(path: string): boolean {
  return path === "/api" || path.startsWith("/api/");
}

export function jsonError(c: Context, status: StatusCode, code: string, headers: Record<string, string> = {}): Response {
  return c.newResponse(JSON.stringify({ error: code }), status, { "Content-Type": "application/json", ...headers });
}

export function plainReply(c: Context, status: StatusCode, text: string, headers: Record<string, string> = {}): Response {
  return c.newResponse(text, status, { "Content-Type": "text/plain; charset=utf-8", ...headers });
}

/** The Node adapter's own failures (a missing or invalid Host header) are 400 `bad_request`, anything else 500 `internal`. */
export function adapterError(err: unknown): Response {
  return err instanceof RequestError ? rawJsonError(400, "bad_request") : rawJsonError(500, "internal");
}

/** A JSON error built outside any Hono context (the Node adapter's own failures), with the security headers. */
export function rawJsonError(status: number, code: string): Response {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
  for (const [name, value] of SECURITY_HEADERS) headers.set(name, value);
  return new Response(JSON.stringify({ error: code }), { status, headers });
}
