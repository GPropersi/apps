import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import { DEV_PORT, FixedIdentity, main } from "../../devserver.js";

const IDENTITY_VAR = "ACCESS_DEV_" + "EMAIL";

describe("devserver", () => {
  it("answers every token with the one lowercased identity", async () => {
    expect(await new FixedIdentity(" Dev@Example.com ").verify("anything")).toBe("dev@example.com");
  });

  it("refuses to start without the identity variable", async () => {
    expect(await main({ env: {} })).toBe(1);
  });

  it("assembles with a fixed-identity verifier and serves on the dev port", async () => {
    let served = 0;
    let verified = "";
    const code = await main({
      env: { [IDENTITY_VAR]: "Dev@Example.com" },
      assemble: async (_deps, makeVerifier) => {
        verified = await makeVerifier().verify("t");
        return { app: new Hono() as never };
      },
      serve: (_app, port) => {
        served = port;
      },
      runDeps: {} as never,
    });
    expect(code).toBe(0);
    expect(served).toBe(DEV_PORT);
    expect(verified).toBe("dev@example.com");
  });

  it("returns 1 when assembly fails", async () => {
    const code = await main({
      env: { [IDENTITY_VAR]: "dev@example.com" },
      assemble: () => Promise.reject(new Error("no db")),
      serve: () => undefined,
      runDeps: {} as never,
    });
    expect(code).toBe(1);
  });
});
