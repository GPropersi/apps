import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Gift, LinkedMember, Note, Settings } from "./api";
import { withEmptyShares, withNotes } from "./test-helpers";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const JSON_CT = { "Content-Type": "application/json" };
const EMAIL = "alex@example.com";
const AL = "al@example.test";
const BO = "bo@example.test";
const GET = "GET /api/birthdays/1";
const PUT = "PUT /api/birthdays/1/linked-with";
const DEL = "DELETE /api/birthdays/1/link";
const UNLINKED = "Unlinked. You keep your copy, and you no longer see each other's shared notes and gift ideas.";

const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) {
      await new Promise<void>((r) => setTimeout(r, 0));
    }
  });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(withNotes(body)), { status, headers: JSON_CT });
}
function errJson(code: string, status: number): Response {
  return new Response(JSON.stringify({ error: code }), { status, headers: JSON_CT });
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

const SETTINGS: Settings = {
  auto_remind: false,
  default_offsets: [7, 1],
  start_tab: "auto",
  list_view: "upcoming",
  calendar_zoom: "month",
  color_scheme: "confetti",
  send_hour: 7,
  time_zone: "America/Los_Angeles",
  default_ntfy: "main",
  ntfy: true,
  destinations: 0,
  stale_destinations: 0,
};

function bd(id: number, name: string, over: Partial<Birthday> = {}): Birthday {
  return {
    id,
    name,
    month: 11,
    day: 16,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: EMAIL,
    reminder_offsets: [],
    kind: { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true },
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
    ...over,
  };
}

const SAM = bd(1, "Sam Rivera");
const ZED = bd(3, "Zed Young", { is_mine: false, owner_email: "pat@example.com" });
const MEMBERS: LinkedMember[] = [
  { email: AL, i_cut: false, sharing: true },
  { email: BO, i_cut: false, sharing: true },
];
const JO_GIFT: Gift = { id: 21, text: "Jo's gift idea", shared: true, author_email: "jo@example.test", mine: false };
const JO_NOTE: Note = {
  text: "Jo's shared note",
  shared: true,
  author_email: "jo@example.test",
  mine: false,
  updated_at: "2026-11-01T00:00:00Z",
};

function detail(members: LinkedMember[], withJo: boolean) {
  return json({
    birthday: SAM,
    shares: [],
    gifts: withJo ? [JO_GIFT] : [],
    notes: withJo ? [JO_NOTE] : [],
    linked_with: members,
  });
}

let calls: string[] = [];

function mount(routes: Routes = {}) {
  calls = [];
  const table: Routes = {
    ...withEmptyShares({}),
    "GET /api/me": () => json({ email: EMAIL, settings: SETTINGS }),
    "GET /api/birthdays": () => json({ birthdays: [SAM, ZED] }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    "GET /api/kinds": () => json({ kinds: [] }),
    ...routes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const h = table[key];
      return Promise.resolve(h ? h(init) : errJson("not_found", 404));
    }),
  );
  return { user: userEvent.setup(), ...render(<App />) };
}

const NOTE = "Unlink stops sharing with everyone above, all at once.";
const count = (key: string) => calls.filter((c) => c === key).length;
const live = () => screen.getByTestId("detail-live");
const unlinkBtn = () => screen.getByRole("button", { name: "Unlink from everyone" });
const sw = (email: string) => screen.getByRole("switch", { name: `Sharing with ${email}` });
const yes = () => screen.getByRole("button", { name: "Yes, unlink everyone" });
const cancelBtn = () => screen.getByRole("button", { name: "Cancel" });
const confirmsOpen = () => screen.queryAllByRole("group").filter((el) => el.classList.contains("confirm")).length;

async function open(routes: Routes) {
  window.history.replaceState(null, "", "#/b/1");
  const m = mount({ [GET]: () => detail(MEMBERS, true), ...routes });
  await screen.findByRole("heading", { level: 2, name: "Linked with" });
  return m;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 16, 12, 0, 0));
  window.sessionStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

