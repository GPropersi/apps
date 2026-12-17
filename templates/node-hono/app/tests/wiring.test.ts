import { spawn, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";

import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { afterEach, describe, expect, inject, it } from "vitest";

import { SECURITY_HEADERS } from "../../appplatform/headers.js";
import { adapterError } from "../replies.js";

import {
  SHUTDOWN_BOUND_MS,
  clientErrorReply,
  onClientError,
  type RequestHandler,
  createDrainState,
  createHttpServer,
  createListen,
  installShutdown,
  type ShutdownProc,
  type Timer,
} from "../shutdown.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === "tests" || e.name === "dist") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (e.name.endsWith(".ts")) out.push(p);
  }
  return out;
}

class FakeProc implements ShutdownProc {
  handlers = new Map<string, () => void>();
  exits: number[] = [];
  on(signal: string, fn: () => void): void {
    this.handlers.set(signal, fn);
  }
  exit(code: number): void {
    this.exits.push(code);
  }
}

class FakeTimer {
  armed: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  timer: Timer = (fn, ms) => {
    const t = { fn, ms, cancelled: false };
    this.armed.push(t);
    return () => {
      t.cancelled = true;
    };
  };
}

class FakeServer {
  closeCb: (() => void) | null = null;
  idleClosed = 0;
  close(cb?: () => void): void {
    this.closeCb = cb ?? null;
  }
  closeIdleConnections(): void {
    this.idleClosed += 1;
  }
}

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

describe("installShutdown", () => {
  it("drains first, runs the closers in order only after drained, and exits 0", async () => {
    const proc = new FakeProc();
    const ft = new FakeTimer();
    const server = new FakeServer();
    const drain = createDrainState();
    const order: string[] = [];
    installShutdown(
      server,
      [
        () => {
          order.push("a");
          return Promise.resolve();
        },
        () => {
          order.push("b");
          return Promise.resolve();
        },
      ],
      drain,
      { proc, timer: ft.timer, log: () => undefined },
    );
    expect(drain.draining()).toBe(false);
    proc.handlers.get("SIGTERM")?.();
    expect(drain.draining()).toBe(true);
    expect(ft.armed.length).toBe(1);
    expect(ft.armed[0]?.ms).toBe(SHUTDOWN_BOUND_MS);
    expect(order).toEqual([]); // not drained yet
    server.closeCb?.();
    await flush();
    expect(order).toEqual(["a", "b"]);
    expect(proc.exits).toEqual([0]);
    expect(ft.armed[0]?.cancelled).toBe(true);
  });

  it("runs every closer after one fails, logs the class only, and exits 1", async () => {
    const proc = new FakeProc();
    const server = new FakeServer();
    const logs: string[] = [];
    let second = false;
    installShutdown(
      server,
      [
        () => Promise.reject(new TypeError("secret detail")),
        () => {
          second = true;
          return Promise.resolve();
        },
      ],
      createDrainState(),
      { proc, timer: new FakeTimer().timer, log: (l) => logs.push(l) },
    );
    proc.handlers.get("SIGINT")?.();
    server.closeCb?.();
    await flush();
    expect(second).toBe(true);
    expect(proc.exits).toEqual([1]);
    expect(logs.join("\n")).toContain("class=TypeError");
    expect(logs.join("\n")).not.toContain("secret detail");
  });

  it("exits 1 at the bound when the server never drains, and runs no closer", async () => {
    const proc = new FakeProc();
    const ft = new FakeTimer();
    const server = new FakeServer();
    let ran = false;
    installShutdown(
      server,
      [
        () => {
          ran = true;
          return Promise.resolve();
        },
      ],
      createDrainState(),
      { proc, timer: ft.timer, log: () => undefined },
    );
    proc.handlers.get("SIGTERM")?.();
    ft.armed[0]?.fn();
    server.closeCb?.(); // a late drain after the bound changes nothing
    await flush();
    expect(proc.exits).toEqual([1]);
    expect(ran).toBe(false);
  });

  it("exits 1 at the bound while a closer is pending, and starts no later closer", async () => {
    const proc = new FakeProc();
    const ft = new FakeTimer();
    const server = new FakeServer();
    let later = false;
    installShutdown(
      server,
      [
        () => new Promise<void>(() => undefined),
        () => {
          later = true;
          return Promise.resolve();
        },
      ],
      createDrainState(),
      { proc, timer: ft.timer, log: () => undefined },
    );
    proc.handlers.get("SIGTERM")?.();
    server.closeCb?.();
    await flush();
    ft.armed[0]?.fn();
    await flush();
    expect(proc.exits).toEqual([1]);
    expect(later).toBe(false);
  });

  it("ignores a second signal", () => {
    const proc = new FakeProc();
    const ft = new FakeTimer();
    const server = new FakeServer();
    installShutdown(server, [], createDrainState(), { proc, timer: ft.timer, log: () => undefined });
    proc.handlers.get("SIGTERM")?.();
    proc.handlers.get("SIGINT")?.();
    expect(ft.armed.length).toBe(1);
    expect(server.idleClosed).toBe(1);
  });
});

