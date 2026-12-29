import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Destination, Kind, KindsInfo, Routing, Settings } from "./api";
import { Refile } from "./Refile";
import { withEmptyShares, withNotes } from "./test-helpers";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const EMAIL = "alex@example.com";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(withNotes(body)), { status, headers: { "Content-Type": "application/json" } });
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
  destinations: 1,
  stale_destinations: 0,
};
const D_OK: Destination = { id: 5, kind: "discord", label: "family-server", hint: "Webhook ending k3Q", stale: false };

const BIRTHDAY_KIND: Kind = { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true };
const OTHER_KIND: Kind = { id: 3, name: "Other kinds", built_in: true, tint: 2, gift_ideas: true, notes: true };
const FAMILY: Kind = { id: 9, name: "Family", built_in: false, tint: 3, gift_ideas: true, notes: true };
const QUIET: Kind = { id: 10, name: "Quiet", built_in: false, tint: 4, gift_ideas: true, notes: false };
const ALL_KINDS = [BIRTHDAY_KIND, OTHER_KIND, FAMILY, QUIET];
const KINDS_BODY = ALL_KINDS.map((k) => ({ ...k, date_count: 0 }));

function bd(id: number, name: string, over: Partial<Birthday> = {}): Birthday {
  return {
    id,
    name,
    month: 12,
    day: 25,
    year: null,
    yearly: true,
    is_mine: false,
    owner_email: "pat@example.com",
    reminder_offsets: [7],
    kind: FAMILY,
    owner_kind_name: "Family",
    kind_source: "default",
    send_hour: null,
    ...over,
  };
}

const EMPTY: Routing = { kind_rules: [], date_rules: [], setup_url: null };

let calls: string[] = [];
let date: Birthday = bd(3, "Zed Young");
let routingBody: Routing = EMPTY;
let kindBodies: string[] = [];

const kindById = (id: number): Kind => ALL_KINDS.find((k) => k.id === id) ?? OTHER_KIND;

function mount(start: Birthday, over: Routes = {}, routing: Routing = EMPTY, owner = false) {
  calls = [];
  kindBodies = [];
  date = start;
  routingBody = routing;
  const id = start.id;
  const table: Routes = {
    ...withEmptyShares({}),
    "GET /api/me": () => json({ email: EMAIL, settings: SETTINGS }),
    "GET /api/birthdays": () => json({ birthdays: [date] }),
    "GET /api/kinds": () => json({ kinds: KINDS_BODY }),
    "GET /api/routing": () => json(routingBody),
    "GET /api/notify/destinations": () => json({ destinations: [D_OK] }),
    [`GET /api/birthdays/${id}`]: () => json({ birthday: date, shares: owner ? [] : undefined, gifts: [] }),
    [`PUT /api/birthdays/${id}/kind`]: (init) => {
      kindBodies.push(String(init?.body));
      const kind = kindById((JSON.parse(String(init?.body)) as { kind_id: number }).kind_id);
      date = { ...date, kind, kind_source: "refiled" };
      return json({ birthday: date });
    },
    [`DELETE /api/birthdays/${id}/kind`]: () => {
      date = { ...date, kind: kindById(date.owner_kind_name === "Family" ? 9 : 1), kind_source: "default" };
      return new Response(null, { status: 204 });
    },
    ...over,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const h = table[key];
      return Promise.resolve(h ? h(init) : new Response("<html></html>", { status: 404 }));
    }),
  );
  window.history.replaceState(null, "", `#/b/${id}`);
  return { user: userEvent.setup(), ...render(<App />) };
}

function gate() {
  let release: (r: Response) => void = () => undefined;
  const p = new Promise<Response>((res) => {
    release = res;
  });
  return { p, release: (r: Response) => release(r) };
}

const count = (key: string) => calls.filter((c) => c === key).length;
const PUT = "PUT /api/birthdays/3/kind";
const DEL = "DELETE /api/birthdays/3/kind";
const GET = "GET /api/birthdays/3";
const live = () => screen.getByTestId("detail-live");
const pickEl = () => screen.getByRole("combobox", { name: "Your kind for this date" }) as HTMLSelectElement;
const findPick = async () => (await screen.findByRole("combobox", { name: "Your kind for this date" })) as HTMLSelectElement;
const refileBtn = () => screen.getByRole("button", { name: "Re-file" });
const matchBtn = () => screen.getByRole("button", { name: "Match the owner's kind" });
const chipText = () => document.querySelector(".refile .rhead .chip")?.textContent ?? "";
const marker = () => document.querySelector(".refile .offnote")?.textContent ?? "";
const badge = () => document.querySelector(".dhead .meta")?.textContent ?? "";
const hourEl = () => screen.getByRole("combobox", { name: "Send hour for this date" }) as HTMLSelectElement;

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
  window.history.replaceState(null, "", "#/");
});

