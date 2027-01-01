import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { withEmptyCopyLists } from "./test-helpers";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const EMAIL = "alex@example.com";
const POST_KINDS = "POST /api/kinds";
const POST_BD = "POST /api/birthdays";
const OPENED = "New kind form opened below.";
const NOTE = "Your new kind isn't created yet. Create it or cancel.";

// Drains pending promise jobs and I/O callbacks (fetch body reads, state updates) inside act, with no wall-clock
// wait, so a negative assertion runs only after the released stale response has been processed.
const flush = () =>
  act(async () => {
    for (let i = 0; i < 5; i += 1) {
      await new Promise<void>((r) => setTimeout(r, 0));
    }
  });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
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

const SETTINGS = {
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
const BUILT_INS = [
  { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true, date_count: 0 },
  { id: 2, name: "Anniversary", built_in: true, tint: 1, gift_ideas: true, notes: true, date_count: 0 },
];
const custom = (id: number, name: string) => ({ id, name, built_in: false, tint: 3, gift_ideas: false, notes: true, date_count: 0 });
const NEW = custom(99, "Garden");
const customs = (n: number) => Array.from({ length: n }, (_, i) => custom(10 + i, `Kind ${i}`));
const created = (name: string, tint: number) => ({ ...custom(99, name), tint });

let calls: { key: string; body: unknown }[] = [];

function mount(routes: Routes = {}) {
  calls = [];
  const table: Routes = {
    ...withEmptyCopyLists({}),
    "GET /api/me": () => json({ email: EMAIL, settings: SETTINGS }),
    "GET /api/birthdays": () => json({ birthdays: [] }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    "GET /api/kinds": () => json({ kinds: BUILT_INS }),
    [POST_KINDS]: () => json(created("Garden", 0), 201),
    ...routes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push({ key, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      const h = table[key];
      return Promise.resolve(h ? h(init) : html(404));
    }),
  );
  return { user: userEvent.setup(), ...render(<App />) };
}
const count = (key: string) => calls.filter((c) => c.key === key).length;
const bodyOf = (key: string, n = 0) => calls.filter((c) => c.key === key)[n]?.body;
const kindsOf = (list: unknown[]): Routes => ({ "GET /api/kinds": () => json({ kinds: list }) });

const titleInput = () => screen.getByLabelText("Title") as HTMLInputElement;
const kindName = () => screen.getByRole("textbox", { name: "New kind name" }) as HTMLInputElement;
const kindGroup = () => screen.getByRole("group", { name: "Kind" });
const kindSelect = () => screen.getByRole("combobox", { name: "Kind" }) as HTMLSelectElement;
const newKindGroup = () => screen.queryByRole("group", { name: "New kind" });
const sentinel = () => within(kindGroup()).getByRole("radio", { name: "+ New kind" });
const radio = (name: string) => within(kindGroup()).getByRole("radio", { name });
const checkedKind = () => within(kindGroup()).queryByRole("radio", { checked: true })?.closest("label")?.textContent;
const createBtn = () => screen.getByRole("button", { name: "Create" });
const status = () => screen.getByTestId("add-status");

async function ready() {
  await waitFor(() => expect(titleInput()).toBeEnabled());
}
async function readyPills() {
  await ready();
  await screen.findByRole("group", { name: "Kind" });
}
async function readySelect() {
  await ready();
  await screen.findByRole("combobox", { name: "Kind" });
  await waitFor(() => expect(kindSelect().options.length).toBeGreaterThan(1));
}
async function fillAndAdd(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.type(titleInput(), name);
  await user.click(screen.getByRole("radio", { name: "March" }));
  await user.type(screen.getByLabelText("Day"), "5");
  await user.click(screen.getByRole("button", { name: "Add date" }));
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "#/add");
});
afterEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe("Add form: + New kind", () => {
  it("shows Frosting swatch names when /api/me fails and frosting is stored", async () => {
    window.localStorage.setItem("birthdays:palette", "frosting");
    const { user } = mount({ "GET /api/me": () => json({ error: "boom" }, 500) });
    await screen.findByRole("group", { name: "Kind" });
    await user.click(sentinel());
    expect(screen.getByRole("radio", { name: "Lilac" }).tagName).toBe("INPUT");
    expect(screen.queryByRole("radio", { name: "Lavender" }) === null).toBe(true);
  });

  it("pill mode: opens focused, creates one kind, selects it, focuses its radio and adds with its id", async () => {
    const { user } = mount({ [POST_BD]: () => json({ error: "x" }, 500) });
    await readyPills();
    await user.type(titleInput(), "Mia");
    await user.click(sentinel());
    expect(newKindGroup() === null).toBe(false);
    await waitFor(() => expect(kindName()).toHaveFocus());
    expect(checkedKind()).toBe("+ New kind");
    await user.type(kindName(), "Garden");
    await user.click(createBtn());
    await waitFor(() => expect(count(POST_KINDS)).toBe(1));
    expect(count(POST_BD)).toBe(0); // Create is not a submit button
    expect(bodyOf(POST_KINDS)).toEqual({ name: "Garden", tint: 0 });
    // The upsert is local: no extra kinds GET is needed for the pill to appear.
    await waitFor(() => expect(checkedKind()).toBe("Garden"));
    expect(newKindGroup() === null).toBe(true);
    await waitFor(() => expect(radio("Garden")).toHaveFocus());
    expect(titleInput().value).toBe("Mia");
    await user.click(screen.getByRole("radio", { name: "March" }));
    await user.type(screen.getByLabelText("Day"), "5");
    await user.click(screen.getByRole("button", { name: "Add date" }));
    await waitFor(() => expect(count(POST_BD)).toBe(1));
    expect((bodyOf(POST_BD) as { kind_id: number }).kind_id).toBe(99);
  });

  it("select mode: opens from the option, creates, selects the new kind and focuses the select", async () => {
    const { user } = mount(kindsOf([...BUILT_INS, ...customs(5)]));
    await readySelect();
    await user.type(titleInput(), "Mia");
    await user.selectOptions(kindSelect(), "+ New kind…");
    await waitFor(() => expect(kindName()).toHaveFocus());
    await user.type(kindName(), "Garden");
    await user.click(createBtn());
    await waitFor(() => expect(kindSelect().value).toBe("99"));
    expect(newKindGroup() === null).toBe(true);
    await waitFor(() => expect(kindSelect()).toHaveFocus());
    expect(titleInput().value).toBe("Mia");
  });

  it("creating the 7th kind flips to the select with the new kind selected and focus on the select", async () => {
    const { user } = mount(kindsOf([...BUILT_INS, ...customs(4)]));
    await readyPills();
    await user.click(sentinel());
    await user.type(kindName(), "Garden");
    await user.click(createBtn());
    await waitFor(() => expect(kindSelect().value).toBe("99"));
    await waitFor(() => expect(kindSelect()).toHaveFocus());
  });

  it("Cancel sends nothing, restores the previous kind and refocuses the + New kind pill; the title survives", async () => {
    const { user } = mount();
    await readyPills();
    await user.type(titleInput(), "Mia");
    await user.click(radio("Anniversary"));
    await user.click(sentinel());
    await user.type(kindName(), "Gar");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(newKindGroup() === null).toBe(true);
    expect(checkedKind()).toBe("Anniversary");
    await waitFor(() => expect(sentinel()).toHaveFocus());
    expect(count(POST_KINDS)).toBe(0);
    expect(count(POST_BD)).toBe(0);
    expect(titleInput().value).toBe("Mia");
  });

  it("Escape restores the previous kind; select mode refocuses the select", async () => {
    const { user } = mount(kindsOf([...BUILT_INS, ...customs(5)]));
    await readySelect();
    await user.selectOptions(kindSelect(), "11");
    await user.selectOptions(kindSelect(), "+ New kind…");
    await user.keyboard("{Escape}");
    expect(newKindGroup() === null).toBe(true);
    expect(kindSelect().value).toBe("11");
    await waitFor(() => expect(kindSelect()).toHaveFocus());
    expect(count(POST_KINDS)).toBe(0);
  });

  it("Escape in pill mode returns focus to the + New kind pill", async () => {
    const { user } = mount();
    await readyPills();
    await user.click(radio("Anniversary"));
    await user.click(sentinel());
    await user.keyboard("{Escape}");
    expect(checkedKind()).toBe("Anniversary");
    await waitFor(() => expect(sentinel()).toHaveFocus());
  });

  it("Enter in the name input creates once and never submits the Add form; a composition Enter does nothing", async () => {
    const { user } = mount();
    await readyPills();
    await user.type(titleInput(), "Mia");
    await user.click(sentinel());
    await user.type(kindName(), "Garden");
    fireEvent.keyDown(kindName(), { key: "Enter", isComposing: true, keyCode: 229 });
    fireEvent.keyDown(kindName(), { key: "Enter", keyCode: 229 });
    expect(count(POST_KINDS)).toBe(0);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(count(POST_KINDS)).toBe(1));
    await waitFor(() => expect(checkedKind()).toBe("Garden"));
    expect(count(POST_KINDS)).toBe(1);
    expect(count(POST_BD)).toBe(0);
  });

  it("with the form open, Add date submits the remembered kind, never the sentinel, and keeps the form and its note", async () => {
    const { user } = mount({ [POST_BD]: () => json({ error: "x" }, 500) });
    await readyPills();
    await user.click(radio("Anniversary"));
    await user.click(sentinel());
    expect(screen.getByText(NOTE).tagName).toBe("P");
    await fillAndAdd(user, "Mia");
    await waitFor(() => expect(count(POST_BD)).toBe(1));
    expect((bodyOf(POST_BD) as { kind_id: number }).kind_id).toBe(2);
    expect(newKindGroup() === null).toBe(false);
    expect(screen.getByText(NOTE).tagName).toBe("P");
    const stored = JSON.parse(window.sessionStorage.getItem("birthdays:add-draft") ?? "{}") as { kindId?: unknown };
    expect(stored.kindId).toBe(2);
  });

  it("an Arrow onto the + New kind pill opens the form without moving focus and announces it", async () => {
    const { user } = mount();
    await readyPills();
    radio("Birthday").focus();
    await user.keyboard("{ArrowRight}");
    expect(newKindGroup() === null).toBe(true);
    await user.keyboard("{ArrowRight}");
    expect(newKindGroup() === null).toBe(false);
    expect(sentinel()).toHaveFocus();
    await waitFor(() => expect(status()).toHaveTextContent(OPENED));
    // The next Arrow keeps going past it (here it wraps to Birthday) and the form closes.
    await user.keyboard("{ArrowRight}");
    expect(newKindGroup() === null).toBe(true);
  });

  it("Space on the pill, and a click, focus the name input", async () => {
    const { user } = mount();
    await readyPills();
    radio("Birthday").focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(sentinel()).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(sentinel()).toHaveFocus());
    await user.keyboard(" ");
    await waitFor(() => expect(kindName()).toHaveFocus());
  });

  it("select mode: ArrowDown onto the option opens without focus; Enter or a click focuses the name input", async () => {
    const { user } = mount(kindsOf([...BUILT_INS, ...customs(5)]));
    await readySelect();
    kindSelect().focus();
    fireEvent.keyDown(kindSelect(), { key: "ArrowDown" });
    fireEvent.change(kindSelect(), { target: { value: "new" } });
    expect(newKindGroup() === null).toBe(false);
    expect(kindSelect()).toHaveFocus();
    await waitFor(() => expect(status()).toHaveTextContent(OPENED));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(kindSelect()).toHaveFocus());
    fireEvent.keyDown(kindSelect(), { key: "Enter" });
    fireEvent.change(kindSelect(), { target: { value: "new" } });
    await waitFor(() => expect(kindName()).toHaveFocus());
  });

  it("choosing a real kind while the form is open closes and discards it", async () => {
    const { user } = mount();
    await readyPills();
    await user.click(sentinel());
    await user.type(kindName(), "Gar");
    await user.click(radio("Anniversary"));
    expect(newKindGroup() === null).toBe(true);
    expect(checkedKind()).toBe("Anniversary");
    await user.click(sentinel());
    expect(kindName().value).toBe("");
  });

  it("select mode: choosing a real kind closes and discards the form", async () => {
    const { user } = mount(kindsOf([...BUILT_INS, ...customs(5)]));
    await readySelect();
    await user.selectOptions(kindSelect(), "+ New kind…");
    await user.type(kindName(), "Gar");
    await user.selectOptions(kindSelect(), "11");
    expect(newKindGroup() === null).toBe(true);
    expect(kindSelect().value).toBe("11");
  });

  it("Escape with focus still on the picker (after an Arrow open) cancels and restores the kind", async () => {
    const { user } = mount();
    await readyPills();
    radio("Birthday").focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    expect(newKindGroup() === null).toBe(false);
    await user.keyboard("{Escape}");
    expect(newKindGroup() === null).toBe(true);
    expect(checkedKind()).toBe("Anniversary");
    await waitFor(() => expect(sentinel()).toHaveFocus());
  });

  it("Enter on the + New kind pill opens the form with focus and does not submit the Add form", async () => {
    const { user } = mount();
    await readyPills();
    await user.type(titleInput(), "Mia");
    radio("Birthday").focus();
    await user.keyboard("{ArrowRight}{ArrowRight}");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(sentinel()).toHaveFocus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(kindName()).toHaveFocus());
    expect(count(POST_BD)).toBe(0);
  });

  it("a non-Arrow key (End) after a pointer press does not move focus into the form", async () => {
    mount(kindsOf([...BUILT_INS, ...customs(5)]));
    await readySelect();
    fireEvent.pointerDown(kindSelect());
    fireEvent.keyDown(kindSelect(), { key: "End" });
    kindSelect().focus();
    fireEvent.change(kindSelect(), { target: { value: "new" } });
    expect(newKindGroup() === null).toBe(false);
    expect(kindSelect()).toHaveFocus();
    await waitFor(() => expect(status()).toHaveTextContent(OPENED));
  });

  it("duplicate_kind shows on the name field and too_many_kinds in the alert; the form stays open", async () => {
    let createCalls = 0;
    const { user } = mount({
      [POST_KINDS]: () => (createCalls++ === 0 ? json({ error: "duplicate_kind" }, 409) : json({ error: "too_many_kinds" }, 409)),
    });
    await readyPills();
    await user.click(sentinel());
    await user.type(kindName(), "Garden");
    await user.click(createBtn());
    await waitFor(() => expect(kindName().getAttribute("aria-invalid")).toBe("true"));
    expect(document.getElementById(kindName().getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "You already have a kind with that name.",
    );
    await user.click(createBtn());
    await waitFor(() => expect(within(newKindGroup() as HTMLElement).getByRole("alert")).toHaveTextContent("You have 50 kinds"));
    expect(newKindGroup() === null).toBe(false);
  });

  it("at 50 customs the option stays, the limit shows, Create is aria-disabled and sends no POST", async () => {
    const { user } = mount(kindsOf([...BUILT_INS, ...customs(50)]));
    await readySelect();
    await user.selectOptions(kindSelect(), "+ New kind…");
    const group = newKindGroup() as HTMLElement;
    expect(within(group).getByRole("alert")).toHaveTextContent("You have 50 kinds, the most allowed.");
    expect(createBtn().getAttribute("aria-disabled")).toBe("true");
    await user.type(kindName(), "Garden{Enter}");
    await user.click(createBtn());
    expect(count(POST_KINDS)).toBe(0);
    expect(count(POST_BD)).toBe(0);
    expect(createBtn().getAttribute("aria-describedby")).toBe(within(group).getByRole("alert").id);
  });

  it("a session_expired on Create shows only the App banner; the disabled form then sends nothing", async () => {
    const { user } = mount({ [POST_KINDS]: () => html(200) });
    await readyPills();
    await user.click(sentinel());
    await user.type(kindName(), "Garden");
    await user.click(createBtn());
    expect(await screen.findByText("Your sign-in has expired.")).toBeInTheDocument();
    const group = newKindGroup() as HTMLElement;
    expect(within(group).getByRole("alert").textContent).toBe("");
    expect(kindName().getAttribute("aria-invalid")).toBeNull();
    expect(createBtn().getAttribute("aria-disabled")).toBe("true");
    await user.click(createBtn());
    expect(count(POST_KINDS)).toBe(1);
  });

  it("leaving the tab after Create makes no cleanup request", async () => {
    const { user } = mount();
    await readyPills();
    await user.click(sentinel());
    await user.type(kindName(), "Garden");
    await user.click(createBtn());
    await waitFor(() => expect(checkedKind()).toBe("Garden"));
    await user.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: /Settings/ }));
    await screen.findByRole("heading", { name: "Settings" });
    expect(calls.filter((c) => c.key.startsWith("DELETE") || c.key.startsWith("PATCH")).length).toBe(0);
  });

  it("with the Add tab disabled by an expired session on Add date (not on Create), Create sends no POST", async () => {
    const { user } = mount({ [POST_BD]: () => html(200) });
    await readyPills();
    await user.click(sentinel());
    await user.type(kindName(), "Garden");
    await fillAndAdd(user, "Mia");
    expect(await screen.findByText("Your sign-in has expired.")).toBeInTheDocument();
    await waitFor(() => expect(titleInput()).toBeDisabled());
    expect(newKindGroup() === null).toBe(false);
    expect(createBtn().getAttribute("aria-disabled")).toBe("true");
    await user.click(createBtn());
    await user.type(kindName(), "{Enter}");
    expect(count(POST_KINDS)).toBe(0);
  });

  it("a pending kinds GET resolving after a Settings toggle and a Create undoes neither", async () => {
    const zero = custom(10, "Kind 0");
    const toggled = { ...zero, notes: false };
    let gets = 0;
    const slow = deferred();
    const { user } = mount({
      "GET /api/kinds": () => {
        gets += 1;
        if (gets === 1) {
          return json({ kinds: [...BUILT_INS, zero] });
        }
        if (gets === 2) {
          return slow.promise; // the Settings mount refresh, answered late and stale
        }
        // The re-issue after the writes sees both; any Settings refetch later stays pending so it cannot mask the check.
        return gets === 3 ? json({ kinds: [...BUILT_INS, toggled, NEW] }) : new Promise<Response>(() => undefined);
      },
      "PATCH /api/kinds/10": () => json(toggled),
    });
    await readyPills();
    const nav = () => within(screen.getByRole("navigation", { name: "Main" }));
    await user.click(nav().getByRole("link", { name: /Settings/ }));
    await waitFor(() => expect(gets).toBe(2));
    await user.click(await screen.findByRole("checkbox", { name: "Notes for Kind 0" }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "Notes for Kind 0" })).not.toBeChecked());
    await user.click(nav().getByRole("link", { name: /Add/ }));
    await readyPills();
    await user.click(sentinel());
    await user.type(kindName(), "Garden");
    await user.click(createBtn());
    await waitFor(() => expect(checkedKind()).toBe("Garden"));
    await act(async () => {
      slow.resolve(json({ kinds: [...BUILT_INS, zero] }));
      await slow.promise;
    });
    await flush();
    expect(checkedKind()).toBe("Garden");
    await user.click(nav().getByRole("link", { name: /Settings/ }));
    expect(await screen.findByRole("checkbox", { name: "Notes for Kind 0" })).not.toBeChecked();
    expect(screen.getAllByText("Garden").length).toBeGreaterThan(0);
  });

  it("a kinds GET that started before Create and resolves after it keeps the new kind selected", async () => {
    let gets = 0;
    const slow = deferred();
    const { user } = mount({
      "GET /api/kinds": () => {
        gets += 1;
        if (gets === 1) {
          return json({ kinds: BUILT_INS });
        }
        // The held-back GET (2) is the stale one; every later GET happens after the POST and sees the new kind.
        return gets === 2 ? slow.promise : json({ kinds: [...BUILT_INS, NEW] });
      },
    });
    await readyPills();
    // Settings refetches its kinds on mount (the second GET, held back); the Add tab then creates meanwhile.
    await user.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: /Settings/ }));
    await waitFor(() => expect(gets).toBe(2));
    await user.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: /Add/ }));
    await readyPills();
    await user.click(sentinel());
    await user.type(kindName(), "Garden");
    await user.click(createBtn());
    await waitFor(() => expect(checkedKind()).toBe("Garden"));
    // The create made GET 2 stale and re-issued exactly one more GET (3); only now does the stale answer arrive.
    await waitFor(() => expect(gets).toBe(3));
    await act(async () => {
      slow.resolve(json({ kinds: BUILT_INS }));
      await slow.promise;
    });
    await flush();
    expect(gets).toBe(3);
    expect(checkedKind()).toBe("Garden");
    expect(radio("Garden").tagName).toBe("INPUT");
    expect(screen.queryByText(/no longer available/) === null).toBe(true);
  });
});
