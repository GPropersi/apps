// Dev entry: the real app on port 8080 (the Vite proxy target) with one fixed identity and no Cloudflare Access.
//
// It reads the dev identity variable for that identity and the usual DB_* / REDIS_* / JOBS_SECRET_FILE environment for a
// real Postgres and Redis (ACCESS_TEAM_DOMAIN and ACCESS_AUD are validated like production but never used to verify
// tokens). It never uses `run`, `createListen` or `installShutdown`. It is never built into or copied to the image
// (`tsconfig.build.json`, `.dockerignore` and the build stage's explicit COPY set), and `app/` and `appplatform/` never
// read the identity variable.
import { fileURLToPath } from "node:url";

import { serve } from "@hono/node-server";

import { consoleLog, errorClass } from "./app/log.js";
import { assemble, createRealRunDeps, type Assembled, type AssembleDeps } from "./app/run.js";
import { defaultTimer } from "./app/shutdown.js";

export const DEV_PORT = 8080;
const IDENTITY_VAR = "ACCESS_DEV_" + "EMAIL";

/** Stands in for the Access verifier: every request is the same person. */
export class FixedIdentity {
  readonly #email: string;

  constructor(email: string) {
    this.#email = email.trim().toLowerCase();
  }

  verify(_token: string): Promise<string> {
    return Promise.resolve(this.#email);
  }
}

export interface DevOptions {
  env?: Record<string, string | undefined>;
  assemble?: (deps: AssembleDeps, makeVerifier: () => FixedIdentity) => Promise<Pick<Assembled, "app">>;
  serve?: (app: Pick<Assembled, "app">["app"], port: number) => void;
  runDeps?: AssembleDeps;
}

export async function main(opts: DevOptions = {}): Promise<number> {
  const env = opts.env ?? process.env;
  const email = (env[IDENTITY_VAR] ?? "").trim();
  if (email === "") {
    consoleLog(`devserver: ${IDENTITY_VAR} is required`);
    return 1;
  }
  const build = opts.assemble ?? assemble;
  const listen =
    opts.serve ??
    ((app, port) => {
      serve({ fetch: app.fetch, port, hostname: "127.0.0.1", overrideGlobalObjects: false });
    });
  try {
    const deps = opts.runDeps ?? createRealRunDeps({ env, draining: () => false, timer: defaultTimer });
    const { app } = await build(deps, () => new FixedIdentity(email));
    listen(app, DEV_PORT);
    consoleLog(`devserver: listening on 127.0.0.1:${DEV_PORT}`);
    return 0;
  } catch (err) {
    consoleLog(`devserver: startup failed class=${errorClass(err)}`);
    return 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
