import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiResult, Birthday, KindsInfo, ListView } from "./api";
import { BirthdaysTab } from "./BirthdaysTab";
import { routingStub, withEmptyCopyLists } from "./test-helpers";
import { useCalendar } from "./useCalendar";
import type * as SelectMode from "./useSelectMode";

// Lets one test lower the select cap so the capped path renders three rows, not 501. Undefined keeps the real MAX_SELECT.
const cap = vi.hoisted(() => ({ value: undefined as number | undefined }));
vi.mock("./useSelectMode", async (importOriginal) => {
  const real = await importOriginal<typeof SelectMode>();
  return {
    ...real,
    useSelectMode: (p: Parameters<typeof real.useSelectMode>[0]) => real.useSelectMode({ ...p, maxSelect: cap.value }),
  };
});
beforeEach(() => {
  const table = withEmptyCopyLists({});
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const h = table[`${init?.method ?? "GET"} ${path}`];
      return Promise.resolve(h ? h() : new Response("<html>edge</html>", { status: 404, headers: { "Content-Type": "text/html" } }));
    }),
  );
});
afterEach(() => {
  cap.value = undefined;
  vi.unstubAllGlobals();
});

const TODAY = "2026-11-16";
const ROUTING = routingStub([]);
const KINDS: KindsInfo = { kinds: [], status: "ok", refetch: () => Promise.resolve() };

function bd(id: number, name: string, day: number): Birthday {
  return {
    id,
    name,
    month: 11,
    day,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: "alex@example.com",
    reminder_offsets: [],
    kind: { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true },
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
  };
}

const ADA = bd(2, "Ada Lovelace", 17);
const BOB = bd(5, "Bob Stone", 18);
const CAL = bd(7, "Cal Reed", 19);

type BulkResult = ApiResult<undefined>;
type Props = {
  list: Birthday[];
  view: ListView;
  filter: ReadonlySet<number>;
  today?: string;
  pastOpen?: boolean;
  onBulkKind?: (ids: number[], kindId: number) => Promise<BulkResult>;
  onNotice?: (text: string) => void;
};

const KINDS_OK: KindsInfo = {
  kinds: [
    { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true, date_count: 3 },
    { id: 2, name: "Anniversary", built_in: true, tint: 1, gift_ideas: true, notes: true, date_count: 0 },
  ],
  status: "ok",
  refetch: () => Promise.resolve(),
};

function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// Drives BirthdaysTab directly so a test can change the list, the resolved view and the filter Set identity by rerender.
function Harness({ list, view, filter, today = TODAY, pastOpen = false, onBulkKind, onNotice }: Props) {
  const cal = useCalendar(today, "year", () => undefined);
  return (
    <>
      <button type="button">outside</button>
      <BirthdaysTab
        list={list}
        loading={false}
        alert={null}
        retry={() => undefined}
        view={view}
        viewDisabled={false}
        onView={() => undefined}
        today={today}
        open={() => undefined}
        settings={null}
        saveStatus=""
        goAdd={() => undefined}
        cal={cal}
        kinds={onBulkKind === undefined ? KINDS : KINDS_OK}
        filter={filter}
        setFilter={() => undefined}
        pastOpen={pastOpen}
        setPastOpen={() => undefined}
        onBulkKind={onBulkKind ?? (() => Promise.resolve({ kind: "ok" as const, data: undefined }))}
        onNotice={onNotice ?? (() => undefined)}
        onSessionFailure={() => undefined}
        onListStale={() => undefined}
        routingInfo={ROUTING}
        cutover={null}
        onCutoverDismissed={() => undefined}
      />
    </>
  );
}

function setup(props: Props) {
  const user = userEvent.setup();
  const r = render(<Harness {...props} />);
  return { user, rerender: (next: Props) => r.rerender(<Harness {...next} />) };
}

const status = () => screen.getByTestId("select-status");
const box = (name: string) => screen.getByRole("checkbox", { name });
const hasBar = () => screen.queryByRole("region", { name: "Actions for selected dates" }) !== null;