describe("Linked with on the detail", () => {
  it("shows the empty line on an owned date and nothing on a live share", async () => {
    window.history.replaceState(null, "", "#/b/1");
    mount({ [GET]: () => detail([], false) });
    await screen.findByRole("heading", { level: 2, name: "Linked with" });
    expect(screen.getByText("Not linked with anyone.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Unlink from everyone" })).toBeNull();
  });

  it("is absent on a date you do not own", async () => {
    window.history.replaceState(null, "", "#/b/3");
    mount({ "GET /api/birthdays/3": () => json({ birthday: ZED, gifts: [] }) });
    await screen.findByRole("heading", { level: 2, name: "Zed Young" });
    expect(screen.queryByRole("heading", { level: 2, name: "Linked with" })).toBeNull();
  });

  it("sets the Unlink button apart with a line saying it unlinks everyone", async () => {
    await open({});
    const note = screen.getByText(NOTE);
    expect(unlinkBtn()).toHaveAccessibleDescription(NOTE);
    const noteRow = note.closest(".unlinkrow");
    expect(noteRow !== null).toBe(true);
    expect(noteRow === unlinkBtn().closest(".unlinkrow")).toBe(true);
  });

  it("shows others' notes and gifts and the members from the read", async () => {
    await open({});
    expect(sw(AL).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Jo's gift idea")).toBeInTheDocument();
    expect(screen.getByText("Jo's shared note")).toBeInTheDocument();
  });

  it("names others' notes and gifts with the author and keeps them read-only", async () => {
    await open({});
    expect(screen.queryAllByRole("group", { name: "jo@example.test Jo's shared note" }).length).toBe(1);
    expect(screen.queryAllByRole("group", { name: "Jo's gift idea from jo@example.test" }).length).toBe(1);
    const sections = [
      screen.getByRole("heading", { name: "Gift ideas shared by others" }).closest("section"),
      screen.getByRole("heading", { name: "Notes shared by others" }).nextElementSibling,
    ];
    for (const s of sections) {
      for (const role of ["button", "checkbox", "textbox"] as const) {
        expect(within(s as HTMLElement).queryAllByRole(role).length).toBe(0);
      }
    }
  });
});

