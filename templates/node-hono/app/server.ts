// The entry: the only place that builds the drain state and a real server. It exports nothing. A startup failure logs the
// step and exits non-zero, so the deploy health check fails and the old container is restored.
import { consoleLog, errorClass } from "./log.js";
import { run, StartupError } from "./run.js";
import { createDrainState, createListen, installShutdown } from "./shutdown.js";

const drain = createDrainState();
try {
  const { server, closers } = await run({ draining: drain.draining, listen: createListen(drain) });
  installShutdown(server, closers, drain);
} catch (err) {
  consoleLog(err instanceof StartupError ? err.message : `startup: unexpected failure class=${errorClass(err)}`);
  process.exit(1);
}
