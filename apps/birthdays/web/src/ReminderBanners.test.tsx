import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Destination, KindWithCount, Routing, Settings } from "./api";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const EMAIL = "alex@example.com";
const KEY = "birthdays:move-dismissed";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const BASE: Settings = {
  auto_remind: false,
  default_offsets: [7, 1],
  start_tab: "auto",
  list_view: "upcoming",
  calendar_zoom: "month",
  color_scheme: "confetti",
  send_hour: 7,
  time_zone: "America/Los_Angeles",
  ntfy: false,
  destinations: 0,
  stale_destinations: 0,
};
const settings = (over: Partial<Settings> = {}): Settings => ({ ...BASE, ...over });

function kd(id: number, name: string): KindWithCount {
  return { id, name, built_in: id <= 2, tint: id % 6, gift_ideas: true, notes: true, date_count: 0 };
}
const KINDS = [kd(1, "Birthday"), kd(2, "Anniversary"), kd(10, "Renewal"), kd(11, "Trip"), kd(12, "Exam"), kd(13, "Visit")];

// Pinned "today" is Monday 2026-11-16.
function bd(id: number, name: string, month: number, day: number, kindId = 1, offsets = [7]): Birthday {
  const k = KINDS.find((x) => x.id === kindId) ?? kd(kindId, "Kind");
  return {
    id,
    name,
    month,
    day,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: EMAIL,
    reminder_offsets: offsets,
    kind: { id: k.id, name: k.name, built_in: k.built_in, tint: k.tint, gift_ideas: true, notes: true },
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
  };
}

const D_OK: Destination = { id: 5, kind: "discord", label: "family-server", hint: "Webhook ending …k3Q", stale: false };
const D_STALE: Destination = { id: 6, kind: "webhook", label: "old-server", hint: "Webhook ending …x9Z", stale: true };
const EMPTY: Routing = { kind_rules: [], date_rules: [], setup_url: null };

let calls: string[] = [];

function mount(routes: Routes = {}, hash = "#/birthdays", target = "") {
  calls = [];
  const table: Routes = {
    "GET /api/me": () => json({ email: EMAIL, target_host: target, settings: settings() }),
    "GET /api/birthdays": () => json({ birthdays: [bd(1, "Ada", 12, 25)] }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    "GET /api/routing": () => json(EMPTY),
    "GET /api/kinds": () => json({ kinds: KINDS }),
    ...routes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const h = table[key];
      return Promise.resolve(h ? h(init) : new Response("<html>edge</html>", { status: 404, headers: { "Content-Type": "text/html" } }));
    }),
  );
  window.history.replaceState(null, "", hash);
  return { user: userEvent.setup(), ...render(<App />) };
}

// The real location with only `hostname` replaced (methods bound, writes forwarded) so hash routing keeps working.
function stubHost(hostname: string) {
  const real = window.location;
  vi.stubGlobal(
    "location",
    new Proxy(real, {
      get(t, p) {
        if (p === "hostname") {
          return hostname;
        }
        const v: unknown = Reflect.get(t, p);
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
      set(t, p, v) {
        return Reflect.set(t, p, v);
      },
    }),
  );
}

function setMedia(narrow: boolean) {
  vi.stubGlobal(
    "matchMedia",
    (q: string) =>
      ({
        matches: q.includes("max-width") ? narrow : q.includes("pointer: fine") ? !narrow : false,
        media: q,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as unknown as MediaQueryList,
  );
}

const routeBanner = () => screen.queryByTestId("route-banner");
const moveBanner = () => screen.queryByTestId("move-banner");
const heading = () => screen.getByRole("heading", { name: "Dates" });
const nav = () => screen.getByRole("navigation", { name: "Main" });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 16, 12, 0, 0));
  setMedia(false);
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.history.replaceState(null, "", "#/");
});