describe("select all cap, rendered", () => {
  it("Select all shown keeps the first rows in display order, shows the count and the second-pass message, and stays offered", async () => {
    cap.value = 2;
    const { user } = setup({ list: [CAL, ADA, BOB], view: "name", filter: new Set() });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: "Select all shown" }));
    expect(box("Ada Lovelace")).toBeChecked();
    expect(box("Bob Stone")).toBeChecked();
    expect(box("Cal Reed")).not.toBeChecked();
    expect(screen.getByText("2 selected")).toBeInTheDocument();
    expect(status().textContent).toBe("Selected 2 of 3; select the rest in a second pass.");
    expect(screen.getByRole("button", { name: "Select all shown" })).toBeInTheDocument();
  });
});

describe("select mode driven by props", () => {
  it("a list refetch that drops selected ids drops exactly those ids, silently", async () => {
    const { user, rerender } = setup({ list: [ADA, BOB, CAL], view: "name", filter: new Set() });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(box("Ada Lovelace"));
    await user.click(box("Bob Stone"));
    rerender({ list: [ADA, CAL], view: "name", filter: new Set() });
    expect(box("Ada Lovelace")).toBeChecked();
    expect(box("Cal Reed")).not.toBeChecked();
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    expect(status().textContent).toBe("");
  });

  it("a filter Set with a new identity but the same contents keeps the selection and announces nothing", async () => {
    const { user, rerender } = setup({ list: [ADA, BOB], view: "name", filter: new Set([1]) });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(box("Ada Lovelace"));
    rerender({ list: [ADA, BOB], view: "name", filter: new Set([1]) });
    expect(box("Ada Lovelace")).toBeChecked();
    expect(status().textContent).toBe("");
  });

  it("a resolved view change (a settings rollback) clears the selection, announces it, and exits for Calendar", async () => {
    const { user, rerender } = setup({ list: [ADA, BOB], view: "name", filter: new Set() });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(box("Ada Lovelace"));
    rerender({ list: [ADA, BOB], view: "month", filter: new Set() });
    expect(box("Ada Lovelace")).not.toBeChecked();
    expect(status().textContent).toBe("Selection cleared.");
    expect(hasBar()).toBe(true);
    await user.click(box("Ada Lovelace"));
    rerender({ list: [ADA, BOB], view: "calendar", filter: new Set() });
    expect(hasBar()).toBe(false);
    expect(status().textContent).toBe("Selection cleared.");
    expect(screen.getByRole("button", { name: "Select" }).getAttribute("aria-disabled")).toBe("true");
  });

  it("an emptied list ends select mode and moves focus from the toggle to the heading", async () => {
    const { user, rerender } = setup({ list: [ADA], view: "name", filter: new Set() });
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(box("Ada Lovelace"));
    screen.getByRole("button", { name: "Done" }).focus();
    rerender({ list: [], view: "name", filter: new Set() });
    expect(hasBar()).toBe(false);
    expect(document.activeElement === screen.getByRole("heading", { level: 2, name: "Dates" })).toBe(true);
  });

  it("an emptied list leaves focus alone when it was outside the select controls", async () => {
    const { user, rerender } = setup({ list: [ADA], view: "name", filter: new Set() });
    await user.click(screen.getByRole("button", { name: "Select" }));
    screen.getByRole("button", { name: "outside" }).focus();
    rerender({ list: [], view: "name", filter: new Set() });
    expect(document.activeElement === screen.getByRole("button", { name: "outside" })).toBe(true);
    expect(hasBar()).toBe(false);
  });

  it("an emptied list moves focus from a button inside the bar to the heading", async () => {
    const { user, rerender } = setup({ list: [ADA], view: "name", filter: new Set() });
    await user.click(screen.getByRole("button", { name: "Select" }));
    screen.getByRole("button", { name: "Select all shown" }).focus();
    rerender({ list: [], view: "name", filter: new Set() });
    expect(hasBar()).toBe(false);
    expect(document.activeElement === screen.getByRole("heading", { level: 2, name: "Dates" })).toBe(true);
  });
});

