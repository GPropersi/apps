import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { withEmptyCopyLists } from "./test-helpers";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const JSON_CT = { "Content-Type": "application/json" };
const EMAIL = "alex@example.com";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
function html(status: number): Response {
  return new Response("<html>edge</html>", { status, headers: { "Content-Type": "text/html" } });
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
const RENEWAL = kd(10, "Renewal", { date_count: 3, gift_ideas: false });
const PET = kd(11, "Pet adoption", { date_count: 0 });
const KINDS = [BIRTHDAY, ANNIV, OTHER, RENEWAL, PET];

let calls: string[] = [];
let bodies: unknown[] = [];

function mount(routes: Routes = {}, hash = "#/settings") {
  calls = [];
  bodies = [];
  window.history.replaceState(null, "", hash);
  const table: Routes = {
    ...withEmptyCopyLists({}),
    "GET /api/me": () => json({ email: EMAIL, settings: SETTINGS }),
    "GET /api/birthdays": () => json({ birthdays: [] }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    "GET /api/kinds": () => json({ kinds: KINDS }),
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
const box = (name: string) => screen.getByRole("checkbox", { name });
const status = () => screen.getByTestId("kinds-status");
const names = () => Array.from(document.querySelectorAll(".kindcard .kname strong")).map((e) => e.textContent ?? "");
const metas = () => Array.from(document.querySelectorAll(".kindcard .kname .meta")).map((e) => e.textContent ?? "");
const aria = (name: string) => box(name).getAttribute("aria-disabled");
const PATCH_10 = "PATCH /api/kinds/10";
const PATCH_11 = "PATCH /api/kinds/11";

async function ready() {
  await screen.findByRole("checkbox", { name: "Gift ideas for Renewal" });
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

describe("Settings kinds list", () => {
  it("is the first section, listing kinds in server order without Other kinds, with counts and built-in chips", async () => {
    mount();
    await ready();
    expect(names().join("|")).toBe("Birthday|Anniversary|Renewal|Pet adoption");
    expect(metas().join("|")).toBe("12 dates|1 date|3 dates|0 dates");
    expect(screen.queryByText("Other kinds")).toBeNull();
    expect(document.querySelectorAll(".kindcard .chip.builtin").length).toBe(2);
    expect(screen.queryAllByRole("button", { name: /^Edit/ }).length).toBe(2); // customs only
    expect(document.querySelector("main section h2")?.textContent).toBe("Kinds");
    expect(document.getElementById("kd-h")?.getAttribute("tabindex")).toBe("-1");
  });

  it("keeps the Settings h2 as the screen heading: switching to the tab focuses it", async () => {
    const { user } = mount({}, "#/");
    await waitFor(() => expect(count("GET /api/kinds")).toBe(1));
    await user.click(screen.getByRole("link", { name: /Settings/ }));
    await ready();
    const h = screen.getByRole("heading", { level: 2, name: "Settings" });
    expect(h.textContent).toBe("Settings");
    expect(h.hasAttribute("data-screen-h")).toBe(true);
    await waitFor(() => expect(h).toHaveFocus());
    expect(document.querySelectorAll("[data-screen-h]").length).toBe(1);
  });

  it("shows each toggle's stored state", async () => {
    mount();
    await ready();
    expect((box("Gift ideas for Renewal") as HTMLInputElement).checked).toBe(false);
    expect((box("Notes for Renewal") as HTMLInputElement).checked).toBe(true);
    expect((box("Gift ideas for Birthday") as HTMLInputElement).checked).toBe(true);
  });

  it("shows Retry when the kinds failed, and Retry refetches", async () => {
    let n = 0;
    const { user } = mount({ "GET /api/kinds": () => (++n <= 2 ? json({ error: "boom" }, 500) : json({ kinds: KINDS })) });
    const retry = await screen.findByRole("button", { name: "Try again" });
    const before = count("GET /api/kinds");
    await user.click(retry);
    await ready();
    expect(count("GET /api/kinds")).toBe(before + 1);
  });
});

describe("Settings kinds refresh", () => {
  it("sends one silent GET on mount, and a changed date_count updates the card", async () => {
    let n = 0;
    const { user } = mount(
      { "GET /api/kinds": () => json({ kinds: ++n === 1 ? KINDS : [BIRTHDAY, ANNIV, { ...RENEWAL, date_count: 7 }, PET] }) },
      "#/",
    );
    await waitFor(() => expect(count("GET /api/kinds")).toBe(1));
    const before = count("GET /api/kinds");
    await user.click(screen.getByRole("link", { name: /Settings/ }));
    await waitFor(() => expect(metas().join("|")).toBe("12 dates|1 date|7 dates|0 dates"));
    expect(count("GET /api/kinds")).toBe(before + 1);
  });

  it("shows the cached list with no loading state while the refresh is pending", async () => {
    let n = 0;
    const slow = deferred();
    const { user } = mount({ "GET /api/kinds": () => (++n === 1 ? json({ kinds: KINDS }) : slow.promise) }, "#/");
    await waitFor(() => expect(count("GET /api/kinds")).toBe(1));
    await user.click(screen.getByRole("link", { name: /Settings/ }));
    await ready();
    expect(screen.queryByText("Loading kinds…")).toBeNull();
    expect(count("GET /api/kinds")).toBe(2);
    await act(async () => {
      slow.resolve(json({ kinds: KINDS }));
    });
  });

  it("sends two GETs with Settings as the initial route (the initial fetch plus the mount refresh)", async () => {
    mount();
    await ready();
    await waitFor(() => expect(count("GET /api/kinds")).toBe(2));
  });
});

describe("Settings kind toggles", () => {
  it("sends one PATCH with the single field, then announces and updates the checkbox", async () => {
    const { user } = mount({ [PATCH_10]: () => json({ ...RENEWAL, gift_ideas: true }) });
    await ready();
    await user.click(box("Gift ideas for Renewal"));
    await waitFor(() => expect(status().textContent).toBe("Gift ideas on for Renewal."));
    expect(count(PATCH_10)).toBe(1);
    expect(JSON.stringify(bodies)).toBe('[{"gift_ideas":true}]');
    expect((box("Gift ideas for Renewal") as HTMLInputElement).checked).toBe(true);
    expect(status().className).toBe("status ok");
  });

  it("announces Notes off for the kind", async () => {
    const { user } = mount({ [PATCH_10]: () => json({ ...RENEWAL, notes: false }) });
    await ready();
    await user.click(box("Notes for Renewal"));
    await waitFor(() => expect(status().textContent).toBe("Notes off for Renewal."));
    expect(JSON.stringify(bodies)).toBe('[{"notes":false}]');
  });

  it("reads Saving while in flight, disables only that card, and ignores a second click", async () => {
    const d = deferred();
    const { user } = mount({ [PATCH_10]: () => d.promise });
    await ready();
    await user.click(box("Notes for Renewal"));
    await waitFor(() => expect(status().textContent).toBe("Saving Renewal…"));
    expect(aria("Notes for Renewal")).toBe("true");
    expect(aria("Gift ideas for Renewal")).toBe("true");
    expect(aria("Notes for Pet adoption")).toBe("false");
    await user.click(box("Notes for Renewal"));
    await user.click(box("Gift ideas for Renewal"));
    expect(count(PATCH_10)).toBe(1);
    await act(async () => {
      d.resolve(json({ ...RENEWAL, notes: false }));
    });
    await waitFor(() => expect(aria("Notes for Renewal")).toBe("false"));
  });

  it("keeps per-id guards: one card's response does not clear another card's guard", async () => {
    const a = deferred();
    const b = deferred();
    const { user } = mount({ [PATCH_10]: () => a.promise, [PATCH_11]: () => b.promise });
    await ready();
    await user.click(box("Notes for Renewal"));
    await user.click(box("Notes for Pet adoption"));
    expect(count(PATCH_10)).toBe(1);
    expect(count(PATCH_11)).toBe(1);
    await act(async () => {
      b.resolve(json({ ...PET, notes: false }));
    });
    await waitFor(() => expect(aria("Notes for Pet adoption")).toBe("false"));
    expect(aria("Notes for Renewal")).toBe("true");
    await user.click(box("Gift ideas for Renewal"));
    expect(count(PATCH_10)).toBe(1);
    await act(async () => {
      a.resolve(json({ ...RENEWAL, notes: false }));
    });
    await waitFor(() => expect(aria("Notes for Renewal")).toBe("false"));
    expect(aria("Notes for Pet adoption")).toBe("false");
  });

  it("reverts and shows the message on a 500", async () => {
    const { user } = mount({ [PATCH_10]: () => json({ error: "boom" }, 500) });
    await ready();
    await user.click(box("Notes for Renewal"));
    await waitFor(() => expect(status().className).toBe("status err"));
    expect(status().textContent).toBe("Something went wrong on our side. Try again in a minute.");
    expect((box("Notes for Renewal") as HTMLInputElement).checked).toBe(true);
    expect(aria("Notes for Renewal")).toBe("false");
  });

  it("reverts and shows the message on builtin_kind_immutable", async () => {
    const { user } = mount({ "PATCH /api/kinds/1": () => json({ error: "builtin_kind_immutable" }, 409) });
    await ready();
    await user.click(box("Gift ideas for Birthday"));
    await waitFor(() => expect(status().textContent).toBe("Built-in kinds can't be changed."));
    expect(status().className).toBe("status err");
    expect((box("Gift ideas for Birthday") as HTMLInputElement).checked).toBe(true);
  });

  it("refetches kinds once on kind_not_found", async () => {
    const { user } = mount({ [PATCH_10]: () => json({ error: "kind_not_found" }, 404) });
    await ready();
    await waitFor(() => expect(count("GET /api/kinds")).toBe(2));
    await user.click(box("Notes for Renewal"));
    await waitFor(() => expect(count("GET /api/kinds")).toBe(3));
    expect(status().textContent).toBe("That kind isn't available any more.");
    await act(async () => {});
    expect(count("GET /api/kinds")).toBe(3);
  });

  it("refetches kinds once on invalid_kind_target", async () => {
    const { user } = mount({ [PATCH_10]: () => json({ error: "invalid_kind_target" }, 400) });
    await ready();
    await waitFor(() => expect(count("GET /api/kinds")).toBe(2));
    await user.click(box("Notes for Renewal"));
    await waitFor(() => expect(count("GET /api/kinds")).toBe(3));
    await act(async () => {});
    expect(count("GET /api/kinds")).toBe(3);
  });

  it("sends a session failure to the app banner, reverts and shows no message of its own", async () => {
    const { user } = mount({ [PATCH_10]: () => html(401) });
    await ready();
    await user.click(box("Notes for Renewal"));
    expect(await screen.findByText("Your sign-in has expired.")).toBeTruthy();
    expect(status().textContent).toBe("");
    expect((box("Notes for Renewal") as HTMLInputElement).checked).toBe(true);
  });

  it("ignores a toggle while the page is locked, and marks the toggles aria-disabled", async () => {
    const { user } = mount({ [PATCH_10]: () => html(401), "GET /api/me": () => html(401) });
    await screen.findByText("Your sign-in has expired.");
    await ready();
    expect(aria("Notes for Renewal")).toBe("true");
    await user.click(box("Notes for Renewal"));
    expect(count(PATCH_10)).toBe(0);
  });
});

describe("Settings kinds upsert", () => {
  // Opens Settings from the Add tab with the mount refresh GET held, so a toggle PATCH lands while a GET is in flight.
  async function withGetInFlight(routes: Routes) {
    let n = 0;
    const held = deferred();
    const reissue = deferred();
    const m = mount(
      {
        "GET /api/kinds": () => {
          n += 1;
          return n === 1 ? json({ kinds: KINDS }) : n === 2 ? held.promise : reissue.promise;
        },
        ...routes,
      },
      "#/",
    );
    await waitFor(() => expect(count("GET /api/kinds")).toBe(1));
    await m.user.click(screen.getByRole("link", { name: /Settings/ }));
    await ready();
    expect(count("GET /api/kinds")).toBe(2);
    return { ...m, held, reissue };
  }

  it("re-issues exactly one GET, and the overtaken response neither overwrites nor adds a request", async () => {
    const { user, held, reissue } = await withGetInFlight({ [PATCH_10]: () => json({ ...RENEWAL, notes: false }) });
    await user.click(box("Notes for Renewal"));
    await waitFor(() => expect(status().textContent).toBe("Notes off for Renewal."));
    expect(count("GET /api/kinds")).toBe(3);
    await act(async () => {
      reissue.resolve(json({ kinds: [BIRTHDAY, ANNIV, { ...RENEWAL, notes: false }] }));
    });
    await waitFor(() => expect(names().join("|")).toBe("Birthday|Anniversary|Renewal"));
    await act(async () => {
      held.resolve(json({ kinds: KINDS }));
    });
    expect(names().join("|")).toBe("Birthday|Anniversary|Renewal");
    expect((box("Notes for Renewal") as HTMLInputElement).checked).toBe(false);
    expect(count("GET /api/kinds")).toBe(3);
  });

  it("shows the PATCH result even when the in-flight response is stale and resolves first", async () => {
    const { user, held, reissue } = await withGetInFlight({ [PATCH_10]: () => json({ ...RENEWAL, notes: false }) });
    await user.click(box("Notes for Renewal"));
    await waitFor(() => expect(status().textContent).toBe("Notes off for Renewal."));
    await act(async () => {
      held.resolve(json({ kinds: KINDS }));
    });
    expect((box("Notes for Renewal") as HTMLInputElement).checked).toBe(false);
    await act(async () => {
      reissue.resolve(json({ kinds: KINDS.map((k) => (k.id === 10 ? { ...k, notes: false } : k)) }));
    });
    expect(count("GET /api/kinds")).toBe(3);
  });

  it("sends one re-issue for two back-to-back upserts", async () => {
    const a = deferred();
    const b = deferred();
    const { user, held, reissue } = await withGetInFlight({ [PATCH_10]: () => a.promise, [PATCH_11]: () => b.promise });
    await user.click(box("Notes for Renewal"));
    await user.click(box("Notes for Pet adoption"));
    await act(async () => {
      a.resolve(json({ ...RENEWAL, notes: false }));
    });
    await waitFor(() => expect(count("GET /api/kinds")).toBe(3));
    await act(async () => {
      b.resolve(json({ ...PET, notes: false }));
    });
    await waitFor(() => expect(aria("Notes for Pet adoption")).toBe("false"));
    expect(count("GET /api/kinds")).toBe(3);
    // The re-issued response predates the second write (Pet adoption still has Notes on): the second upsert must survive.
    await act(async () => {
      reissue.resolve(json({ kinds: [BIRTHDAY, ANNIV, { ...RENEWAL, notes: false }, PET] }));
      held.resolve(json({ kinds: KINDS }));
    });
    expect(count("GET /api/kinds")).toBe(3);
    expect((box("Notes for Pet adoption") as HTMLInputElement).checked).toBe(false);
    expect((box("Notes for Renewal") as HTMLInputElement).checked).toBe(false);
  });

  it("keeps a kind added while the re-issued GET is pending, before the first list has arrived", async () => {
    const SECOND = kd(13, "Hobby", { built_in: false, tint: 1, gift_ideas: false });
    const first = deferred();
    const reissue = deferred();
    let n = 0;
    let posts = 0;
    const { user } = mount({
      "GET /api/kinds": () => {
        n += 1;
        return n <= 2 ? first.promise : reissue.promise;
      },
      [POST_KINDS]: () => json(++posts === 1 ? GARDEN : SECOND, 201),
    });
    const addOne = async (text: string, announced: string) => {
      await user.click(addBtn());
      await waitFor(() => expect(nameField()).toHaveFocus());
      await user.type(nameField(), text);
      await user.click(grp("New kind").getByRole("button", { name: "Add kind" }));
      await waitFor(() => expect(status().textContent).toBe(announced));
    };
    await screen.findByRole("button", { name: "+ Add a kind" });
    await addOne("Garden", "Added Garden.");
    await waitFor(() => expect(count("GET /api/kinds")).toBe(3));
    await addOne("Hobby", "Added Hobby.");
    // No further GET for the second write; the re-issued response predates it and lacks Hobby.
    expect(count("GET /api/kinds")).toBe(3);
    await act(async () => {
      reissue.resolve(json({ kinds: [BIRTHDAY, ANNIV, OTHER, GARDEN] }));
    });
    const sorted = () => [...names()].sort().join("|");
    await waitFor(() => expect(sorted()).toBe("Anniversary|Birthday|Garden|Hobby"));
    await act(async () => {
      first.resolve(json({ kinds: KINDS }));
    });
    expect(sorted()).toBe("Anniversary|Birthday|Garden|Hobby");
  });

  it("adds no GET when no fetch is in flight", async () => {
    const { user } = mount({ [PATCH_10]: () => json({ ...RENEWAL, notes: false }) });
    await ready();
    await waitFor(() => expect(count("GET /api/kinds")).toBe(2));
    await user.click(box("Notes for Renewal"));
    await waitFor(() => expect(status().textContent).toBe("Notes off for Renewal."));
    expect(count("GET /api/kinds")).toBe(2);
  });
});

const GARDEN = kd(12, "Garden", { built_in: false, tint: 2, gift_ideas: false });
const POST_KINDS = "POST /api/kinds";
const LIMIT_TEXT = "You have 50 kinds, the most allowed. Delete one to add another.";
const addBtn = () => screen.getByRole("button", { name: "+ Add a kind" });
const editBtn = (n: string) => screen.getByRole("button", { name: `Edit ${n}` });
const nameField = () => screen.getByRole("textbox", { name: /kind name/i });
const grp = (n: string) => within(screen.getByRole("group", { name: n }));
const noGroup = (n: string) => screen.queryByRole("group", { name: n }) === null;
const tintRadio = (g: string, i: number) => grp(g).getAllByRole("radio")[i];
const btnNames = (g: string) =>
  grp(g)
    .getAllByRole("button")
    .map((b) => b.textContent ?? "")
    .join("|");
const errText = (el: HTMLElement) => document.getElementById(el.getAttribute("aria-describedby") ?? "")?.textContent ?? "";
type User = ReturnType<typeof userEvent.setup>;

async function settled() {
  await ready();
  await waitFor(() => expect(count("GET /api/kinds")).toBe(2));
}

async function openEdit(user: User, n: string) {
  await user.click(editBtn(n));
  await waitFor(() => expect(nameField()).toHaveFocus());
}

describe("Settings kinds add", () => {
  it("POSTs the trimmed name and tint, adds the card without a refetch, and focuses its Edit", async () => {
    const { user } = mount({ [POST_KINDS]: () => json(GARDEN, 201) });
    await settled();
    const birthdays = count("GET /api/birthdays");
    await user.click(addBtn());
    await waitFor(() => expect(nameField()).toHaveFocus());
    expect(screen.getAllByText("New kinds start with Notes on and Gift ideas off.").length).toBe(1);
    await user.type(nameField(), "  Garden  ");
    await user.click(tintRadio("New kind", 2));
    await user.click(grp("New kind").getByRole("button", { name: "Add kind" }));
    await waitFor(() => expect(status().textContent).toBe("Added Garden."));
    expect(JSON.stringify(bodies)).toBe('[{"name":"Garden","tint":2}]');
    expect(names().join("|")).toBe("Birthday|Anniversary|Garden|Renewal|Pet adoption");
    expect(noGroup("New kind")).toBe(true);
    await waitFor(() => expect(editBtn("Garden")).toHaveFocus());
    expect(count("GET /api/kinds")).toBe(2);
    expect(count("GET /api/birthdays")).toBe(birthdays);
  });

  it("shows duplicate_kind on the name field, keeps the typed text and stays open", async () => {
    const { user } = mount({ [POST_KINDS]: () => json({ error: "duplicate_kind" }, 409) });
    await settled();
    await user.click(addBtn());
    await user.type(nameField(), "Renewal");
    await user.click(grp("New kind").getByRole("button", { name: "Add kind" }));
    await waitFor(() => expect(nameField().getAttribute("aria-invalid")).toBe("true"));
    expect(errText(nameField())).toBe("You already have a kind with that name.");
    expect((nameField() as HTMLInputElement).value).toBe("Renewal");
    expect(noGroup("New kind")).toBe(false);
  });

  it("sends nothing for an empty trimmed name and caps the field at 50", async () => {
    const { user } = mount();
    await settled();
    await user.click(addBtn());
    expect(nameField().getAttribute("maxlength")).toBe("50");
    await user.type(nameField(), "   ");
    await user.click(grp("New kind").getByRole("button", { name: "Add kind" }));
    expect(errText(nameField())).toBe("Enter a kind name of up to 50 characters.");
    expect(nameField().getAttribute("aria-invalid")).toBe("true");
    expect(count(POST_KINDS)).toBe(0);
  });

  it("shows a server too_many_kinds in the alert line", async () => {
    const { user } = mount({ [POST_KINDS]: () => json({ error: "too_many_kinds" }, 409) });
    await settled();
    await user.click(addBtn());
    await user.type(nameField(), "Garden");
    await user.click(grp("New kind").getByRole("button", { name: "Add kind" }));
    await waitFor(() => expect(grp("New kind").getByRole("alert").textContent).toBe(LIMIT_TEXT));
  });

  it("Cancel and Escape send nothing and return focus to + Add a kind", async () => {
    const { user } = mount();
    await settled();
    await user.click(addBtn());
    await user.click(grp("New kind").getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(addBtn()).toHaveFocus());
    await user.click(addBtn());
    await waitFor(() => expect(nameField()).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(addBtn()).toHaveFocus());
    expect(noGroup("New kind")).toBe(true);
    expect(count(POST_KINDS)).toBe(0);
  });

  it("Enter creates once, and a composition Enter does nothing", async () => {
    const d = deferred();
    const { user } = mount({ [POST_KINDS]: () => d.promise });
    await settled();
    await user.click(addBtn());
    await user.type(nameField(), "Garden");
    fireEvent.keyDown(nameField(), { key: "Enter", isComposing: true, keyCode: 229 });
    fireEvent.keyDown(nameField(), { key: "Enter", keyCode: 229 });
    expect(count(POST_KINDS)).toBe(0);
    fireEvent.keyDown(nameField(), { key: "Enter" });
    fireEvent.keyDown(nameField(), { key: "Enter" });
    await waitFor(() => expect(count(POST_KINDS)).toBe(1));
    await act(async () => {
      d.resolve(json(GARDEN, 201));
    });
    await waitFor(() => expect(status().textContent).toBe("Added Garden."));
    expect(count(POST_KINDS)).toBe(1);
  });

  it("at 50 custom kinds the button is aria-disabled with the reason linked, and a click opens no form", async () => {
    const many = Array.from({ length: 50 }, (_, i) => kd(100 + i, `K${i}`, { built_in: false }));
    const { user } = mount({ "GET /api/kinds": () => json({ kinds: [BIRTHDAY, ANNIV, OTHER, ...many] }) });
    await screen.findByRole("checkbox", { name: "Gift ideas for K0" });
    expect(addBtn().getAttribute("aria-disabled")).toBe("true");
    const reason = document.getElementById(addBtn().getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toBe(LIMIT_TEXT);
    await user.click(addBtn());
    expect(noGroup("New kind")).toBe(true);
    expect(screen.queryAllByRole("textbox", { name: /kind name/i }).length).toBe(0);
  });

  it("is not limited below 50 and has no describedby", async () => {
    mount();
    await settled();
    expect(addBtn().hasAttribute("aria-disabled")).toBe(false);
    expect(addBtn().hasAttribute("aria-describedby")).toBe(false);
  });

  it("a session failure on Add shows the page banner with no inline message and disables the form", async () => {
    const { user } = mount({ [POST_KINDS]: () => html(200) });
    await settled();
    await user.click(addBtn());
    await user.type(nameField(), "Garden");
    await user.click(grp("New kind").getByRole("button", { name: "Add kind" }));
    await screen.findByText(/Reload to sign in again/);
    expect(grp("New kind").getByRole("alert").textContent).toBe("");
    expect(errText(nameField())).toBe("");
    await user.click(grp("New kind").getByRole("button", { name: "Add kind" }));
    expect(grp("New kind").getByRole("button", { name: "Add kind" }).getAttribute("aria-disabled")).toBe("true");
    expect(count(POST_KINDS)).toBe(1);
  });

  it("names the colours by the stored palette when /api/me fails", async () => {
    window.localStorage.setItem("birthdays:palette", "frosting");
    const { user } = mount({ "GET /api/me": () => json({ error: "boom" }, 500) });
    await settled();
    await user.click(addBtn());
    expect(grp("New kind").queryAllByRole("radio", { name: /Lilac/ }).length).toBe(1);
  });

  it("names the colours by the server scheme when settings loaded", async () => {
    const { user } = mount({ "GET /api/me": () => json({ email: EMAIL, settings: { ...SETTINGS, color_scheme: "candle" } }) });
    await settled();
    await user.click(addBtn());
    expect(grp("New kind").queryAllByRole("radio", { name: /Lilac/ }).length).toBe(0);
  });
});

describe("Settings kinds edit", () => {
  it("shows Edit on custom kinds only, replaces the card with a prefilled form ending in Save and Cancel", async () => {
    const { user } = mount();
    await settled();
    expect(screen.queryAllByRole("button", { name: /^Edit/ }).length).toBe(2);
    await openEdit(user, "Renewal");
    expect((nameField() as HTMLInputElement).value).toBe("Renewal");
    expect(tintRadio("Edit Renewal", 4)).toBeChecked();
    expect(btnNames("Edit Renewal")).toBe("Save|Cancel");
    expect(screen.queryAllByRole("button", { name: /Delete/ }).length).toBe(1); // the form's own Delete block
    expect(btnNames("Edit Renewal")).toBe("Save|Cancel"); // the Delete button sits outside the form's buttons
    expect(nameField().getAttribute("maxlength")).toBe("50");
    expect(screen.queryAllByText("New kinds start with Notes on and Gift ideas off.").length).toBe(0);
  });

  it("PATCHes {name, tint}, refreshes the dates list once and returns focus to Edit", async () => {
    const { user } = mount({ [PATCH_10]: () => json({ ...RENEWAL, name: "Renewals", tint: 1 }) });
    await settled();
    const birthdays = count("GET /api/birthdays");
    await openEdit(user, "Renewal");
    await user.clear(nameField());
    await user.type(nameField(), " Renewals ");
    await user.click(tintRadio("Edit Renewal", 1));
    await user.click(grp("Edit Renewal").getByRole("button", { name: "Save" }));
    await waitFor(() => expect(status().textContent).toBe("Saved Renewals."));
    expect(JSON.stringify(bodies)).toBe('[{"name":"Renewals","tint":1}]');
    expect(names().join("|")).toBe("Birthday|Anniversary|Pet adoption|Renewals");
    await waitFor(() => expect(editBtn("Renewals")).toHaveFocus());
    await waitFor(() => expect(count("GET /api/birthdays")).toBe(birthdays + 1));
    await act(async () => {});
    expect(count("GET /api/birthdays")).toBe(birthdays + 1);
  });

  it("a toggle PATCH sends no dates-list GET", async () => {
    const { user } = mount({ [PATCH_10]: () => json({ ...RENEWAL, notes: false }) });
    await settled();
    const birthdays = count("GET /api/birthdays");
    await user.click(box("Notes for Renewal"));
    await waitFor(() => expect(status().textContent).toBe("Notes off for Renewal."));
    expect(count("GET /api/birthdays")).toBe(birthdays);
  });

  it("still refreshes the dates list when Settings unmounted before the response", async () => {
    const d = deferred();
    const { user } = mount({ [PATCH_10]: () => d.promise });
    await settled();
    await openEdit(user, "Renewal");
    await user.type(nameField(), "s");
    await user.click(grp("Edit Renewal").getByRole("button", { name: "Save" }));
    await waitFor(() => expect(count(PATCH_10)).toBe(1));
    await user.click(screen.getByRole("link", { name: /Dates/ }));
    await waitFor(() => expect(screen.queryByTestId("kinds-status")).toBeNull());
    const birthdays = count("GET /api/birthdays");
    await act(async () => {
      d.resolve(json({ ...RENEWAL, name: "Renewals" }));
    });
    await waitFor(() => expect(count("GET /api/birthdays")).toBe(birthdays + 1));
  });

  it("Cancel and Escape send nothing and restore focus to Edit", async () => {
    const { user } = mount();
    await settled();
    await openEdit(user, "Renewal");
    await user.click(grp("Edit Renewal").getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(editBtn("Renewal")).toHaveFocus());
    await openEdit(user, "Renewal");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(editBtn("Renewal")).toHaveFocus());
    expect(count(PATCH_10)).toBe(0);
    expect(noGroup("Edit Renewal")).toBe(true);
  });

  it("shows duplicate_kind inline and keeps the form open", async () => {
    const { user } = mount({ [PATCH_10]: () => json({ error: "duplicate_kind" }, 409) });
    await settled();
    await openEdit(user, "Renewal");
    await user.type(nameField(), "x");
    await user.click(grp("Edit Renewal").getByRole("button", { name: "Save" }));
    await waitFor(() => expect(nameField().getAttribute("aria-invalid")).toBe("true"));
    expect(errText(nameField())).toBe("You already have a kind with that name.");
    expect((nameField() as HTMLInputElement).value).toBe("Renewalx");
    expect(nameField()).toHaveFocus();
  });

  it("kind_not_found closes the form, refetches kinds once and announces it", async () => {
    const { user } = mount({ [PATCH_10]: () => json({ error: "kind_not_found" }, 404) });
    await settled();
    await openEdit(user, "Renewal");
    await user.type(nameField(), "x");
    await user.click(grp("Edit Renewal").getByRole("button", { name: "Save" }));
    await waitFor(() => expect(status().textContent).toBe("That kind was already deleted."));
    expect(noGroup("Edit Renewal")).toBe(true);
    await waitFor(() => expect(count("GET /api/kinds")).toBe(3));
    await waitFor(() => expect(addBtn()).toHaveFocus());
    await act(async () => {});
    expect(count("GET /api/kinds")).toBe(3);
  });

  it("a response landing after Cancel does not close or steal focus from a newer open form", async () => {
    const d = deferred();
    const { user } = mount({ [PATCH_10]: () => d.promise });
    await settled();
    await openEdit(user, "Renewal");
    await user.type(nameField(), "s");
    await user.click(grp("Edit Renewal").getByRole("button", { name: "Save" }));
    await user.click(grp("Edit Renewal").getByRole("button", { name: "Cancel" }));
    await user.click(addBtn());
    await user.type(nameField(), "Gar");
    await act(async () => {
      d.resolve(json({ ...RENEWAL, name: "Renewals" }));
    });
    expect(noGroup("New kind")).toBe(false);
    expect((nameField() as HTMLInputElement).value).toBe("Gar");
    expect(nameField()).toHaveFocus();
  });

  it("closes an open edit form whose kind disappears on a refetch, so Add is not blocked", async () => {
    const { user } = mount({
      [PATCH_11]: () => json({ error: "kind_not_found" }, 404),
      "GET /api/kinds": () => json({ kinds: count("GET /api/kinds") <= 2 ? KINDS : [BIRTHDAY, ANNIV, OTHER, PET] }),
    });
    await settled();
    await openEdit(user, "Renewal");
    await user.type(nameField(), "x");
    await user.click(box("Notes for Pet adoption"));
    await waitFor(() => expect(noGroup("Edit Renewal")).toBe(true));
    await waitFor(() => expect(status().textContent).toBe("That kind was already deleted."));
    await user.click(addBtn());
    await waitFor(() => expect(noGroup("New kind")).toBe(false));
  });

  it("a session failure on Save shows the page banner and no inline message", async () => {
    const { user } = mount({ [PATCH_10]: () => html(200) });
    await settled();
    await openEdit(user, "Renewal");
    await user.type(nameField(), "x");
    await user.click(grp("Edit Renewal").getByRole("button", { name: "Save" }));
    await screen.findByText(/Reload to sign in again/);
    expect(grp("Edit Renewal").getByRole("alert").textContent).toBe("");
    expect(errText(nameField())).toBe("");
    await user.click(grp("Edit Renewal").getByRole("button", { name: "Save" }));
    expect(count(PATCH_10)).toBe(1);
  });

  it("Edit is aria-disabled while that card's toggle is in flight, including after leaving and returning to Settings", async () => {
    const d = deferred();
    const { user } = mount({ [PATCH_10]: () => d.promise });
    await settled();
    await user.click(box("Notes for Renewal"));
    expect(editBtn("Renewal").getAttribute("aria-disabled")).toBe("true");
    expect(editBtn("Pet adoption").hasAttribute("aria-disabled")).toBe(false);
    await user.click(editBtn("Renewal"));
    expect(noGroup("Edit Renewal")).toBe(true);
    await user.click(screen.getByRole("link", { name: /Dates/ }));
    await waitFor(() => expect(screen.queryByTestId("kinds-status")).toBeNull());
    await user.click(screen.getByRole("link", { name: /Settings/ }));
    await ready();
    expect(editBtn("Renewal").getAttribute("aria-disabled")).toBe("true");
    await user.click(editBtn("Renewal"));
    expect(noGroup("Edit Renewal")).toBe(true);
    expect(count(PATCH_10)).toBe(1);
    await act(async () => {
      d.resolve(json({ ...RENEWAL, notes: false }));
    });
    await waitFor(() => expect(editBtn("Renewal").hasAttribute("aria-disabled")).toBe(false));
  });

  it("Save sends no second PATCH while another request for the same kind is in flight, and is aria-disabled", async () => {
    const d = deferred();
    const { user } = mount({ [PATCH_10]: () => json({ ...RENEWAL, name: "Renewals" }), "DELETE /api/kinds/10": () => d.promise });
    await settled();
    await openEdit(user, "Renewal");
    await user.type(nameField(), "s");
    await user.click(screen.getByRole("button", { name: "Delete Renewal…" }));
    const dlg = within(await screen.findByRole("dialog", { name: "Delete Renewal?" }));
    await user.click(dlg.getAllByRole("button")[0] as HTMLElement);
    await waitFor(() => expect(count("DELETE /api/kinds/10")).toBe(1));
    const save = grp("Edit Renewal").getByRole("button", { name: "Save" });
    expect(save.getAttribute("aria-disabled")).toBe("true");
    await user.click(save);
    expect(count(PATCH_10)).toBe(0);
    await act(async () => {
      d.resolve(json({ moved: 3 }));
    });
  });

  it("a toggle on a kind is ignored while its edit Save is in flight", async () => {
    const d = deferred();
    const { user } = mount({ [PATCH_10]: () => d.promise });
    await settled();
    await openEdit(user, "Renewal");
    await user.type(nameField(), "s");
    await user.click(grp("Edit Renewal").getByRole("button", { name: "Save" }));
    await user.click(grp("Edit Renewal").getByRole("button", { name: "Cancel" }));
    await user.click(box("Notes for Renewal"));
    expect(count(PATCH_10)).toBe(1);
    await act(async () => {
      d.resolve(json({ ...RENEWAL, name: "Renewals" }));
    });
    await waitFor(() => expect(aria("Notes for Renewals")).toBe("false"));
  });
});

describe("Settings kinds one open form", () => {
  it("replaces a clean Add form with Edit, sending nothing", async () => {
    const { user } = mount();
    await settled();
    await user.click(addBtn());
    await user.click(editBtn("Renewal"));
    await waitFor(() => expect(nameField()).toHaveFocus());
    expect(noGroup("New kind")).toBe(true);
    expect(noGroup("Edit Renewal")).toBe(false);
    expect(count(POST_KINDS)).toBe(0);
    expect(count(PATCH_10)).toBe(0);
  });

  it("keeps a dirty form (typed name) and announces why, for Edit and for Add", async () => {
    const { user } = mount();
    await settled();
    await user.click(addBtn());
    await user.type(nameField(), "Garden");
    await user.click(editBtn("Renewal"));
    expect(noGroup("Edit Renewal")).toBe(true);
    expect((nameField() as HTMLInputElement).value).toBe("Garden");
    await waitFor(() => expect(nameField()).toHaveFocus());
    expect(status().textContent).toBe("Finish or cancel the open form first.");
    await user.click(grp("New kind").getByRole("button", { name: "Cancel" }));
    await openEdit(user, "Pet adoption");
    await user.type(nameField(), "x");
    await user.click(addBtn());
    expect(noGroup("New kind")).toBe(true);
    expect((nameField() as HTMLInputElement).value).toBe("Pet adoptionx");
    expect(status().textContent).toBe("Finish or cancel the open form first.");
  });

  it("treats a changed tint as dirty", async () => {
    const { user } = mount();
    await settled();
    await user.click(addBtn());
    await user.click(tintRadio("New kind", 3));
    await user.click(editBtn("Renewal"));
    expect(noGroup("Edit Renewal")).toBe(true);
    expect(status().textContent).toBe("Finish or cancel the open form first.");
  });
});