describe("aggregated banner", () => {
  it("lists one affected kind with its count and next date and links Fix in Settings", async () => {
    mount();
    const banner = await screen.findByTestId("route-banner");
    expect(banner).not.toHaveAttribute("role");
    expect(banner).toHaveTextContent("Some reminders have nowhere to go:");
    expect(within(banner).getByText("Birthday: 1 date, next Dec 25")).toBeInTheDocument();
    expect(within(banner).getByRole("link", { name: "Fix in Settings" })).toHaveAttribute("href", "#/settings");
    expect(banner).not.toHaveTextContent("stopped working");
  });

  it("lists the 3 earliest of 5 kinds and counts the rest", async () => {
    const list = [
      bd(1, "a", 12, 1, 1),
      bd(2, "b", 12, 2, 2),
      bd(3, "c", 12, 3, 10),
      bd(4, "d", 12, 4, 11),
      bd(5, "e", 12, 5, 12),
      bd(6, "f", 12, 3, 10),
    ];
    mount({ "GET /api/birthdays": () => json({ birthdays: list }) });
    const banner = await screen.findByTestId("route-banner");
    const items = Array.from(banner.querySelectorAll("li"), (li) => li.textContent);
    expect(items).toEqual(["Birthday: 1 date, next Dec 1", "Anniversary: 1 date, next Dec 2", "Renewal: 2 dates, next Dec 3"]);
    const link = within(banner).getByRole("link", { name: "and 2 more in Settings" });
    expect(link).toHaveAttribute("href", "#/settings");
  });

  it("adds the stopped-working sentence when a pick is stale", async () => {
    mount(
      {
        "GET /api/notify/destinations": () => json({ destinations: [D_STALE] }),
      },
      "#/birthdays",
    );
    const banner = await screen.findByTestId("route-banner");
    expect(banner).toHaveTextContent("Your reminder destinations stopped working, so reminders can't be sent.");
  });

  it("omits that sentence when the picks were only removed", async () => {
    mount({ "GET /api/routing": () => json({ ...EMPTY, kind_rules: [{ kind_id: 1, ntfy: "off", destination_ids: [99] }] }) });
    const banner = await screen.findByTestId("route-banner");
    expect(banner).toHaveTextContent("Birthday: 1 date");
    expect(banner).not.toHaveTextContent("stopped working");
  });

  it("adds the sentence when only an unlisted kind has a stale pick", async () => {
    const list = [bd(1, "a", 12, 1, 1), bd(2, "b", 12, 2, 2), bd(3, "c", 12, 3, 10), bd(4, "d", 12, 4, 11), bd(5, "e", 12, 5, 12)];
    mount({
      "GET /api/birthdays": () => json({ birthdays: list }),
      "GET /api/notify/destinations": () => json({ destinations: [D_STALE] }),
      "GET /api/routing": () =>
        json({
          ...EMPTY,
          kind_rules: [1, 2, 10].map((id) => ({ kind_id: id, ntfy: "off", destination_ids: [99] })),
        }),
    });
    const banner = await screen.findByTestId("route-banner");
    expect(banner.querySelectorAll("li")).toHaveLength(3);
    expect(banner).toHaveTextContent("and 2 more in Settings");
    expect(banner).toHaveTextContent("Your reminder destinations stopped working, so reminders can't be sent.");
  });

  it("never lists a deliberately muted kind but still lists an affected one beside it", async () => {
    const list = [bd(1, "a", 12, 1, 1), bd(2, "b", 12, 2, 2)];
    mount({
      "GET /api/birthdays": () => json({ birthdays: list }),
      "GET /api/routing": () => json({ ...EMPTY, kind_rules: [{ kind_id: 1, ntfy: "off", destination_ids: [] }] }),
    });
    const banner = await screen.findByTestId("route-banner");
    expect(banner).toHaveTextContent("Anniversary: 1 date, next Dec 2");
    expect(banner).not.toHaveTextContent("Birthday:");
  });

  it("shows no banner when the only affected kind is muted", async () => {
    mount({ "GET /api/routing": () => json({ ...EMPTY, kind_rules: [{ kind_id: 1, ntfy: "off", destination_ids: [] }] }) });
    await screen.findByText("1 date");
    await waitFor(() => expect(calls.filter((c) => c === "GET /api/routing")).toHaveLength(1));
    await act(async () => {});
    expect(routeBanner()).toBeNull();
    expect(screen.queryByText(/nowhere to go/)).toBeNull();
  });

  it("shows no banner for dates with no reminder on, nor before the list has loaded", async () => {
    const d = deferred();
    mount({ "GET /api/birthdays": () => d.promise });
    await waitFor(() => expect(calls.filter((c) => c === "GET /api/routing")).toHaveLength(1));
    await act(async () => {});
    expect(routeBanner()).toBeNull();
    await act(async () => {
      d.resolve(json({ birthdays: [bd(1, "a", 12, 1, 1, [])] }));
    });
    await screen.findByText("1 date");
    expect(routeBanner()).toBeNull();
  });

  it("shows nothing when something can receive the reminders", async () => {
    mount({ "GET /api/me": () => json({ email: EMAIL, target_host: "", settings: settings({ ntfy: true }) }) });
    await screen.findByText("1 date");
    await act(async () => {});
    expect(routeBanner()).toBeNull();
  });

  it("falls back to the counter banner when routing failed to load", async () => {
    mount({ "GET /api/routing": () => json({ error: "internal" }, 500) });
    expect(await screen.findByText(/Reminders have nowhere to go yet\./)).toBeInTheDocument();
    expect(routeBanner()).toBeNull();
  });

  it("renders neither banner while routing loads, then the aggregated one once it answers", async () => {
    const d = deferred();
    mount({ "GET /api/routing": () => d.promise });
    await screen.findByText("1 date");
    await act(async () => {});
    expect(routeBanner()).toBeNull();
    expect(screen.queryByText(/nowhere to go/)).toBeNull();
    await act(async () => {
      d.resolve(json(EMPTY));
    });
    expect(await screen.findByTestId("route-banner")).toBeInTheDocument();
  });

  it("shows the banner after removing the only working destination in Settings", async () => {
    let gone = false;
    const { user } = mount(
      {
        "GET /api/me": () => json({ email: EMAIL, target_host: "", settings: settings({ destinations: 1 }) }),
        "GET /api/notify/destinations": () => json({ destinations: gone ? [] : [D_OK] }),
        "DELETE /api/notify/destinations/5": () => {
          gone = true;
          return json({ settings: settings({ destinations: 0 }) });
        },
      },
      "#/settings",
    );
    await user.click(await screen.findByRole("button", { name: "Remove destination family-server" }));
    await user.click(
      within(screen.getByRole("group", { name: "Remove destination family-server?" })).getByRole("button", { name: "Yes, remove" }),
    );
    await screen.findByText("Removed family-server");
    await user.click(within(nav()).getByRole("link", { name: /Dates/ }));
    expect(await screen.findByTestId("route-banner")).toHaveTextContent("Birthday: 1 date, next Dec 25");
  });

  it("updates the list banner when a destination remove settles after leaving Settings", async () => {
    const d = deferred();
    let gone = false;
    const { user } = mount(
      {
        "GET /api/me": () => json({ email: EMAIL, target_host: "", settings: settings({ destinations: 1 }) }),
        "GET /api/notify/destinations": () => json({ destinations: gone ? [] : [D_OK] }),
        "DELETE /api/notify/destinations/5": () => d.promise,
      },
      "#/settings",
    );
    await user.click(await screen.findByRole("button", { name: "Remove destination family-server" }));
    await user.click(
      within(screen.getByRole("group", { name: "Remove destination family-server?" })).getByRole("button", { name: "Yes, remove" }),
    );
    await user.click(within(nav()).getByRole("link", { name: /Dates/ }));
    await screen.findByText("1 date");
    expect(routeBanner()).toBeNull();
    gone = true;
    await act(async () => {
      d.resolve(json({ settings: settings({ destinations: 0 }) }));
    });
    expect(await screen.findByTestId("route-banner")).toBeInTheDocument();
  });
});

