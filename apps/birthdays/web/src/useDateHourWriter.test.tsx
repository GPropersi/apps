import { act, renderHook, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Failure } from "./api";
import type { Track } from "./DetailSections";
import { useDateHourWriter } from "./useDateHourWriter";

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

type Deferred = { promise: Promise<Response>; resolve: (r: Response) => void };

function deferred(): Deferred {
  let resolve: (r: Response) => void = () => undefined;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// A fetch stub that answers each call from the next entry: a Response now, or a Deferred held until resolved.
function stubFetch(queue: (Response | Deferred)[]) {
  const f = vi.fn((_url: string, _init?: RequestInit) => {
    const next = queue.shift();
    if (next === undefined) {
      return Promise.resolve(reply({}, 500));
    }
    return next instanceof Response ? Promise.resolve(next) : next.promise;
  });
  vi.stubGlobal("fetch", f);
  return f;
}

const track: Track = (send) => send();

function setup(initial: number | null, passed = false) {
  const saved: (number | null)[] = [];
  const said: string[] = [];
  const failed: string[] = [];
  let focused = 0;
  const hook = renderHook(() => {
    const [sendHour, setSendHour] = useState<number | null>(initial);
    const passedRef = useRef(passed);
    return useDateHourWriter({
      id: 7,
      sendHour,
      passedRef,
      track,
      say: (m) => said.push(m),
      fail: (f: Failure) => {
        failed.push(f.kind);
        return "Could not save.";
      },
      onSaved: (h) => {
        saved.push(h);
        setSendHour(h);
      },
      focusSelect: () => {
        focused += 1;
      },
    });
  });
  return { ...hook, saved, said, failed, focused: () => focused };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useDateHourWriter", () => {
  it("saves a chosen hour, shows it while in flight, then adopts the server value", async () => {
    const held = deferred();
    stubFetch([held]);
    const { result, saved, said } = setup(null);
    act(() => result.current.submit(9));
    expect(result.current.shown).toBe(9);
    expect(result.current.status).toBe("Saving…");
    await act(async () => {
      held.resolve(reply({ send_hour: 9 }));
    });
    await waitFor(() => expect(result.current.status).toBe(""));
    expect(saved).toEqual([9]);
    expect(said).toEqual(["Send hour for this date saved."]);
    expect(result.current.shown).toBe(9);
  });

  it("latest wins: an hour chosen while one is in flight replaces the queue and only the last is adopted", async () => {
    const first = deferred();
    const last = deferred();
    const f = stubFetch([first, last]);
    const { result, saved } = setup(null);
    act(() => result.current.submit(9));
    act(() => result.current.submit(10));
    act(() => result.current.submit(11));
    expect(result.current.shown).toBe(11);
    await act(async () => {
      first.resolve(reply({ send_hour: 9 }));
    });
    expect(saved).toEqual([]);
    await act(async () => {
      last.resolve(reply({ send_hour: 11 }));
    });
    await waitFor(() => expect(result.current.status).toBe(""));
    expect(f.mock.calls.length).toBe(2);
    expect(String(f.mock.calls[0]?.[1]?.body)).toBe(JSON.stringify({ send_hour: 9 }));
    expect(String(f.mock.calls[1]?.[1]?.body)).toBe(JSON.stringify({ send_hour: 11 }));
    expect(saved).toEqual([11]);
    expect(result.current.shown).toBe(11);
  });

  it("reset deletes the override, focuses the select and says it is back to default", async () => {
    const f = stubFetch([new Response(null, { status: 204 })]);
    const { result, saved, said, focused } = setup(9);
    act(() => result.current.submit(null));
    expect(result.current.shown).toBeNull();
    expect(focused()).toBe(1);
    await waitFor(() => expect(result.current.status).toBe(""));
    expect(f.mock.calls[0]?.[1]?.method).toBe("DELETE");
    expect(saved).toEqual([null]);
    expect(said).toEqual(["Send hour for this date is back to default."]);
    expect(focused()).toBe(2);
  });

  it("a failure drops the queued op, reverts to the confirmed hour and sets the alert", async () => {
    const first = deferred();
    const f = stubFetch([first]);
    const { result, saved } = setup(8);
    act(() => result.current.submit(9));
    act(() => result.current.submit(10));
    await act(async () => {
      first.resolve(reply({ error: "internal" }, 500));
    });
    await waitFor(() => expect(result.current.status).toBe(""));
    expect(f.mock.calls.length).toBe(1);
    expect(saved).toEqual([]);
    expect(result.current.shown).toBe(8);
    await waitFor(() => expect(result.current.alert).toBe("Could not save."));
  });

  it("a failure after an earlier op was confirmed reverts to that confirmed hour", async () => {
    const first = deferred();
    const second = deferred();
    stubFetch([first, second]);
    const { result, saved } = setup(8);
    act(() => result.current.submit(9));
    act(() => result.current.submit(10));
    await act(async () => {
      first.resolve(reply({ send_hour: 9 }));
    });
    await act(async () => {
      second.resolve(reply({ error: "internal" }, 500));
    });
    await waitFor(() => expect(result.current.status).toBe(""));
    expect(saved).toEqual([9]);
    expect(result.current.shown).toBe(9);
  });

  it("stays silent on success when the date has already passed", async () => {
    stubFetch([reply({ send_hour: 9 })]);
    const { result, saved, said } = setup(null, true);
    act(() => result.current.submit(9));
    await waitFor(() => expect(result.current.status).toBe(""));
    expect(saved).toEqual([9]);
    expect(said).toEqual([]);
  });

  it("calls fail but shows no alert on failure when the date has already passed", async () => {
    stubFetch([reply({ error: "internal" }, 500)]);
    const { result, failed } = setup(8, true);
    act(() => result.current.submit(9));
    await waitFor(() => expect(result.current.status).toBe(""));
    expect(failed.length).toBe(1);
    expect(result.current.alert).toBe("");
  });
});
