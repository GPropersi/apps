import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { withEmptyCopyLists } from "./test-helpers";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;
type User = ReturnType<typeof userEvent.setup>;

const JSON_CT = { "Content-Type": "application/json" };
const EMAIL = "alex@example.com";
const FILTER_KEY = "birthdays:kind-filter";
const DEL_10 = "DELETE /api/kinds/10";
const DEL_11 = "DELETE /api/kinds/11";
const GET_KINDS = "GET /api/kinds";
const GET_DATES = "GET /api/birthdays";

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
  let resolve!: (r: Response | Promise<Response>) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const SETTINGS = {
  auto_remind: false,
  default_offsets: [7, 1],
  start_tab: "add",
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

function kd(id: number, name: string, over: Record<string, unknown> = {}) {
  return { id, name, built_in: id <= 2, tint: id % 6, gift_ideas: true, notes: true, date_count: 0, ...over };
}
const BIRTHDAY = kd(1, "Birthday", { date_count: 12 });
const ANNIV = kd(2, "Anniversary", { date_count: 1 });
const OTHER = kd(3, "Other kinds", { date_count: 4 });
const RENEWAL = kd(10, "Renewal", { date_count: 3 });
const PET = kd(11, "Pet adoption", { date_count: 0 });
const KINDS = [BIRTHDAY, ANNIV, OTHER, RENEWAL, PET];

function dateOf(id: number, kind: ReturnType<typeof kd>) {
  return {
    id,
    name: `Date ${id}`,
    month: 11,
    day: 20,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: EMAIL,
    reminder_offsets: [],
    kind: { id: kind.id, name: kind.name, built_in: kind.built_in, tint: kind.tint, gift_ideas: true, notes: true },
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
  };
}

let calls: string[] = [];
let bodies: unknown[] = [];

function mount(routes: Routes = {}, hash = "#/settings") {
  calls = [];
  bodies = [];
  window.history.replaceState(null, "", hash);
  const table: Routes = {
    ...withEmptyCopyLists({}),
    "GET /api/me": () => json({ email: EMAIL, settings: SETTINGS }),
    [GET_DATES]: () => json({ birthdays: [] }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    [GET_KINDS]: () => json({ kinds: KINDS }),
    ...routes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      if (typeof init?.body === "string") {
        bodies.push(JSON.parse(init.body));
      }
      const h = table[key];
      return Promise.resolve(h ? h(init) : html(404));
    }),
  );
  return { user: userEvent.setup(), ...render(<App />) };
}

const count = (key: string) => calls.filter((c) => c === key).length;
const lastBody = () => JSON.stringify(bodies[bodies.length - 1]);
const status = () => screen.getByTestId("kinds-status");
const editBtn = (n: string) => screen.getByRole("button", { name: `Edit ${n}` });
const delBtn = (n: string) => screen.getByRole("button", { name: `Delete ${n}…` });
const dialog = (n: string) => within(screen.getByRole("dialog", { name: `Delete ${n}?` }));
const noDialog = () => screen.queryByRole("dialog") === null;
const target = () => screen.getByRole("combobox", { name: "Move its dates to" }) as HTMLSelectElement;
const noTarget = () => screen.queryByRole("combobox", { name: "Move its dates to" }) === null;
const confirmBtn = (n: string) => dialog(n).getAllByRole("button")[0] as HTMLElement;
const cancelBtn = (n: string) => dialog(n).getByRole("button", { name: "Cancel" });
const focusedIs = (el: Element | null) => el !== null && document.activeElement === el;
const inDialog = () => document.activeElement?.closest(".dialog") != null;
const headingFocused = () => focusedIs(document.getElementById("kd-h"));
const alertOf = (n: string) => dialog(n).getByRole("alert").textContent ?? "";
const busyText = (n: string) => dialog(n).getByRole("status").textContent ?? "";
const stored = () => window.localStorage.getItem(FILTER_KEY);

async function settled() {
  await screen.findByRole("checkbox", { name: "Gift ideas for Renewal" });
  await waitFor(() => expect(count(GET_KINDS)).toBe(2));
}

async function openEdit(user: User, n: string) {
  await user.click(editBtn(n));
  await screen.findByRole("group", { name: `Edit ${n}` });
}