describe("late bulk results driven by props", () => {
  const NOT_FOUND = { kind: "not_found" } as const;
  const NOT_FOUND_TEXT = "That date isn't available any more.";
  const OK: BulkResult = { kind: "ok", data: undefined };
  const changeBtn = () => screen.getByRole("button", { name: "Change kind" });

  // Mounts with one pending bulk request, ADA ticked and Change kind pressed.
  async function pending(first: Partial<Props> = {}, alsoTick: string[] = []) {
    const d = deferred<BulkResult>();
    const onBulkKind = vi.fn(() => d.promise);
    const onNotice = vi.fn();
    const base: Props = { list: [ADA, BOB, CAL], view: "name", filter: new Set(), onBulkKind, onNotice, ...first };
    const { user, rerender } = setup(base);
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(box("Ada Lovelace"));
    for (const name of alsoTick) {
      await user.click(box(name));
    }
    await user.click(changeBtn());
    return { user, rerender: (next: Partial<Props>) => rerender({ ...base, ...next }), d, onBulkKind, onNotice };
  }

  it("a late failure after the list became empty routes to onNotice", async () => {
    const { rerender, d, onNotice } = await pending();
    rerender({ list: [] });
    expect(hasBar()).toBe(false);
    d.resolve(NOT_FOUND);
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(NOT_FOUND_TEXT));
    expect(onNotice).toHaveBeenCalledTimes(1);
  });

  it("a late result after a Past change is applied in the tab and the message survives the change meanwhile", async () => {
    const { rerender, d, onNotice } = await pending({ pastOpen: true });
    rerender({ pastOpen: false });
    expect(status().textContent).toBe("Changing 1 date…");
    d.resolve(OK);
    await waitFor(() => expect(status().textContent).toBe("Changed 1 date to Birthday."));
    expect(onNotice).toHaveBeenCalledTimes(0);
  });

  it("a late result after a kind-filter change is applied in the tab", async () => {
    const { rerender, d, onNotice } = await pending();
    rerender({ filter: new Set([1]) });
    expect(status().textContent).toBe("Selection cleared.");
    d.resolve(OK);
    await waitFor(() => expect(status().textContent).toBe("Changed 1 date to Birthday."));
    expect(onNotice).toHaveBeenCalledTimes(0);
  });

  it("a list prune leaves an existing error message untouched", async () => {
    const { rerender, d } = await pending({}, ["Bob Stone"]);
    d.resolve(NOT_FOUND);
    await waitFor(() => expect(status().textContent).toBe(NOT_FOUND_TEXT));
    rerender({ list: [ADA, CAL] });
    expect(box("Ada Lovelace")).toBeChecked();
    expect(status().textContent).toBe(NOT_FOUND_TEXT);
    expect(status().className).toBe("status selstatus err");
  });
});

describe("stale selection guard", () => {
  it("Change kind with selected ids that are no longer shown sends nothing and announces nothing", async () => {
    // A one-off passes while Past is closed: it stays selected but leaves the shown ids.
    const ONE_OFF: Birthday = { ...bd(9, "Dan Once", 17), year: 2026, yearly: false };
    const onBulkKind = vi.fn(() => Promise.resolve<BulkResult>({ kind: "ok", data: undefined }));
    const base: Props = { list: [ADA, ONE_OFF], view: "name", filter: new Set(), onBulkKind };
    const { user, rerender } = setup(base);
    await user.click(screen.getByRole("button", { name: "Select" }));
    await user.click(box("Dan Once"));
    rerender({ ...base, today: "2026-11-18" });
    expect(screen.getByText("1 selected")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Change kind" }));
    expect(onBulkKind).toHaveBeenCalledTimes(0);
    expect(status().textContent).toBe("");
  });
});
