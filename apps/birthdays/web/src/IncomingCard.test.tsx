import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Birthday, IncomingBatch, IncomingItem, KindsInfo } from "./api";
import { App } from "./App";
import { BirthdaysTab } from "./BirthdaysTab";
import { IncomingSection } from "./IncomingCard";
import { failureText } from "./messages";
import { routingStub, withEmptyCopyLists } from "./test-helpers";
import { useCalendar } from "./useCalendar";
import type { IncomingInfo } from "./useIncoming";

// Lets a test trigger a refetch of the hook the section owns (the app only refetches after its own answers).
const capture = vi.hoisted(() => ({ refetch: null as null | (() => Promise<void>) }));
vi.mock("./useIncoming", async (importOriginal) => {
  const real = await importOriginal<{ useIncoming: () => IncomingInfo }>();
  return {
    ...real,
    useIncoming: () => {
      const v = real.useIncoming();
      capture.refetch = v.refetch;
      return v;
    },
  };
});

type Handler = (init?: RequestInit) => Response | Promise<Response>;

const JSON_CT = { "Content-Type": "application/json" };
const TODAY = "2026-11-16";
const EMAIL = "alex@example.test";

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...JSON_CT, ...headers } });
}
function html(status: number): Response {
  return new Response("<html>edge</html>", { status, headers: { "Content-Type": "text/html" } });
}
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

let calls: string[] = [];
function stub(routes: Record<string, Handler>) {
  calls = [];
  const table = withEmptyCopyLists(routes);
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const h = table[key];
      return Promise.resolve(h ? h(init) : html(404));
    }),
  );
}
function count(key: string): number {
  return calls.filter((c) => c === key).length;
}

function items(n: number, first = 1): IncomingItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: first + i,
    name: `Person ${first + i}`,
    month: 3,
    day: 9,
    year: 1990,
    yearly: true,
    kind_name: "Birthday",
  }));
}
function batch(id: number, n: number, over: Partial<IncomingBatch> = {}): IncomingBatch {
  return { id, sender_email: EMAIL, link: false, created_at: "2026-12-24T12:00:00", items: items(n, id * 100), ...over };
}
function inbox(list: () => IncomingBatch[]): Record<string, Handler> {
  return { "GET /api/birthdays/incoming": () => json({ batches: list() }) };
}
const acceptKey = (id: number) => `POST /api/birthdays/incoming/${id}/accept`;
const declineKey = (id: number) => `POST /api/birthdays/incoming/${id}/decline`;

function bd(id: number, name: string): Birthday {
  return {
    id,
    name,
    month: 11,
    day: 17 + id,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: "me@example.test",
    reminder_offsets: [],
    kind: { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true },
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
  };
}
const ADA = bd(2, "Ada Lovelace");
const BOB = bd(5, "Bob Stone");
const KINDS_OK: KindsInfo = {
  kinds: [
    { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true, date_count: 2 },
    { id: 2, name: "Anniversary", built_in: true, tint: 1, gift_ideas: true, notes: true, date_count: 0 },
  ],
  status: "ok",
  refetch: () => Promise.resolve(),
};

type TabProps = {
  list: Birthday[];
  filter?: ReadonlySet<number>;
  onNotice?: (m: string) => void;
  onDatesAdded?: () => void;
  onBulkKind?: () => Promise<{ kind: "ok"; data: undefined } | { kind: "generic" }>;
};
function Tab({ list, filter = new Set(), onNotice, onDatesAdded, onBulkKind }: TabProps) {
  const cal = useCalendar(TODAY, "year", () => undefined);
  return (
    <BirthdaysTab
      list={list}
      loading={false}
      alert={null}
      retry={() => undefined}
      view="name"
      viewDisabled={false}
      onView={() => undefined}
      today={TODAY}
      open={() => undefined}
      settings={null}
      saveStatus=""
      goAdd={() => undefined}
      cal={cal}
      kinds={KINDS_OK}
      filter={filter}
      setFilter={() => undefined}
      pastOpen={false}
      setPastOpen={() => undefined}
      onBulkKind={onBulkKind ?? (() => Promise.resolve({ kind: "ok" as const, data: undefined }))}
      onNotice={onNotice ?? (() => undefined)}
      onSessionFailure={() => undefined}
      onListStale={() => undefined}
      onDatesAdded={onDatesAdded}
      routingInfo={routingStub([])}
      cutover={null}
      onCutoverDismissed={() => undefined}
    />
  );
}

type SecSpies = {
  onDatesAdded: () => void;
  onBeforeReview: () => void;
  onReviewOpenChange: (open: boolean) => void;
  onNotice: (m: string) => void;
};
function Sec(p: Partial<SecSpies>) {
  const ref = useRef<HTMLHeadingElement>(null);
  return (
    <>
      <h2 ref={ref} tabIndex={-1}>
        Dates
      </h2>
      <IncomingSection
        headingRef={ref}
        onDatesAdded={p.onDatesAdded ?? (() => undefined)}
        onBeforeReview={p.onBeforeReview ?? (() => undefined)}
        onReviewOpenChange={p.onReviewOpenChange ?? (() => undefined)}
        onNotice={p.onNotice}
      />
    </>
  );
}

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

