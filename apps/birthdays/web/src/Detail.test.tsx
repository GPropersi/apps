import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Gift, Settings } from "./api";
import { draftTag } from "./draft";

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
  ntfy: true,
  destinations: 0,
  stale_destinations: 0,
};

function bd(id: number, name: string, month: number, day: number, over: Partial<Birthday> = {}): Birthday {
  return {
    id,
    name,
    month,
    day,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: EMAIL,
    reminder_offsets: [],
    kind: { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true },
    owner_kind_name: "",
    kind_source: "owner",
    ...over,
  };
}

const KINDS = [
  { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true, date_count: 0 },
  { id: 2, name: "Anniversary", built_in: true, tint: 1, gift_ideas: true, notes: true, date_count: 0 },
  { id: 10, name: "Renewal", built_in: false, tint: 3, gift_ideas: false, notes: false, date_count: 0 },
];

const SAM = bd(1, "Sam Rivera", 11, 16, { year: 1990, reminder_offsets: [7, 1] });
const ADA = bd(2, "Ada Lovelace", 11, 17);
const ZED = bd(3, "Zed Young", 11, 20, { is_mine: false, owner_email: "pat@example.com" });
const LIST = [SAM, ADA, ZED];

const G_SHARED: Gift = { id: 11, text: "Ceramics class voucher", shared: true, author_email: EMAIL, mine: true };
const G_PRIVATE: Gift = { id: 12, text: "Hiking socks", shared: false, author_email: EMAIL, mine: true };
const G_OTHER: Gift = { id: 13, text: "Board game: Wingspan", shared: true, author_email: "partner@example.com", mine: false };

const OWNER_DETAIL: Routes = {
  "GET /api/birthdays/1": () =>
    json({ birthday: SAM, shares: ["pat@example.com", "lee@example.com"], gifts: [G_SHARED, G_PRIVATE, G_OTHER] }),
};
const RECIPIENT_DETAIL: Routes = {
  "GET /api/birthdays/3": () => json({ birthday: ZED, gifts: [] }),
};

let calls: { key: string; body: unknown }[] = [];

function mount(routes: Routes = {}, settings: Settings = SETTINGS) {
  calls = [];
  const table: Routes = {
    "GET /api/me": () => json({ email: EMAIL, settings }),
    "GET /api/birthdays": () => json({ birthdays: LIST }),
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
function go(hash: string, state: unknown = null) {
  window.history.replaceState(state, "", hash);
}

const live = () => screen.getByTestId("detail-live");
const nav = () => screen.getByRole("navigation", { name: "Main" });
const trigger = (name: string) => screen.findByRole("button", { name });
// Open confirm prompts only (a fieldset is a group too).
const confirms = () => screen.queryAllByRole("group").filter((el) => el.classList.contains("confirm"));

// The edit form's fields stay disabled until GET /api/me has answered; wait for that before typing.
async function nameField() {
  const input = await screen.findByLabelText("Title");
  await waitFor(() => expect(input).toBeEnabled());
  return input;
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

describe("date line", () => {
  const MAR5 = bd(4, "Mar Five", 3, 5);
  const LEAP = bd(5, "Leap Day", 2, 29);

  async function dateLine(b: Birthday) {
    go(`#/b/${b.id}`);
    mount({ [`GET /api/birthdays/${b.id}`]: () => json({ birthday: b, shares: [], gifts: [] }) });
    await screen.findByRole("heading", { level: 2, name: b.name });
    const meta = document.querySelector(".dhead p.meta");
    const chip = document.querySelector(".dhead .chip:not(.kind)");
    expect(meta).not.toBeNull();
    expect(chip).not.toBeNull();
    // The meta line starts with the kind badge; `text` is the date line after it.
    const badge = meta?.querySelector(".chip.kind");
    const badgeText = badge?.textContent ?? "";
    const full = meta?.textContent ?? "";
    return {
      text: full.startsWith(badgeText) ? full.slice(badgeText.length).trimStart() : full,
      badge: badgeText,
      badgeCls: badge?.className ?? "",
      chipText: chip?.textContent ?? "",
      chipCls: chip?.className ?? "",
    };
  }

  it("shows the next occurrence with its year and age, today", async () => {
    const r = await dateLine(SAM);
    expect(r.badge).toBe("Birthday");
    expect(r.badgeCls).toBe("chip kind tint0");
    expect(r.text).toBe("Monday, November 16, 2026 · turns 36");
    expect(r.text).not.toContain("born Feb 29");
    expect(r.chipText).toBe("Today");
    expect(r.chipCls).toBe("chip today");
  });

  it("shows no turns text without a birth year", async () => {
    const r = await dateLine(ADA);
    expect(r.text).toBe("Tuesday, November 17, 2026");
    expect(r.text).not.toContain("turns");
    expect(r.text).not.toContain("born Feb 29");
    expect(r.chipText).toBe("Tomorrow");
    expect(r.chipCls).toBe("chip soon");
  });

  it("shows next year's date and weekday together when the day has passed", async () => {
    const r = await dateLine(MAR5);
    expect(r.text).toBe("Friday, March 5, 2027");
    expect(r.text).not.toContain("born Feb 29");
    expect(r.chipText).toBe("4 months");
    expect(r.chipCls).toBe("chip");
  });

  it("shows a Feb 29 birthday on Feb 28 in a common year, with the born cue", async () => {
    const r = await dateLine(LEAP);
    expect(r.text).toBe("Sunday, February 28, 2027 · born Feb 29");
    expect(r.chipText).toBe("3 months");
    expect(r.chipCls).toBe("chip");
  });

  const ANNIV = { id: 2, name: "Anniversary", built_in: true, tint: 1, gift_ideas: true, notes: true };
  const OTHER = { id: 3, name: "Other kinds", built_in: true, tint: 2, gift_ideas: false, notes: true };

  it("an Anniversary reads 'Nth anniversary'", async () => {
    const r = await dateLine(bd(11, "Pat and Lee", 11, 20, { year: 1990, kind: ANNIV }));
    expect(r.text).toBe("Friday, November 20, 2026 · 36th anniversary");
  });

  it("Other kinds show no count", async () => {
    const r = await dateLine(bd(12, "Dentist", 11, 20, { year: 1990, kind: OTHER }));
    expect(r.text).toBe("Friday, November 20, 2026");
  });

  it("a one-off shows 'one-off' with its full date including the year", async () => {
    const r = await dateLine(bd(13, "Move day", 12, 25, { year: 2026, yearly: false }));
    expect(r.text).toBe("Friday, December 25, 2026 · one-off");
  });

  it("a Feb 29 Anniversary reads the neutral 'observed Feb 28'", async () => {
    const r = await dateLine(bd(14, "Leap pair", 2, 29, { year: 2000, kind: ANNIV }));
    expect(r.text).toBe("Sunday, February 28, 2027 · 27th anniversary · observed Feb 28");
  });
});

describe("owner and recipient controls", () => {
  it("shows the owner every control", async () => {
    go("#/b/1");
    mount(OWNER_DETAIL);
    await screen.findByRole("heading", { level: 2, name: "Sam Rivera" });
    expect(await screen.findByRole("form", { name: "Edit date" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "My reminders" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "My gift ideas" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Gift ideas shared by others" })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "People this date is shared with" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove 1 week before" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "1 day before" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "On the day" })).not.toBeChecked();
    expect(screen.getByText(/Clear every time to turn reminders off for this date\. A time that has already passed this year starts next year\./)).toBeInTheDocument();
    expect(screen.getByText(/from partner@example.com/)).toBeInTheDocument();
  });

  it("shows a recipient read-only content and no edit, delete or sharing controls", async () => {
    go("#/b/3");
    mount(RECIPIENT_DETAIL);
    await screen.findByRole("heading", { level: 2, name: "Zed Young" });
    expect(await screen.findByText("Shared with you by pat@example.com. Only they can edit it.")).toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "Edit date" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Shared with" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Share with/)).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "My reminders" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "My gift ideas" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove from my list" })).toBeInTheDocument();
    // Empty sections: no gift ideas by anyone, so "shared by others" is hidden for a recipient too.
    expect(screen.getByText("No gift ideas yet.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Gift ideas shared by others" })).not.toBeInTheDocument();
  });

  it("says Not shared with anyone and hides ideas shared by others when there are none", async () => {
    go("#/b/2");
    mount({ "GET /api/birthdays/2": () => json({ birthday: ADA, shares: [], gifts: [] }) });
    expect(await screen.findByText("Not shared with anyone.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Gift ideas shared by others" })).not.toBeInTheDocument();
  });

  it("a recipient's Remove from my list needs a confirm that opens on Cancel", async () => {
    go("#/b/3");
    const { user } = mount({ ...RECIPIENT_DETAIL, "DELETE /api/birthdays/3": noContent });
    await user.click(await trigger("Remove from my list"));
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(count("DELETE /api/birthdays/3")).toBe(0);
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(window.location.hash).toBe("#/birthdays"));
    expect(screen.getByTestId("app-notice")).toHaveTextContent("Removed Zed Young from your list.");
    await waitFor(() => expect(screen.queryByRole("link", { name: "Zed Young" })).not.toBeInTheDocument());
  });
});

