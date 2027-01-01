import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { withEmptyCopyLists } from "./test-helpers";
import type { Birthday, Settings } from "./api";
import { failureText } from "./messages";
import { ALL_ZONE_IDS, TIME_ZONES } from "./SendTimeSettings";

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

const BASE: Settings = {
  auto_remind: true,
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
function settings(over: Partial<Settings> = {}): Settings {
  return { ...BASE, ...over };
}

const KINDS = [{ id: 1, name: "Birthday", built_in: true, tint: 1, gift_ideas: true, notes: true, date_count: 0 }];

let calls: { key: string; body: unknown }[] = [];

function mount(routes: Routes = {}, s: Settings = BASE, list: Birthday[] = []) {
  calls = [];
  const table: Routes = {
    ...withEmptyCopyLists({}),
    "GET /api/me": () => json({ email: EMAIL, settings: s }),
    "GET /api/birthdays": () => json({ birthdays: list }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    "GET /api/kinds": () => json({ kinds: KINDS }),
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

function count(key: string): number {
  return calls.filter((c) => c.key === key).length;
}
function bodyOf(key: string, n = 0): unknown {
  return calls.filter((c) => c.key === key)[n]?.body;
}

const PATCH = "PATCH /api/settings";
const echo: Handler = (init) => json(settings(JSON.parse(String(init?.body)) as Partial<Settings>));

async function open(routes: Routes = {}, s: Settings = BASE) {
  window.history.replaceState(null, "", "#/settings");
  const m = mount(routes, s);
  const hour = await screen.findByLabelText("Send hour");
  await waitFor(() => expect(hour).toBeEnabled());
  // The draft is filled from the loaded settings by an effect; picking before it lands would be overwritten by it.
  await waitFor(() => expect(zoneValue()).toBe(s.time_zone));
  return m;
}

const hourSel = () => screen.getByLabelText("Send hour");
const zoneInput = () => screen.getByLabelText("Time zone");
const zoneValue = () => (zoneInput() as HTMLSelectElement).value;
const zoneErr = () => document.getElementById("time-zone-err") as HTMLElement;
const zoneStatus = () => screen.getByTestId("sendtime-status");
const hourStatus = () => screen.getByTestId("hour-status");
const notice = () => screen.getByTestId("app-notice");
const saveBtn = () => screen.getByRole("button", { name: "Save time zone" });
const browserBtn = () => screen.getByRole("button", { name: "Use browser zone" });
const zoneOptions = () => Array.from(document.querySelectorAll<HTMLOptionElement>("#time-zone option")).map((o) => o.value);
const ZONE_IDS = ALL_ZONE_IDS;

function stubBrowserZone(zone: string | null | Error) {
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(() => {
    if (zone instanceof Error) {
      throw zone;
    }
    return { timeZone: zone } as unknown as Intl.ResolvedDateTimeFormatOptions;
  });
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
  document.documentElement.removeAttribute("data-palette");
});

describe("send hour", () => {
  it("is a labelled select of 24 hours showing the saved hour, with the hint described-by", async () => {
    await open();
    const sel = hourSel();
    const options = Array.from(sel.querySelectorAll("option")).map((o) => `${o.value}=${o.textContent}`);
    expect(options.length).toBe(24);
    expect(options[0]).toBe("0=12 AM");
    expect(options[12]).toBe("12=12 PM");
    expect(options[23]).toBe("23=11 PM");
    expect((sel as HTMLSelectElement).value).toBe("7");
    expect(sel.getAttribute("aria-describedby")).toBe("send-hour-hint");
    expect(document.getElementById("send-hour-hint")).toHaveTextContent(
      "If you pick an hour that has already passed today, today's reminders go out on the next hourly run.",
    );
    expect(screen.getByRole("heading", { name: "When reminders are sent" })).toBeInTheDocument();
  });

  it("sends one PATCH with a numeric hour and the Add hint then reads the new hour", async () => {
    const { user } = await open({ [PATCH]: echo });
    await user.selectOptions(hourSel(), "21");
    await waitFor(() => expect(count(PATCH)).toBe(1));
    expect(bodyOf(PATCH)).toEqual({ send_hour: 21 });
    await waitFor(() => expect(hourStatus()).toHaveTextContent("Saved."));
    await user.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: /Add/ }));
    const hint = await screen.findByText(/A time that has already passed this year starts next year\./);
    expect(hint).toHaveTextContent("Sent at 9pm Pacific.");
  });

  it("a failed hour save shows the saver message beside the select, keeps the hour, and one live region carries it", async () => {
    const { user } = await open({ [PATCH]: () => json({ error: "nope" }, 500) });
    await user.selectOptions(hourSel(), "21");
    const msg = "Couldn't save that. It is changed on this screen only.";
    await waitFor(() => expect(hourStatus()).toHaveTextContent(msg));
    expect((hourSel() as HTMLSelectElement).value).toBe("21");
    expect(screen.getAllByRole("status").filter((el) => el.textContent === msg).length).toBe(1);
    expect(hourStatus().getAttribute("role")).toBeNull();
    await user.click(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: /Add/ }));
    const hint = await screen.findByText(/A time that has already passed this year starts next year\./);
    expect(hint).toHaveTextContent("Sent at 9pm");
  });

  it("shows its status line only after an hour change and hides it when another pref saves", async () => {
    const { user } = await open({ [PATCH]: echo });
    await user.click(screen.getByRole("radio", { name: "Frosting" }));
    await waitFor(() => expect(count(PATCH)).toBe(1));
    await waitFor(() => expect(screen.getByTestId("settings-status")).toHaveTextContent("Saved."));
    expect(hourStatus()).toBeEmptyDOMElement();
    await user.selectOptions(hourSel(), "9");
    await waitFor(() => expect(hourStatus()).toHaveTextContent("Saved."));
    await user.click(screen.getByRole("radio", { name: "Candlelight" }));
    await waitFor(() => expect(count(PATCH)).toBe(3));
    await waitFor(() => expect(hourStatus()).toBeEmptyDOMElement());
  });

  it("is disabled until settings have loaded", async () => {
    window.history.replaceState(null, "", "#/settings");
    const gate = deferred();
    mount({ "GET /api/me": () => gate.promise });
    expect(await screen.findByLabelText("Send hour")).toBeDisabled();
    expect(zoneInput()).toBeDisabled();
    expect(saveBtn()).toBeDisabled();
    expect(browserBtn()).toBeDisabled();
    gate.resolve(json({ email: EMAIL, settings: BASE }));
    await waitFor(() => expect(hourSel()).toBeEnabled());
  });

  it("keeps Save disabled and sends no PATCH before settings have loaded", async () => {
    window.history.replaceState(null, "", "#/settings");
    const gate = deferred();
    mount({ "GET /api/me": () => gate.promise, [PATCH]: echo });
    await screen.findByLabelText("Send hour");
    expect(saveBtn()).toBeDisabled();
    expect(count(PATCH)).toBe(0);
    gate.resolve(json({ email: EMAIL, settings: BASE }));
    await waitFor(() => expect(hourSel()).toBeEnabled());
    expect(count(PATCH)).toBe(0);
  });
});