/** Writes `payload` to a loopback server and returns everything received until the socket closes (a reset after the
 *  reply is tolerated: the assertions run on the accumulated bytes). */
async function rawReply(handler: RequestHandler, payload: string): Promise<string> {
  const server = createHttpServer(handler, createDrainState());
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  try {
    return await new Promise<string>((resolve) => {
      const sock = net.connect(port, "127.0.0.1", () => sock.write(payload));
      let data = "";
      sock.on("data", (d) => (data += String(d)));
      sock.on("close", () => resolve(data));
      sock.on("error", () => undefined);
    });
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function fakeSocket(writable: boolean): { sock: Duplex; written: string[]; destroyed: () => number } {
  const written: string[] = [];
  let destroyed = 0;
  const sock = {
    writable,
    end: (data: string) => {
      written.push(data);
    },
    destroy: () => {
      destroyed += 1;
    },
  } as unknown as Duplex;
  return { sock, written, destroyed: () => destroyed };
}

describe("parser-level client errors", () => {
  it.each([
    ["ERR_HTTP_REQUEST_TIMEOUT", 408, "request_timeout"],
    ["HPE_HEADER_OVERFLOW", 431, "headers_too_large"],
    ["HPE_INVALID_CONTENT_LENGTH", 400, "bad_request"],
  ])("writes the JSON reply for %s through a fake socket", (code, status, error) => {
    const f = fakeSocket(true);
    onClientError(Object.assign(new Error("parser"), { code }), f.sock);
    const reply = f.written.join("");
    expect(reply.startsWith(`HTTP/1.1 ${status} `)).toBe(true);
    expect(reply).toContain(`{"error":"${error}"}`);
    const head = reply.split("\r\n\r\n")[0]?.toLowerCase() ?? "";
    for (const line of ["content-type: application/json", "cache-control: no-store", "connection: close"]) {
      expect(head).toContain(line);
    }
    for (const [name, value] of SECURITY_HEADERS) expect(head).toContain(`${name.toLowerCase()}: ${value.toLowerCase()}`);
    expect(f.destroyed()).toBe(0);
  });

  it("destroys a socket that is not writable without a reply", () => {
    const f = fakeSocket(false);
    onClientError(Object.assign(new Error("parser"), { code: "HPE_HEADER_OVERFLOW" }), f.sock);
    expect(f.written.length).toBe(0);
    expect(f.destroyed()).toBe(1);
  });

  it("answers an oversized header block with a JSON 431 from the real server", async () => {
    const reply = await rawReply(
      (_req, res) => {
        res.end("ok");
      },
      "GET / HTTP/1.1\r\nHost: x\r\nX-Big: " + "a".repeat(40_000) + "\r\n\r\n",
    );
    expect(reply.startsWith("HTTP/1.1 431")).toBe(true);
    expect(reply).toContain('{"error":"headers_too_large"}');
  });

  it("answers a request with no Host header with the adapter's JSON 400 and the security headers", async () => {
    const handler = getRequestListener(new Hono().get("/", (c) => c.text("ok")).fetch, {
      overrideGlobalObjects: false,
      errorHandler: adapterError,
    });
    const old = await rawReply(handler, "GET / HTTP/1.0\r\n\r\n");
    expect(old.startsWith("HTTP/1.1 400")).toBe(true);
    const reply = await rawReply(handler, "GET / HTTP/1.1\r\n\r\n");
    expect(reply.startsWith("HTTP/1.1 400")).toBe(true);
    expect(reply).toContain('{"error":"bad_request"}');
    expect(reply.toLowerCase()).toContain("x-content-type-options: nosniff");
    const ok = await rawReply(handler, "GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
    expect(ok.startsWith("HTTP/1.1 200")).toBe(true);
  });

  it("maps the parser codes", () => {
    expect(clientErrorReply("ERR_HTTP_REQUEST_TIMEOUT").status).toBe(408);
    expect(clientErrorReply("HPE_HEADER_OVERFLOW").status).toBe(431);
    expect(clientErrorReply("HPE_INVALID_CONTENT_LENGTH").status).toBe(400);
    expect(clientErrorReply(undefined).status).toBe(400);
  });

  it("answers a malformed request line with a JSON 400 carrying the security headers", async () => {
    const server = createHttpServer((_req, res) => {
      res.end("ok");
    }, createDrainState());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const reply = await new Promise<string>((resolve) => {
      const sock = net.connect(port, "127.0.0.1", () => sock.write("GET / HTTP/1.1\r\nContent-Length: nope\r\n\r\n"));
      let data = "";
      sock.on("data", (d) => (data += String(d)));
      sock.on("close", () => resolve(data));
      sock.on("error", () => undefined); // a reset after the reply is tolerated; the data check below decides
    }).finally(() => server.close());
    expect(reply.startsWith("HTTP/1.1 400")).toBe(true);
    expect(reply).toContain('{"error":"bad_request"}');
    expect(reply.toLowerCase()).toContain("x-content-type-options: nosniff");
  });

  it("has the whole-request bound that limits a stalled /_jobs body read", () => {
    const server = createHttpServer(() => undefined, createDrainState());
    expect(server.requestTimeout).toBe(30_000);
    expect(server.headersTimeout).toBe(5_000);
    server.close();
  });
});

const WAIT_MS = 15_000;
const spawned: Child[] = [];

// A failed expectation or a timeout must not leave a child listening.
afterEach(() => {
  for (const c of spawned.splice(0)) c.kill("SIGKILL");
});

/** A spawned compiled child: stdout lines accumulate, `waitLine` resolves on the first line matching (bounded), and
 *  `exited` resolves with the exit code. A guard timer kills a child that outlives the test. */
class Child {
  readonly proc: ChildProcess;
  stdout = "";
  stderr = "";
  readonly exited: Promise<number | null>;
  readonly #listeners = new Set<() => void>();
  readonly #guard: NodeJS.Timeout;

  constructor(entry: string, args: string[] = []) {
    this.proc = spawn(process.execPath, [entry, ...args], { env: { PATH: process.env["PATH"] ?? "" } });
    spawned.push(this);
    this.proc.stdout?.on("data", (d) => {
      this.stdout += String(d);
      for (const l of [...this.#listeners]) l();
    });
    this.proc.stderr?.on("data", (d) => (this.stderr += String(d)));
    this.#guard = setTimeout(() => this.proc.kill("SIGKILL"), 2 * WAIT_MS);
    this.exited = new Promise((resolve) => {
      this.proc.on("close", (code) => {
        clearTimeout(this.#guard);
        resolve(code);
      });
    });
  }

  lines(): string[] {
    return this.stdout.split("\n").filter((l) => l !== "");
  }

  waitLine(re: RegExp): Promise<RegExpExecArray> {
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        const m = re.exec(this.stdout);
        if (m === null) return false;
        this.#listeners.delete(check);
        clearTimeout(timer);
        resolve(m);
        return true;
      };
      const timer = setTimeout(() => {
        this.#listeners.delete(check);
        reject(new Error(`no line matching ${String(re)}; stdout=${this.stdout}`));
      }, WAIT_MS);
      if (!check()) this.#listeners.add(check);
    });
  }

  kill(signal: NodeJS.Signals): void {
    this.proc.kill(signal);
  }

  release(): void {
    this.proc.stdin?.write("go\n");
  }
}

interface Got {
  status: number;
  connection: string | undefined;
  body: string;
}

/** One request on the given agent, with the socket it used. */
function request(port: number, agent: http.Agent, path: string): { done: Promise<Got>; socket: Promise<net.Socket> } {
  let onSocket: (s: net.Socket) => void = () => undefined;
  const socket = new Promise<net.Socket>((r) => {
    onSocket = r;
  });
  const done = new Promise<Got>((resolve, reject) => {
    const req = http.get({ port, host: "127.0.0.1", path, agent }, (res) => {
      let body = "";
      res.on("data", (d) => (body += String(d)));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, connection: res.headers.connection, body }));
    });
    req.on("socket", onSocket);
    req.on("error", reject);
  });
  return { done, socket };
}

