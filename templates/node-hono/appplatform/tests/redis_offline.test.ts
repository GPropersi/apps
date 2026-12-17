// The real newRedis client with no external Redis: a RESP stub on loopback stands in for the server. The stub records
// command NAMES (the reconnecting client sends its own handshake, so raw bytes are never counted).
import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EnqueueError, Enqueuer, newRedis } from "../enqueue.js";
import type { Redis } from "ioredis";

// The reconnect backoff can take a couple of seconds; keep the test timeout above waitFor's own bound (15s) so a
// failure names the step it waited on.
vi.setConfig({ testTimeout: 20_000 });

const HOST = "127.0.0.1";

class RespStub {
  readonly commands: string[] = [];
  /** Command names whose next arrival drops the connection without a reply. */
  readonly dropNext = new Set<string>();
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();

  async start(port: number): Promise<void> {
    const server = createServer((sock) => {
      this.sockets.add(sock);
      sock.on("close", () => this.sockets.delete(sock));
      sock.on("error", () => {});
      let buf = Buffer.alloc(0);
      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        for (;;) {
          const parsed = parseArray(buf);
          if (parsed === null) return;
          buf = buf.subarray(parsed.used);
          const name = (parsed.args[0] ?? "").toUpperCase();
          this.commands.push(name);
          if (this.dropNext.delete(name)) {
            sock.destroy(); // the command was received but never answered: it is in flight when the link drops
            return;
          }
          sock.write(reply(name));
        }
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, HOST, () => resolve());
    });
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    const server = this.server;
    if (server === undefined) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function reply(name: string): string {
  switch (name) {
    case "INFO":
      return "$9\r\nloading:0\r\n";
    case "LLEN":
      return ":0\r\n";
    case "LPUSH":
      return ":1\r\n";
    default:
      return "+OK\r\n"; // AUTH, CLIENT and anything else the handshake sends
  }
}

/** Parse one RESP array of bulk strings off the front of `buf`; null when it is not complete yet. */
function parseArray(buf: Buffer): { args: string[]; used: number } | null {
  let pos = 0;
  const line = (): string | null => {
    const end = buf.indexOf("\r\n", pos);
    if (end < 0) return null;
    const s = buf.toString("utf8", pos, end);
    pos = end + 2;
    return s;
  };
  const head = line();
  if (head === null || !head.startsWith("*")) return null;
  const n = Number(head.slice(1));
  const args: string[] = [];
  for (let i = 0; i < n; i++) {
    const lenLine = line();
    if (lenLine === null || !lenLine.startsWith("$")) return null;
    const len = Number(lenLine.slice(1));
    if (buf.length < pos + len + 2) return null;
    args.push(buf.toString("utf8", pos, pos + len));
    pos += len + 2;
  }
  return { args, used: pos };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, HOST, () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const GUARD = Symbol("guard");

describe("redis offline", () => {
  const stubs: RespStub[] = [];
  const clients: Redis[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) c.disconnect();
    for (const s of stubs.splice(0)) await s.stop();
  });

  function client(port: number): Redis {
    const c = newRedis({ redisHost: HOST, redisPort: port, redisUser: "u", redisPassword: "p" }, { log: () => {} });
    clients.push(c);
    return c;
  }

  async function failFast(c: Redis): Promise<void> {
    const e = new Enqueuer(c, "myapp:", ["add-note"]);
    let timer: NodeJS.Timeout | undefined;
    // The guard exists only to fail the test; it is not a performance assertion.
    const guard = new Promise<typeof GUARD>((resolve) => {
      timer = setTimeout(() => resolve(GUARD), 1000);
    });
    const outcome = await Promise.race([e.enqueue("add-note").then(() => "resolved" as const, (err: unknown) => err), guard]);
    clearTimeout(timer);
    expect(outcome === GUARD).toBe(false);
    expect(outcome instanceof Error).toBe(true);
    // A transport refusal from the client, not one of the enqueuer's own refusals.
    expect(outcome instanceof EnqueueError).toBe(false);
  }

  it("offline enqueue rejects at once and nothing is replayed after the reconnect", async () => {
    const port = await freePort();
    const c = client(port);
    await expect(c.connect()).rejects.toThrow();
    await failFast(c);

    const stub = new RespStub();
    stubs.push(stub);
    await stub.start(port);
    await waitFor(() => c.status === "ready", "the client to reconnect");
    expect(stub.commands.includes("INFO") || stub.commands.includes("AUTH")).toBe(true);
    expect(stub.commands.includes("LLEN")).toBe(false);
    expect(stub.commands.includes("LPUSH")).toBe(false);
  });

  it("an in-flight lpush is rejected on reconnect and never re-sent", async () => {
    const port = await freePort();
    const stub = new RespStub();
    stubs.push(stub);
    await stub.start(port);
    const c = client(port);
    await c.connect();
    await waitFor(() => c.status === "ready", "the client to be ready");

    stub.dropNext.add("LPUSH");
    const err = await new Enqueuer(c, "myapp:", ["add-note"]).enqueue("add-note").then(
      () => null,
      (e: unknown) => e,
    );
    expect(err instanceof Error).toBe(true);
    expect(err instanceof EnqueueError).toBe(false);
    // The client reconnects and heals, yet the dropped LPUSH is never replayed.
    await waitFor(() => c.status === "ready", "the client to reconnect");
    expect(stub.commands.filter((n) => n === "LPUSH").length).toBe(1);
  });

  it("late listener heals and a later enqueue succeeds", async () => {
    const port = await freePort();
    const c = client(port);
    await expect(c.connect()).rejects.toThrow();

    const stub = new RespStub();
    stubs.push(stub);
    await stub.start(port);
    await waitFor(() => c.status === "ready", "the client to reconnect");

    const id = await new Enqueuer(c, "myapp:", ["add-note"]).enqueue("add-note", { a: 1 });
    expect(id.length).toBe(26);
    expect(stub.commands.filter((n) => n === "LLEN" || n === "LPUSH").join(",")).toBe("LLEN,LPUSH");
  });
});