describe("time zone field", () => {
  it("is a labelled select of the major zones tied to the hint and error, outside any form", async () => {
    await open();
    const z = zoneInput();
    expect(z.tagName).toBe("SELECT");
    expect(zoneValue()).toBe("America/Los_Angeles");
    expect(z.getAttribute("aria-describedby")).toBe("time-zone-err time-zone-hint");
    expect(z.closest("form")).toBeNull();
    expect(zoneErr()).toBeEmptyDOMElement();
    expect(document.getElementById("time-zone-hint")).toHaveTextContent(
      "Pick the zone you live in, then save it. Your dates are counted in this zone.",
    );
    expect(screen.getByRole("option", { name: "Pacific Time (Los Angeles)" })).toBeInTheDocument();
  });

  it("picking sends nothing; Save sends the picked zone once and says Saved.", async () => {
    const { user } = await open({ [PATCH]: echo });
    await user.selectOptions(zoneInput(), "Asia/Tokyo");
    expect(count(PATCH)).toBe(0);
    await user.click(saveBtn());
    await waitFor(() => expect(zoneStatus()).toHaveTextContent("Saved."));
    expect(count(PATCH)).toBe(1);
    expect(bodyOf(PATCH)).toEqual({ time_zone: "Asia/Tokyo" });
    expect(zoneValue()).toBe("Asia/Tokyo");
  });

  it("an unchanged zone sends nothing and says Saved.", async () => {
    const { user } = await open({ [PATCH]: echo });
    await user.click(saveBtn());
    expect(zoneStatus()).toHaveTextContent("Saved.");
    expect(count(PATCH)).toBe(0);
    expect(zoneValue()).toBe("America/Los_Angeles");
  });

  it("Use browser zone clears an inline error", async () => {
    stubBrowserZone("Europe/Paris");
    let n = 0;
    const { user } = await open({
      [PATCH]: (init) => {
        n += 1;
        return n === 1 ? json({ error: "invalid_zone" }, 400) : echo(init);
      },
    });
    await user.selectOptions(zoneInput(), "Asia/Tokyo");
    await user.click(saveBtn());
    await waitFor(() => expect(zoneErr()).toHaveTextContent(failureText("invalid_zone")));
    await user.click(browserBtn());
    expect(zoneErr()).toBeEmptyDOMElement();
    expect(zoneInput().getAttribute("aria-invalid")).toBeNull();
  });

  it("a blank saved zone from the server is shown as the default zone, so Save sends nothing and flags nothing", async () => {
    // api.ts normalises a blank time_zone to DEFAULT_TIME_ZONE, so the blank draft branch is reachable only before load.
    window.history.replaceState(null, "", "#/settings");
    const { user } = mount({ [PATCH]: echo }, settings({ time_zone: "" }));
    await waitFor(() => expect(hourSel()).toBeEnabled());
    await waitFor(() => expect(zoneOptions()).toEqual(ZONE_IDS));
    expect(zoneValue()).toBe("America/Los_Angeles");
    expect(zoneOptions()).toEqual(ZONE_IDS);
    await user.click(saveBtn());
    expect(zoneErr()).toBeEmptyDOMElement();
    expect(zoneInput().getAttribute("aria-invalid")).toBeNull();
    expect(count(PATCH)).toBe(0);
  });

  it("a zone picked while a save is in flight is kept", async () => {
    const gate = deferred();
    const { user } = await open({ [PATCH]: () => gate.promise });
    await user.selectOptions(zoneInput(), "Asia/Tokyo");
    await user.click(saveBtn());
    await user.selectOptions(zoneInput(), "Europe/Paris");
    gate.resolve(json(settings({ time_zone: "Asia/Tokyo" })));
    await waitFor(() => expect(zoneStatus()).toHaveTextContent("Saved."));
    expect(zoneValue()).toBe("Europe/Paris");
  });

  it("invalid_zone keeps the pick, flags the field, focuses it, and a later save clears both", async () => {
    let n = 0;
    const { user } = await open({
      [PATCH]: (init) => {
        n += 1;
        return n === 1 ? json({ error: "invalid_zone" }, 400) : echo(init);
      },
    });
    await user.selectOptions(zoneInput(), "Asia/Tokyo");
    await user.click(saveBtn());
    await waitFor(() => expect(zoneErr()).toHaveTextContent(failureText("invalid_zone")));
    expect(zoneValue()).toBe("Asia/Tokyo");
    expect(zoneInput()).toHaveAttribute("aria-invalid", "true");
    expect(zoneInput()).toHaveFocus();
    await user.click(saveBtn());
    await waitFor(() => expect(zoneStatus()).toHaveTextContent("Saved."));
    expect(zoneErr()).toBeEmptyDOMElement();
    expect(zoneInput().getAttribute("aria-invalid")).toBeNull();
  });

  it("a double Save while one request is in flight sends one PATCH", async () => {
    const gate = deferred();
    const { user } = await open({ [PATCH]: () => gate.promise });
    await user.selectOptions(zoneInput(), "Asia/Tokyo");
    await user.click(saveBtn());
    await user.click(saveBtn());
    expect(count(PATCH)).toBe(1);
    gate.resolve(json(settings({ time_zone: "Asia/Tokyo" })));
    await waitFor(() => expect(zoneStatus()).toHaveTextContent("Saved."));
    expect(count(PATCH)).toBe(1);
  });

  it("another failure puts its text in the section status and keeps the pick", async () => {
    const { user } = await open({ [PATCH]: () => json({ error: "nope" }, 500) });
    await user.selectOptions(zoneInput(), "Asia/Tokyo");
    await user.click(saveBtn());
    await waitFor(() => expect(zoneStatus()).toHaveTextContent(failureText("generic")));
    expect(zoneValue()).toBe("Asia/Tokyo");
    expect(zoneErr()).toBeEmptyDOMElement();
  });

  it("a session failure goes to the session handler, not the section status", async () => {
    const { user } = await open({ [PATCH]: () => html(200) });
    await user.selectOptions(zoneInput(), "Asia/Tokyo");
    await user.click(saveBtn());
    expect(await screen.findByText("Your sign-in has expired.")).toBeInTheDocument();
    expect(zoneStatus()).toBeEmptyDOMElement();
    expect(zoneValue()).toBe("Asia/Tokyo");
  });

  it("picking again after a successful save clears Saved.", async () => {
    const { user } = await open({ [PATCH]: echo });
    await user.selectOptions(zoneInput(), "Asia/Tokyo");
    await user.click(saveBtn());
    await waitFor(() => expect(zoneStatus()).toHaveTextContent("Saved."));
    await user.selectOptions(zoneInput(), "Europe/Paris");
    expect(zoneStatus()).toBeEmptyDOMElement();
  });
});

