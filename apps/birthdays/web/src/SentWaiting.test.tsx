import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SentBatch } from "./api";
import { failureText } from "./messages";
import { SentWaiting } from "./SentWaiting";
import { withEmptyCopyLists } from "./test-helpers";
import type { SentInfo } from "./useSent";

// Lets a test trigger a refetch of the hook the section owns and call remove on it.
const capture = vi.hoisted(() => ({ refetch: null as null | (() => Promise<void>), remove: null as null | ((id: number) => void) }));
vi.mock("./useSent", async (importOriginal) => {
  const real = await importOriginal<{ useSent: () => SentInfo }>();
  return {
    ...real,
    useSent: () => {
      const v = real.useSent();
      capture.refetch = v.refetch;
      capture.remove = v.remove;
      return v;
    },
  };
});

type Handler = (init?: RequestInit) => Response | Promise<Response>;

const JSON_CT = { "Content-Type": "application/json" };
const STALE = "That send is no longer available.";
const JO = "jo@example.test";
const AL = "al@example.test";
const LIST_KEY = "GET /api/birthdays/sent";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
function html(status: number): Response {
  return new Response("<html>edge</html>", { status, headers: { "Content-Type": "text/html" } });
}
function noContent(): Response {
  return new Response(null, { status: 204 });
}
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let calls: string[] = [];
let inits: Record<string, RequestInit | undefined> = {};
function stub(routes: Record<string, Handler>) {
  calls = [];
  inits = {};
  const table = withEmptyCopyLists(routes);
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      inits[key] = init;
      const h = table[key];
      return Promise.resolve(h ? h(init) : html(404));
    }),
  );
}
function count(key: string): number {
  return calls.filter((c) => c === key).length;
}

function sentRow(id: number, email: string, n: number, over: Partial<SentBatch> = {}): SentBatch {
  return { id, email, link: false, created_at: "2026-12-24T12:00:00", count: n, ...over };
}
const delKey = (id: number) => `DELETE /api/birthdays/sent/${id}`;

// Manual animation frames: nothing runs until flush().
function manualFrames() {
  const queue: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    queue.push(cb);
    return queue.length;
  });
  return () =>
    act(() => {
      for (const cb of queue.splice(0)) {
        cb(0);
      }
    });
}

const detailsEl = () => document.querySelector("details.sent") as HTMLDetailsElement;
const summaryEl = () => document.querySelector("details.sent > summary") as HTMLElement;
const statusText = () => screen.getByTestId("sent-status").textContent ?? "";
const cancelName = (n: number, email: string) => `Cancel the send of ${n} date${n === 1 ? "" : "s"} to ${email}`;
const cancelBtn = (n: number, email: string) => screen.getByRole("button", { name: cancelName(n, email) });
const confirms = () => screen.queryAllByRole("group", { name: /^Cancel the send of/ });
const isFocused = (el: HTMLElement) => document.activeElement === el;
const focusedLabel = () => document.activeElement?.getAttribute("aria-label") ?? "";