describe("gift ideas", () => {
  it("toggles an idea's Share checkbox with a PATCH and announces it", async () => {
    go("#/b/1");
    const { user } = mount({
      ...OWNER_DETAIL,
      "PATCH /api/gifts/12": () => json({ ...G_PRIVATE, shared: true }),
    });
    const box = await screen.findByRole("checkbox", { name: "Share gift idea: Hiking socks" });
    expect(box).not.toBeChecked();
    await user.click(box);
    await waitFor(() => expect(box).toBeChecked());
    expect(bodyOf("PATCH /api/gifts/12")).toEqual({ shared: true });
    expect(live()).toHaveTextContent("Gift idea shared.");
  });

  it("Remove is immediate (no confirm) and focus moves to the next idea's Remove, else the input", async () => {
    go("#/b/1");
    const { user } = mount({ ...OWNER_DETAIL, "DELETE /api/gifts/11": noContent, "DELETE /api/gifts/12": noContent });
    await user.click(await trigger("Remove gift idea: Ceramics class voucher"));
    expect(confirms()).toHaveLength(0);
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove gift idea: Hiking socks" })).toHaveFocus());
    expect(screen.queryByText("Ceramics class voucher")).not.toBeInTheDocument();
    expect(live()).toHaveTextContent("Removed gift idea.");
    await user.click(screen.getByRole("button", { name: "Remove gift idea: Hiking socks" }));
    await waitFor(() => expect(screen.getByLabelText("New gift idea")).toHaveFocus());
    expect(screen.getByText("No gift ideas yet.")).toBeInTheDocument();
  });

  it("Add idea keeps focus in the cleared input and announces the addition", async () => {
    go("#/b/1");
    const created: Gift = { id: 14, text: "Scarf", shared: false, author_email: EMAIL, mine: true };
    const { user } = mount({ ...OWNER_DETAIL, "POST /api/birthdays/1/gifts": () => json(created, 201) });
    const input = await screen.findByLabelText("New gift idea");
    await waitFor(() => expect(input).toBeEnabled());
    await user.type(input, "Scarf");
    await user.click(screen.getByRole("button", { name: "Add idea" }));
    expect(await screen.findByText("Scarf")).toBeInTheDocument();
    expect(bodyOf("POST /api/birthdays/1/gifts")).toEqual({ text: "Scarf" });
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(live()).toHaveTextContent("Added gift idea.");
  });

  it("an empty idea and the 50-idea limit show a field error", async () => {
    go("#/b/1");
    const { user } = mount({
      ...OWNER_DETAIL,
      "POST /api/birthdays/1/gifts": () => json({ error: "too_many_gifts" }, 400),
    });
    const input = await screen.findByLabelText("New gift idea");
    await waitFor(() => expect(input).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Add idea" }));
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input).toHaveAccessibleDescription("Write something first (up to 200 characters).");
    expect(count("POST /api/birthdays/1/gifts")).toBe(0);
    await user.type(input, "One more");
    await user.click(screen.getByRole("button", { name: "Add idea" }));
    await waitFor(() => expect(input).toHaveAccessibleDescription(/limit of 50 gift ideas/));
  });
});