describe("the name-match marker", () => {
  it("name: a same-named custom kind", async () => {
    mount(bd(3, "Zed Young"));
    await findPick();
    expect(marker()).toBe(
      "Filed under your Family kind because pat calls it Family. If they rename or delete that kind, it may move.",
    );
  });

  it("other: no kind with the owner's name", async () => {
    mount(bd(3, "Zed Young", { kind: OTHER_KIND, owner_kind_name: "Gym" }));
    await findPick();
    expect(marker()).toBe(
      "Filed under Other kinds: you have no kind named Gym. Pick one of yours below to file it there instead.",
    );
  });

  it("no marker for a re-filed date, a built-in owner kind, or the owner's own Other kinds", async () => {
    mount(bd(3, "Zed Young", { kind_source: "refiled" }));
    await findPick();
    expect(marker()).toBe("");
    expect(chipText()).toBe("Custom");
  });

  it("no marker for a built-in owner kind", async () => {
    mount(bd(3, "Zed Young", { kind: BIRTHDAY_KIND, owner_kind_name: "Birthday" }));
    await findPick();
    expect(marker()).toBe("");
    expect(chipText()).toBe("Default");
  });

  it("no marker when the owner filed it under Other kinds", async () => {
    mount(bd(3, "Zed Young", { kind: OTHER_KIND, owner_kind_name: "Other kinds" }));
    await findPick();
    expect(marker()).toBe("");
  });

  it("the owner sees no re-file block", async () => {
    mount(bd(3, "Zed Young", { is_mine: true, owner_email: EMAIL, kind_source: "owner" }), {}, EMPTY, true);
    await screen.findByRole("heading", { name: "Zed Young" });
    await screen.findByRole("group", { name: /goes to/ });
    expect(screen.queryByText("Your kind for this date")).toBeNull();
    expect(screen.queryByRole("button", { name: "Re-file" })).toBeNull();
  });
});