// Opens or closes the disclosure by hand. jsdom queues its own `toggle` event when `open` changes; wait for it, and
// dispatch one ourselves only when it did not come, so exactly one toggle is seen either way.
async function setOpen(open: boolean) {
  const before = count(LIST_KEY);
  await act(async () => {
    detailsEl().open = open;
    await new Promise((r) => setTimeout(r, 0));
  });
  if (open && count(LIST_KEY) === before) {
    await act(async () => {
      detailsEl().dispatchEvent(new Event("toggle"));
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(rows: SentBatch[], onNotice?: (m: string) => void) {
  stub({ [LIST_KEY]: () => json({ batches: rows }) });
  const view = render(<SentWaiting onNotice={onNotice} />);
  await waitFor(() => expect(summaryEl().textContent).not.toBe("Sent, waiting"));
  await setOpen(true);
  return view;
}

beforeEach(() => {
  capture.refetch = null;
  capture.remove = null;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("summary and rows", () => {
  it("counts the sends in the summary and says none for zero", async () => {
    await mount([sentRow(1, JO, 12), sentRow(2, AL, 1)]);
    expect(summaryEl().textContent).toBe("Sent, waiting · 2");
    expect(detailsEl().hasAttribute("open")).toBe(true);
  });

  it("starts collapsed and shows 'none' with the empty text for zero sends", async () => {
    stub({ [LIST_KEY]: () => json({ batches: [] }) });
    render(<SentWaiting />);
    await waitFor(() => expect(summaryEl().textContent).toBe("Sent, waiting · none"));
    expect(detailsEl().hasAttribute("open")).toBe(false);
    expect(screen.getByText("Nothing waiting. Dates you send show here until they're added or declined.")).toBeInTheDocument();
  });

  it("names each Cancel with the count and recipient, singular for one date", async () => {
    await mount([sentRow(1, JO, 12), sentRow(2, AL, 1, { link: true })]);
    expect(cancelBtn(12, JO).textContent).toBe("Cancel");
    expect(cancelBtn(1, AL).textContent).toBe("Cancel");
    expect(screen.getByText("12 dates · sent Dec 24")).toBeInTheDocument();
    expect(screen.getByText("1 date · linked · sent Dec 24")).toBeInTheDocument();
  });

  it("is only a plain summary while loading", () => {
    stub({ [LIST_KEY]: () => new Promise<Response>(() => undefined) });
    render(<SentWaiting />);
    expect(summaryEl().textContent).toBe("Sent, waiting");
  });
});

describe("confirm", () => {
  it("opens one confirm with Keep it focused and announces the question, sending nothing", async () => {
    await mount([sentRow(1, JO, 12)]);
    const user = userEvent.setup();
    await user.click(cancelBtn(12, JO));
    expect(confirms().length).toBe(1);
    expect(isFocused(screen.getByRole("button", { name: "Keep it" }))).toBe(true);
    expect(screen.getByRole("button", { name: "Yes, cancel send" })).toBeInTheDocument();
    expect(screen.getByText("They won't see these dates.")).toBeInTheDocument();
    expect(statusText()).toBe("Cancel the send of 12 dates to jo@example.test? Confirm or cancel.");
    // The prompt shows its own question, so the live-region copy is for screen readers only.
    expect(screen.getByTestId("sent-status").className).toBe("status sr-only");
    expect(count(delKey(1))).toBe(0);
  });

  it("Keep it and Escape close it and refocus the opener", async () => {
    await mount([sentRow(1, JO, 12)]);
    const user = userEvent.setup();
    await user.click(cancelBtn(12, JO));
    await user.click(screen.getByRole("button", { name: "Keep it" }));
    expect(confirms().length).toBe(0);
    expect(isFocused(cancelBtn(12, JO))).toBe(true);
    await user.click(cancelBtn(12, JO));
    await user.keyboard("{Escape}");
    expect(confirms().length).toBe(0);
    expect(isFocused(cancelBtn(12, JO))).toBe(true);
    expect(count(delKey(1))).toBe(0);
  });

  it("a second row's Cancel replaces the first confirm", async () => {
    await mount([sentRow(1, JO, 12), sentRow(2, AL, 3)]);
    const user = userEvent.setup();
    await user.click(cancelBtn(12, JO));
    await user.click(cancelBtn(3, AL));
    expect(confirms().length).toBe(1);
    expect(within(confirms()[0] as HTMLElement).getByText("They won't see these dates.")).toBeInTheDocument();
    expect(confirms()[0]?.getAttribute("aria-label")).toBe("Cancel the send of 3 dates to al@example.test?");
    expect(isFocused(screen.getByRole("button", { name: "Keep it" }))).toBe(true);
  });
});

describe("cancelling", () => {
  it("sends DELETE with the JSON content type, removes the row before the refetch lands, announces and focuses the next row", async () => {
    let rows = [sentRow(1, JO, 12), sentRow(2, AL, 3)];
    let hold: ReturnType<typeof deferred> | null = null;
    stub({
      [LIST_KEY]: () => (hold !== null ? hold.promise : json({ batches: rows })),
      [delKey(1)]: () => {
        rows = [sentRow(2, AL, 3)];
        hold = deferred();
        return noContent();
      },
    });
    render(<SentWaiting />);
    await waitFor(() => expect(summaryEl().textContent).toBe("Sent, waiting · 2"));
    await setOpen(true);
    const flush = manualFrames();
    const user = userEvent.setup();
    await user.click(cancelBtn(12, JO));
    await user.click(screen.getByRole("button", { name: "Yes, cancel send" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: cancelName(12, JO) })).toBeNull());
    const headers = new Headers(inits[delKey(1)]?.headers);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(confirms().length).toBe(0);
    expect(focusedLabel()).toBe(cancelName(3, AL));
    expect(statusText()).toBe("Cancelling…");
    flush();
    expect(statusText()).toBe("Cancelled the send to jo@example.test.");
    await waitFor(() => expect(count(LIST_KEY)).toBe(3));
    expect(hold).not.toBeNull();
  });

  it("focuses the previous row's Cancel when the last of several is cancelled", async () => {
    await mount([sentRow(1, JO, 12), sentRow(2, AL, 3)]);
    stub({ [LIST_KEY]: () => json({ batches: [sentRow(1, JO, 12)] }), [delKey(2)]: () => noContent() });
    const user = userEvent.setup();
    await user.click(cancelBtn(3, AL));
    await user.click(screen.getByRole("button", { name: "Yes, cancel send" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: cancelName(3, AL) })).toBeNull());
    expect(focusedLabel()).toBe(cancelName(12, JO));
  });

  it("shows and focuses the empty text when the only row is cancelled", async () => {
    await mount([sentRow(1, JO, 12)]);
    stub({ [LIST_KEY]: () => json({ batches: [] }), [delKey(1)]: () => noContent() });
    const user = userEvent.setup();
    await user.click(cancelBtn(12, JO));
    await user.click(screen.getByRole("button", { name: "Yes, cancel send" }));
    const empty = await screen.findByText(/^Nothing waiting\./);
    await waitFor(() => expect(isFocused(empty)).toBe(true));
    await waitFor(() => expect(statusText()).toBe("Cancelled the send to jo@example.test."));
  });

  it("is aria-disabled while in flight, sends one DELETE for repeat clicks and ignores Keep it", async () => {
    await mount([sentRow(1, JO, 12), sentRow(2, AL, 3)]);
    const hold = deferred();
    stub({ [LIST_KEY]: () => json({ batches: [sentRow(1, JO, 12), sentRow(2, AL, 3)] }), [delKey(1)]: () => hold.promise });
    const user = userEvent.setup();
    await user.click(cancelBtn(12, JO));
    const yes = screen.getByRole("button", { name: "Yes, cancel send" });
    await user.click(yes);
    await user.click(yes);
    expect(yes.getAttribute("aria-disabled")).toBe("true");
    expect(cancelBtn(3, AL).getAttribute("aria-disabled")).toBe("true");
    expect(cancelBtn(12, JO).getAttribute("aria-disabled")).toBe("true");
    expect(statusText()).toBe("Cancelling…");
    await user.click(screen.getByRole("button", { name: "Keep it" }));
    expect(confirms().length).toBe(1);
    expect(count(delKey(1))).toBe(1);
    hold.resolve(noContent());
    await waitFor(() => expect(confirms().length).toBe(0));
  });

  it("a 404 removes the row, refetches, focuses the summary and announces that it is gone", async () => {
    await mount([sentRow(1, JO, 12)]);
    stub({ [LIST_KEY]: () => json({ batches: [] }), [delKey(1)]: () => json({ error: "batch_not_found" }, 404) });
    const flush = manualFrames();
    const user = userEvent.setup();
    await user.click(cancelBtn(12, JO));
    await user.click(screen.getByRole("button", { name: "Yes, cancel send" }));
    await waitFor(() => expect(count(LIST_KEY)).toBe(1));
    expect(screen.queryByRole("button", { name: cancelName(12, JO) })).toBeNull();
    expect(isFocused(summaryEl())).toBe(true);
    flush();
    expect(statusText()).toBe(STALE);
  });

  it.each([
    ["429", () => json({ error: "rate_limited" }, 429), failureText("rate_limited")],
    ["500", () => html(500), failureText("unavailable")],
    ["session_expired", () => html(401), failureText("session_expired")],
  ] as const)("a %s failure shows failureText, keeps the confirm open and the row", async (_n, respond, text) => {
    await mount([sentRow(1, JO, 12)]);
    stub({ [LIST_KEY]: () => json({ batches: [sentRow(1, JO, 12)] }), [delKey(1)]: respond });
    const user = userEvent.setup();
    await user.click(cancelBtn(12, JO));
    await user.click(screen.getByRole("button", { name: "Yes, cancel send" }));
    await waitFor(() => expect(statusText()).toBe(text));
    expect(confirms().length).toBe(1);
    expect(cancelBtn(12, JO)).toBeInTheDocument();
  });

  it("delivers a result that arrives after unmount to onNotice", async () => {
    const onNotice = vi.fn();
    const view = await mount([sentRow(1, JO, 12)], onNotice);
    const hold = deferred();
    stub({ [LIST_KEY]: () => json({ batches: [] }), [delKey(1)]: () => hold.promise });
    const user = userEvent.setup();
    await user.click(cancelBtn(12, JO));
    await user.click(screen.getByRole("button", { name: "Yes, cancel send" }));
    view.unmount();
    await act(async () => {
      hold.resolve(noContent());
      await hold.promise;
    });
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("Cancelled the send to jo@example.test."));
  });
});

describe("loading and refetching", () => {
  it("refetches each time the disclosure opens", async () => {
    await mount([sentRow(1, JO, 12)]);
    await waitFor(() => expect(count(LIST_KEY)).toBe(2));
    await setOpen(false);
    expect(count(LIST_KEY)).toBe(2);
    await setOpen(true);
    await waitFor(() => expect(count(LIST_KEY)).toBe(3));
  });

  it("shows a fixed hint and Try again for a load failure, failureText for a session one", async () => {
    let mode: "500" | "401" | "ok" = "500";
    stub({ [LIST_KEY]: () => (mode === "500" ? html(500) : mode === "401" ? html(401) : json({ batches: [sentRow(1, JO, 2)] })) });
    render(<SentWaiting />);
    await setOpen(true);
    expect(await screen.findByText("Couldn't load what you've sent.")).toBeInTheDocument();
    mode = "401";
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(failureText("session_expired"))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    mode = "ok";
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: cancelName(2, JO) })).toBeInTheDocument();
  });

  it("keeps held rows and shows no hint when a refetch fails", async () => {
    await mount([sentRow(1, JO, 12)]);
    stub({ [LIST_KEY]: () => html(500) });
    await act(async () => {
      await capture.refetch?.();
    });
    expect(cancelBtn(12, JO)).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load what you've sent.")).toBeNull();
  });

  it("ignores an out-of-order response and a fetch in flight when a row is removed", async () => {
    await mount([sentRow(1, JO, 12), sentRow(2, AL, 3)]);
    const slow = deferred();
    stub({ [LIST_KEY]: () => slow.promise });
    let pending!: Promise<void>;
    act(() => {
      pending = capture.refetch?.() ?? Promise.resolve();
    });
    act(() => capture.remove?.(1));
    await act(async () => {
      slow.resolve(json({ batches: [sentRow(1, JO, 12), sentRow(2, AL, 3)] }));
      await pending;
    });
    expect(screen.queryByRole("button", { name: cancelName(12, JO) })).toBeNull();
    expect(cancelBtn(3, AL)).toBeInTheDocument();
  });

  it("drops an older refetch response that lands after a newer one", async () => {
    await mount([sentRow(1, JO, 12)]);
    const older = deferred();
    const newer = deferred();
    const queue = [older, newer];
    stub({ [LIST_KEY]: () => (queue.shift() as ReturnType<typeof deferred>).promise });
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = capture.refetch?.() ?? Promise.resolve();
      second = capture.refetch?.() ?? Promise.resolve();
    });
    await act(async () => {
      newer.resolve(json({ batches: [sentRow(2, AL, 3)] }));
      await second;
      older.resolve(json({ batches: [sentRow(1, JO, 12)] }));
      await first;
    });
    expect(cancelBtn(3, AL)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: cancelName(12, JO) })).toBeNull();
  });

  it("shows only the plain summary when the first load failed", async () => {
    stub({ [LIST_KEY]: () => html(500) });
    render(<SentWaiting />);
    await screen.findByText("Couldn't load what you've sent.");
    expect(summaryEl().textContent).toBe("Sent, waiting");
  });
});