describe("Use browser zone", () => {
  it("selects the zone, sends nothing and announces how to save", async () => {
    stubBrowserZone("Asia/Tokyo");
    const { user } = await open({ [PATCH]: echo });
    await user.click(browserBtn());
    expect(zoneValue()).toBe("Asia/Tokyo");
    expect(count(PATCH)).toBe(0);
    expect(notice()).toHaveTextContent("Filled in your browser's time zone, Asia/Tokyo. Save to use it.");
    expect(browserBtn()).toHaveFocus();
  });

  it("adds a browser zone outside the list as a choice and selects it", async () => {
    stubBrowserZone("US/Eastern");
    const { user } = await open({ [PATCH]: echo });
    await user.click(browserBtn());
    expect(zoneValue()).toBe("US/Eastern");
    expect(zoneOptions()).toEqual(["US/Eastern", ...ZONE_IDS]);
  });

  it("when the browser zone equals the saved zone it says so and does not mention Save", async () => {
    stubBrowserZone("America/Los_Angeles");
    const { user } = await open({ [PATCH]: echo });
    await user.click(browserBtn());
    expect(notice().textContent).toBe("Your time zone is already America/Los_Angeles.");
    expect(count(PATCH)).toBe(0);
  });

  it.each([
    ["throws", new Error("no intl")],
    ["has no zone", null],
  ])("when resolvedOptions %s it announces and shows the fallback text", async (_n, zone) => {
    stubBrowserZone(zone);
    const { user } = await open({ [PATCH]: echo });
    await user.click(browserBtn());
    const text = "Your browser didn't share a time zone. Pick one from the list.";
    expect(notice().textContent).toBe(text);
    expect(screen.getAllByText(text).length).toBe(2);
    expect(zoneValue()).toBe("America/Los_Angeles");
  });
});