describe("re-file", () => {
  it("sends the kind, shows Custom, updates the badge, announces, and the routing heading follows", async () => {
    const { user } = mount(bd(3, "Zed Young"));
    await user.selectOptions(await findPick(), "10");
    await user.click(refileBtn());
    await waitFor(() => expect(chipText()).toBe("Custom"));
    expect(kindBodies).toEqual(['{"kind_id":10}']);
    expect(live().textContent).toBe("Filed under Quiet for you.");
    expect(badge()).toContain("Quiet");
    expect(await screen.findByRole("group", { name: "Quiet goes to" })).toBeInTheDocument();
    expect(pickEl().value).toBe("10");
    expect(marker()).toBe("");
  });

  it("re-filing to the shown kind turns Default into Custom and is announced", async () => {
    const { user } = mount(bd(3, "Zed Young"));
    await findPick();
    await user.click(refileBtn());
    await waitFor(() => expect(chipText()).toBe("Custom"));
    expect(live().textContent).toBe("Filed under Family for you.");
  });

  it("a Match that keeps the shown kind but flips the source is announced", async () => {
    const { user } = mount(bd(3, "Zed Young", { kind_source: "refiled" }));
    await findPick();
    await user.click(matchBtn());
    await waitFor(() => expect(chipText()).toBe("Default"));
    expect(live().textContent).toBe("Back to the owner's kind: Family.");
  });

  it("is aria-disabled with Other kinds selected and sends nothing", async () => {
    const { user } = mount(bd(3, "Zed Young", { kind: OTHER_KIND, owner_kind_name: "Gym" }));
    await findPick();
    expect(pickEl().value).toBe("3");
    expect(refileBtn()).toHaveAttribute("aria-disabled", "true");
    await user.click(refileBtn());
    expect(count(PUT)).toBe(0);
  });

  it("Other kinds is a disabled selected option", async () => {
    mount(bd(3, "Zed Young", { kind: OTHER_KIND, owner_kind_name: "Gym" }));
    await findPick();
    const opt = within(pickEl()).getByRole("option", { name: "Other kinds" }) as HTMLOptionElement;
    expect(opt.disabled).toBe(true);
    expect(opt.selected).toBe(true);
    expect(within(pickEl()).getAllByRole("option").length).toBe(4);
  });

  it("a double tap sends one PUT and both kind buttons are aria-disabled meanwhile", async () => {
    const first = gate();
    const { user } = mount(bd(3, "Zed Young", { kind_source: "refiled" }), { [PUT]: () => first.p });
    await findPick();
    await user.click(refileBtn());
    await user.click(refileBtn());
    expect(count(PUT)).toBe(1);
    expect(refileBtn()).toHaveAttribute("aria-disabled", "true");
    expect(matchBtn()).toHaveAttribute("aria-disabled", "true");
    expect(refileBtn()).not.toBeDisabled();
    await user.click(matchBtn());
    expect(count(DEL)).toBe(0);
    await act(async () => {
      first.release(json({ birthday: { ...date, kind_source: "refiled" } }));
    });
    await waitFor(() => expect(refileBtn()).not.toHaveAttribute("aria-disabled"));
  });

  it("a second Match tap during the DELETE or the follow-up GET sends one DELETE", async () => {
    const del = gate();
    const get = gate();
    let gets = 0;
    const { user } = mount(bd(3, "Zed Young", { kind_source: "refiled" }), {
      [DEL]: () => del.p,
      [GET]: () => {
        gets++;
        return gets === 1 ? json({ birthday: date, gifts: [] }) : get.p;
      },
    });
    await findPick();
    await user.click(matchBtn());
    await user.click(matchBtn());
    expect(count(DEL)).toBe(1);
    await act(async () => {
      del.release(new Response(null, { status: 204 }));
    });
    await waitFor(() => expect(count(GET)).toBe(2));
    await user.click(matchBtn());
    expect(count(DEL)).toBe(1);
    expect(matchBtn()).toHaveAttribute("aria-disabled", "true");
    await act(async () => {
      get.release(json({ birthday: bd(3, "Zed Young"), gifts: [] }));
    });
    await waitFor(() => expect(chipText()).toBe("Default"));
  });

  it("a pick made mid-flight of a same-kind re-file is discarded after settle", async () => {
    const first = gate();
    const { user } = mount(bd(3, "Zed Young"), { [PUT]: () => first.p });
    await findPick();
    await user.click(refileBtn());
    await user.selectOptions(pickEl(), "10");
    await act(async () => {
      first.release(json({ birthday: { ...date, kind_source: "refiled" } }));
    });
    await waitFor(() => expect(chipText()).toBe("Custom"));
    expect(String(pickEl().value)).toBe("9");
  });

  it("keeps an open routing disclosure open; Default follows the new kind and a Custom rule is untouched", async () => {
    const { user } = mount(bd(3, "Zed Young"));
    const g = await screen.findByRole("group", { name: "Family goes to" });
    await user.click(within(g).getByRole("button", { name: "Choose different places for this date" }));
    await user.selectOptions(await findPick(), "10");
    await user.click(refileBtn());
    const g2 = await screen.findByRole("group", { name: "Quiet goes to" });
    expect(within(g2).getByRole("button", { name: "Choose different places for this date" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("a Custom date rule stays; with Own topic its summary names the new kind", async () => {
    const rule: Routing = { ...EMPTY, date_rules: [{ birthday_id: 3, ntfy: "own", destination_ids: [] }] };
    const { user } = mount(bd(3, "Zed Young"), {}, rule);
    const g = await screen.findByRole("group", { name: "This date goes to" });
    await waitFor(() => expect(g.querySelector(".kindgoes")?.textContent).toBe("Own topic (Family)"));
    await user.selectOptions(await findPick(), "10");
    await user.click(refileBtn());
    await waitFor(() => expect(g.querySelector(".kindgoes")?.textContent).toBe("Own topic (Quiet)"));
    expect(screen.getByRole("group", { name: "This date goes to" })).toBeInTheDocument();
  });

  it("the date card's setup link is held while the post re-file routing refetch is pending", async () => {
    const reload = gate();
    let routings = 0;
    const rule = { birthday_id: 3, ntfy: "own" as const, destination_ids: [] };
    const withLink: Routing = { ...EMPTY, date_rules: [rule], setup_url: "https://ntfy.example/own-family" };
    const { user } = mount(
      bd(3, "Zed Young"),
      {
        "GET /api/routing": () => {
          routings++;
          return routings === 1 ? json(withLink) : reload.p;
        },
      },
      withLink,
    );
    const g = await screen.findByRole("group", { name: "This date goes to" });
    await user.click(within(g).getByRole("button", { name: "Choose different places for this date" }));
    await waitFor(() => expect(document.querySelector("#dt-route a[href='https://ntfy.example/own-family']")).not.toBeNull());
    await user.selectOptions(await findPick(), "10");
    await user.click(refileBtn());
    await waitFor(() => expect(count("GET /api/routing")).toBe(2));
    expect(document.querySelector("#dt-route a")).toBeNull();
    await act(async () => {
      reload.release(json({ ...EMPTY, date_rules: [rule], setup_url: "https://ntfy.example/own-quiet" }));
    });
    await waitFor(() => expect(document.querySelector("#dt-route a[href='https://ntfy.example/own-quiet']")).not.toBeNull());
  });

  it("the date card's setup link is held while the post Match routing refetch is pending", async () => {
    const reload = gate();
    let routings = 0;
    const rule = { birthday_id: 3, ntfy: "own" as const, destination_ids: [] };
    const withLink: Routing = { ...EMPTY, date_rules: [rule], setup_url: "https://ntfy.example/own-quiet" };
    const { user } = mount(
      bd(3, "Zed Young", { kind_source: "refiled", kind: QUIET }),
      {
        "GET /api/routing": () => {
          routings++;
          return routings === 1 ? json(withLink) : reload.p;
        },
      },
      withLink,
    );
    const g = await screen.findByRole("group", { name: "This date goes to" });
    await user.click(within(g).getByRole("button", { name: "Choose different places for this date" }));
    await waitFor(() => expect(document.querySelector("#dt-route a[href='https://ntfy.example/own-quiet']")).not.toBeNull());
    await user.click(matchBtn());
    await waitFor(() => expect(count("GET /api/routing")).toBe(2));
    expect(document.querySelector("#dt-route a")).toBeNull();
    await act(async () => {
      reload.release(json({ ...EMPTY, date_rules: [rule], setup_url: "https://ntfy.example/own-family" }));
    });
    await waitFor(() => expect(document.querySelector("#dt-route a[href='https://ntfy.example/own-family']")).not.toBeNull());
  });

  it("not_found on re-file and on Match shows the not-found panel", async () => {
    const a = mount(bd(3, "Zed Young"), { [PUT]: () => json({ error: "not_found" }, 404) });
    await findPick();
    await a.user.click(refileBtn());
    expect(await screen.findByText("That date isn't here.")).toBeInTheDocument();
    a.unmount();
    const b = mount(bd(3, "Zed Young", { kind_source: "refiled" }), { [DEL]: () => json({ error: "not_found" }, 404) });
    await findPick();
    await b.user.click(matchBtn());
    expect(await screen.findByText("That date isn't here.")).toBeInTheDocument();
  });

  it("invalid_kind_target resets the select to the effective kind and refetches kinds", async () => {
    const { user } = mount(bd(3, "Zed Young"), { [PUT]: () => json({ error: "invalid_kind_target" }, 400) });
    await user.selectOptions(await findPick(), "10");
    await user.click(refileBtn());
    expect(await screen.findByText("Pick one of your kinds for this date.")).toBeInTheDocument();
    expect(String(pickEl().value)).toBe("9");
    expect(count("GET /api/kinds")).toBe(2);
    expect(chipText()).toBe("Default");
  });

  it("kind_not_found refetches kinds and shows its copy", async () => {
    const { user } = mount(bd(3, "Zed Young"), { [PUT]: () => json({ error: "kind_not_found" }, 404) });
    await user.selectOptions(await findPick(), "10");
    await user.click(refileBtn());
    expect(await screen.findByText("That kind isn't available any more.")).toBeInTheDocument();
    expect(count("GET /api/kinds")).toBe(2);
    expect(badge()).toContain("Family");
  });
});

describe("Match the owner's kind", () => {
  it("sends DELETE then GET, shows the fresh kind and Default, focuses #dt-kind, syncs the select", async () => {
    const { user } = mount(bd(3, "Zed Young", { kind_source: "refiled", kind: QUIET }));
    await findPick();
    await user.selectOptions(pickEl(), "1");
    const before = count(GET);
    await user.click(matchBtn());
    await waitFor(() => expect(chipText()).toBe("Default"));
    expect(count(DEL)).toBe(1);
    expect(count(GET)).toBeGreaterThan(before);
    expect(calls.indexOf(DEL)).toBeLessThan(calls.lastIndexOf(GET));
    expect(badge()).toContain("Family");
    expect(String(pickEl().value)).toBe("9");
    expect(pickEl()).toHaveFocus();
    expect(live().textContent).toBe("Back to the owner's kind: Family.");
    expect(screen.queryByRole("button", { name: "Match the owner's kind" })).toBeNull();
  });

  it("shows the hint with the owner's kind", async () => {
    mount(bd(3, "Zed Young", { kind_source: "refiled", kind: QUIET }));
    await findPick();
    expect(screen.getByText("pat files it as Family. Only your list changes.")).toBeInTheDocument();
  });

  it("a failed GET after the DELETE shows the failure and keeps the old source", async () => {
    let gets = 0;
    const { user } = mount(bd(3, "Zed Young", { kind_source: "refiled", kind: QUIET }), {
      [GET]: () => {
        gets++;
        return gets === 1 ? json({ birthday: date, gifts: [] }) : new Response("<html></html>", { status: 500 });
      },
    });
    await findPick();
    await user.click(matchBtn());
    await waitFor(() => expect(document.querySelector(".refile .fielderr")?.textContent ?? "").not.toBe(""));
    expect(chipText()).toBe("Custom");
  });
});

describe("merging the answer", () => {
  it("a re-file answer with a stale send_hour and offsets keeps the newer values", async () => {
    const start = bd(3, "Zed Young", { send_hour: 9, reminder_offsets: [7] });
    const { user } = mount(start, {
      [PUT]: () =>
        json({ birthday: { ...start, kind: QUIET, kind_source: "refiled", send_hour: 3, reminder_offsets: [1, 7] } }),
    });
    await user.selectOptions(await findPick(), "10");
    await user.click(refileBtn());
    await waitFor(() => expect(chipText()).toBe("Custom"));
    expect(hourEl().value).toBe("9");
    expect(screen.getByRole("checkbox", { name: /1 day/ })).not.toBeChecked();
  });

  it("a Match whose fresh date carries a stale send_hour keeps the current hour", async () => {
    const start = bd(3, "Zed Young", { kind_source: "refiled", kind: QUIET, send_hour: 9 });
    let gets = 0;
    const { user } = mount(start, {
      [GET]: () => {
        gets++;
        return json({ birthday: gets === 1 ? start : { ...start, kind: FAMILY, kind_source: "default", send_hour: 3 }, gifts: [] });
      },
    });
    await findPick();
    await user.click(matchBtn());
    await waitFor(() => expect(chipText()).toBe("Default"));
    expect(hourEl().value).toBe("9");
  });

  it("a Match whose fresh date carries stale reminder_offsets keeps the current offsets", async () => {
    const start = bd(3, "Zed Young", { kind_source: "refiled", kind: QUIET, reminder_offsets: [1] });
    let gets = 0;
    const { user } = mount(start, {
      [GET]: () => {
        gets++;
        return json({
          birthday: gets === 1 ? start : { ...start, kind: FAMILY, kind_source: "default", reminder_offsets: [] },
          gifts: [],
        });
      },
    });
    await findPick();
    await user.click(matchBtn());
    await waitFor(() => expect(chipText()).toBe("Default"));
    // The checkboxes hold their own state; the no-reminders hint follows the merged birthday's offsets.
    expect(screen.queryByTestId("no-offsets-hint")).toBeNull();
  });

  it("a re-file that settles after the date turned past announces nothing", async () => {
    const first = gate();
    const oneOff = bd(3, "Zed Young", { year: 2026, month: 11, day: 16, yearly: false });
    const { user } = mount(oneOff, { [PUT]: () => first.p });
    await user.selectOptions(await findPick(), "10");
    await user.click(refileBtn());
    vi.setSystemTime(new Date(2026, 10, 17, 12, 0, 0));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Re-file" })).toBeNull());
    await act(async () => {
      first.release(json({ birthday: { ...oneOff, kind: QUIET, kind_source: "refiled" } }));
    });
    expect(live().textContent).toBe("");
  });

  it("a failed re-file that settles after the date turned past is silent", async () => {
    const first = gate();
    const oneOff = bd(3, "Zed Young", { year: 2026, month: 11, day: 16, yearly: false });
    const { user } = mount(oneOff, { [PUT]: () => first.p });
    await user.selectOptions(await findPick(), "10");
    await user.click(refileBtn());
    vi.setSystemTime(new Date(2026, 10, 17, 12, 0, 0));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Re-file" })).toBeNull());
    await act(async () => {
      first.release(json({ error: "invalid_kind_target" }, 400));
    });
    expect(live().textContent).toBe("");
    expect(screen.queryByText("Pick one of your kinds for this date.")).toBeNull();
  });

  it("a Match that settles after the date turned past announces nothing", async () => {
    const del = gate();
    const oneOff = bd(3, "Zed Young", { year: 2026, month: 11, day: 16, yearly: false, kind_source: "refiled", kind: QUIET });
    const { user } = mount(oneOff, { [DEL]: () => del.p });
    await findPick();
    await user.click(matchBtn());
    expect(count(DEL)).toBe(1);
    vi.setSystemTime(new Date(2026, 10, 17, 12, 0, 0));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Match the owner's kind" })).toBeNull());
    await act(async () => {
      del.release(new Response(null, { status: 204 }));
    });
    expect(live().textContent).toBe("");
  });

  it("a failed Match that settles after the date turned past is silent", async () => {
    const del = gate();
    const oneOff = bd(3, "Zed Young", { year: 2026, month: 11, day: 16, yearly: false, kind_source: "refiled", kind: QUIET });
    const { user } = mount(oneOff, { [DEL]: () => del.p });
    await findPick();
    await user.click(matchBtn());
    expect(count(DEL)).toBe(1);
    vi.setSystemTime(new Date(2026, 10, 17, 12, 0, 0));
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Match the owner's kind" })).toBeNull());
    await act(async () => {
      del.release(json({ error: "kind_not_found" }, 404));
    });
    expect(live().textContent).toBe("");
    expect(screen.queryByText("That kind isn't available any more.")).toBeNull();
  });
});

describe("owner kind changes", () => {
  const OWN = bd(3, "Zed Young", { is_mine: true, owner_email: EMAIL, kind_source: "owner", kind: BIRTHDAY_KIND, owner_kind_name: "" });
  const ownRoutes = (over: Routes = {}): Routes => ({
    "PUT /api/birthdays/3": (init) => {
      const body = JSON.parse(String(init?.body)) as { kind_id?: number };
      date = { ...date, kind: body.kind_id === undefined ? date.kind : kindById(body.kind_id), send_hour: 3 };
      return json(date);
    },
    ...over,
  });

  it("announces 'Now filed under {kind}.' and keeps the newer send_hour", async () => {
    const { user } = mount({ ...OWN, send_hour: 9 }, ownRoutes(), EMPTY, true);
    await user.selectOptions(await screen.findByLabelText("Kind"), "9");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(live().textContent).toBe("Now filed under Family."));
    expect(badge()).toContain("Family");
    expect(hourEl().value).toBe("9");
  });

  it("keeps the newer reminder_offsets when the save answer carries stale ones", async () => {
    const { user } = mount(
      { ...OWN, reminder_offsets: [1] },
      ownRoutes({
        "PUT /api/birthdays/3": () => {
          date = { ...date, kind: kindById(9), send_hour: 3, reminder_offsets: [] };
          return json(date);
        },
      }),
      EMPTY,
      true,
    );
    await user.selectOptions(await screen.findByLabelText("Kind"), "9");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(live().textContent).toBe("Now filed under Family."));
    expect(screen.queryByTestId("no-offsets-hint")).toBeNull();
  });

  it("a save that keeps the same kind sends no kind announcement", async () => {
    const { user } = mount(OWN, ownRoutes(), EMPTY, true);
    const name = await screen.findByLabelText("Title");
    await user.clear(name);
    await user.type(name, "Zed Y");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByTestId("edit-status")).toHaveTextContent("Saved."));
    expect(live().textContent).not.toContain("Now filed under");
  });
});

describe("notes interplay", () => {
  it("a dirty draft stays after a re-file turns Notes off, and shows again when Match turns them on", async () => {
    const { user } = mount(bd(3, "Zed Young"));
    const area = await screen.findByRole("textbox", { name: /note/i });
    await user.type(area, "bring cake");
    await user.selectOptions(await findPick(), "10");
    await user.click(refileBtn());
    await waitFor(() => expect(chipText()).toBe("Custom"));
    expect(live().textContent).toBe("Filed under Quiet for you.");
    const kept = document.querySelector("[data-notes] textarea") as HTMLTextAreaElement;
    expect(kept.value).toBe("bring cake");
    expect(document.querySelector("[data-notes] .offnote")?.textContent).toBe(
      "Notes are now off for Quiet. Your unsaved note is kept below until you save or discard it.",
    );
    await user.click(matchBtn());
    await waitFor(() => expect(chipText()).toBe("Default"));
    expect(live().textContent).toBe("Back to the owner's kind: Family.");
    const back = document.querySelector("[data-notes] textarea") as HTMLTextAreaElement;
    expect(back.value).toBe("bring cake");
    expect(document.querySelector("[data-notes] .offnote")).toBeNull();
  });
});

function kindsInfo(): KindsInfo {
  return { status: "ok", kinds: KINDS_BODY, refetch: () => undefined } as unknown as KindsInfo;
}

describe("Refile in isolation", () => {
  it("under pageDown the select and both buttons are natively disabled and send nothing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(
      <Refile
        b={bd(3, "Zed Young", { kind_source: "refiled" })}
        kinds={kindsInfo()}
        disabled
        passedRef={{ current: false }}
        track={(send) => send()}
        fail={() => null}
        apply={() => undefined}
      />,
    );
    expect(pickEl()).toBeDisabled();
    expect(refileBtn()).toBeDisabled();
    expect(matchBtn()).toBeDisabled();
    await user.click(refileBtn());
    await user.click(matchBtn());
    expect(fetchMock.mock.calls.length).toBe(0);
  });

  it.each([
    ["Re-file", true, ""],
    ["Re-file", false, "boom"],
    ["Match the owner's kind", true, ""],
    ["Match the owner's kind", false, "boom"],
  ])("a failed %s shows its error only while the date has not turned past (passed=%s)", async (name, passed, want) => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response("<html></html>", { status: 500 })));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(
      <Refile
        b={bd(3, "Zed Young", { kind_source: "refiled" })}
        kinds={kindsInfo()}
        disabled={false}
        passedRef={{ current: passed }}
        track={(send) => send()}
        fail={() => "boom"}
        apply={() => undefined}
      />,
    );
    await user.selectOptions(pickEl(), "10");
    await user.click(screen.getByRole("button", { name }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(0));
    await waitFor(() => expect(refileBtn()).not.toHaveAttribute("aria-disabled"));
    expect(document.querySelector(".refile .fielderr")?.textContent ?? "").toBe(want);
  });

  it("while the kinds load the select is disabled and no failure alert shows", () => {
    vi.stubGlobal("fetch", vi.fn());
    const loading = { status: "loading", kinds: [], refetch: () => undefined } as unknown as KindsInfo;
    render(
      <Refile
        b={bd(3, "Zed Young")}
        kinds={loading}
        disabled={false}
        passedRef={{ current: false }}
        track={(send) => send()}
        fail={() => null}
        apply={() => undefined}
      />,
    );
    expect(pickEl().disabled).toBe(true);
    expect(screen.queryByText("Couldn't load kinds.")).toBeNull();
  });

  it("when the kinds fail the select stays enabled and the failure alert offers Try again", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const refetch = vi.fn();
    const failedKinds = { status: "failed", kinds: [], refetch } as unknown as KindsInfo;
    const user = userEvent.setup();
    render(
      <Refile
        b={bd(3, "Zed Young")}
        kinds={failedKinds}
        disabled={false}
        passedRef={{ current: false }}
        track={(send) => send()}
        fail={() => null}
        apply={() => undefined}
      />,
    );
    expect(screen.getByText("Couldn't load kinds.")).toBeInTheDocument();
    expect(pickEl().disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch.mock.calls.length).toBe(1);
  });

  it("a background move of the saved kind resyncs a different pick", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const user = userEvent.setup();
    const props = {
      kinds: kindsInfo(),
      disabled: false,
      passedRef: { current: false },
      track: ((send: () => Promise<{ kind: string }>) => send()) as never,
      fail: () => null,
      apply: () => undefined,
    };
    const { rerender } = render(<Refile b={bd(3, "Zed Young")} {...props} />);
    await user.selectOptions(pickEl(), "10");
    expect(String(pickEl().value)).toBe("10");
    rerender(<Refile b={bd(3, "Zed Young", { kind: BIRTHDAY_KIND })} {...props} />);
    expect(String(pickEl().value)).toBe("1");
  });
});