function closed(socket: net.Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (socket.destroyed) return resolve();
    const timer = setTimeout(() => reject(new Error("socket not closed")), WAIT_MS);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe("compiled children", () => {
  const entries = inject("childEntries");

  const shutdownEntry = (): string => {
    const entry = entries["app/tests/shutdown_child.ts"];
    expect(entry).toBeDefined();
    return entry ?? "";
  };

  it("a real SIGTERM drains, closes the pool then Redis and exits 0", async () => {
    const child = new Child(shutdownEntry());
    await child.waitLine(/^ready \d+$/m);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    const lines = child.lines();
    expect(lines.indexOf("drain begun")).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf("pool closed")).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf("redis closed")).toBeGreaterThan(lines.indexOf("pool closed"));
    expect(child.stderr).toContain("shutdown begun");
  });

  it("finishes an in-flight request with Connection: close, closes an idle keep-alive socket, and orders the events", async () => {
    const child = new Child(shutdownEntry());
    const port = Number((await child.waitLine(/^ready (\d+)$/m))[1]);
    const agentBusy = new http.Agent({ keepAlive: true });
    const agentIdle = new http.Agent({ keepAlive: true });
    try {
      // an idle keep-alive socket: it completes a request (awaited), then stays open until SIGTERM
      const idle = request(port, agentIdle, "/quick");
      const idleSocket = await idle.socket;
      expect((await idle.done).status).toBe(200);
      expect(idleSocket.destroyed).toBe(false);

      // a request held open by the gate
      const busy = request(port, agentBusy, "/gate");
      await child.waitLine(/^request started$/m);

      child.kill("SIGTERM");
      await child.waitLine(/^drain begun$/m);
      child.kill("SIGTERM"); // a second signal during the drain does nothing further
      await closed(idleSocket);

      child.release();
      const got = await busy.done;
      expect(got.status).toBe(200);
      expect(got.body).toBe("done");
      expect(got.connection).toBe("close");

      expect(await child.exited).toBe(0);
      const lines = child.lines();
      const end = lines.indexOf("response end /gate");
      expect(end).toBeGreaterThanOrEqual(0);
      expect(lines.indexOf("pool closed")).toBeGreaterThan(end);
      expect(lines.indexOf("redis closed")).toBeGreaterThan(lines.indexOf("pool closed"));
      expect(lines.filter((l) => l === "pool closed").length).toBe(1);
      expect(lines.filter((l) => l === "redis closed").length).toBe(1);
      expect(lines.filter((l) => l === "drain begun").length).toBe(1);
    } finally {
      agentBusy.destroy();
      agentIdle.destroy();
      child.kill("SIGKILL");
    }
  });

  it("falls back to disconnect when Redis quit rejects and still exits 0", async () => {
    const child = new Child(shutdownEntry(), ["quitfail"]);
    await child.waitLine(/^ready \d+$/m);
    child.kill("SIGTERM");
    expect(await child.exited).toBe(0);
    const lines = child.lines();
    expect(lines.indexOf("redis disconnect")).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf("redis closed")).toBeGreaterThan(lines.indexOf("redis disconnect"));
  });

  it("the production entry exits 1 naming the config step when the environment is empty", async () => {
    const entry = entries["app/server.ts"];
    expect(entry).toBeDefined();
    const child = new Child(entry ?? "");
    expect(await child.exited).toBe(1);
    expect(child.stderr).toContain("startup: config:");
    expect(child.stdout).not.toContain("ready");
  });
});

