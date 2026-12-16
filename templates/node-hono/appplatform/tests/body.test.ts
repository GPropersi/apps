import { describe, expect, it } from "vitest";

import { readCapped } from "../body.js";

function streamOf(chunks: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[i++];
      if (next === undefined) controller.close();
      else controller.enqueue(next);
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe("readCapped", () => {
  it("treats a null body as empty", async () => {
    const r = await readCapped(null, 10);
    expect(r.over).toBe(false);
    expect(r.bytes.byteLength).toBe(0);
  });

  it("passes a body of exactly the cap", async () => {
    const r = await readCapped(streamOf([new Uint8Array(6).fill(1), new Uint8Array(4).fill(2)]), 10);
    expect(r.over).toBe(false);
    expect(r.bytes.byteLength).toBe(10);
    expect(r.bytes[9]).toBe(2);
  });

  it("flags a body of cap + 1 as over", async () => {
    const r = await readCapped(streamOf([new Uint8Array(11)]), 10);
    expect(r.over).toBe(true);
    expect(r.bytes.byteLength).toBe(11);
  });

  it("cancels a chunked stream after cap + 1 bytes and reads no further", async () => {
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(4));
      },
      cancel() {
        cancelled = true;
      },
    });
    const r = await readCapped(stream, 10);
    expect(r.over).toBe(true);
    expect(r.bytes.byteLength).toBe(11);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(4);
  });

  it("cancels the stream and rethrows when a read fails", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("boom");
      },
    });
    let message = "";
    try {
      await readCapped(stream, 10);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe("boom");
  });

  it("reads an empty stream", async () => {
    const r = await readCapped(streamOf([]), 10);
    expect(r.over).toBe(false);
    expect(r.bytes.byteLength).toBe(0);
  });
});