const statusText = () => screen.getByTestId("incoming-status").textContent ?? "";
const reviewBtn = (n: number, email = EMAIL) => screen.getByRole("button", { name: `Review ${n} date${n === 1 ? "" : "s"} from ${email}` });
const addBtn = (n: number) => screen.getByRole("button", { name: `Add ${n}` });
const btn = (name: string) => screen.getByRole("button", { name });
const aria = (el: HTMLElement, name: string) => el.getAttribute(name);
const focusedText = () => document.activeElement?.textContent ?? "";
const isFocused = (el: HTMLElement) => document.activeElement === el;
const alertBox = () => within(screen.getByRole("region", { name: "Review actions" })).getByRole("alert");
const noReview = () => screen.queryByRole("region", { name: "Review actions" }) === null;
const selToggle = () => screen.getByRole("button", { name: /^(Select|Done)$/ });
const cap = (n: number) => `You have room for ${n} more date${n === 1 ? "" : "s"}. Uncheck some, or remove dates first.`;
const GENERIC_CAP = "You don't have room for all of these. Uncheck some, or remove dates first.";

beforeEach(() => {
  capture.refetch = null;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("card", () => {
  it("shows the sender, count, send date, linked and review notes, and the Review name", async () => {
    stub(inbox(() => [batch(1, 3), batch(2, 1, { link: true, sender_email: "jo@example.test" })]));
    render(<Sec />);
    expect(await screen.findByText(`${EMAIL} sent you 3 dates`)).toBeInTheDocument();
    expect(screen.getByText("Dec 24 · review before they're added")).toBeInTheDocument();
    expect(screen.getByText("jo@example.test sent you 1 date")).toBeInTheDocument();
    expect(screen.getByText("Dec 24 · linked · review before they're added")).toBeInTheDocument();
    expect(reviewBtn(1, "jo@example.test").textContent).toBe("Review");
  });

  it("Review is aria-expanded with aria-controls the review root while open, and pressing it again changes nothing", async () => {
    stub(inbox(() => [batch(1, 3)]));
    const onBeforeReview = vi.fn();
    const { container } = render(<Sec onBeforeReview={onBeforeReview} />);
    const user = userEvent.setup();
    const b = await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` });
    expect(aria(b, "aria-expanded")).toBe("false");
    expect(b.hasAttribute("aria-controls")).toBe(false);
    await user.click(b);
    expect(aria(b, "aria-expanded")).toBe("true");
    expect(aria(b, "aria-controls")).toBe("review-1");
    expect(container.querySelector("#review-1") !== null).toBe(true);
    await user.click(screen.getByRole("checkbox", { name: "Person 100" }));
    await user.click(b);
    expect(onBeforeReview).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("checkbox", { name: "Person 100" })).not.toBeChecked();
    expect(statusText()).toBe("");
  });

  it("opening a review focuses its heading", async () => {
    stub(inbox(() => [batch(1, 3)]));
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    expect(focusedText()).toBe(`From ${EMAIL}`);
  });

  it("Not now and Escape close the review and focus that card's Review button", async () => {
    stub(inbox(() => [batch(1, 3)]));
    const open = vi.fn();
    render(<Sec onReviewOpenChange={open} />);
    const user = userEvent.setup();
    const b = await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` });
    await user.click(b);
    await user.click(btn("Not now"));
    expect(noReview()).toBe(true);
    expect(isFocused(b)).toBe(true);
    await user.click(b);
    await user.keyboard("{Escape}");
    expect(noReview()).toBe(true);
    expect(isFocused(b)).toBe(true);
    expect(open.mock.calls.map((c) => c[0])).toEqual([true, false, true, false]);
  });

  it("Review on the other batch closes the first through the normal close path", async () => {
    stub(inbox(() => [batch(1, 3), batch(2, 2)]));
    const open = vi.fn();
    const before = vi.fn();
    render(<Sec onReviewOpenChange={open} onBeforeReview={before} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(screen.getByRole("checkbox", { name: "Person 100" }));
    await user.click(reviewBtn(2));
    expect(screen.getByRole("heading", { name: `From ${EMAIL}` })).toBeInTheDocument();
    expect(screen.getAllByRole("region", { name: "Review actions" }).length).toBe(1);
    expect(aria(reviewBtn(3), "aria-expanded")).toBe("false");
    expect(open.mock.calls.map((c) => c[0])).toEqual([true, false, true]);
    await user.click(reviewBtn(3));
    expect(screen.getByRole("checkbox", { name: "Person 100" })).toBeChecked();
  });
});

describe("summary", () => {
  const four = () => [batch(1, 10), batch(2, 10), batch(3, 10), batch(4, 12)];

  it("collapses past 3 batches into a toggle that keeps focus, and Enter and Space operate it", async () => {
    stub(inbox(four));
    render(<Sec />);
    const user = userEvent.setup();
    const s = await screen.findByRole("button", { name: /sends waiting for you/ });
    expect(s.textContent).toBe("44 sends waiting for you42 dates · review▾");
    expect(aria(s, "aria-expanded")).toBe("false");
    expect(screen.queryByText(`${EMAIL} sent you 10 dates`)).toBeNull();
    s.focus();
    await user.keyboard("{Enter}");
    expect(aria(s, "aria-expanded")).toBe("true");
    expect(s.textContent).toBe("44 sends waiting for you42 dates · review▴");
    expect(screen.getAllByText(`${EMAIL} sent you 10 dates`).length).toBe(3);
    expect(isFocused(s)).toBe(true);
    await user.keyboard(" ");
    expect(aria(s, "aria-expanded")).toBe("false");
    expect(s.textContent).toBe("44 sends waiting for you42 dates · review▾");
    expect(isFocused(s)).toBe(true);
    await user.keyboard(" ");
    expect(aria(s, "aria-expanded")).toBe("true");
  });

  it("is removed and the cards render directly once accepts drop the count to 3", async () => {
    let list = four();
    stub({
      ...inbox(() => list),
      [declineKey(1)]: () => {
        list = list.filter((b) => b.id !== 1);
        return new Response(null, { status: 204 });
      },
    });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /sends waiting for you/ }));
    await user.click(screen.getAllByRole("button", { name: /^Review 10 dates/ })[0] as HTMLElement);
    await user.click(btn("Decline all"));
    await waitFor(() => expect(screen.queryByRole("button", { name: /sends waiting for you/ }) === null).toBe(true));
    expect(screen.getAllByRole("button", { name: /^Review / }).length).toBe(3);
  });

  it("shows the summary collapsed again when the list shrinks to 3 and regrows past 3", async () => {
    let list = four();
    stub({
      ...inbox(() => list),
      [declineKey(1)]: () => {
        list = list.filter((b) => b.id !== 1);
        return new Response(null, { status: 204 });
      },
    });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: /sends waiting for you/ }));
    await user.click(screen.getAllByRole("button", { name: /^Review 10 dates/ })[0] as HTMLElement);
    await user.click(btn("Decline all"));
    await waitFor(() => expect(screen.queryByRole("button", { name: /sends waiting for you/ }) === null).toBe(true));
    list = [...list, batch(5, 10)];
    await act(async () => {
      await capture.refetch?.();
    });
    const s = await screen.findByRole("button", { name: /sends waiting for you/ });
    expect(aria(s, "aria-expanded")).toBe("false");
    expect(screen.queryByText(`${EMAIL} sent you 10 dates`)).toBeNull();
  });

  it("collapsing it with a review open closes the review, keeps focus on the summary and frees Select", async () => {
    stub(inbox(four));
    render(<Tab list={[ADA, BOB]} />);
    const user = userEvent.setup();
    const s = await screen.findByRole("button", { name: /sends waiting for you/ });
    await user.click(s);
    await user.click(screen.getAllByRole("button", { name: /^Review 10 dates/ })[0] as HTMLElement);
    expect(aria(selToggle(), "aria-disabled")).toBe("true");
    await user.click(s);
    expect(noReview()).toBe(true);
    expect(aria(s, "aria-expanded")).toBe("false");
    expect(isFocused(s)).toBe(true);
    expect(aria(selToggle(), "aria-disabled")).toBeNull();
    expect(screen.queryByText("Close the review to select dates.")).toBeNull();
  });

  it("does nothing while an accept is in flight", async () => {
    const hold = deferred();
    stub({ ...inbox(four), [acceptKey(1)]: () => hold.promise });
    render(<Sec />);
    const user = userEvent.setup();
    const s = await screen.findByRole("button", { name: /sends waiting for you/ });
    await user.click(s);
    await user.click(screen.getAllByRole("button", { name: /^Review 10 dates/ })[0] as HTMLElement);
    await user.click(addBtn(10));
    await user.click(s);
    expect(aria(s, "aria-expanded")).toBe("true");
    expect(aria(s, "aria-disabled")).toBe("true");
    expect(noReview()).toBe(false);
    await act(async () => {
      hold.resolve(json({ created: 10, unlinked: 0 }));
    });
  });
});