// Opens the edit form, then the delete dialog; returns once the dialog's silent kinds refresh was sent.
async function openDelete(user: User, n: string) {
  await openEdit(user, n);
  const before = count(GET_KINDS);
  await user.click(delBtn(n));
  await screen.findByRole("dialog", { name: `Delete ${n}?` });
  await waitFor(() => expect(count(GET_KINDS)).toBe(before + 1));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 16, 12, 0, 0));
  window.sessionStorage.clear();
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "#/");
});

describe("Settings kinds delete entry point", () => {
  it("shows the date-count hint and Delete only inside the edit form, never on closed cards", async () => {
    const { user } = mount();
    await settled();
    expect(screen.queryAllByRole("button", { name: /^Delete / }).length).toBe(0);
    await openEdit(user, "Renewal");
    expect(delBtn("Renewal").textContent).toBe("Delete Renewal…");
    expect(delBtn("Renewal").className).toBe("danger");
    expect(document.querySelector(".kdanger .hint")?.textContent).toBe(
      "3 dates use this kind. Deleting it moves them to a kind you pick.",
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await openEdit(user, "Pet adoption");
    expect(document.querySelector(".kdanger .hint")?.textContent).toBe("No dates use this kind.");
  });
});

describe("Settings kinds delete dialog", () => {
  it("opens with Cancel focused, a body, and a target select listing every kind but itself and Other kinds", async () => {
    const { user } = mount();
    await settled();
    await openDelete(user, "Renewal");
    expect(focusedIs(cancelBtn("Renewal"))).toBe(true);
    expect(dialog("Renewal").getByText("3 dates use this kind. Pick where they move, then delete it.") !== null).toBe(true);
    expect(Array.from(target().options).map((o) => o.textContent).join("|")).toBe("Birthday|Anniversary|Pet adoption");
    expect(target().value).toBe("1");
    expect(confirmBtn("Renewal").textContent).toBe("Move 3 dates and delete");
  });

  it("sends the default target Birthday, then refetches dates and kinds, announces the move and focuses the heading", async () => {
    let gone = false;
    const { user } = mount({
      [DEL_10]: () => {
        gone = true;
        return noContent();
      },
      [GET_KINDS]: () => json({ kinds: gone ? KINDS.filter((k) => k.id !== 10) : KINDS }),
    });
    await settled();
    await openDelete(user, "Renewal");
    const datesBefore = count(GET_DATES);
    const kindsBefore = count(GET_KINDS);
    const routingBefore = count("GET /api/routing");
    const destsBefore = count("GET /api/notify/destinations");
    await user.click(confirmBtn("Renewal"));
    await waitFor(() => expect(noDialog()).toBe(true));
    expect(count(DEL_10)).toBe(1);
    // The server drops the deleted kind's rules, so the routing view (and destinations) is reloaded exactly once.
    await waitFor(() => {
      expect(count("GET /api/routing")).toBe(routingBefore + 1);
      expect(count("GET /api/notify/destinations")).toBe(destsBefore + 1);
    });
    expect(lastBody()).toBe('{"target_kind_id":1}');
    expect(status().textContent).toBe("Deleted Renewal. 3 dates moved to Birthday.");
    await waitFor(() => expect(headingFocused()).toBe(true));
    expect(screen.queryByRole("group", { name: "Edit Renewal" }) === null).toBe(true);
    await waitFor(() => expect(count(GET_DATES)).toBe(datesBefore + 1));
    await waitFor(() => expect(count(GET_KINDS)).toBe(kindsBefore + 1));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Edit Renewal" }) === null).toBe(true));
  });

  it("sends the chosen target", async () => {
    const { user } = mount({ [DEL_10]: () => noContent() });
    await settled();
    await openDelete(user, "Renewal");
    await user.selectOptions(target(), "Anniversary");
    await user.click(confirmBtn("Renewal"));
    await waitFor(() => expect(noDialog()).toBe(true));
    expect(lastBody()).toBe('{"target_kind_id":2}');
    expect(status().textContent).toBe("Deleted Renewal. 3 dates moved to Anniversary.");
  });

  it("a kind with 0 dates shows no select, reads Delete kind and sends {}", async () => {
    const { user } = mount({ [DEL_11]: () => noContent() });
    await settled();
    await openDelete(user, "Pet adoption");
    expect(noTarget()).toBe(true);
    expect(dialog("Pet adoption").getByText("No dates use this kind.") !== null).toBe(true);
    expect(confirmBtn("Pet adoption").textContent).toBe("Delete kind");
    await user.click(confirmBtn("Pet adoption"));
    await waitFor(() => expect(noDialog()).toBe(true));
    expect(lastBody()).toBe("{}");
    expect(status().textContent).toBe("Deleted Pet adoption.");
    await waitFor(() => expect(headingFocused()).toBe(true));
  });

  it("Cancel and Escape send nothing, keep the edit form and return focus to the Delete button", async () => {
    const { user } = mount();
    await settled();
    await openDelete(user, "Renewal");
    await user.click(cancelBtn("Renewal"));
    expect(noDialog()).toBe(true);
    expect(screen.queryByRole("group", { name: "Edit Renewal" }) !== null).toBe(true);
    expect(focusedIs(delBtn("Renewal"))).toBe(true);
    await user.click(delBtn("Renewal"));
    await screen.findByRole("dialog", { name: "Delete Renewal?" });
    await user.keyboard("{Escape}");
    expect(noDialog()).toBe(true);
    expect(focusedIs(delBtn("Renewal"))).toBe(true);
    expect(screen.queryByRole("group", { name: "Edit Renewal" }) !== null).toBe(true);
    expect(count(DEL_10)).toBe(0);
  });

  it("wraps Tab inside the dialog in both directions", async () => {
    const { user } = mount();
    await settled();
    await openDelete(user, "Renewal");
    // Order: select, Delete, Cancel. Cancel is focused on open.
    await user.tab();
    expect(focusedIs(target())).toBe(true);
    await user.tab({ shift: true });
    expect(focusedIs(cancelBtn("Renewal"))).toBe(true);
    expect(inDialog()).toBe(true);
  });

  it("while in flight: one DELETE, Deleting labels, Cancel and Escape do nothing, closes only on the response", async () => {
    const d = deferred();
    const { user } = mount({ [DEL_10]: () => d.promise });
    await settled();
    await openDelete(user, "Renewal");
    expect(busyText("Renewal")).toBe("");
    await user.click(confirmBtn("Renewal"));
    await user.click(confirmBtn("Renewal"));
    expect(count(DEL_10)).toBe(1);
    expect(confirmBtn("Renewal").textContent).toBe("Deleting…");
    expect(confirmBtn("Renewal").getAttribute("aria-disabled")).toBe("true");
    expect(busyText("Renewal")).toBe("Deleting Renewal…");
    expect(cancelBtn("Renewal").getAttribute("aria-disabled")).toBe("true");
    await user.click(cancelBtn("Renewal"));
    await user.keyboard("{Escape}");
    expect(noDialog()).toBe(false);
    await act(async () => {
      d.resolve(noContent());
    });
    await waitFor(() => expect(noDialog()).toBe(true));
    expect(count(DEL_10)).toBe(1);
  });

  it("a 500 keeps the dialog open with the message, clears the in-flight state and keeps focus inside", async () => {
    const { user } = mount({ [DEL_10]: () => json({ error: "boom" }, 500) });
    await settled();
    await openDelete(user, "Renewal");
    await user.click(confirmBtn("Renewal"));
    await waitFor(() => expect(alertOf("Renewal")).toBe("Something went wrong on our side. Try again in a minute."));
    expect(confirmBtn("Renewal").textContent).toBe("Move 3 dates and delete");
    expect(confirmBtn("Renewal").hasAttribute("aria-disabled")).toBe(false);
    expect(busyText("Renewal")).toBe("");
    expect(inDialog()).toBe(true);
    expect(noDialog()).toBe(false);
  });

  it("Delete is ignored while an edit Save of the same kind is in flight", async () => {
    const d = deferred();
    const { user } = mount({ "PATCH /api/kinds/10": () => d.promise });
    await settled();
    await openEdit(user, "Renewal");
    await user.type(screen.getByRole("textbox", { name: /kind name/i }), "s");
    await user.click(within(screen.getByRole("group", { name: "Edit Renewal" })).getByRole("button", { name: "Save" }));
    expect(delBtn("Renewal").getAttribute("aria-disabled")).toBe("true");
    await user.click(delBtn("Renewal"));
    expect(noDialog()).toBe(true);
    await act(async () => {
      d.resolve(json({ ...RENEWAL, name: "Renewals" }));
    });
    await waitFor(() => expect(screen.queryByRole("group", { name: "Edit Renewals" }) === null).toBe(true));
  });

  it("an in-flight DELETE holds the kind across leaving and returning to Settings: Edit and the toggles are guarded", async () => {
    const d = deferred();
    let gone = false;
    const { user } = mount({
      [DEL_10]: () => d.promise,
      [GET_KINDS]: () => json({ kinds: gone ? KINDS.filter((k) => k.id !== 10) : KINDS }),
    });
    await settled();
    await openDelete(user, "Renewal");
    await user.click(confirmBtn("Renewal"));
    window.history.replaceState(null, "", "#/birthdays");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await waitFor(() => expect(screen.queryByTestId("kinds-status") === null).toBe(true));
    window.history.replaceState(null, "", "#/settings");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await screen.findByRole("checkbox", { name: "Notes for Renewal" });
    expect(editBtn("Renewal").getAttribute("aria-disabled")).toBe("true");
    const notes = screen.getByRole("checkbox", { name: "Notes for Renewal" });
    expect(notes.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(notes);
    await act(async () => {});
    expect(count("PATCH /api/kinds/10")).toBe(0);
    gone = true;
    await act(async () => {
      d.resolve(noContent());
    });
    await waitFor(() => expect(screen.queryByRole("checkbox", { name: "Notes for Renewal" }) === null).toBe(true));
  });
});

describe("Settings kinds delete races", () => {
  it("0-dates race: shows the message and the select, sends nothing until confirmed, focuses the select, one refetch", async () => {
    let n = 0;
    const { user } = mount({
      [DEL_11]: (init) => (JSON.parse(String(init?.body)).target_kind_id === undefined ? json({ error: "invalid_kind_target" }, 400) : noContent()),
      [GET_KINDS]: () => json({ kinds: ++n <= 3 ? KINDS : KINDS.map((k) => (k.id === 11 ? { ...k, date_count: 2 } : k)) }),
    });
    await settled();
    await openDelete(user, "Pet adoption");
    const kindsBefore = count(GET_KINDS);
    await user.click(confirmBtn("Pet adoption"));
    await waitFor(() => expect(alertOf("Pet adoption")).toBe("Pet adoption now has dates. Pick where they move."));
    await waitFor(() => expect(focusedIs(target())).toBe(true));
    expect(count(DEL_11)).toBe(1);
    await waitFor(() => expect(count(GET_KINDS)).toBe(kindsBefore + 1));
    await act(async () => {});
    expect(count(GET_KINDS)).toBe(kindsBefore + 1);
    await waitFor(() => expect(confirmBtn("Pet adoption").textContent).toBe("Move 2 dates and delete"));
    await user.click(confirmBtn("Pet adoption"));
    await waitFor(() => expect(noDialog()).toBe(true));
    expect(lastBody()).toBe('{"target_kind_id":1}');
  });

  it("select-shown race: refetches once, resets a vanished target to Birthday, keeps the dialog and focuses the select", async () => {
    let n = 0;
    const { user } = mount({
      [DEL_10]: () => json({ error: "invalid_kind_target" }, 400),
      [GET_KINDS]: () => json({ kinds: ++n <= 3 ? KINDS : KINDS.filter((k) => k.id !== 2) }),
    });
    await settled();
    await openDelete(user, "Renewal");
    await user.selectOptions(target(), "Anniversary");
    expect(target().value).toBe("2");
    const kindsBefore = count(GET_KINDS);
    await user.click(confirmBtn("Renewal"));
    await waitFor(() => expect(alertOf("Renewal")).toBe("Pick another kind to move its dates to."));
    await waitFor(() => expect(target().value).toBe("1"));
    expect(Array.from(target().options).map((o) => o.textContent).join("|")).toBe("Birthday|Pet adoption");
    await waitFor(() => expect(focusedIs(target())).toBe(true));
    await waitFor(() => expect(count(GET_KINDS)).toBe(kindsBefore + 1));
    await act(async () => {});
    expect(count(GET_KINDS)).toBe(kindsBefore + 1);
    expect(count(DEL_10)).toBe(1);
    expect(noDialog()).toBe(false);
  });

  it("kind_not_found closes the dialog and the form, refetches kinds, announces it and focuses the heading", async () => {
    const { user } = mount({ [DEL_10]: () => json({ error: "kind_not_found" }, 404) });
    await settled();
    await openDelete(user, "Renewal");
    const kindsBefore = count(GET_KINDS);
    await user.click(confirmBtn("Renewal"));
    await waitFor(() => expect(noDialog()).toBe(true));
    expect(status().textContent).toBe("Renewal was already deleted.");
    expect(screen.queryByRole("group", { name: "Edit Renewal" }) === null).toBe(true);
    await waitFor(() => expect(headingFocused()).toBe(true));
    await waitFor(() => expect(count(GET_KINDS)).toBe(kindsBefore + 1));
  });

  it("the dialog-open refresh moving a count from 0 to N shows the select at once and sends the target", async () => {
    const d = deferred();
    let n = 0;
    const { user } = mount({
      [DEL_11]: () => noContent(),
      [GET_KINDS]: () => (++n === 3 ? d.promise : json({ kinds: KINDS })),
    });
    await settled();
    await openDelete(user, "Pet adoption");
    expect(noTarget()).toBe(true);
    await act(async () => {
      d.resolve(json({ kinds: KINDS.map((k) => (k.id === 11 ? { ...k, date_count: 5 } : k)) }));
    });
    await waitFor(() => expect(noTarget()).toBe(false));
    expect(confirmBtn("Pet adoption").textContent).toBe("Move 5 dates and delete");
    expect(focusedIs(cancelBtn("Pet adoption"))).toBe(true);
    expect(alertOf("Pet adoption")).toBe(""); // nothing extra is announced for 0 to N
    expect(busyText("Pet adoption")).toBe("");
    await user.click(confirmBtn("Pet adoption"));
    await waitFor(() => expect(noDialog()).toBe(true));
    expect(lastBody()).toBe('{"target_kind_id":1}');
  });

  it("the dialog-open refresh moving a count from N to 0 hides the select and sends {}, focus never on the select", async () => {
    const d = deferred();
    let n = 0;
    const { user } = mount({
      [DEL_10]: () => noContent(),
      [GET_KINDS]: () => (++n === 3 ? d.promise : json({ kinds: KINDS })),
    });
    await settled();
    await openDelete(user, "Renewal");
    await user.tab();
    expect(focusedIs(target())).toBe(true);
    await act(async () => {
      d.resolve(json({ kinds: KINDS.map((k) => (k.id === 10 ? { ...k, date_count: 0 } : k)) }));
    });
    await waitFor(() => expect(noTarget()).toBe(true));
    expect(focusedIs(cancelBtn("Renewal"))).toBe(true);
    expect(confirmBtn("Renewal").textContent).toBe("Delete kind");
    await user.click(confirmBtn("Renewal"));
    await waitFor(() => expect(noDialog()).toBe(true));
    expect(lastBody()).toBe("{}");
  });
});

describe("Settings kinds delete session and callbacks", () => {
  it("a session failure reaches the page banner, clears busy, shows no message of its own, and disables Confirm", async () => {
    const { user } = mount({ [DEL_10]: () => html(200) });
    await settled();
    await openDelete(user, "Renewal");
    await user.click(confirmBtn("Renewal"));
    await screen.findByText(/Reload to sign in again/);
    expect(alertOf("Renewal")).toBe("");
    expect(confirmBtn("Renewal").textContent).toBe("Move 3 dates and delete");
    expect(noDialog()).toBe(false);
    expect(confirmBtn("Renewal").getAttribute("aria-disabled")).toBe("true");
    await user.click(confirmBtn("Renewal"));
    expect(count(DEL_10)).toBe(1);
  });

  it("onKindDeleted still runs when Settings is closed while the DELETE is in flight", async () => {
    const d = deferred();
    window.localStorage.setItem(FILTER_KEY, JSON.stringify([10]));
    const { user } = mount({
      [GET_DATES]: () => json({ birthdays: [dateOf(1, RENEWAL), dateOf(2, BIRTHDAY)] }),
      [DEL_10]: () => d.promise,
    });
    await settled();
    await openDelete(user, "Renewal");
    await user.click(confirmBtn("Renewal"));
    expect(count(DEL_10)).toBe(1);
    window.history.replaceState(null, "", "#/birthdays");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await waitFor(() => expect(screen.queryByTestId("kinds-status") === null).toBe(true));
    const datesBefore = count(GET_DATES);
    const kindsBefore = count(GET_KINDS);
    await act(async () => {
      d.resolve(noContent());
    });
    await waitFor(() => expect(count(GET_DATES)).toBe(datesBefore + 1));
    await waitFor(() => expect(count(GET_KINDS)).toBe(kindsBefore + 1));
    await waitFor(() => expect(stored()).toBe("[]"));
  });

  it("removes the deleted id from the stored filter on 204 even while the kinds refetch is still pending, and never re-adds the kind", async () => {
    const slow = deferred();
    let n = 0;
    let gone = false;
    window.localStorage.setItem(FILTER_KEY, JSON.stringify([10, 11]));
    const { user } = mount({
      [GET_DATES]: () => json({ birthdays: [dateOf(1, RENEWAL), dateOf(2, PET)] }),
      [DEL_10]: () => {
        gone = true;
        return noContent();
      },
      [GET_KINDS]: () => (++n === 4 ? slow.promise : json({ kinds: gone ? KINDS.filter((k) => k.id !== 10) : KINDS })),
    });
    await settled();
    expect(stored()).toBe("[10,11]");
    await openDelete(user, "Renewal");
    await user.click(confirmBtn("Renewal"));
    await waitFor(() => expect(noDialog()).toBe(true));
    await waitFor(() => expect(stored()).toBe("[11]"));
    expect(screen.queryByRole("button", { name: "Edit Renewal" }) === null).toBe(true);
    await act(async () => {
      slow.resolve(json({ kinds: KINDS.filter((k) => k.id !== 10) }));
    });
    expect(screen.queryByRole("button", { name: "Edit Renewal" }) === null).toBe(true);
  });
});

describe("Kinds-driven filter prune", () => {
  const dates = () => json({ birthdays: [dateOf(1, RENEWAL), dateOf(2, PET), dateOf(3, OTHER)] });

  it("keeps a live kind and Other kinds across a kinds refetch, and drops an id the refetched list lacks", async () => {
    window.localStorage.setItem(FILTER_KEY, JSON.stringify([10, 11, 3]));
    let n = 0;
    const { user } = mount({
      [GET_DATES]: () => dates(),
      [GET_KINDS]: () => json({ kinds: ++n <= 2 ? KINDS : KINDS.filter((k) => k.id !== 11) }),
    });
    await settled();
    expect(stored()).toBe("[10,11,3]");
    await openDelete(user, "Renewal"); // the dialog's silent refresh returns a list without Pet adoption
    await waitFor(() => expect(stored()).toBe("[10,3]"));
  });

  it("never prunes while the kinds are loading, nor against an empty list", async () => {
    window.localStorage.setItem(FILTER_KEY, JSON.stringify([10, 11, 3]));
    const slow = deferred();
    let n = 0;
    mount({ [GET_DATES]: () => dates(), [GET_KINDS]: () => (++n === 1 ? slow.promise : json({ kinds: [] })) });
    await waitFor(() => expect(count(GET_DATES)).toBe(1));
    await act(async () => {});
    expect(stored()).toBe("[10,11,3]"); // loading
    await act(async () => {
      slow.resolve(json({ kinds: [] }));
    });
    await act(async () => {});
    expect(stored()).toBe("[10,11,3]"); // empty list
  });

  it("never prunes while the kinds are failed", async () => {
    window.localStorage.setItem(FILTER_KEY, JSON.stringify([10, 11, 3]));
    mount({ [GET_DATES]: () => dates(), [GET_KINDS]: () => json({ error: "boom" }, 500) });
    await waitFor(() => expect(count(GET_KINDS)).toBe(2));
    await waitFor(() => expect(count(GET_DATES)).toBe(1));
    await act(async () => {});
    expect(stored()).toBe("[10,11,3]");
  });
});