describe("move banner", () => {
  it("shows on another host with the future-tense copy and no link", async () => {
    stubHost("birthdays.example.test");
    mount({}, "#/birthdays", "dates.example.test");
    const banner = await screen.findByTestId("move-banner");
    expect(banner).toHaveAttribute("role", "status");
    expect(banner).toHaveTextContent(
      "dates is moving to dates.example.test. Your dates and reminders come with you; you'll sign in again there.",
    );
    expect(banner.querySelector("a")).toBeNull();
  });

  it.each([
    ["target_host is empty", "birthdays.example.test", ""],
    ["the hostname equals it", "dates.example.test", "dates.example.test"],
    ["the hostname differs only in case", "Dates.Example.Test", "dates.example.test"],
  ])("is hidden when %s", async (_, host, target) => {
    stubHost(host);
    mount({}, "#/birthdays", target);
    await screen.findByText("1 date");
    await act(async () => {});
    expect(moveBanner()).toBeNull();
  });

  it("is hidden on the target host even when the page is served with a port", async () => {
    const real = window.location;
    vi.stubGlobal(
      "location",
      new Proxy(real, {
        get(t, p) {
          if (p === "hostname") {
            return "dates.example.test";
          }
          if (p === "host") {
            return "dates.example.test:8443";
          }
          const v: unknown = Reflect.get(t, p);
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
        set(t, p, v) {
          return Reflect.set(t, p, v);
        },
      }),
    );
    mount({}, "#/birthdays", "dates.example.test");
    await screen.findByText("1 date");
    await act(async () => {});
    expect(moveBanner()).toBeNull();
  });

  it("dismisses, stores the host, stays hidden after a remount and focuses the Dates heading", async () => {
    stubHost("birthdays.example.test");
    const first = mount({}, "#/birthdays", "dates.example.test");
    const banner = await screen.findByTestId("move-banner");
    expect(banner.contains(document.activeElement)).toBe(false);
    await first.user.click(within(banner).getByRole("button", { name: "Dismiss the move notice" }));
    expect(moveBanner()).toBeNull();
    expect(window.localStorage.getItem(KEY)).toBe("dates.example.test");
    expect(heading()).toHaveFocus();
    first.unmount();
    mount({}, "#/birthdays", "dates.example.test");
    await screen.findByText("1 date");
    await act(async () => {});
    expect(moveBanner()).toBeNull();
  });

  it("a stored dismissal for a different host does not hide it", async () => {
    stubHost("birthdays.example.test");
    window.localStorage.setItem(KEY, "old.example.test");
    mount({}, "#/birthdays", "dates.example.test");
    expect(await screen.findByTestId("move-banner")).toBeInTheDocument();
  });

  it("still shows and dismisses for the session when storage throws", async () => {
    stubHost("birthdays.example.test");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const { user } = mount({}, "#/birthdays", "dates.example.test");
    const banner = await screen.findByTestId("move-banner");
    await user.click(within(banner).getByRole("button", { name: "Dismiss the move notice" }));
    expect(moveBanner()).toBeNull();
  });
});

describe("banner placement", () => {
  it("renders after the heading row and before the toolbar, aggregated first, in a narrow viewport", async () => {
    setMedia(true);
    stubHost("birthdays.example.test");
    mount({}, "#/birthdays", "dates.example.test");
    const route = await screen.findByTestId("route-banner");
    const move = await screen.findByTestId("move-banner");
    const head = document.querySelector(".row.heading") as HTMLElement;
    const toolbar = document.querySelector(".toolbar") as HTMLElement;
    const follows = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(follows(head, route)).toBe(true);
    expect(follows(route, move)).toBe(true);
    expect(follows(move, toolbar)).toBe(true);
  });
});