describe("time zone choices", () => {
  it("lists the common zones first, then every zone the browser knows, when the saved zone is one of them", async () => {
    await open();
    expect(zoneOptions()).toEqual(ZONE_IDS);
    expect(ZONE_IDS.slice(0, TIME_ZONES.length)).toEqual(TIME_ZONES.map((z) => z.id));
    const known = Intl.supportedValuesOf("timeZone");
    expect(known.length).toBeGreaterThan(TIME_ZONES.length);
    expect(known.filter((id) => !ZONE_IDS.includes(id))).toEqual([]);
  });

  it("puts a saved zone outside the list first so the select never loses its value", async () => {
    await open({}, settings({ time_zone: "US/Pacific" }));
    expect(zoneOptions()).toEqual(["US/Pacific", ...ZONE_IDS]);
    expect(zoneValue()).toBe("US/Pacific");
  });

  it("keeps the saved out-of-list option while the draft moves to a listed zone", async () => {
    const { user } = await open({}, settings({ time_zone: "US/Pacific" }));
    await user.selectOptions(zoneInput(), "Asia/Tokyo");
    expect(zoneOptions()).toEqual(["US/Pacific", ...ZONE_IDS]);
  });

  it("adds a single extra option when the browser zone equals the saved out-of-list zone", async () => {
    stubBrowserZone("US/Pacific");
    const { user } = await open({}, settings({ time_zone: "US/Pacific" }));
    await user.click(browserBtn());
    expect(zoneOptions()).toEqual(["US/Pacific", ...ZONE_IDS]);
  });

  it("holds each zone once and only names zones the browser accepts", () => {
    expect(new Set(ZONE_IDS).size).toBe(ZONE_IDS.length);
    for (const id of ZONE_IDS) {
      expect(() => new Intl.DateTimeFormat("en-US", { timeZone: id })).not.toThrow();
    }
  });
});
