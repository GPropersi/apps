/** The one streaming body reader: at most `cap + 1` bytes are read, then the stream is cancelled. */

export interface CappedBody {
  bytes: Uint8Array;
  /** True when the body is longer than `cap`; `bytes` then holds the first `cap + 1` bytes only. */
  over: boolean;
}

/** Read a body of at most `cap` bytes. A null body is empty. A longer body is cancelled after `cap + 1` bytes. */
export async function readCapped(stream: ReadableStream<Uint8Array> | null, cap: number): Promise<CappedBody> {
  if (stream === null) return { bytes: new Uint8Array(0), over: false };
  const limit = cap + 1;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const room = limit - total;
      const part = value.byteLength > room ? value.subarray(0, room) : value;
      chunks.push(part);
      total += part.byteLength;
    }
    if (total >= limit) {
      await reader.cancel().catch(() => undefined);
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined);
    throw e;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return { bytes, over: total > cap };
}