describe("sharing and confirms", () => {
  it("Stop sharing shows the hint, confirms first, then focuses the Shared with heading and announces", async () => {
    go("#/b/1");
    const { user } = mount({ ...OWNER_DETAIL, "DELETE /api/birthdays/1/shares": noContent });
    const stop = await trigger("Stop sharing with pat@example.com");
    expect(screen.getAllByText("Stopping removes their reminders and gift ideas for this date.")).toHaveLength(1);
    await user.click(stop);
    const group = screen.getByRole("group", { name: "Stop sharing with pat@example.com?" });
    expect(within(group).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(count("DELETE /api/birthdays/1/shares")).toBe(0);
    expect(live()).toHaveTextContent("Stop sharing with pat@example.com? Confirm or cancel.");
    await user.click(within(group).getByRole("button", { name: "Yes, stop sharing" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Shared with" })).toHaveFocus());
    expect(bodyOf("DELETE /api/birthdays/1/shares")).toEqual({ email: "pat@example.com" });
    expect(confirms()).toHaveLength(0);
    const list = screen.getByRole("list", { name: "People this date is shared with" });
    expect(within(list).queryByText("pat@example.com")).not.toBeInTheDocument();
    expect(within(list).getByText("lee@example.com")).toBeInTheDocument();
    expect(live()).toHaveTextContent("Stopped sharing with pat@example.com.");
  });

  it("Enter on the prompt cancels and Cancel returns focus to the button that opened it", async () => {
    go("#/b/1");
    const { user } = mount({ ...OWNER_DETAIL, "DELETE /api/birthdays/1/shares": noContent });
    const stop = await trigger("Stop sharing with lee@example.com");
    await user.click(stop);
    await user.keyboard("{Enter}");
    expect(confirms()).toHaveLength(0);
    expect(stop).toHaveFocus();
    expect(count("DELETE /api/birthdays/1/shares")).toBe(0);
    await user.click(stop);
    await user.keyboard("{Escape}");
    expect(confirms()).toHaveLength(0);
    expect(stop).toHaveFocus();
  });

  it("only one confirm is open at a time and focus follows the new one", async () => {
    go("#/b/1");
    const { user } = mount(OWNER_DETAIL);
    await user.click(await trigger("Stop sharing with pat@example.com"));
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const groups = confirms();
    expect(groups).toHaveLength(1);
    expect(groups[0]).toHaveAccessibleName("Delete Sam Rivera for everyone?");
    expect(within(groups[0] as HTMLElement).getByRole("button", { name: "Cancel" })).toHaveFocus();
    const second = screen.getByRole("button", { name: "Stop sharing with lee@example.com" });
    await user.click(second);
    expect(confirms()).toHaveLength(1);
    const last = screen.getByRole("group", { name: "Stop sharing with lee@example.com?" });
    expect(within(last).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.click(within(last).getByRole("button", { name: "Cancel" }));
    expect(confirms()).toHaveLength(0);
    expect(second).toHaveFocus();
    // Settings (Step 11) has its own single-confirm state (Remove destination, Generate a new password); Detail and
    // Settings are never mounted together, so Settings.test.tsx carries that test.
  });

  it("re-opening the same confirm moves focus back to its Cancel", async () => {
    go("#/b/1");
    const { user } = mount(OWNER_DETAIL);
    const del = await trigger("Delete");
    await user.click(del);
    await user.click(del);
    expect(confirms()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("the owner's Delete confirm opens on Cancel, announces, and Cancel returns focus to Delete", async () => {
    go("#/b/1");
    const { user } = mount({ ...OWNER_DETAIL, "DELETE /api/birthdays/1": noContent });
    const del = await trigger("Delete");
    await user.click(del);
    expect(screen.getByRole("button", { name: "Yes, delete" })).not.toHaveFocus();
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(live()).toHaveTextContent("Delete Sam Rivera for everyone? Confirm or cancel.");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(confirms()).toHaveLength(0);
    expect(del).toHaveFocus();
    expect(count("DELETE /api/birthdays/1")).toBe(0);
  });

  it("a share action that finds the birthday gone shows the not-found panel", async () => {
    go("#/b/1");
    const { user } = mount({ ...OWNER_DETAIL, "DELETE /api/birthdays/1/shares": () => json({ error: "not_found" }, 404) });
    await user.click(await trigger("Stop sharing with pat@example.com"));
    await user.click(screen.getByRole("button", { name: "Yes, stop sharing" }));
    await screen.findByRole("heading", { level: 2, name: "Date not found" });
    expect(confirms()).toHaveLength(0);
  });

  it("shares with an email, and shows the self-share copy as a field error", async () => {
    go("#/b/2");
    const { user } = mount({
      "GET /api/birthdays/2": () => json({ birthday: ADA, shares: [], gifts: [] }),
      "POST /api/birthdays/2/shares": (init) => {
        const email = (JSON.parse(String(init?.body)) as { email: string }).email;
        return email === EMAIL ? json({ error: "self_share" }, 400) : json({ email }, 201);
      },
    });
    const input = await screen.findByLabelText(/^Share with/);
    await waitFor(() => expect(input).toBeEnabled());
    await user.type(input, EMAIL);
    await user.click(screen.getByRole("button", { name: "Share" }));
    await waitFor(() => expect(input).toHaveAttribute("aria-invalid", "true"));
    expect(input).toHaveAccessibleDescription("You already have this date.");
    expect(input).toHaveFocus();
    await user.clear(input);
    await user.type(input, "sam@example.com");
    await user.click(screen.getByRole("button", { name: "Share" }));
    expect(await screen.findByRole("button", { name: "Stop sharing with sam@example.com" })).toBeInTheDocument();
    expect(input).toHaveValue("");
    expect(live()).toHaveTextContent("Shared with sam@example.com.");
  });
});

describe("share box member suggestions", () => {
  const MA = "GET /api/members?q=ma&birthday=2";
  const ADA_DETAIL: Routes = {
    "GET /api/birthdays/2": () => json({ birthday: ADA, shares: [], gifts: [] }),
    "POST /api/birthdays/2/shares": (init) => {
      const email = (JSON.parse(String(init?.body)) as { email: string }).email;
      return email === EMAIL ? json({ error: "self_share" }, 400) : json({ email }, 201);
    },
  };
  const MEMBERS = () => json({ members: ["maya@example.com", "max@example.com"] });

  async function shareBox() {
    const input = await screen.findByLabelText(/^Share with/);
    await waitFor(() => expect(input).toBeEnabled());
    return input;
  }

  it("suggests after two letters; ArrowDown plus Enter fills without submitting; Share posts the chosen email", async () => {
    go("#/b/2");
    const { user } = mount({ ...ADA_DETAIL, [MA]: MEMBERS });
    const input = await shareBox();
    await user.type(input, "ma");
    expect(await screen.findByRole("option", { name: "maya@example.com" })).toBeInTheDocument();
    await user.keyboard("{ArrowDown}{Enter}");
    expect(input).toHaveValue("maya@example.com");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(count("POST /api/birthdays/2/shares")).toBe(0);
    await user.click(screen.getByRole("button", { name: "Share" }));
    expect(await screen.findByRole("button", { name: "Stop sharing with maya@example.com" })).toBeInTheDocument();
    expect(bodyOf("POST /api/birthdays/2/shares")).toEqual({ email: "maya@example.com" });
    expect(count(MA)).toBe(1);
  });

  it("posts a typed full email that is not suggested, on Enter", async () => {
    go("#/b/2");
    const { user } = mount({ ...ADA_DETAIL, "GET /api/members?q=zoe%40example.com&birthday=2": () => json({ members: [] }) });
    const input = await shareBox();
    await user.type(input, "zoe@example.com{Enter}");
    expect(await screen.findByRole("button", { name: "Stop sharing with zoe@example.com" })).toBeInTheDocument();
    expect(bodyOf("POST /api/birthdays/2/shares")).toEqual({ email: "zoe@example.com" });
  });

  it.each([
    ["a 404 html page", () => html(404)],
    ["a 429", () => json({ error: "rate_limited" }, 429)],
    ["not_found", () => json({ error: "not_found" }, 404)],
    ["not_owner", () => json({ error: "not_owner" }, 403)],
    ["a network error", () => Promise.reject(new TypeError("offline")) as unknown as Response],
  ])("swallows a suggestion fetch that fails with %s", async (_label, handler) => {
    go("#/b/2");
    const { user } = mount({ ...ADA_DETAIL, [MA]: handler });
    const input = await shareBox();
    await user.type(input, "ma");
    await waitFor(() => expect(count(MA)).toBe(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(document.querySelector(".status.err, .fielderr:not(:empty)")).toBeNull();
    expect(input).toBeEnabled();
    expect(input).not.toHaveAttribute("aria-invalid");
    expect(input).toHaveAccessibleDescription("");
    await user.type(input, "ya@example.com");
    await user.click(screen.getByRole("button", { name: "Share" }));
    expect(await screen.findByRole("button", { name: "Stop sharing with maya@example.com" })).toBeInTheDocument();
  });

  it("a session-expired member search shows the same banner as the other Detail calls and opens no list", async () => {
    go("#/b/2");
    const { user } = mount({ ...ADA_DETAIL, [MA]: () => html(200) });
    const input = await shareBox();
    await user.type(input, "ma");
    expect(await screen.findByText(/Your sign-in has expired/)).toBeInTheDocument();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("clears the box and leaves no list after a share, and a search still in flight does not reopen or announce", async () => {
    go("#/b/2");
    const d = deferred();
    const { user } = mount({ ...ADA_DETAIL, "GET /api/members?q=sam%40example.com&birthday=2": () => d.promise });
    const input = await shareBox();
    await user.type(input, "sam@example.com");
    await waitFor(() => expect(count("GET /api/members?q=sam%40example.com&birthday=2")).toBe(1));
    await user.click(screen.getByRole("button", { name: "Share" }));
    await screen.findByRole("button", { name: "Stop sharing with sam@example.com" });
    expect(input).toHaveValue("");
    await waitFor(() => expect(input).toHaveFocus());
    d.resolve(json({ members: ["sam@example.com", "samuel@example.com"] }));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(live()).toHaveTextContent("Shared with sam@example.com.");
    expect(live()).not.toHaveTextContent("suggestions available");
  });

  it("a confirmed unshare leaves no suggestion list open", async () => {
    go("#/b/1");
    const { user } = mount({
      ...OWNER_DETAIL,
      "GET /api/members?q=ma&birthday=1": MEMBERS,
      "DELETE /api/birthdays/1/shares": noContent,
    });
    const input = await shareBox();
    await user.type(input, "ma");
    await screen.findByRole("listbox");
    await user.click(screen.getByRole("button", { name: "Stop sharing with pat@example.com" }));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Yes, stop sharing" }));
    await waitFor(() => expect(count("DELETE /api/birthdays/1/shares")).toBe(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("Escape closes only the list, while Escape with a confirm prompt open still closes the prompt", async () => {
    go("#/b/1");
    const { user } = mount({ ...OWNER_DETAIL, "GET /api/members?q=ma&birthday=1": MEMBERS });
    const input = await shareBox();
    await user.type(input, "ma");
    await screen.findByRole("listbox");
    await user.click(screen.getByRole("button", { name: "Stop sharing with pat@example.com" }));
    expect(confirms()).toHaveLength(1);
    await user.keyboard("{Escape}");
    expect(confirms()).toHaveLength(0);
    await user.type(input, "{Backspace}a");
    await screen.findByRole("listbox");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(input).toHaveValue("ma");
    expect(confirms()).toHaveLength(0);
  });

  it("keeps the label and error description, and selecting a suggestion after a self-share error clears aria-invalid", async () => {
    go("#/b/2");
    const { user } = mount({ ...ADA_DETAIL, [MA]: MEMBERS });
    const input = await shareBox();
    expect(input).toHaveAccessibleName("Share with (email they sign in with)");
    await user.type(input, EMAIL);
    await user.click(screen.getByRole("button", { name: "Share" }));
    await waitFor(() => expect(input).toHaveAttribute("aria-invalid", "true"));
    expect(input).toHaveAccessibleDescription("You already have this date.");
    await user.clear(input);
    await user.type(input, "ma");
    await user.click(await screen.findByRole("option", { name: "max@example.com" }));
    expect(input).toHaveValue("max@example.com");
    expect(input).not.toHaveAttribute("aria-invalid");
    expect(input).toHaveAccessibleDescription("");
  });
});

describe("owner edit form", () => {
  it("validates with the Add copy, focuses the first invalid field, then saves and updates the header", async () => {
    go("#/b/1");
    const SAVED = { ...SAM, name: "Sammy R", month: 4, day: 30 };
    let saved = false;
    const { user } = mount({
      "GET /api/birthdays/1": () => json({ birthday: saved ? SAVED : SAM, shares: [], gifts: [] }),
      "PUT /api/birthdays/1": () => {
        saved = true;
        return json(SAVED);
      },
    });
    const name = await nameField();
    await user.clear(name);
    await user.selectOptions(screen.getByLabelText("Month"), "April");
    const day = screen.getByLabelText("Day");
    await user.clear(day);
    await user.type(day, "31");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(name).toHaveFocus();
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveAccessibleDescription("Enter a title.");
    await user.type(name, "Sammy R");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(day).toHaveFocus();
    expect(day).toHaveAccessibleDescription("April has 30 days.");
    expect(count("PUT /api/birthdays/1")).toBe(0);
    await user.clear(day);
    await user.type(day, "30");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("heading", { level: 2, name: "Sammy R" });
    expect(bodyOf("PUT /api/birthdays/1")).toEqual({ name: "Sammy R", month: 4, day: 30, year: 1990, yearly: true });
    expect(screen.getByTestId("edit-status")).toHaveTextContent("Saved.");
    expect(screen.queryByText(/Unsaved changes restored/)).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem("birthdays:edit-draft:1")).toBeNull();
    // Leave and return: the app-level draft is gone too, and the field shows the new server values.
    await user.click(within(nav()).getByRole("link", { name: /Dates/ }));
    await screen.findByRole("heading", { level: 2, name: "Dates" });
    await user.click(await screen.findByRole("link", { name: /Sammy R/ }));
    expect(await nameField()).toHaveValue("Sammy R");
    expect(screen.queryByText(/Unsaved changes restored/)).not.toBeInTheDocument();
  });

  it("clearing the year on an existing one-off shows the one-off message and sends nothing", async () => {
    go("#/b/30");
    const ONE_OFF = bd(30, "Passport", 3, 12, { year: 2027, yearly: false });
    const { user } = mount({ "GET /api/birthdays/30": () => json({ birthday: ONE_OFF, shares: [], gifts: [] }) });
    await nameField();
    const year = screen.getByLabelText(/^Year/);
    await user.clear(year);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(year).toHaveAccessibleDescription(/A one-off date needs its year\./);
    expect(year).toHaveAttribute("aria-invalid", "true");
    expect(year).toHaveFocus();
    expect(count("PUT /api/birthdays/30")).toBe(0);
  });

  it("shows the 2023 no-leap-day copy on the day field", async () => {
    go("#/b/1");
    const { user } = mount(OWNER_DETAIL);
    await nameField();
    await user.selectOptions(screen.getByLabelText("Month"), "February");
    const day = screen.getByLabelText("Day");
    await user.clear(day);
    await user.type(day, "29");
    const year = screen.getByLabelText(/^Year/);
    expect(year).toHaveAccessibleName(/^Year ?\(optional\)$/);
    expect(year).toHaveAttribute("placeholder", "Optional");
    await user.clear(year);
    await user.type(year, "2023");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(day).toHaveAccessibleDescription("2023 had no February 29.");
    expect(day).toHaveFocus();
    expect(count("PUT /api/birthdays/1")).toBe(0);
  });

  it.each([
    ["invalid_name", "Title", "Enter a title of up to 100 characters."],
    ["invalid_date", "Day", "That date doesn't exist. Check the month and day."],
    [
      "invalid_year",
      "Year",
      "Add the year to see how old they're turning. Enter a year from 1900 to 2200, or leave it empty. A one-off date needs its year.",
    ],
  ])("maps the server's %s to its field with focus and keeps the draft", async (code, label, copy) => {
    go("#/b/1");
    const { user } = mount({ ...OWNER_DETAIL, "PUT /api/birthdays/1": () => json({ error: code }, 400) });
    const name = await nameField();
    await user.type(name, "y");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const field = await screen.findByLabelText(new RegExp(`^${label}`));
    await waitFor(() => expect(field).toHaveAccessibleDescription(copy));
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveFocus();
    expect(name).toHaveValue("Sam Riveray");
  });

  it("keeps text typed while a save is in flight", async () => {
    go("#/b/1");
    const gate = deferred();
    const { user } = mount({ ...OWNER_DETAIL, "PUT /api/birthdays/1": () => gate.promise });
    const name = await nameField();
    await user.type(name, "a");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByTestId("edit-status")).toHaveTextContent("Saving…");
    await user.type(name, "b");
    gate.resolve(json({ ...SAM, name: "Sam Riveraa" }));
    await screen.findByRole("heading", { level: 2, name: "Sam Riveraa" });
    expect(name).toHaveValue("Sam Rivera" + "ab");
  });

  it("an edit back to the server values, then a new edit, is not shown as restored", async () => {
    window.sessionStorage.setItem(
      "birthdays:edit-draft:1",
      JSON.stringify({ name: "Sam Riverax", month: 11, day: "16", year: "1990", who: draftTag(EMAIL) }),
    );
    go("#/b/1");
    const { user } = mount(OWNER_DETAIL);
    const note = await screen.findByText("Unsaved changes restored.");
    expect(note.closest('[role="status"]')).not.toBeNull();
    const name = await nameField();
    await user.type(name, "z");
    expect(screen.queryByText("Unsaved changes restored.")).not.toBeInTheDocument();
    await user.clear(name);
    await user.type(name, "Sam Rivera");
    await user.type(name, "q");
    expect(screen.queryByText("Unsaved changes restored.")).not.toBeInTheDocument();
  });

  it("keeps a dirty edit when leaving and returning, marks it restored, and Discard resets it", async () => {
    go("#/b/1");
    const { user } = mount(OWNER_DETAIL);
    const name = await nameField();
    await user.clear(name);
    await user.type(name, "Sammy");
    expect(window.sessionStorage.getItem("birthdays:edit-draft:1")).toContain("Sammy");
    expect(screen.queryByText(/Unsaved changes restored/)).not.toBeInTheDocument();
    await user.click(within(nav()).getByRole("link", { name: /Dates/ }));
    await screen.findByRole("heading", { level: 2, name: "Dates" });
    await user.click(await screen.findByRole("link", { name: "Sam Rivera's birthday" }));
    const again = await nameField();
    expect(again).toHaveValue("Sammy");
    expect(screen.getByText("Unsaved changes restored.").closest('[role="status"]')).not.toBeNull();
    // The header still shows the server values.
    expect(screen.getByRole("heading", { level: 2, name: "Sam Rivera" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(again).toHaveValue("Sam Rivera");
    expect(again).toHaveFocus();
    expect(screen.queryByText(/Unsaved changes restored/)).not.toBeInTheDocument();
    expect(window.sessionStorage.getItem("birthdays:edit-draft:1")).toBeNull();
    expect(screen.getByTestId("edit-status")).toHaveTextContent("Unsaved changes discarded.");
    // Leave and return: neither store brings the draft back.
    await user.click(within(nav()).getByRole("link", { name: /Dates/ }));
    await screen.findByRole("heading", { level: 2, name: "Dates" });
    await user.click(await screen.findByRole("link", { name: "Sam Rivera's birthday" }));
    expect(await nameField()).toHaveValue("Sam Rivera");
    expect(screen.queryByText(/Unsaved changes restored/)).not.toBeInTheDocument();
  });

  it("restores a draft from sessionStorage after a reload only for the same email", async () => {
    window.sessionStorage.setItem(
      "birthdays:edit-draft:1",
      JSON.stringify({ name: "Sammy", month: 11, day: "16", year: "1990", who: draftTag(EMAIL) }),
    );
    go("#/b/1");
    mount(OWNER_DETAIL);
    expect(await screen.findByDisplayValue("Sammy")).toBeInTheDocument();
    expect(await screen.findByText("Unsaved changes restored.")).toBeInTheDocument();
  });

  it("discards another person's stored draft", async () => {
    window.sessionStorage.setItem(
      "birthdays:edit-draft:1",
      JSON.stringify({ name: "Sammy", month: 11, day: "16", year: "1990", who: draftTag("someone@else.test") }),
    );
    go("#/b/1");
    mount(OWNER_DETAIL);
    expect(await screen.findByDisplayValue("Sam Rivera")).toBeInTheDocument();
    await waitFor(() => expect(window.sessionStorage.getItem("birthdays:edit-draft:1")).toBeNull());
    expect(screen.queryByText(/Unsaved changes restored/)).not.toBeInTheDocument();
  });

  it("clears the draft when the birthday is deleted", async () => {
    go("#/b/1");
    const { user } = mount({ ...OWNER_DETAIL, "DELETE /api/birthdays/1": noContent });
    const name = await nameField();
    await user.type(name, "x");
    expect(window.sessionStorage.getItem("birthdays:edit-draft:1")).not.toBeNull();
    await user.click(await trigger("Delete"));
    await user.click(screen.getByRole("button", { name: "Yes, delete" }));
    await waitFor(() => expect(window.location.hash).toBe("#/birthdays"));
    expect(window.sessionStorage.getItem("birthdays:edit-draft:1")).toBeNull();
  });
});

describe("owner edit form: kind and repeats", () => {
  const RENEWAL = { id: 10, name: "Renewal", built_in: false, tint: 3, gift_ideas: false, notes: false };
  const STALE = "That kind is no longer available. The kind is now Birthday; pick the one you want and save again.";
  const ONE_OFF_MSG = "A one-off date needs its year.";
  const PAST = bd(31, "Old Concert", 3, 12, { year: 2026, yearly: false, kind: RENEWAL, reminder_offsets: [1] });
  const PAST_SHARED = bd(32, "Their Concert", 3, 12, {
    year: 2026,
    yearly: false,
    is_mine: false,
    owner_email: "pat@example.com",
    kind: RENEWAL,
  });
  const kindSelect = () => screen.getByRole("combobox", { name: "Kind" });
  const repeats = () => screen.getByRole("checkbox", { name: "Repeats every year" });
  const optionNames = () => within(kindSelect()).getAllByRole("option").map((o) => o.textContent);
  const draftKey = (id: number) => `birthdays:edit-draft:${id}`;
  const storeDraft = (id: number, over: Record<string, unknown>) =>
    window.sessionStorage.setItem(
      draftKey(id),
      JSON.stringify({ name: "Sam Rivera", month: 11, day: "16", year: "1990", who: draftTag(EMAIL), ...over }),
    );
  // The kinds list has arrived once the select lists the three kinds.
  const kindsLoaded = () => waitFor(() => expect(optionNames()).toEqual(["Birthday", "Anniversary", "Renewal"]));

  it("shows the current kind selected; changing it sends kind_id, leaving it omits kind_id but sends yearly", async () => {
    go("#/b/1");
    let puts = 0;
    const { user } = mount({
      ...OWNER_DETAIL,
      // The first save changes nothing; the second returns the new kind.
      "PUT /api/birthdays/1": () => json(++puts === 1 ? SAM : { ...SAM, kind: RENEWAL }),
    });
    await nameField();
    await kindsLoaded();
    expect((kindSelect() as HTMLSelectElement).value).toBe("1");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(count("PUT /api/birthdays/1")).toBe(1));
    expect(bodyOf("PUT /api/birthdays/1", 0)).toEqual({
      name: "Sam Rivera",
      month: 11,
      day: 16,
      year: 1990,
      yearly: true,
    });
    await user.selectOptions(kindSelect(), "Renewal");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(count("PUT /api/birthdays/1")).toBe(2));
    expect(bodyOf("PUT /api/birthdays/1", 1)).toEqual({
      name: "Sam Rivera",
      month: 11,
      day: 16,
      year: 1990,
      yearly: true,
      kind_id: 10,
    });
    // The header badge follows the PUT response without a reload.
    await waitFor(() => expect(document.querySelector(".dhead .chip.kind")?.textContent).toBe("Renewal"));
    expect(count("GET /api/birthdays/1")).toBe(1);
  });

  it("saving with Repeats off on a date with a year sends yearly:false", async () => {
    go("#/b/1");
    const { user } = mount({ ...OWNER_DETAIL, "PUT /api/birthdays/1": () => json({ ...SAM, yearly: false }) });
    await nameField();
    await user.click(repeats());
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(count("PUT /api/birthdays/1")).toBe(1));
    expect(bodyOf("PUT /api/birthdays/1", 0)).toEqual({
      name: "Sam Rivera",
      month: 11,
      day: 16,
      year: 1990,
      yearly: false,
    });
  });

  it("Repeats off without a year shows the one-off message with Required semantics and focus; on clears it", async () => {
    go("#/b/2");
    const { user } = mount({ "GET /api/birthdays/2": () => json({ birthday: ADA, shares: [], gifts: [] }) });
    await nameField();
    const year = screen.getByLabelText(/^Year/);
    expect(year).toHaveAccessibleName(/^Year ?\(optional\)$/);
    expect(year).toHaveAttribute("placeholder", "Optional");
    expect(year).not.toHaveAttribute("aria-required");
    await user.click(repeats());
    expect(year).toHaveAccessibleName(/^Year ?\(required\)$/);
    expect(year).toHaveAttribute("placeholder", "Required");
    expect(year).toHaveAttribute("aria-required", "true");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(year).toHaveAccessibleDescription(new RegExp(ONE_OFF_MSG));
    expect(year).toHaveAttribute("aria-invalid", "true");
    expect(year.id).toBe("edit-year");
    expect(document.activeElement === year).toBe(true);
    expect(count("PUT /api/birthdays/2")).toBe(0);
    // Turning Repeats on clears only that message and leaves focus where it was.
    await user.click(repeats());
    expect(document.getElementById("edit-year-err")?.textContent).toBe("");
    expect(year).not.toHaveAttribute("aria-invalid");
    expect(document.activeElement === repeats()).toBe(true);
  });

  it("a non-owner has no select or form and the badge shows the viewer-effective kind", async () => {
    go("#/b/3");
    const ZED_REFILED = { ...ZED, kind: RENEWAL, kind_source: "refiled" as const };
    mount({ "GET /api/birthdays/3": () => json({ birthday: ZED_REFILED, gifts: [] }) });
    await screen.findByRole("heading", { level: 2, name: "Zed Young" });
    expect(screen.queryByRole("combobox", { name: "Kind" })).not.toBeInTheDocument();
    expect(screen.queryByRole("form", { name: "Edit date" })).not.toBeInTheDocument();
    expect(document.querySelector(".dhead .chip.kind")?.textContent).toBe("Renewal");
    expect(document.querySelector("p.meta.sharedby")?.textContent).toBe("Shared with you by pat@example.com. Only they can edit it.");
  });

  it("keeps the date's own kind as an option when the kinds list lacks it", async () => {
    go("#/b/40");
    const OTHER = { id: 3, name: "Other kinds", built_in: true, tint: 2, gift_ideas: false, notes: true };
    const DENTIST = bd(40, "Dentist", 11, 25, { kind: OTHER });
    mount({ "GET /api/birthdays/40": () => json({ birthday: DENTIST, shares: [], gifts: [] }) });
    await nameField();
    await waitFor(() => expect(optionNames()).toEqual(["Birthday", "Anniversary", "Renewal", "Other kinds"]));
    expect((kindSelect() as HTMLSelectElement).value).toBe("3");
  });

  it("a passed one-off shows 'passed', the full date with its year, the owner's note and no reminder checkboxes", async () => {
    go("#/b/31");
    mount({ "GET /api/birthdays/31": () => json({ birthday: PAST, shares: [], gifts: [] }) });
    await nameField();
    expect(document.querySelector(".dhead .push .chip")?.textContent).toBe("passed");
    const meta = document.querySelector(".dhead p.meta")?.textContent ?? "";
    expect(meta).toContain("Thursday, March 12, 2026");
    expect(screen.getByRole("heading", { level: 2, name: "My reminders" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "This date has passed, so no reminders are sent. Change its date or make it repeat to get reminders again.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "My reminders" })).not.toBeInTheDocument();
    expect(document.getElementById("rm-0")).toBeNull();
  });

  it("a passed one-off shows a non-owner the shorter note", async () => {
    go("#/b/32");
    mount({ "GET /api/birthdays/32": () => json({ birthday: PAST_SHARED, gifts: [] }) });
    await screen.findByRole("heading", { level: 2, name: "Their Concert" });
    expect(document.querySelector(".dhead .push .chip")?.textContent).toBe("passed");
    expect(screen.getByText("This date has passed, so no reminders are sent.")).toBeInTheDocument();
    expect(screen.queryByText(/Change its date/)).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "My reminders" })).not.toBeInTheDocument();
    expect(document.querySelector("p.meta.sharedby")).not.toBeNull();
  });

  it("restores kindId and yearly from the edit draft", async () => {
    storeDraft(1, { kindId: 2, yearly: false });
    go("#/b/1");
    mount(OWNER_DETAIL);
    await screen.findByText("Unsaved changes restored.");
    await kindsLoaded();
    expect((kindSelect() as HTMLSelectElement).value).toBe("2");
    expect((repeats() as HTMLInputElement).checked).toBe(false);
  });

  it("an old draft without kindId/yearly falls back to the date's own values", async () => {
    storeDraft(1, { name: "Sammy" });
    go("#/b/1");
    mount(OWNER_DETAIL);
    expect(await screen.findByDisplayValue("Sammy")).toBeInTheDocument();
    await kindsLoaded();
    expect((kindSelect() as HTMLSelectElement).value).toBe("1");
    expect((repeats() as HTMLInputElement).checked).toBe(true);
  });

  it("a restored kindId missing from the loaded kinds resets to the date's own kind, announced, focus unchanged", async () => {
    storeDraft(1, { name: "Sammy", kindId: 99 });
    go("#/b/1");
    mount(OWNER_DETAIL);
    const name = await screen.findByDisplayValue("Sammy");
    await waitFor(() => expect(screen.getByTestId("edit-status")).toHaveTextContent(STALE));
    expect((kindSelect() as HTMLSelectElement).value).toBe("1");
    expect(screen.getByTestId("edit-status").getAttribute("role")).toBe("status");
    expect(document.activeElement === kindSelect()).toBe(false);
    expect(name).toHaveValue("Sammy");
    expect(window.sessionStorage.getItem(draftKey(1))).not.toContain('"kindId":99');
  });

  it("keeps a restored unknown kindId while kinds are loading (select disabled, own kind named) or failed", async () => {
    storeDraft(1, { name: "Sammy", kindId: 99 });
    go("#/b/1");
    const gate = deferred();
    const first = mount({ ...OWNER_DETAIL, "GET /api/kinds": () => gate.promise });
    await screen.findByDisplayValue("Sammy");
    await waitFor(() => expect(kindSelect()).toBeDisabled());
    expect(optionNames()).toEqual(["Birthday"]);
    expect(window.sessionStorage.getItem(draftKey(1))).toContain('"kindId":99');
    expect(screen.getByTestId("edit-status").textContent).toBe("");
    first.unmount();
    // Unmounted mid-load: settle the stale promise so nothing dangles.
    gate.resolve(json({ kinds: KINDS }));
  });

  it("keeps a restored unknown kindId when the kinds fetch failed", async () => {
    storeDraft(1, { name: "Sammy", kindId: 99 });
    go("#/b/1");
    mount({ ...OWNER_DETAIL, "GET /api/kinds": () => json({ error: "boom" }, 500) });
    await screen.findByDisplayValue("Sammy");
    await screen.findByText("Couldn't load kinds.");
    expect(window.sessionStorage.getItem(draftKey(1))).toContain('"kindId":99');
    expect(screen.getByTestId("edit-status").textContent).toBe("");
    expect(optionNames()).toEqual(["Birthday"]);
    expect(kindSelect()).toBeEnabled();
  });

  it("the loading select is disabled and names the date's own kind when the list lacks it", async () => {
    go("#/b/31");
    const gate = deferred();
    mount({
      "GET /api/birthdays/31": () => json({ birthday: PAST, shares: [], gifts: [] }),
      "GET /api/kinds": () => gate.promise,
    });
    await screen.findByDisplayValue("Old Concert");
    await waitFor(() => expect(kindSelect()).toBeDisabled());
    expect(optionNames()).toEqual(["Renewal"]);
    gate.resolve(json({ kinds: KINDS }));
    await waitFor(() => expect(kindSelect()).toBeEnabled());
    expect(optionNames()).toEqual(["Birthday", "Anniversary", "Renewal"]);
  });

  it("the server's invalid_kind_target resets the kind, refetches kinds, focuses the select and never resubmits", async () => {
    go("#/b/1");
    const { user } = mount({
      ...OWNER_DETAIL,
      "PUT /api/birthdays/1": () => json({ error: "invalid_kind_target" }, 400),
    });
    await nameField();
    await kindsLoaded();
    expect(count("GET /api/kinds")).toBe(1);
    await user.selectOptions(kindSelect(), "Renewal");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByText(STALE)).closest('[role="alert"]') !== null).toBe(true);
    expect((kindSelect() as HTMLSelectElement).value).toBe("1");
    expect(document.activeElement === kindSelect()).toBe(true);
    await waitFor(() => expect(count("GET /api/kinds")).toBe(2));
    expect(count("PUT /api/birthdays/1")).toBe(1);
    expect(bodyOf("PUT /api/birthdays/1")).toMatchObject({ kind_id: 10 });
    // The draft no longer carries the rejected kind.
    expect(window.sessionStorage.getItem(draftKey(1))).toBeNull();
  });

  it("wires the year hint for a custom kind and for Anniversary through aria-describedby", async () => {
    go("#/b/1");
    const { user } = mount(OWNER_DETAIL);
    await nameField();
    await kindsLoaded();
    const year = screen.getByLabelText(/^Year/);
    expect(year).toHaveAccessibleDescription(/Add the year to see how old they're turning\./);
    await user.selectOptions(kindSelect(), "Renewal");
    expect(year).toHaveAccessibleDescription(/Add the year to count the years\./);
    await user.selectOptions(kindSelect(), "Anniversary");
    const wedding = screen.getByLabelText(/^Wedding year/);
    expect(wedding.id).toBe("edit-year");
    expect(wedding).toHaveAccessibleDescription(/Add the year to count the anniversaries\./);
  });

  it("a failed kinds fetch still lets the owner save other fields, without kind_id", async () => {
    go("#/b/1");
    const { user } = mount({
      ...OWNER_DETAIL,
      "GET /api/kinds": () => json({ error: "boom" }, 500),
      "PUT /api/birthdays/1": () => json({ ...SAM, name: "Sammy" }),
    });
    const name = await nameField();
    await screen.findByText("Couldn't load kinds.");
    expect(optionNames()).toEqual(["Birthday"]);
    await user.clear(name);
    await user.type(name, "Sammy");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("heading", { level: 2, name: "Sammy" });
    expect(bodyOf("PUT /api/birthdays/1")).toEqual({ name: "Sammy", month: 11, day: 16, year: 1990, yearly: true });
  });

  it("a restored draft on a failed kinds fetch saves without kind_id when its kind is the date's own", async () => {
    storeDraft(1, { name: "Sammy", kindId: 1 });
    go("#/b/1");
    const { user } = mount({
      ...OWNER_DETAIL,
      "GET /api/kinds": () => json({ error: "boom" }, 500),
      "PUT /api/birthdays/1": () => json({ ...SAM, name: "Sammy" }),
    });
    await screen.findByDisplayValue("Sammy");
    await screen.findByText("Couldn't load kinds.");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(count("PUT /api/birthdays/1")).toBe(1));
    expect(bodyOf("PUT /api/birthdays/1")).not.toHaveProperty("kind_id");
    expect(bodyOf("PUT /api/birthdays/1")).toMatchObject({ name: "Sammy", yearly: true });
  });

  it("changing only the kind, or only Repeats, makes the form dirty; a restored draft equal to the server does not", async () => {
    go("#/b/1");
    const { user } = mount(OWNER_DETAIL);
    await nameField();
    await kindsLoaded();
    expect(window.sessionStorage.getItem(draftKey(1))).toBeNull();
    await user.selectOptions(kindSelect(), "Renewal");
    expect(window.sessionStorage.getItem(draftKey(1))).toContain('"kindId":10');
    await user.selectOptions(kindSelect(), "Birthday");
    expect(window.sessionStorage.getItem(draftKey(1))).toBeNull();
    await user.click(repeats());
    expect(window.sessionStorage.getItem(draftKey(1))).toContain('"yearly":false');
    await user.click(repeats());
    expect(window.sessionStorage.getItem(draftKey(1))).toBeNull();
  });

  it("a kind-only edit survives leaving and returning, marked as restored", async () => {
    go("#/b/1");
    const { user } = mount(OWNER_DETAIL);
    await nameField();
    await kindsLoaded();
    await user.selectOptions(kindSelect(), "Renewal");
    await user.click(within(nav()).getByRole("link", { name: /Dates/ }));
    await screen.findByRole("heading", { level: 2, name: "Dates" });
    await user.click(await screen.findByRole("link", { name: "Sam Rivera's birthday" }));
    await screen.findByText("Unsaved changes restored.");
    await kindsLoaded();
    expect((kindSelect() as HTMLSelectElement).value).toBe("10");
  });

  it("a restored draft equal to the server values is dropped without a restored note", async () => {
    storeDraft(1, { kindId: 1, yearly: true });
    go("#/b/1");
    mount(OWNER_DETAIL);
    await nameField();
    await waitFor(() => expect(window.sessionStorage.getItem(draftKey(1))).toBeNull());
    expect(screen.queryByText(/Unsaved changes restored/)).not.toBeInTheDocument();
  });
});

describe("My reminders", () => {
  it("serializes rapid toggles: one PUT at a time, the latest desired value sent next", async () => {
    go("#/b/1");
    const first = deferred();
    let n = 0;
    const { user } = mount({
      ...OWNER_DETAIL,
      "PUT /api/birthdays/1/reminders": () => (++n === 1 ? first.promise : json({ offsets: [1, 0] })),
    });
    const week = await screen.findByRole("button", { name: "Remove 1 week before" });
    await waitFor(() => expect(week).toBeEnabled());
    await user.click(week);
    await user.click(screen.getByRole("checkbox", { name: "On the day" }));
    expect(count("PUT /api/birthdays/1/reminders")).toBe(1);
    expect(bodyOf("PUT /api/birthdays/1/reminders", 0)).toEqual({ offsets: [1] });
    first.resolve(json({ offsets: [1] }));
    await waitFor(() => expect(count("PUT /api/birthdays/1/reminders")).toBe(2));
    expect(bodyOf("PUT /api/birthdays/1/reminders", 1)).toEqual({ offsets: [1, 0] });
    await waitFor(() => expect(screen.getByTestId("reminders-status")).toHaveTextContent("Reminders saved."));
    expect(screen.queryByRole("button", { name: "Remove 1 week before" })).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "1 day before" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "On the day" })).toBeChecked();
  });

  it("adding 4 weeks from the picker saves the canonical offsets", async () => {
    go("#/b/1");
    const { user } = mount({
      ...OWNER_DETAIL,
      "PUT /api/birthdays/1/reminders": () => json({ offsets: [28, 7, 1] }),
    });
    const group = await screen.findByRole("group", { name: "My reminders" });
    const select = within(group).getByLabelText("Add weeks before");
    await waitFor(() => expect(select).toBeEnabled());
    await user.selectOptions(select, "4");
    await user.click(within(group).getByRole("button", { name: "Add" }));
    await waitFor(() => expect(count("PUT /api/birthdays/1/reminders")).toBe(1));
    expect(bodyOf("PUT /api/birthdays/1/reminders")).toEqual({ offsets: [28, 7, 1] });
  });

  it("a failed save reverts the checkbox and announces an error", async () => {
    go("#/b/1");
    const { user } = mount({
      ...OWNER_DETAIL,
      "PUT /api/birthdays/1/reminders": () => json({ error: "boom" }, 500),
    });
    const day = await screen.findByRole("checkbox", { name: "On the day" });
    await waitFor(() => expect(day).toBeEnabled());
    await user.click(day);
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("alert")
          .map((el) => el.textContent)
          .join(" "),
      ).toMatch(/Couldn't save your reminders\./),
    );
    expect(day).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Remove 1 week before" })).toBeInTheDocument();
  });

  it("names the reminders group My reminders, with the hint as its description", async () => {
    go("#/b/1");
    mount(OWNER_DETAIL);
    const group = await screen.findByRole("group", { name: "My reminders" });
    expect(group).toHaveAccessibleDescription(/Only you get these\./);
  });

  it("unticking the last reminder sends an empty list and turns the list's bell off", async () => {
    go("#/b/2");
    const belled = { ...ADA, reminder_offsets: [1] };
    const { user } = mount({
      "GET /api/birthdays/2": () => json({ birthday: belled, shares: [], gifts: [] }),
      "GET /api/birthdays": () => json({ birthdays: [SAM, belled, ZED] }),
      "PUT /api/birthdays/2/reminders": () => json({ offsets: [] }),
    });
    const day = await screen.findByRole("checkbox", { name: "1 day before" });
    await waitFor(() => expect(day).toBeEnabled());
    expect(day).toBeChecked();
    await user.click(day);
    await waitFor(() => expect(screen.getByTestId("reminders-status")).toHaveTextContent("Reminders saved."));
    expect(bodyOf("PUT /api/birthdays/2/reminders")).toEqual({ offsets: [] });
    expect(day).not.toBeChecked();
    expect(screen.getByText(/Clear every time to turn reminders off/)).toBeInTheDocument();
    await user.click(within(nav()).getByRole("link", { name: /Dates/ }));
    const link = await screen.findByRole("link", { name: "Ada Lovelace" });
    expect(link.closest("li")).not.toHaveTextContent("Reminders on");
  });

  it("re-announces Reminders saved. on a repeat save", async () => {
    go("#/b/1");
    const { user } = mount({
      ...OWNER_DETAIL,
      "PUT /api/birthdays/1/reminders": (init) => json({ offsets: (JSON.parse(String(init?.body)) as { offsets: number[] }).offsets }),
    });
    const status = await screen.findByTestId("reminders-status");
    const day = await screen.findByRole("checkbox", { name: "On the day" });
    await waitFor(() => expect(day).toBeEnabled());
    await user.click(day);
    await waitFor(() => expect(status).toHaveTextContent("Reminders saved."));
    // announce() clears the text in its own commit before setting it again, so a repeat is a removal-only mutation
    // followed by an addition; a plain setStatus would replace the text in one step.
    const records: MutationRecord[] = [];
    const obs = new MutationObserver((rs) => records.push(...rs));
    obs.observe(status, { childList: true, characterData: true, subtree: true });
    await user.click(day);
    await waitFor(() => expect(count("PUT /api/birthdays/1/reminders")).toBe(2));
    await waitFor(() => expect(status).toHaveTextContent("Reminders saved."));
    records.push(...obs.takeRecords());
    obs.disconnect();
    const cleared = records.some((r) => r.type === "childList" && r.removedNodes.length > 0 && r.addedNodes.length === 0);
    expect(cleared).toBe(true);
  });

  it("the list's bell follows the response", async () => {
    go("#/b/3");
    const { user } = mount({
      ...RECIPIENT_DETAIL,
      "PUT /api/birthdays/3/reminders": () => json({ offsets: [1] }),
    });
    const day = await screen.findByRole("checkbox", { name: "1 day before" });
    await waitFor(() => expect(day).toBeEnabled());
    await user.click(day);
    await waitFor(() => expect(screen.getByTestId("reminders-status")).toHaveTextContent("Reminders saved."));
    expect(bodyOf("PUT /api/birthdays/3/reminders")).toEqual({ offsets: [1] });
    await user.click(within(nav()).getByRole("link", { name: /Dates/ }));
    const link = await screen.findByRole("link", { name: "Zed Young" });
    expect(link.closest("li")).toHaveTextContent("Reminders on");
  });

  it("shows the no-place-to-send notice above the checkboxes", async () => {
    go("#/b/1");
    mount(OWNER_DETAIL, { ...SETTINGS, ntfy: false, destinations: 0 });
    const section = (await screen.findByRole("heading", { name: "My reminders" })).closest("section");
    await waitFor(() => expect(within(section as HTMLElement).getByText(/nowhere to go/)).toBeInTheDocument());
    expect(within(section as HTMLElement).getByRole("link", { name: /Settings/ })).toHaveAttribute("href", "#/settings");
  });
});

describe("failures", () => {
  it("a detail 404 shows the panel and drops the row from the loaded list", async () => {
    go("#/b/3");
    const { user } = mount({ "GET /api/birthdays/3": () => json({ error: "not_found" }, 404) });
    await screen.findByRole("heading", { level: 2, name: "Date not found" });
    await user.click(within(nav()).getByRole("link", { name: /Dates/ }));
    await screen.findByRole("link", { name: "Ada Lovelace" });
    expect(screen.queryByRole("link", { name: "Zed Young" })).not.toBeInTheDocument();
  });

  it("a session-expired detail GET leaves no skeleton behind the banner", async () => {
    go("#/b/1");
    mount({ "GET /api/birthdays/1": () => html(200) });
    expect(await screen.findByText(/Your sign-in has expired/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/Loading date/)).not.toBeInTheDocument());
  });

  it("session expiry keeps the edit draft and the banner promises it", async () => {
    window.sessionStorage.setItem(
      "birthdays:edit-draft:1",
      JSON.stringify({ name: "Sammy", month: 11, day: "16", year: "1990", who: draftTag(EMAIL) }),
    );
    go("#/b/1");
    const { user } = mount({ ...OWNER_DETAIL, "POST /api/birthdays/1/gifts": () => html(200) });
    await screen.findByText("Unsaved changes restored.");
    const input = screen.getByLabelText("New gift idea");
    await waitFor(() => expect(input).toBeEnabled());
    await user.type(input, "Scarf");
    await user.click(screen.getByRole("button", { name: "Add idea" }));
    expect(await screen.findByText(/Your date details are still here/)).toBeInTheDocument();
    expect(screen.getByDisplayValue("Sammy")).toBeInTheDocument();
    expect(window.sessionStorage.getItem("birthdays:edit-draft:1")).toContain("Sammy");
  });

  it("session expiry without a dirty edit promises nothing", async () => {
    go("#/b/1");
    const { user } = mount({ ...OWNER_DETAIL, "POST /api/birthdays/1/gifts": () => html(200) });
    const input = await screen.findByLabelText("New gift idea");
    await waitFor(() => expect(input).toBeEnabled());
    await user.type(input, "Scarf");
    await user.click(screen.getByRole("button", { name: "Add idea" }));
    expect(await screen.findByText(/Reload to sign in again\./)).toBeInTheDocument();
    expect(screen.queryByText(/still here/)).not.toBeInTheDocument();
  });
});