describe("Unlink confirm", () => {
  it("opens with focus on Cancel and states the consequence", async () => {
    const { user } = await open({});
    await user.click(unlinkBtn());
    expect(document.activeElement === cancelBtn()).toBe(true);
    expect(screen.getByText("Unlink this date from everyone?")).toBeInTheDocument();
    const text = screen.getByRole("group", { name: "Unlink this date from everyone?" }).textContent ?? "";
    expect(text).toContain("they'll stop seeing yours. You keep your copy.");
    expect(live().textContent).toContain("Unlink this date from everyone? You'll stop seeing their shared notes");
    expect(confirmsOpen()).toBe(1);
  });

  it("returns focus to Unlink on Cancel and on Escape", async () => {
    const { user } = await open({});
    await user.click(unlinkBtn());
    await user.click(cancelBtn());
    expect(confirmsOpen()).toBe(0);
    expect(document.activeElement === unlinkBtn()).toBe(true);
    await user.click(unlinkBtn());
    await user.keyboard("{Escape}");
    expect(confirmsOpen()).toBe(0);
    expect(document.activeElement === unlinkBtn()).toBe(true);
  });

  it("keeps one confirm: opening Delete closes Unlink and vice versa", async () => {
    const { user } = await open({});
    await user.click(unlinkBtn());
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(confirmsOpen()).toBe(1);
    expect(screen.queryByRole("button", { name: "Yes, unlink everyone" })).toBeNull();
    await user.click(unlinkBtn());
    expect(confirmsOpen()).toBe(1);
    expect(screen.queryByRole("button", { name: "Yes, delete" })).toBeNull();
  });

  it("unlinks: busy while held, one DELETE, then empty section, heading focus, announcement, notes gone", async () => {
    const del = deferred();
    let reads = 0;
    const { user } = await open({
      [DEL]: () => del.promise,
      [GET]: () => {
        reads += 1;
        return reads === 1 ? detail(MEMBERS, true) : detail([], false);
      },
    });
    await user.click(unlinkBtn());
    await user.click(yes());
    expect(sw(AL).getAttribute("aria-busy")).toBe("true");
    expect(sw(AL).getAttribute("aria-disabled")).toBe("true");
    expect(yes()).toBeDisabled();
    await user.click(yes());
    expect(count(DEL)).toBe(1);
    // Cancel works in flight and returns focus to the (aria-disabled) Unlink, which then opens nothing.
    await user.click(cancelBtn());
    expect(document.activeElement === unlinkBtn()).toBe(true);
    expect(unlinkBtn().getAttribute("aria-disabled")).toBe("true");
    await user.click(unlinkBtn());
    expect(confirmsOpen()).toBe(0);
    expect(live().textContent).toBe("Finish the sharing change first.");
    await act(async () => {
      del.resolve(noContent());
    });
    await waitFor(() => expect(live().textContent).toBe(UNLINKED));
    expect(screen.getByText("Not linked with anyone.")).toBeInTheDocument();
    expect(screen.queryByText("Jo's gift idea")).toBeNull();
    expect(screen.queryByText("Jo's shared note")).toBeNull();
    expect(document.activeElement === screen.getByRole("heading", { level: 2, name: "Sam Rivera" })).toBe(true);
  });

  it("does not steal focus when the person moved it elsewhere", async () => {
    const del = deferred();
    const { user } = await open({ [DEL]: () => del.promise });
    await user.click(unlinkBtn());
    await user.click(yes());
    const other = screen.getByRole("button", { name: "Delete" });
    other.focus();
    await act(async () => {
      del.resolve(noContent());
    });
    await waitFor(() => expect(live().textContent).toBe(UNLINKED));
    expect(document.activeElement === other).toBe(true);
  });

  it("announces the fixed text even when the refresh fails", async () => {
    let reads = 0;
    const { user } = await open({
      [DEL]: () => noContent(),
      [GET]: () => {
        reads += 1;
        return reads === 1 ? detail(MEMBERS, true) : errJson("server", 500);
      },
    });
    await user.click(unlinkBtn());
    await user.click(yes());
    await waitFor(() => expect(live().textContent).toBe(UNLINKED));
  });

  it("treats a 404 as already unlinked: closes, refreshes and announces", async () => {
    let reads = 0;
    const { user } = await open({
      [DEL]: () => errJson("not_found", 404),
      [GET]: () => {
        reads += 1;
        return reads === 1 ? detail(MEMBERS, true) : detail([], false);
      },
    });
    await user.click(unlinkBtn());
    await user.click(yes());
    await waitFor(() => expect(live().textContent).toBe("This date is no longer linked."));
    expect(confirmsOpen()).toBe(0);
    expect(screen.getByText("Not linked with anyone.")).toBeInTheDocument();
    expect(count(GET)).toBe(2);
  });

  it("keeps the confirm open and shows the failure on a 500", async () => {
    const { user } = await open({ [DEL]: () => errJson("server", 500) });
    await user.click(unlinkBtn());
    await user.click(yes());
    await waitFor(() => expect(screen.getAllByRole("alert").some((a) => (a.textContent ?? "") !== "")).toBe(true));
    expect(confirmsOpen()).toBe(1);
    expect(yes()).toBeEnabled();
  });

  it("clears the section alert when Yes, unlink everyone is pressed", async () => {
    const done = deferred();
    let first = true;
    const { user } = await open({
      [DEL]: () => {
        if (first) {
          first = false;
          return errJson("server", 500);
        }
        return done.promise;
      },
    });
    await user.click(unlinkBtn());
    await user.click(yes());
    await waitFor(() => expect(screen.getAllByRole("alert").some((a) => (a.textContent ?? "") !== "")).toBe(true));
    await user.click(yes());
    await flush();
    expect(screen.getAllByRole("alert").every((a) => (a.textContent ?? "") === "")).toBe(true);
    done.resolve(noContent());
    await flush();
  });
});