describe("accept and decline", () => {
  it("accept 200 retires the card at once, refreshes through <App/>, focuses the heading and says what landed unlinked", async () => {
    let list = [batch(1, 3)];
    const hold = deferred();
    let reads = 0;
    stub({
      "GET /api/me": () =>
        json({
          email: "me@example.test",
          settings: {
            auto_remind: false,
            default_offsets: [7, 1],
            start_tab: "view",
            list_view: "upcoming",
            calendar_zoom: "month",
            color_scheme: "confetti",
            send_hour: 7,
            time_zone: "America/Los_Angeles",
            ntfy: true,
            destinations: 0,
            stale_destinations: 0,
          },
        }),
      "GET /api/birthdays": () => json({ birthdays: [ADA] }),
      "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
      "GET /api/notify/destinations": () => json({ destinations: [] }),
      "GET /api/kinds": () => json({ kinds: KINDS_OK.kinds }),
      "GET /api/birthdays/incoming": () => {
        reads += 1;
        return reads === 1 ? json({ batches: list }) : hold.promise;
      },
      [acceptKey(1)]: () => {
        list = [];
        return json({ created: 3, unlinked: 3 });
      },
    });
    window.history.replaceState(null, "", "#/birthdays");
    render(<App />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    const lists = count("GET /api/birthdays");
    const kinds = count("GET /api/kinds");
    await user.click(addBtn(3));
    await waitFor(() => expect(count("GET /api/birthdays/incoming")).toBe(2));
    expect(screen.queryByRole("button", { name: /^Review / })).toBeNull();
    expect(noReview()).toBe(true);
    await waitFor(() =>
      expect(statusText()).toBe(
        `Added 3 dates from ${EMAIL}. 3 copies were added unlinked because the sender left the group.`,
      ),
    );
    expect(count(acceptKey(1))).toBe(1);
    expect(focusedText()).toBe("Dates");
    await waitFor(() => expect(count("GET /api/birthdays")).toBe(lists + 1));
    await waitFor(() => expect(count("GET /api/kinds")).toBe(kinds + 1));
    await act(async () => {
      hold.resolve(json({ batches: [] }));
    });
  });

  it.each([
    [0, `Added 3 dates from ${EMAIL}.`],
    [1, `Added 3 dates from ${EMAIL}. 1 copy was added unlinked because the sender left the group.`],
  ])("accept 200 with unlinked %i says exactly what the table says", async (unlinked, text) => {
    stub({ ...inbox(() => [batch(1, 3)]), [acceptKey(1)]: () => json({ created: 3, unlinked }) });
    const added = vi.fn();
    render(<Sec onDatesAdded={added} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(addBtn(3));
    await waitFor(() => expect(statusText()).toBe(text));
    expect(added).toHaveBeenCalledTimes(1);
  });

  it("sends the checked ids only", async () => {
    let body: unknown;
    stub({
      ...inbox(() => [batch(1, 3)]),
      [acceptKey(1)]: (init) => {
        body = JSON.parse(String(init?.body));
        return json({ created: 2, unlinked: 0 });
      },
    });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(screen.getByRole("checkbox", { name: "Person 101" }));
    await user.click(addBtn(2));
    await waitFor(() => expect(count(acceptKey(1))).toBe(1));
    expect(JSON.stringify(body)).toBe(JSON.stringify({ item_ids: [100, 102] }));
  });

  it("decline 204 retires the card at once, focuses the heading and says Declined", async () => {
    const hold = deferred();
    let reads = 0;
    stub({
      "GET /api/birthdays/incoming": () => {
        reads += 1;
        return reads === 1 ? json({ batches: [batch(1, 3)] }) : hold.promise;
      },
      [declineKey(1)]: () => new Response(null, { status: 204 }),
    });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(btn("Decline all"));
    await waitFor(() => expect(statusText()).toBe(`Declined 3 dates from ${EMAIL}.`));
    expect(screen.queryByRole("button", { name: /^Review / })).toBeNull();
    expect(focusedText()).toBe("Dates");
    await act(async () => {
      hold.resolve(json({ batches: [] }));
    });
  });

  it("a second Add or Decline while one is in flight sends nothing, and the start text shows first", async () => {
    const hold = deferred();
    stub({ ...inbox(() => [batch(1, 3)]), [acceptKey(1)]: () => hold.promise });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(addBtn(3));
    expect(statusText()).toBe("Adding…");
    await user.click(btn("Adding…"));
    await user.click(btn("Decline all"));
    expect(count(acceptKey(1))).toBe(1);
    expect(count(declineKey(1))).toBe(0);
    await act(async () => {
      hold.resolve(json({ created: 3, unlinked: 0 }));
    });
    await waitFor(() => expect(statusText()).toBe(`Added 3 dates from ${EMAIL}.`));
  });

  it("decline in flight shows Declining…", async () => {
    const hold = deferred();
    stub({ ...inbox(() => [batch(1, 3)]), [declineKey(1)]: () => hold.promise });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(btn("Decline all"));
    expect(statusText()).toBe("Declining…");
    await act(async () => {
      hold.resolve(new Response(null, { status: 204 }));
    });
  });

  it("other cards' Review is aria-disabled and inert while an accept is in flight, and works again after", async () => {
    const hold = deferred();
    stub({ ...inbox(() => [batch(1, 3), batch(2, 2)]), [acceptKey(1)]: () => hold.promise });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(addBtn(3));
    const other = reviewBtn(2);
    expect(aria(other, "aria-disabled")).toBe("true");
    await user.click(other);
    expect(aria(other, "aria-expanded")).toBe("false");
    await act(async () => {
      hold.resolve(json({ created: 3, unlinked: 0 }));
    });
    await waitFor(() => expect(aria(reviewBtn(2), "aria-disabled")).toBeNull());
    await user.click(reviewBtn(2));
    expect(aria(reviewBtn(2), "aria-expanded")).toBe("true");
  });

  it("focuses first and writes the status one frame later", async () => {
    stub({ ...inbox(() => [batch(1, 3)]), [acceptKey(1)]: () => json({ created: 3, unlinked: 0 }) });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    const flush = manualFrames();
    await user.click(addBtn(3));
    await waitFor(() => expect(focusedText()).toBe("Dates"));
    expect(statusText()).toBe("Adding…");
    await flush();
    expect(statusText()).toBe(`Added 3 dates from ${EMAIL}.`);
  });

  it("identical consecutive results replace the status span", async () => {
    stub({
      ...inbox(() => [batch(1, 2), batch(2, 2)]),
      [declineKey(1)]: () => new Response(null, { status: 204 }),
      [declineKey(2)]: () => new Response(null, { status: 204 }),
    });
    render(<Sec />);
    const user = userEvent.setup();
    await screen.findAllByRole("button", { name: /^Review 2 dates/ });
    await user.click(screen.getAllByRole("button", { name: /^Review 2 dates/ })[0] as HTMLElement);
    await user.click(btn("Decline all"));
    await waitFor(() => expect(statusText()).toBe(`Declined 2 dates from ${EMAIL}.`));
    const first = screen.getByTestId("incoming-status").firstChild;
    await user.click(screen.getAllByRole("button", { name: /^Review 2 dates/ })[0] as HTMLElement);
    await user.click(btn("Decline all"));
    await waitFor(() => expect(statusText()).toBe(`Declined 2 dates from ${EMAIL}.`));
    expect(screen.getByTestId("incoming-status").firstChild === first).toBe(false);
  });
});

describe("failures", () => {
  it("409 with room keeps the review open, the checks and the Add button focused and disabled", async () => {
    stub({
      ...inbox(() => [batch(1, 5)]),
      [acceptKey(1)]: () => json({ error: "too_many_birthdays", room: 2 }, 409),
    });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 5 dates from ${EMAIL}` }));
    await user.click(addBtn(5));
    await waitFor(() => expect(alertBox().textContent).toBe(cap(2)));
    expect(screen.getByText("5 of 5 checked")).toBeInTheDocument();
    const add = addBtn(5);
    expect(aria(add, "aria-disabled")).toBe("true");
    expect(isFocused(add)).toBe(true);
    expect(statusText()).toBe("");
  });

  it("409 with no room shows the generic text and leaves Add enabled; the next Add clears it first", async () => {
    const second = deferred();
    let n = 0;
    stub({
      ...inbox(() => [batch(1, 3)]),
      [acceptKey(1)]: () => {
        n += 1;
        return n === 1 ? json({ error: "too_many_birthdays" }, 409) : second.promise;
      },
    });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(addBtn(3));
    await waitFor(() => expect(alertBox().textContent).toBe(GENERIC_CAP));
    expect(aria(addBtn(3), "aria-disabled")).toBe("false");
    await user.click(addBtn(3));
    expect(alertBox().textContent).toBe("");
    await act(async () => {
      second.resolve(json({ created: 3, unlinked: 0 }));
    });
  });

  it("a cap error on one batch does not gate another", async () => {
    stub({
      ...inbox(() => [batch(1, 5), batch(2, 2)]),
      [acceptKey(1)]: () => json({ error: "too_many_birthdays", room: 1 }, 409),
    });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 5 dates from ${EMAIL}` }));
    await user.click(addBtn(5));
    await waitFor(() => expect(alertBox().textContent).toBe(cap(1)));
    await user.click(reviewBtn(2));
    expect(alertBox().textContent).toBe("");
    expect(aria(addBtn(2), "aria-disabled")).toBe("false");
  });

  it.each([
    ["accept", acceptKey(1)],
    ["decline", declineKey(1)],
  ])("404 on %s removes the card, refetches, announces it and focuses the heading", async (kind, key) => {
    let list = [batch(1, 3)];
    stub({
      ...inbox(() => list),
      [key]: () => {
        list = [];
        return json({ error: "batch_not_found" }, 404);
      },
    });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(kind === "accept" ? addBtn(3) : btn("Decline all"));
    await waitFor(() => expect(statusText()).toBe("That send is no longer available."));
    expect(screen.queryByRole("button", { name: /^Review / })).toBeNull();
    expect(count("GET /api/birthdays/incoming")).toBe(2);
    expect(focusedText()).toBe("Dates");
  });

  it.each([
    ["accept", "429", () => json({ error: "rate_limited" }, 429), failureText("rate_limited")],
    ["accept", "500", () => html(500), failureText("unavailable")],
    ["accept", "session_expired", () => html(401), failureText("session_expired")],
    ["decline", "429", () => json({ error: "rate_limited" }, 429), failureText("rate_limited")],
    ["decline", "500", () => html(500), failureText("unavailable")],
    ["decline", "session_expired", () => html(401), failureText("session_expired")],
  ])("%s answering %s shows failureText inline, keeps the review and the batch", async (kind, _n, res, text) => {
    stub({ ...inbox(() => [batch(1, 3)]), [kind === "accept" ? acceptKey(1) : declineKey(1)]: res });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(kind === "accept" ? addBtn(3) : btn("Decline all"));
    await waitFor(() => expect(alertBox().textContent).toBe(text));
    expect(statusText()).toBe("");
    expect(aria(reviewBtn(3), "aria-expanded")).toBe("true");
  });

  it("keeps the checks and the cap text through a 409, and Review on the open batch changes neither", async () => {
    stub({
      ...inbox(() => [batch(1, 5)]),
      [acceptKey(1)]: () => json({ error: "too_many_birthdays", room: 2 }, 409),
    });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 5 dates from ${EMAIL}` }));
    await user.click(screen.getByRole("checkbox", { name: "Person 104" }));
    await user.click(addBtn(4));
    await waitFor(() => expect(alertBox().textContent).toBe(cap(2)));
    expect(screen.getByText("4 of 5 checked")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Person 104" })).not.toBeChecked();
    await user.click(reviewBtn(5));
    expect(alertBox().textContent).toBe(cap(2));
    expect(screen.getByText("4 of 5 checked")).toBeInTheDocument();
  });

  it("a decline in flight labels the button Declining…", async () => {
    const hold = deferred();
    stub({ ...inbox(() => [batch(1, 3)]), [declineKey(1)]: () => hold.promise });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(btn("Decline all"));
    expect(btn("Declining…")).toBeInTheDocument();
    await act(async () => {
      hold.resolve(new Response(null, { status: 204 }));
    });
  });

  it.each([
    ["accept 200", "accept", () => json({ created: 3, unlinked: 0 }), `Added 3 dates from ${EMAIL}.`],
    ["decline 204", "decline", () => new Response(null, { status: 204 }), `Declined 3 dates from ${EMAIL}.`],
    ["accept 404", "accept", () => json({ error: "batch_not_found" }, 404), "That send is no longer available."],
    ["decline 404", "decline", () => json({ error: "batch_not_found" }, 404), "That send is no longer available."],
  ])("after %s focus moves first and the result is written one frame later, never replaced by a vanish text", async (_n, kind, res, text) => {
    let list = [batch(1, 3)];
    const key = kind === "accept" ? acceptKey(1) : declineKey(1);
    stub({
      ...inbox(() => list),
      [key]: () => {
        list = [];
        return res();
      },
    });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    const flush = manualFrames();
    await user.click(kind === "accept" ? addBtn(3) : btn("Decline all"));
    await waitFor(() => expect(focusedText()).toBe("Dates"));
    expect(statusText()).toBe(kind === "accept" ? "Adding…" : "Declining…");
    await flush();
    expect(statusText()).toBe(text);
    await waitFor(() => expect(count("GET /api/birthdays/incoming")).toBe(2));
    await flush();
    expect(statusText()).toBe(text);
  });

  it("when the list grows past 3 with a review open, the review closes and focus goes to the summary", async () => {
    let list = [batch(1, 3), batch(2, 2)];
    stub(inbox(() => list));
    const open = vi.fn();
    render(<Sec onReviewOpenChange={open} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    list = [batch(1, 3), batch(2, 2), batch(3, 2), batch(4, 2)];
    await act(async () => {
      await capture.refetch?.();
    });
    expect(noReview()).toBe(true);
    const s = screen.getByRole("button", { name: /sends waiting for you/ });
    expect(isFocused(s)).toBe(true);
    expect(open.mock.calls.map((c) => c[0])).toEqual([true, false]);
  });
});

describe("loading", () => {
  it("a load failure shows the fixed hint and Try again refetches", async () => {
    let fail = true;
    stub({ "GET /api/birthdays/incoming": () => (fail ? html(500) : json({ batches: [batch(1, 3)] })) });
    render(<Sec />);
    const user = userEvent.setup();
    const section = await screen.findByTestId("incoming-failed");
    expect(within(section).getByText("Couldn't check for dates sent to you.")).toBeInTheDocument();
    fail = false;
    await user.click(within(section).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(`${EMAIL} sent you 3 dates`)).toBeInTheDocument();
    expect(screen.queryByTestId("incoming-failed")).toBeNull();
  });

  it("a session_expired load failure shows failureText and Try again", async () => {
    stub({ "GET /api/birthdays/incoming": () => html(401) });
    render(<Sec />);
    const section = await screen.findByTestId("incoming-failed");
    expect(within(section).getByText(failureText("session_expired"))).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("a failed or slow refetch with batches held keeps the cards and shows no hint", async () => {
    let mode: "ok" | "fail" | "hold" = "ok";
    const hold = deferred();
    stub({
      "GET /api/birthdays/incoming": () => (mode === "ok" ? json({ batches: [batch(1, 3)] }) : mode === "fail" ? html(500) : hold.promise),
    });
    render(<Sec />);
    await screen.findByText(`${EMAIL} sent you 3 dates`);
    mode = "fail";
    await act(async () => {
      await capture.refetch?.();
    });
    expect(screen.queryByTestId("incoming-failed")).toBeNull();
    expect(screen.getByText(`${EMAIL} sent you 3 dates`)).toBeInTheDocument();
    mode = "hold";
    let p: Promise<void> | undefined;
    act(() => {
      p = capture.refetch?.();
    });
    expect(screen.getByText(`${EMAIL} sent you 3 dates`)).toBeInTheDocument();
    await act(async () => {
      hold.resolve(json({ batches: [] }));
      await p;
    });
    expect(screen.queryByText(`${EMAIL} sent you 3 dates`)).toBeNull();
  });

  it("a stale out-of-order response is ignored", async () => {
    const slow = deferred();
    let n = 0;
    stub({
      "GET /api/birthdays/incoming": () => {
        n += 1;
        if (n === 1) {
          return json({ batches: [batch(1, 3)] });
        }
        return n === 2 ? slow.promise : json({ batches: [batch(2, 2)] });
      },
    });
    render(<Sec />);
    await screen.findByText(`${EMAIL} sent you 3 dates`);
    let first: Promise<void> | undefined;
    act(() => {
      first = capture.refetch?.();
    });
    await act(async () => {
      await capture.refetch?.();
    });
    expect(screen.getByText(`${EMAIL} sent you 2 dates`)).toBeInTheDocument();
    await act(async () => {
      slow.resolve(json({ batches: [batch(9, 7)] }));
      await first;
    });
    expect(screen.getByText(`${EMAIL} sent you 2 dates`)).toBeInTheDocument();
    expect(screen.queryByText(`${EMAIL} sent you 7 dates`)).toBeNull();
  });

  it("an in-flight fetch does not resurrect a batch removed meanwhile", async () => {
    const slow = deferred();
    let n = 0;
    stub({
      "GET /api/birthdays/incoming": () => {
        n += 1;
        return n === 1 ? json({ batches: [batch(1, 3), batch(2, 2)] }) : slow.promise;
      },
      [declineKey(1)]: () => new Response(null, { status: 204 }),
    });
    render(<Sec />);
    const user = userEvent.setup();
    await screen.findByText(`${EMAIL} sent you 3 dates`);
    let p: Promise<void> | undefined;
    act(() => {
      p = capture.refetch?.();
    });
    await user.click(reviewBtn(3));
    await user.click(btn("Decline all"));
    await waitFor(() => expect(statusText()).toBe(`Declined 3 dates from ${EMAIL}.`));
    await act(async () => {
      slow.resolve(json({ batches: [batch(1, 3), batch(2, 2)] }));
      await p;
    });
    expect(screen.queryByText(`${EMAIL} sent you 3 dates`)).toBeNull();
  });
});

describe("vanish", () => {
  it("a refetch that drops the open batch closes the review, focuses the heading and announces after the frame", async () => {
    let list = [batch(1, 3), batch(2, 2)];
    stub({ ...inbox(() => list), [acceptKey(1)]: () => json({ error: "too_many_birthdays", room: 1 }, 409) });
    const open = vi.fn();
    render(<Sec onReviewOpenChange={open} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(screen.getByRole("checkbox", { name: "Person 100" }));
    await user.click(addBtn(2));
    await waitFor(() => expect(alertBox().textContent).toBe(cap(1)));
    const flush = manualFrames();
    list = [batch(2, 2)];
    await act(async () => {
      await capture.refetch?.();
    });
    expect(noReview()).toBe(true);
    expect(focusedText()).toBe("Dates");
    expect(statusText()).toBe("");
    await flush();
    expect(statusText()).toBe("That send is no longer available.");
    expect(open.mock.calls.map((c) => c[0])).toEqual([true, false]);
    list = [batch(1, 3), batch(2, 2)];
    await act(async () => {
      await capture.refetch?.();
    });
    await user.click(reviewBtn(3));
    expect(alertBox().textContent).toBe("");
    expect(screen.getByRole("checkbox", { name: "Person 100" })).toBeChecked();
  });

  it("the same drop while that batch's accept is in flight announces nothing, and the 200 announces only Added", async () => {
    let list = [batch(1, 3)];
    const hold = deferred();
    stub({ ...inbox(() => list), [acceptKey(1)]: () => hold.promise });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(addBtn(3));
    const flush = manualFrames();
    list = [];
    await act(async () => {
      await capture.refetch?.();
    });
    expect(noReview()).toBe(true);
    expect(focusedText()).toBe("Dates");
    await flush();
    expect(statusText()).toBe("Adding…");
    await act(async () => {
      hold.resolve(json({ created: 3, unlinked: 0 }));
    });
    await flush();
    expect(statusText()).toBe(`Added 3 dates from ${EMAIL}.`);
  });

  it.each([
    ["409", () => json({ error: "too_many_birthdays", room: 2 }, 409), cap(2)],
    ["429", () => json({ error: "rate_limited" }, 429), failureText("rate_limited")],
    ["500", () => html(500), failureText("unavailable")],
  ])("a %s arriving after the review vanished is announced as text", async (_n, res, text) => {
    let list = [batch(1, 3)];
    const hold = deferred();
    stub({ ...inbox(() => list), [acceptKey(1)]: () => hold.promise });
    render(<Sec />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(addBtn(3));
    list = [];
    await act(async () => {
      await capture.refetch?.();
    });
    await act(async () => {
      hold.resolve(res());
    });
    await waitFor(() => expect(statusText()).toBe(text));
  });
});

describe("unmount", () => {
  it("a late 200 still calls onDatesAdded and delivers the text to onNotice", async () => {
    const hold = deferred();
    stub({ ...inbox(() => [batch(1, 3)]), [acceptKey(1)]: () => hold.promise });
    const added = vi.fn();
    const notice = vi.fn();
    const open = vi.fn();
    const r = render(<Sec onDatesAdded={added} onNotice={notice} onReviewOpenChange={open} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(addBtn(3));
    r.unmount();
    expect(open.mock.calls[open.mock.calls.length - 1]?.[0]).toBe(false);
    await act(async () => {
      hold.resolve(json({ created: 3, unlinked: 0 }));
    });
    await waitFor(() => expect(notice).toHaveBeenCalledWith(`Added 3 dates from ${EMAIL}.`));
    expect(added).toHaveBeenCalledTimes(1);
  });

  it("a late 429 goes to onNotice as failureText", async () => {
    const hold = deferred();
    stub({ ...inbox(() => [batch(1, 3)]), [acceptKey(1)]: () => hold.promise });
    const notice = vi.fn();
    const r = render(<Sec onNotice={notice} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(addBtn(3));
    r.unmount();
    await act(async () => {
      hold.resolve(json({ error: "rate_limited" }, 429));
    });
    await waitFor(() => expect(notice).toHaveBeenCalledWith(failureText("rate_limited")));
  });
});

describe("Dates tab wiring", () => {
  it("shows the card with zero dates, with a kind filter that hides everything, and with a populated list", async () => {
    stub(inbox(() => [batch(1, 3)]));
    const r = render(<Tab list={[]} />);
    expect(await screen.findByText(`${EMAIL} sent you 3 dates`)).toBeInTheDocument();
    r.rerender(<Tab list={[ADA]} filter={new Set([99])} />);
    expect(screen.getByText(`${EMAIL} sent you 3 dates`)).toBeInTheDocument();
    r.rerender(<Tab list={[ADA, BOB]} />);
    expect(screen.getByText(`${EMAIL} sent you 3 dates`)).toBeInTheDocument();
  });

  it("renders Sent, waiting collapsed in the zero-dates, filtered-out and populated states", async () => {
    stub({ ...inbox(() => []), "GET /api/birthdays/sent": () => json({ batches: [] }) });
    const r = render(<Tab list={[]} />);
    const summary = () => document.querySelector("details.sent > summary")?.textContent;
    await waitFor(() => expect(summary()).toBe("Sent, waiting · none"));
    expect(document.querySelector("details.sent")?.hasAttribute("open")).toBe(false);
    r.rerender(<Tab list={[ADA]} filter={new Set([99])} />);
    expect(summary()).toBe("Sent, waiting · none");
    r.rerender(<Tab list={[ADA, BOB]} />);
    expect(summary()).toBe("Sent, waiting · none");
  });

  it("in select mode the card stays uncounted, and Review leaves select mode and says so", async () => {
    stub(inbox(() => [batch(1, 3)]));
    const user = userEvent.setup();
    render(<Tab list={[ADA, BOB]} />);
    await screen.findByText(`${EMAIL} sent you 3 dates`);
    await user.click(selToggle());
    await user.click(screen.getByRole("checkbox", { name: "Ada Lovelace" }));
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    expect(screen.getByText(`${EMAIL} sent you 3 dates`)).toBeInTheDocument();
    await user.click(reviewBtn(3));
    expect(screen.getByTestId("select-status").textContent).toBe("Selection cleared.");
    expect(screen.queryByText("1 selected")).toBeNull();
    expect(selToggle().textContent).toBe("Select");
  });

  it("with a review open the Select toggle is aria-disabled with the hint, inert, and free again after closing", async () => {
    stub(inbox(() => [batch(1, 3)]));
    const user = userEvent.setup();
    render(<Tab list={[ADA, BOB]} />);
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    const t = selToggle();
    expect(aria(t, "aria-disabled")).toBe("true");
    expect(aria(t, "aria-describedby")).toBe("review-sel-hint");
    expect(document.getElementById("review-sel-hint")?.textContent).toBe("Close the review to select dates.");
    await user.click(t);
    expect(t.textContent).toBe("Select");
    await user.click(btn("Not now"));
    expect(aria(selToggle(), "aria-disabled")).toBeNull();
    expect(document.getElementById("review-sel-hint")).toBeNull();
  });

  it("shows no Select hint with zero dates", async () => {
    stub(inbox(() => [batch(1, 3)]));
    const user = userEvent.setup();
    render(<Tab list={[]} />);
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    expect(document.getElementById("review-sel-hint")).toBeNull();
  });

  it.each([
    ["accept 200", "accept"],
    ["decline 204", "decline"],
    ["accept 404", "404"],
    ["a refetch that drops the open batch", "vanish"],
  ])("after %s the Select toggle is free and the hint is gone", async (_n, how) => {
    let list = [batch(1, 3)];
    stub({
      ...inbox(() => list),
      [acceptKey(1)]: () => (how === "404" ? json({ error: "batch_not_found" }, 404) : json({ created: 3, unlinked: 0 })),
      [declineKey(1)]: () => new Response(null, { status: 204 }),
    });
    const user = userEvent.setup();
    render(<Tab list={[ADA, BOB]} />);
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    if (how === "accept" || how === "404") {
      await user.click(addBtn(3));
    } else if (how === "decline") {
      await user.click(btn("Decline all"));
    } else {
      list = [];
      await act(async () => {
        await capture.refetch?.();
      });
    }
    await waitFor(() => expect(noReview()).toBe(true));
    expect(aria(selToggle(), "aria-disabled")).toBeNull();
    expect(document.getElementById("review-sel-hint")).toBeNull();
  });

  it("an in-flight bulk kind change finishing after Review left select mode still reports: success via onNotice", async () => {
    stub(inbox(() => [batch(1, 3)]));
    const hold = deferred();
    const notice = vi.fn();
    const user = userEvent.setup();
    render(<Tab list={[ADA, BOB]} onNotice={notice} onBulkKind={() => hold.promise.then(() => ({ kind: "ok" as const, data: undefined }))} />);
    await screen.findByText(`${EMAIL} sent you 3 dates`);
    await user.click(selToggle());
    await user.click(screen.getByRole("checkbox", { name: "Ada Lovelace" }));
    await user.selectOptions(screen.getByRole("combobox"), "Anniversary");
    await user.click(screen.getByRole("button", { name: /^Change kind/ }));
    await user.click(reviewBtn(3));
    expect(screen.getByTestId("select-status").textContent).toBe("Selection cleared.");
    await act(async () => {
      hold.resolve(json({}));
    });
    await waitFor(() => expect(notice).toHaveBeenCalledWith("Changed 1 date to Anniversary."));
  });

  it("an in-flight bulk kind change failing after Review left select mode reports in select-status", async () => {
    stub(inbox(() => [batch(1, 3)]));
    const hold = deferred();
    const notice = vi.fn();
    const user = userEvent.setup();
    render(<Tab list={[ADA, BOB]} onNotice={notice} onBulkKind={() => hold.promise.then(() => ({ kind: "generic" as const }))} />);
    await screen.findByText(`${EMAIL} sent you 3 dates`);
    await user.click(selToggle());
    await user.click(screen.getByRole("checkbox", { name: "Ada Lovelace" }));
    await user.selectOptions(screen.getByRole("combobox"), "Anniversary");
    await user.click(screen.getByRole("button", { name: /^Change kind/ }));
    await user.click(reviewBtn(3));
    await act(async () => {
      hold.resolve(json({}));
    });
    await waitFor(() => expect(screen.getByTestId("select-status").textContent).toBe(failureText("generic")));
    expect(notice).not.toHaveBeenCalled();
  });

  it("fires the section's onDatesAdded through the tab", async () => {
    stub({ ...inbox(() => [batch(1, 3)]), [acceptKey(1)]: () => json({ created: 3, unlinked: 0 }) });
    const added = vi.fn();
    const user = userEvent.setup();
    render(<Tab list={[ADA]} onDatesAdded={added} />);
    await user.click(await screen.findByRole("button", { name: `Review 3 dates from ${EMAIL}` }));
    await user.click(addBtn(3));
    await waitFor(() => expect(added).toHaveBeenCalledTimes(1));
  });
});