/** One GET against a loopback server, resolving after the response is fully read. */
function get(port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    http
      .get({ port, host: "127.0.0.1", path: "/", agent: false }, (res) => {
        res.resume();
        res.on("end", resolve);
      })
      .on("error", reject);
  });
}

describe("response finish hook", () => {
  async function idleCloses(beginDrain: boolean): Promise<number> {
    const drain = createDrainState();
    const server = createHttpServer((_req, res) => {
      res.end("ok");
    }, drain);
    let closes = 0;
    const real = server.closeIdleConnections.bind(server);
    server.closeIdleConnections = () => {
      closes += 1;
      real();
    };
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      if (beginDrain) drain.begin();
      await get(port);
      await flush();
      return closes; // read before `server.close()`, which calls closeIdleConnections itself
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  it("closes idle connections after each response only while draining", async () => {
    expect(await idleCloses(true)).toBeGreaterThanOrEqual(1);
    expect(await idleCloses(false)).toBe(0);
  });

  it("createListen reads the drain it was given, not another one", async () => {
    const mine = createDrainState();
    const other = createDrainState();
    other.begin();
    const server = await createListen(mine)((_req, res) => {
      res.end("ok");
    }, 0);
    let closes = 0;
    const real = server.closeIdleConnections.bind(server);
    server.closeIdleConnections = () => {
      closes += 1;
      real();
    };
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    try {
      await get(port);
      await flush();
      expect(closes).toBe(0);
      mine.begin();
      await get(port);
      await flush();
      expect(closes).toBeGreaterThanOrEqual(1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("production wiring", () => {
  const count = (text: string, needle: string): number => text.split(needle).length - 1;

  it("server.ts owns one drain state and hands the same one to every reader and the owner", () => {
    const text = readFileSync(path.join(root, "app", "server.ts"), "utf8");
    expect(count(text, "createDrainState(")).toBe(1);
    expect(count(text, "draining: drain.draining")).toBe(1);
    expect(count(text, "createListen(drain)")).toBe(1);
    expect(count(text, "installShutdown(server, closers, drain)")).toBe(1);
  });

  it("run.ts listens once through the injected listen and never builds a server itself", () => {
    const text = readFileSync(path.join(root, "app", "run.ts"), "utf8");
    expect(count(text, "await listen(handler, LISTEN_PORT)")).toBe(1);
    expect(text.includes("createServer(")).toBe(false);
    expect(count(text, "assemble(d)")).toBe(1);
  });
});

describe("layout", () => {
  it("never reads the dev identity variable from app/ or appplatform/", () => {
    const needle = "ACCESS_DEV_" + "EMAIL";
    const hits = [...sourceFiles(path.join(root, "app")), ...sourceFiles(path.join(root, "appplatform"))].filter((f) =>
      readFileSync(f, "utf8").includes(needle),
    );
    expect(hits.length).toBe(0);
  });

  it("keeps the dev server out of the build config and the image context", () => {
    const build = readFileSync(path.join(root, "tsconfig.build.json"), "utf8");
    expect(build).toContain('"devserver.ts"');
    const ignore = readFileSync(path.join(root, ".dockerignore"), "utf8").split("\n");
    for (const entry of ["devserver.ts", "tsconfig.children.json", "**/tests"]) expect(ignore.includes(entry)).toBe(true);
  });

  it("calls assertZone from the startup sequence", () => {
    expect(readFileSync(path.join(root, "app", "run.ts"), "utf8")).toContain("assertZone()");
  });
});
