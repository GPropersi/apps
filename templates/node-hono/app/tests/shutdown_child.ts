// Test-only child entry (never built into dist/ or copied to the image): a real server built the way `server.ts` builds
// it (a recording drain around createDrainState, the real createListen on port 0, the real installShutdown) with fake
// pool and Redis closers, printing one ordered event line per step on stdout.
//
// GET /gate holds its response until the parent writes a line to stdin (no sleeps); any other path answers at once.
// A response sent while draining carries `Connection: close`, as the app's drain middleware does. argv[2] "quitfail"
// makes the fake Redis `quit()` reject, so the real `closeRedis` falls back to `disconnect()`.
import { closeRedis, type RedisLike } from "../run.js";
import { createDrainState, createListen, installShutdown } from "../shutdown.js";

const inner = createDrainState();
const drain = {
  draining: inner.draining,
  begin: () => {
    console.log("drain begun");
    inner.begin();
  },
};

const waiting: Array<() => void> = [];
process.stdin.on("data", () => {
  for (const release of waiting.splice(0)) release();
});

const server = await createListen(drain)((req, res) => {
  res.on("finish", () => {
    console.log(`response end ${req.url ?? ""}`);
  });
  const finish = (): void => {
    if (drain.draining()) res.setHeader("Connection", "close");
    res.end("done");
  };
  if (req.url === "/gate") {
    console.log("request started");
    waiting.push(finish);
    return;
  }
  finish();
}, 0);

const redis = {
  quit: () => (process.argv[2] === "quitfail" ? Promise.reject(new Error("closed")) : Promise.resolve("OK")),
  disconnect: () => {
    console.log("redis disconnect");
  },
} as unknown as RedisLike;

const closers: Array<() => Promise<void>> = [
  () => {
    console.log("pool closed");
    return Promise.resolve();
  },
  async () => {
    await closeRedis(redis);
    console.log("redis closed");
  },
];

installShutdown(server, closers, drain, { log: (l) => console.error(l) });
const address = server.address();
console.log(`ready ${typeof address === "object" && address !== null ? address.port : 0}`);
