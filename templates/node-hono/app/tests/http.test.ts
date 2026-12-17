import { describe, expect, it } from "vitest";
import { BODY_CAP } from "../../appplatform/guard.js";
import { normalizeNotifyEmail, readBody } from "../http.js";
import type { AppContext } from "../main.js";

function ctxWith(body: ReadableStream<Uint8Array> | null): AppContext {
  return { req: { raw: { body } } } as unknown as AppContext;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

describe("http", () => {
  it("readBodyReturnsTheBytesUnderTheCap", async () => {
    const got = await readBody(ctxWith(streamOf(new TextEncoder().encode("hi"))));
    expect(got === null ? -1 : got.length).toBe(2);
  });

  it("readBodyReturnsNullOverTheCap", async () => {
    const got = await readBody(ctxWith(streamOf(new Uint8Array(BODY_CAP + 1))));
    expect(got).toBe(null);
  });

  it("readBodyYieldsEmptyWhenTheStreamErrors", async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new Error("client vanished"));
      },
    });
    const got = await readBody(ctxWith(broken));
    expect(got === null ? -1 : got.length).toBe(0);
  });

  it("normalizeNotifyEmailTrimsAndLowerCases", () => {
    expect(normalizeNotifyEmail("  User@Example.TEST \n")).toBe("user@example.test");
  });
});
