// The HTTP server, its drain state and the signal-driven shutdown. Importing this module starts nothing: `server.ts`
// is the one entry that builds a server and installs the handlers.
//
// Drain state: one object, one owner. `createDrainState()` is called once in production (`server.ts`); the state holds
// the only copy of the flag. `begin()` has exactly one caller (`installShutdown`'s signal handler); `draining()` has
// exactly two readers (the `Connection: close` middleware through `Deps.draining`, and the response-`finish` hook in
// `createHttpServer`).
import http from "node:http";
import type { Duplex } from "node:stream";

import { SECURITY_HEADERS } from "../appplatform/headers.js";
import { consoleLog, errorClass, type Log } from "./log.js";

/** Arms a timer and returns its cancel function (`setTimeout` by default; tests inject their own). */
export type Timer = (fn: () => void, ms: number) => () => void;

export const defaultTimer: Timer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  return () => {
    clearTimeout(handle);
  };
};

export type RequestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>;

/** Resolves once the server is listening. */
export type Listen = (handler: RequestHandler, port: number) => Promise<http.Server>;

export const SHUTDOWN_BOUND_MS = 10_000;
// Mirrors go-react's http.Server: header read 5s, whole request 30s, keep-alive idle 120s. The whole-request bound is
// also what bounds a stalled `/_jobs` body read.
export const HEADERS_TIMEOUT_MS = 5_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const KEEP_ALIVE_TIMEOUT_MS = 120_000;

export interface DrainState {
  draining(): boolean;
  begin(): void;
}

export function createDrainState(): DrainState {
  let draining = false;
  return {
    draining: () => draining,
    begin: () => {
      draining = true;
    },
  };
}

const REASONS: Record<number, string> = { 400: "Bad Request", 408: "Request Timeout", 431: "Request Header Fields Too Large" };

/** What the parser-level error code maps to; everything unknown (a malformed Content-Length included) is 400. */
export function clientErrorReply(code: unknown): { status: number; error: string } {
  if (code === "ERR_HTTP_REQUEST_TIMEOUT") return { status: 408, error: "request_timeout" };
  if (code === "HPE_HEADER_OVERFLOW") return { status: 431, error: "headers_too_large" };
  return { status: 400, error: "bad_request" };
}

/** Node's parser rejected the request before Hono ran: answer a JSON reply with the security headers, then end. */
export function onClientError(err: Error, socket: Duplex): void {
  if (!socket.writable) {
    socket.destroy();
    return;
  }
  const { status, error } = clientErrorReply((err as { code?: unknown }).code);
  const body = JSON.stringify({ error });
  const lines = [
    `HTTP/1.1 ${status} ${REASONS[status] ?? "Bad Request"}`,
    "Content-Type: application/json",
    "Cache-Control: no-store",
    "Connection: close",
    `Content-Length: ${Buffer.byteLength(body)}`,
    ...SECURITY_HEADERS.map(([name, value]) => `${name}: ${value}`),
  ];
  socket.end(lines.join("\r\n") + "\r\n\r\n" + body);
}

/** The real http server (timeouts, the `clientError` handler and the response-`finish` hook), without listening. */
export function createHttpServer(handler: RequestHandler, drain: DrainState): http.Server {
  const server = http.createServer(
    {
      headersTimeout: HEADERS_TIMEOUT_MS,
      requestTimeout: REQUEST_TIMEOUT_MS,
      keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
      // Node's own reply to a request with no Host header is a bare 400 without the JSON body or security headers. With
      // the check off, the adapter's "Missing host header" RequestError answers the JSON 400 (see `adapterError`), so the
      // handler given here MUST be the adapter (or reject a missing Host itself).
      requireHostHeader: false,
    },
    (req, res) => {
      // A keep-alive socket that goes idle mid-drain is closed now instead of waiting out keepAliveTimeout.
      res.once("finish", () => {
        if (drain.draining()) server.closeIdleConnections();
      });
      return handler(req, res);
    },
  );
  server.on("clientError", onClientError);
  return server;
}

export function createListen(drain: DrainState): Listen {
  return (handler, port) =>
    new Promise<http.Server>((resolve, reject) => {
      const server = createHttpServer(handler, drain);
      server.once("error", reject);
      server.listen(port, () => {
        server.off("error", reject);
        resolve(server);
      });
    });
}

/** The `process` stand-in: signals in, exit out. */
export interface ShutdownProc {
  on(signal: "SIGTERM" | "SIGINT", fn: () => void): unknown;
  exit(code: number): void;
}

export interface ShutdownServer {
  close(cb?: (err?: Error) => void): unknown;
  closeIdleConnections(): void;
}

export interface ShutdownOptions {
  proc?: ShutdownProc;
  timer?: Timer;
  log?: Log;
}

/**
 * SIGTERM and SIGINT drain first, then close, all within a 10s bound. The first signal calls `drain.begin()`, arms one
 * timer and stops accepting connections; "drained" is the `server.close()` callback. Only then do the closers run, in
 * order. A closer that rejects is logged by class and the rest still run; the exit is 0 when every closer succeeded and
 * 1 otherwise. A timer that fires first (or while a closer is still pending) exits 1 and no closer that has not
 * started ever runs. A later signal does nothing, and `proc.exit` is called at most once.
 */
export function installShutdown(
  server: ShutdownServer,
  closers: ReadonlyArray<() => Promise<void>>,
  drain: DrainState,
  opts: ShutdownOptions = {},
): void {
  const proc: ShutdownProc = opts.proc ?? process;
  const timer = opts.timer ?? defaultTimer;
  const log = opts.log ?? consoleLog;
  let started = false;
  let exited = false;
  let cancelTimer: () => void = () => undefined;

  const exit = (code: number): void => {
    if (exited) return;
    exited = true;
    proc.exit(code);
  };

  const runClosers = async (): Promise<void> => {
    let failed = false;
    for (const close of closers) {
      if (exited) return; // the timer won: nothing that has not started runs
      try {
        await close();
      } catch (err) {
        failed = true;
        log(`shutdown closer failed class=${errorClass(err)}`);
      }
    }
    cancelTimer();
    exit(failed ? 1 : 0);
  };

  const onSignal = (): void => {
    if (started) return;
    started = true;
    drain.begin();
    cancelTimer = timer(() => {
      log("shutdown timeout");
      exit(1);
    }, SHUTDOWN_BOUND_MS);
    log("shutdown begun");
    server.close(() => {
      if (!exited) void runClosers();
    });
    server.closeIdleConnections();
  };

  proc.on("SIGTERM", onSignal);
  proc.on("SIGINT", onSignal);
}