describe("Unlink blocked states", () => {
  it("blocks the opener while a toggle is in flight, with its reason", async () => {
    const put = deferred();
    const { user } = await open({ [PUT]: () => put.promise });
    await user.click(sw(AL));
    expect(unlinkBtn().getAttribute("aria-disabled")).toBe("true");
    expect(unlinkBtn().getAttribute("aria-describedby")).not.toBeNull();
    expect(unlinkBtn()).toHaveAccessibleDescription(`${NOTE} Finish the sharing change first.`);
    await user.click(unlinkBtn());
    expect(confirmsOpen()).toBe(0);
    expect(live().textContent).toBe("Finish the sharing change first.");
    await act(async () => {
      put.resolve(noContent());
    });
    await flush();
  });

  it("blocks the opener while Delete is in flight, with its own reason", async () => {
    const del = deferred();
    const { user } = await open({ "DELETE /api/birthdays/1": () => del.promise });
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Yes, delete" }));
    expect(unlinkBtn().getAttribute("aria-disabled")).toBe("true");
    expect(unlinkBtn()).toHaveAccessibleDescription(`${NOTE} Wait for the delete or stop to finish.`);
    await user.click(unlinkBtn());
    expect(live().textContent).toBe("Wait for the delete or stop to finish.");
    await act(async () => {
      del.resolve(noContent());
    });
    await flush();
  });

  it("disables Yes, unlink everyone while a toggle is held and exposes the reason; Cancel and Escape still work", async () => {
    const put = deferred();
    const { user } = await open({ [PUT]: () => put.promise });
    await user.click(unlinkBtn());
    await user.click(sw(AL));
    expect(yes()).toBeDisabled();
    const group = screen.getByRole("group", { name: "Unlink this date from everyone?" });
    const wrapper = group.parentElement;
    expect(wrapper).not.toBeNull();
    expect(wrapper).toHaveAccessibleDescription("Finish the sharing change first.");
    act(() => cancelBtn().focus());
    await user.keyboard("{Escape}");
    expect(confirmsOpen()).toBe(0);
    await act(async () => {
      put.resolve(noContent());
    });
    await flush();
  });

  it("closes the confirm and focuses the heading when the list empties under it", async () => {
    const put = deferred();
    let reads = 0;
    const { user } = await open({
      [GET]: () => {
        reads += 1;
        return detail(reads === 1 ? [{ email: AL, i_cut: false, sharing: true }] : [], false);
      },
      [PUT]: () => put.promise,
    });
    await user.click(unlinkBtn());
    await user.click(sw(AL));
    await act(async () => {
      put.resolve(errJson("not_found", 404));
    });
    await waitFor(() => expect(confirmsOpen()).toBe(0));
    await waitFor(() => expect(document.activeElement === document.getElementById("lw-h")).toBe(true));
  });

  it("keeps a Delete confirm opened during an Unlink open and focus where it is", async () => {
    const del = deferred();
    const { user } = await open({ [DEL]: () => del.promise });
    await user.click(unlinkBtn());
    await user.click(yes());
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const delYes = screen.getByRole("button", { name: "Yes, delete" });
    delYes.focus();
    await act(async () => {
      del.resolve(noContent());
    });
    await waitFor(() => expect(live().textContent).toBe(UNLINKED));
    expect(confirmsOpen()).toBe(1);
    expect(document.activeElement === screen.getByRole("button", { name: "Yes, delete" })).toBe(true);
  });
});