describe("vanishing confirmed row", () => {
  it("clears the confirm, focuses the summary and announces after the frame when a refetch drops the row", async () => {
    await mount([sentRow(1, JO, 12), sentRow(2, AL, 3)]);
    const flush = manualFrames();
    const user = userEvent.setup();
    await user.click(cancelBtn(12, JO));
    stub({ [LIST_KEY]: () => json({ batches: [sentRow(2, AL, 3)] }) });
    await act(async () => {
      await capture.refetch?.();
    });
    expect(confirms().length).toBe(0);
    expect(isFocused(summaryEl())).toBe(true);
    expect(statusText()).not.toBe(STALE);
    flush();
    expect(statusText()).toBe(STALE);
  });

  it("announces nothing for a row whose DELETE is in flight", async () => {
    await mount([sentRow(1, JO, 12)]);
    const hold = deferred();
    stub({ [LIST_KEY]: () => json({ batches: [] }), [delKey(1)]: () => hold.promise });
    const flush = manualFrames();
    const user = userEvent.setup();
    await user.click(cancelBtn(12, JO));
    await user.click(screen.getByRole("button", { name: "Yes, cancel send" }));
    await act(async () => {
      await capture.refetch?.();
    });
    flush();
    expect(statusText()).toBe("Cancelling…");
    await act(async () => {
      hold.resolve(noContent());
      await hold.promise;
    });
  });
});