describe("refresh after a change", () => {
  it("takes the members from the refreshed read", async () => {
    let reads = 0;
    const { user } = await open({
      [PUT]: () => noContent(),
      [GET]: () => {
        reads += 1;
        return reads === 1
          ? detail(MEMBERS, true)
          : detail([...MEMBERS, { email: "cy@example.test", i_cut: false, sharing: true }], true);
      },
    });
    await user.click(sw(AL));
    await waitFor(() => expect(screen.getByRole("switch", { name: "Sharing with cy@example.test" })).toBeInTheDocument());
  });

  it("keeps the new value and shows the Reload alert when the refresh answers 500", async () => {
    let reads = 0;
    const { user } = await open({
      [PUT]: () => noContent(),
      [GET]: () => {
        reads += 1;
        return reads === 1 ? detail(MEMBERS, true) : errJson("server", 500);
      },
    });
    await user.click(sw(AL));
    await waitFor(() => expect(screen.getByRole("button", { name: /reload this date/i })).toBeInTheDocument());
    expect(sw(AL).getAttribute("aria-checked")).toBe("false");
  });

  it("never lets an older read bring hidden items back (toggle then toggle)", async () => {
    const get2 = deferred();
    const putB = deferred();
    let reads = 0;
    const { user } = await open({
      [GET]: () => {
        reads += 1;
        if (reads === 1) {
          return detail(MEMBERS, true);
        }
        if (reads === 2) {
          return get2.promise;
        }
        return detail(MEMBERS, false);
      },
      [PUT]: (init) => (String(init?.body).includes(BO) ? putB.promise : noContent()),
    });
    await user.click(sw(AL));
    await waitFor(() => expect(reads).toBe(2));
    await user.click(sw(BO));
    await act(async () => {
      get2.resolve(detail(MEMBERS, true));
    });
    await flush();
    await act(async () => {
      putB.resolve(noContent());
    });
    await waitFor(() => expect(reads).toBe(4));
    await flush();
    expect(screen.queryByText("Jo's gift idea")).toBeNull();
    expect(screen.queryByText("Jo's shared note")).toBeNull();
    expect(count(GET)).toBe(4);
  });

  it("never lets an older read bring hidden items back (toggle then Unlink)", async () => {
    const get2 = deferred();
    const del = deferred();
    let reads = 0;
    const { user } = await open({
      [GET]: () => {
        reads += 1;
        if (reads === 1) {
          return detail(MEMBERS, true);
        }
        if (reads === 2) {
          return get2.promise;
        }
        return detail([], false);
      },
      [PUT]: () => noContent(),
      [DEL]: () => del.promise,
    });
    await user.click(sw(AL));
    await waitFor(() => expect(reads).toBe(2));
    // Toggle A's refresh is held, so its busy flag is still set; the opener is blocked until it settles.
    await act(async () => {
      get2.resolve(detail(MEMBERS, true));
    });
    await waitFor(() => expect(unlinkBtn().getAttribute("aria-disabled")).toBeNull());
    await user.click(unlinkBtn());
    await user.click(yes());
    await act(async () => {
      del.resolve(noContent());
    });
    await waitFor(() => expect(live().textContent).toBe(UNLINKED));
    await flush();
    expect(screen.queryByText("Jo's gift idea")).toBeNull();
    expect(screen.queryByText("Jo's shared note")).toBeNull();
  });

  it("latest wins when the second PUT settles before the first refresh does", async () => {
    const get2 = deferred();
    let reads = 0;
    const { user } = await open({
      [GET]: () => {
        reads += 1;
        if (reads === 1) {
          return detail(MEMBERS, true);
        }
        if (reads === 2) {
          return get2.promise;
        }
        return detail(MEMBERS, false);
      },
      [PUT]: () => noContent(),
    });
    await user.click(sw(AL));
    await waitFor(() => expect(reads).toBe(2));
    await user.click(sw(BO));
    await waitFor(() => expect(reads).toBe(3));
    await act(async () => {
      get2.resolve(detail(MEMBERS, true));
    });
    await flush();
    expect(screen.queryByText("Jo's gift idea")).toBeNull();
    expect(count(GET)).toBe(3);
  });

  it("leaves no Reload alert once two overlapping toggles have both refreshed", async () => {
    const { user } = await open({ [PUT]: () => noContent() });
    await user.click(sw(AL));
    await user.click(sw(BO));
    await flush();
    await waitFor(() => expect(screen.queryByRole("button", { name: /reload this date/i })).toBeNull());
  });
});
