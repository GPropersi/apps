// Step 6 of the trips-sharing plan: the owner's Share dialog and the role-aware trip page. Each test name states the
// event and the behaviour that follows.
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failureText, MSG_LOST_REASON, MSG_SIGN_IN_AGAIN, MSG_UNSHARED, MSG_VIEW_ONLY_REASON } from "./messages";
import { bodyOf, btn, count, deferred, dialog, dlgBtn, fillItem, focusName, html, json, listOf, mountTrips, planItem, setField, trip, viewJson } from "./tripsTestKit";
import type { Routes } from "./tripsTestKit";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 27, 12, 0, 0));
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.location.hash = "";
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

const LISBON = trip({ id: 1, name: "Lisbon", start_date: "2027-06-05", end_date: "2027-06-07", time_zone: "Europe/Lisbon", version: 3 });
const WALK = planItem({ id: 1, title: "Walk", start_date: "2027-06-05", version: 2 });
const VIEW = "GET /api/trips/1/view";
const LIST = "GET /api/trips";
const POST = "POST /api/trips/1/members";
const PUT = "PUT /api/trips/1/members";
const DEL = "DELETE /api/trips/1/members";
const ITEM_PUT = "PUT /api/trips/1/items/1";
const SEARCH = (q: string) => `GET /api/members?q=${encodeURIComponent(q)}`;

type Row = { email: string; role: string };
const OWNER: Row = { email: "gio@example.com", role: "owner" };
const ANA: Row = { email: "ana@example.com", role: "editor" };
const LEO: Row = { email: "leo@example.com", role: "viewer" };
const SAM: Row = { email: "sam@example.com", role: "viewer" };
const THREE = [OWNER, ANA, LEO, SAM];
// The server sends each member's name too (display name, else the email's local part).
const named = (rows: Row[]) => rows.map((r) => ({ ...r, name: r.email.split("@")[0] }));
const people = (rows: Row[]) => () => json({ members: named(rows) });

type Opts = { role?: string; status?: string; members?: Row[] };

async function mountShare(routes: Routes = {}, o: Opts = {}) {
  const t = { ...LISBON, role: o.role ?? "owner", status: o.status ?? "active" };
  const members = o.members ?? THREE;
  const m = mountTrips({ [LIST]: listOf([]), [VIEW]: () => viewJson({ trip: t, items: [WALK], types: [], members: named(members) }), ...routes }, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  return m;
}

async function openShare(user: UserEvent) {
  await user.click(btn("Share"));
  await screen.findByRole("heading", { name: "Share Lisbon" });
}

const slot = () => screen.getByRole("dialog").querySelector('[role="alert"]')?.textContent ?? "";
const dlg = () => within(screen.getByRole("dialog"));
const sel = (email: string) => dlg().getByLabelText(`Role for ${email}`) as HTMLSelectElement;
const aria = (el: HTMLElement) => el.getAttribute("aria-disabled");
const fieldErr = () => screen.getByRole("dialog").querySelector("#share-email-err")?.textContent ?? "";
const reasons = () => Array.from(screen.getByRole("dialog").querySelectorAll("p.reason")).map((p) => p.textContent).join("|");
const sharedLine = () => document.querySelector(".sharedwith")?.textContent ?? "";
const EMAIL = "Add someone by email";
const NO_MATCH = "No matching members. You can still type a full email address.";
const type = (v: string) => setField(EMAIL, v);
const many = (n: number): Row[] => [OWNER, ...Array.from({ length: n }, (_, i) => ({ email: `p${i + 1}@example.com`, role: "viewer" }))];
const lostOnPut = { [PUT]: () => json({ error: "trip_not_found" }, 404) };

describe("the Share button and the shared-with line", () => {
  it("the owner sees Share", async () => {
    await mountShare();
    expect(screen.queryByRole("button", { name: "Share" }) !== null).toBe(true);
  });

  it.each(["editor", "viewer"])("a %s sees no Share button", async (role) => {
    await mountShare({}, { role });
    expect(screen.queryByRole("button", { name: "Share" }) === null).toBe(true);
  });

  it("a draft's Share is aria-disabled with the reason and opens nothing", async () => {
    const { user } = await mountShare({}, { status: "draft" });
    const share = btn("Share");
    expect(aria(share)).toBe("true");
    expect(share.getAttribute("aria-describedby")).toBe("draft-why");
    expect(document.getElementById("draft-why")?.textContent).toBe("A draft can't be shared. Share it once it's a trip.");
    await user.click(share);
    expect(dialog() === null).toBe(true);
  });

  it("Share is aria-disabled and opens nothing while the page is down (expired sign-in)", async () => {
    const { user } = await mountShare({ [POST]: () => html(401) });
    await openShare(user);
    type("mia@example.com");
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    await user.click(dlgBtn("Done"));
    await user.click(dlgBtn("Discard"));
    expect(dialog() === null).toBe(true);
    expect(aria(btn("Share"))).toBe("true");
    await user.click(btn("Share"));
    expect(dialog() === null).toBe(true);
  });

  it("the owner's line lists the first 3 emails then 'and N more'", async () => {
    await mountShare({}, { members: many(5) });
    expect(sharedLine()).toBe("Shared with p1@example.com, p2@example.com, p3@example.com and 2 more");
  });

  it("a 30-person trip shows the first 3 and 'and 26 more' (the owner is not counted)", async () => {
    await mountShare({}, { members: many(29) });
    expect(sharedLine()).toBe("Shared with p1@example.com, p2@example.com, p3@example.com and 26 more");
  });

  it("nobody else on the trip omits the line", async () => {
    await mountShare({}, { members: [OWNER] });
    expect(sharedLine()).toBe("");
  });

  it("a member's line names the owner and the role chip", async () => {
    await mountShare({}, { role: "viewer" });
    expect(sharedLine()).toBe("Shared by gio@example.com · Viewer");
  });

  it("a downgraded person's chip reads the provider's role (Viewer), not the held trip's Editor", async () => {
    let role = "editor";
    const { user } = await mountShare({
      [VIEW]: () => viewJson({ trip: { ...LISBON, role }, items: [WALK], types: [], members: named(THREE) }),
      [ITEM_PUT]: () => {
        role = "viewer";
        return json({ error: "role_denied" }, 403);
      },
    });
    expect(sharedLine()).toBe("Shared by gio@example.com · Editor");
    await user.click(await screen.findByRole("button", { name: "Edit Walk" }));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect(sharedLine()).toBe("Shared by gio@example.com · Viewer");
  });
});

describe("adding, changing and removing people", () => {
  it("opens as in the mock: heading, people with role selects and Remove, owner row without controls", async () => {
    const { user } = await mountShare();
    await openShare(user);
    expect(dlg().getByText("You · Owner") !== null).toBe(true);
    expect(sel(ANA.email).value + sel(LEO.email).value).toBe("editorviewer");
    expect(dlg().queryByRole("button", { name: "Remove gio@example.com" }) === null).toBe(true);
    expect(dlg().getByRole("button", { name: "Remove sam@example.com" }).textContent).toBe("Remove");
    expect((dlg().getByLabelText("Role") as HTMLSelectElement).value).toBe("viewer");
    expect(focusName()).toBe("share-email");
  });

  it("add sends the email and role, takes the response list, updates the line with no refetch, clears and refocuses the input", async () => {
    const { user } = await mountShare({ [POST]: people([...THREE, { email: "mia@example.com", role: "editor" }]) });
    await openShare(user);
    type("  mia@example.com ");
    fireEvent.change(dlg().getByLabelText("Role"), { target: { value: "editor" } });
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(slot()).toBe("Shared with mia@example.com."));
    expect(JSON.stringify(bodyOf(POST))).toBe(JSON.stringify({ email: "mia@example.com", role: "editor" }));
    expect((dlg().getByLabelText(EMAIL) as HTMLInputElement).value).toBe("");
    expect(focusName()).toBe("share-email");
    expect(sel("mia@example.com").value).toBe("editor");
    expect(sharedLine()).toBe("Shared with ana@example.com, leo@example.com, sam@example.com and 1 more");
    expect(count(VIEW)).toBe(1);
  });

  it("Enter in the email field submits the add form", async () => {
    const { user } = await mountShare({ [POST]: people([...THREE, { email: "mia@example.com", role: "viewer" }]) });
    await openShare(user);
    type("mia@example.com");
    await user.type(dlg().getByLabelText(EMAIL), "{Enter}");
    await waitFor(() => expect(slot()).toBe("Shared with mia@example.com."));
    expect(count(POST)).toBe(1);
  });

  it.each([
    ["invalid_email", 400, "Enter a full email address, like name@example.com."],
    ["self_share", 400, "That's you. You already have this trip."],
    ["already_member", 409, "leo@example.com already has this trip. Change their role in the list above."],
    ["too_many_members", 409, "This trip already has the most people it can (30)."],
    ["draft_not_shareable", 409, "A draft can't be shared."],
  ])("%s shows in #share-email-err with focus back on the input", async (code, status, text) => {
    const { user } = await mountShare({ [POST]: () => json({ error: code }, status) });
    await openShare(user);
    type("leo@example.com");
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(fieldErr()).toBe(text));
    expect(slot()).toBe(text);
    expect(focusName()).toBe("share-email");
    expect(dlg().getByLabelText(EMAIL).getAttribute("aria-invalid")).toBe("true");
    expect((dlg().getByLabelText(EMAIL) as HTMLInputElement).value).toBe("leo@example.com");
  });

  it("a role change sends PUT at once, announces it and updates the list; the select follows the stored role", async () => {
    const { user } = await mountShare({ [PUT]: people([OWNER, ANA, { ...LEO, role: "editor" }, SAM]) });
    await openShare(user);
    fireEvent.change(sel(LEO.email), { target: { value: "editor" } });
    await waitFor(() => expect(slot()).toBe("leo@example.com can now edit this trip."));
    expect(JSON.stringify(bodyOf(PUT))).toBe(JSON.stringify({ email: "leo@example.com", role: "editor" }));
    expect(sel(LEO.email).value).toBe("editor");
    expect(count(VIEW)).toBe(1);
  });

  it("a failed role change reverts the select, says so in the slot and leaves focus on that select", async () => {
    const { user } = await mountShare({ [PUT]: () => json({ error: "unavailable" }, 503) });
    await openShare(user);
    fireEvent.change(sel(LEO.email), { target: { value: "editor" } });
    await waitFor(() => expect(slot()).toContain("leo@example.com can still only view this trip, add ideas, say they're in and tick to-dos."));
    expect(sel(LEO.email).value).toBe("viewer");
    expect(focusName()).toBe("Role for leo@example.com");
  });

  it("Remove asks first; Yes sends DELETE, updates the list and the line, and focuses the People heading", async () => {
    // The page's quiet refetch after a removal reads the server's new list.
    let left = THREE;
    const { user } = await mountShare({
      [DEL]: () => {
        left = [OWNER, ANA, LEO];
        return json({ members: named(left) });
      },
      [VIEW]: () => viewJson({ trip: { ...LISBON, role: "owner", status: "active" }, items: [WALK], types: [], members: named(left) }),
    });
    await openShare(user);
    await user.click(dlg().getByRole("button", { name: "Remove sam@example.com" }));
    expect(dlg().getByText("Remove sam@example.com from this trip?") !== null).toBe(true);
    expect(dlg().getByText("They won't see it any more.") !== null).toBe(true);
    expect(count(DEL)).toBe(0);
    await user.click(dlgBtn("Yes, remove"));
    await waitFor(() => expect(slot()).toBe("Removed sam@example.com."));
    expect(JSON.stringify(bodyOf(DEL))).toBe(JSON.stringify({ email: "sam@example.com" }));
    expect(dlg().queryByRole("button", { name: "Remove sam@example.com" }) === null).toBe(true);
    expect(focusName()).toBe("People on this trip");
    expect(sharedLine()).toBe("Shared with ana@example.com, leo@example.com");
  });

  it("a successful Remove makes exactly one more view request and keeps the dialog open; a role change makes none", async () => {
    const { user } = await mountShare({ [DEL]: people([OWNER, ANA, LEO]), [PUT]: people([OWNER, ANA, { ...LEO, role: "editor" }, SAM]) });
    await openShare(user);
    const before = count(VIEW);
    fireEvent.change(sel("leo@example.com"), { target: { value: "editor" } });
    await waitFor(() => expect(slot()).toBe("leo@example.com can now edit this trip."));
    expect(count(VIEW)).toBe(before);
    await user.click(dlg().getByRole("button", { name: "Remove sam@example.com" }));
    await user.click(dlgBtn("Yes, remove"));
    await waitFor(() => expect(slot()).toBe("Removed sam@example.com."));
    await waitFor(() => expect(count(VIEW)).toBe(before + 1));
    expect(dialog() !== null).toBe(true);
  });

  it("a failed Remove closes the confirm and returns focus to that row's Remove button", async () => {
    const { user } = await mountShare({ [DEL]: () => json({ error: "unavailable" }, 503) });
    await openShare(user);
    await user.click(dlg().getByRole("button", { name: "Remove sam@example.com" }));
    await user.click(dlgBtn("Yes, remove"));
    await waitFor(() => expect(slot()).toContain("sam@example.com is still on this trip."));
    expect(dlg().queryByText("They won't see it any more.") === null).toBe(true);
    expect(focusName()).toBe("Remove sam@example.com");
  });

  it.each(["role", "remove"])("member_not_found on %s refetches once, takes the refetched list and focuses the People heading", async (kind) => {
    let n = 0;
    const gone = () => json({ error: "member_not_found" }, 404);
    const { user } = await mountShare({
      [VIEW]: () => viewJson({ trip: LISBON, items: [WALK], types: [], members: named(++n === 1 ? THREE : [OWNER, ANA, SAM]) }),
      [PUT]: gone,
      [DEL]: gone,
    });
    await openShare(user);
    if (kind === "role") {
      fireEvent.change(sel(LEO.email), { target: { value: "editor" } });
    } else {
      await user.click(dlg().getByRole("button", { name: "Remove leo@example.com" }));
      await user.click(dlgBtn("Yes, remove"));
    }
    await waitFor(() => expect(slot()).toBe("leo@example.com is no longer on this trip."));
    expect(count(VIEW)).toBe(2);
    expect(dlg().queryByLabelText("Role for leo@example.com") === null).toBe(true);
    expect(sharedLine()).toBe("Shared with ana@example.com, sam@example.com");
    expect(focusName()).toBe("People on this trip");
  });
});

describe("one member write at a time", () => {
  it("while a request is pending nothing else is sent, Escape and Done do not close, and Saving… shows", async () => {
    const d = deferred();
    const { user } = await mountShare({ [POST]: () => d.promise, [PUT]: people(THREE), [DEL]: people(THREE) });
    await openShare(user);
    type("mia@example.com");
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(slot()).toBe("Saving…"));
    await user.click(dlgBtn("Share"));
    await user.type(dlg().getByLabelText(EMAIL), "{Enter}");
    fireEvent.change(sel(LEO.email), { target: { value: "editor" } });
    await user.click(dlg().getByRole("button", { name: "Remove sam@example.com" }));
    expect(dlg().queryByText("They won't see it any more.") === null).toBe(true);
    await user.keyboard("{Escape}");
    await user.click(dlgBtn("Done"));
    expect(dialog() !== null).toBe(true);
    expect(aria(dlgBtn("Share"))).toBe("true");
    expect(aria(sel(LEO.email))).toBe("true");
    expect(count(POST) + count(PUT) + count(DEL)).toBe(1);
    d.resolve(json({ members: named([...THREE, { email: "mia@example.com", role: "viewer" }]) }));
    await waitFor(() => expect(slot()).toBe("Shared with mia@example.com."));
    expect(sel("mia@example.com").value).toBe("viewer");
    expect(aria(dlgBtn("Share"))).toBe(null);
  });
});

describe("typing while a share is saving", () => {
  it("clears the field only when it still holds the submitted address", async () => {
    const d = deferred();
    const { user } = await mountShare({ [POST]: () => d.promise });
    await openShare(user);
    type("mia@example.com");
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(slot()).toBe("Saving…"));
    type("zed@example.com");
    d.resolve(json({ members: named([...THREE, { email: "mia@example.com", role: "viewer" }]) }));
    await waitFor(() => expect(slot()).toBe("Shared with mia@example.com."));
    expect((dlg().getByLabelText(EMAIL) as HTMLInputElement).value).toBe("zed@example.com");
    expect(focusName()).toBe("share-email");
  });
});

describe("remove edge cases", () => {
  it("member_not_found on Remove whose refetch fails says so and returns focus to that row's Remove button", async () => {
    let n = 0;
    const { user } = await mountShare({
      [VIEW]: () => (++n === 1 ? viewJson({ trip: LISBON, items: [WALK], types: [], members: named(THREE) }) : json({ error: "unavailable" }, 503)),
      [DEL]: () => json({ error: "member_not_found" }, 404),
    });
    await openShare(user);
    await user.click(dlg().getByRole("button", { name: "Remove leo@example.com" }));
    await user.click(dlgBtn("Yes, remove"));
    await waitFor(() => expect(slot()).toBe(failureText("unavailable")));
    expect(count(VIEW)).toBe(2);
    expect(dlg().queryByText("They won't see it any more.") === null).toBe(true);
    expect(dlg().getByRole("button", { name: "Remove leo@example.com" }) !== null).toBe(true);
    expect(focusName()).toBe("Remove leo@example.com");
  });

  it("member_not_found on a role change whose refetch fails says so, keeps the old role and returns focus to that row's Remove button", async () => {
    let n = 0;
    const { user } = await mountShare({
      [VIEW]: () => (++n === 1 ? viewJson({ trip: LISBON, items: [WALK], types: [], members: named(THREE) }) : json({ error: "unavailable" }, 503)),
      [PUT]: () => json({ error: "member_not_found" }, 404),
    });
    await openShare(user);
    fireEvent.change(sel(LEO.email), { target: { value: "editor" } });
    await waitFor(() => expect(slot()).toBe(failureText("unavailable")));
    expect(count(VIEW)).toBe(2);
    expect(sel(LEO.email).value).toBe(LEO.role);
    expect(focusName()).toBe("Remove leo@example.com");
  });

  it("Escape on the remove confirm while its request is pending keeps the confirm open", async () => {
    const d = deferred();
    const { user } = await mountShare({ [DEL]: () => d.promise });
    await openShare(user);
    await user.click(dlg().getByRole("button", { name: "Remove sam@example.com" }));
    await user.click(dlgBtn("Yes, remove"));
    await waitFor(() => expect(slot()).toBe("Saving…"));
    await user.keyboard("{Escape}");
    expect(dlg().queryByText("They won't see it any more.") !== null).toBe(true);
    expect(dialog() !== null).toBe(true);
    d.resolve(json({ members: named([OWNER, ANA, LEO]) }));
    await waitFor(() => expect(slot()).toBe("Removed sam@example.com."));
    expect(dlg().queryByText("They won't see it any more.") === null).toBe(true);
    expect(count(DEL)).toBe(1);
  });
});

describe("keyboard and discard", () => {
  it("Escape closes the innermost layer first: the remove confirm, then the dialog; focus returns to Share", async () => {
    const { user } = await mountShare();
    await openShare(user);
    await user.click(dlg().getByRole("button", { name: "Remove sam@example.com" }));
    await user.keyboard("{Escape}");
    expect(dlg().queryByText("They won't see it any more.") === null).toBe(true);
    expect(dlg().queryByText("Discard changes?") === null).toBe(true);
    expect(dialog() !== null).toBe(true);
    expect(focusName()).toBe("Remove sam@example.com");
    await user.keyboard("{Escape}");
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("Share");
  });

  it("Escape in an open remove confirm never raises Discard changes?, even with typed text", async () => {
    const { user } = await mountShare();
    await openShare(user);
    type("leo@e");
    await user.click(dlg().getByRole("button", { name: "Remove sam@example.com" }));
    expect(dlg().queryByText("They won't see it any more.") !== null).toBe(true);
    await user.keyboard("{Escape}");
    expect(dlg().queryByText("They won't see it any more.") === null).toBe(true);
    expect(dlg().queryByText("Discard changes?") === null).toBe(true);
    expect(dialog() !== null).toBe(true);
  });

  it("Escape with only the no-match hint showing dismisses the hint and keeps the dialog open", async () => {
    const { user } = await mountShare({ [SEARCH("zz")]: people([]) });
    await openShare(user);
    await user.type(dlg().getByLabelText(EMAIL), "zz");
    await waitFor(() => expect(document.getElementById("share-email-hint")?.textContent).toBe(NO_MATCH));
    await user.keyboard("{Escape}");
    expect(document.getElementById("share-email-hint") === null).toBe(true);
    expect(dialog() !== null).toBe(true);
    expect(dlg().queryByText("Discard changes?") === null).toBe(true);
    await user.keyboard("{Escape}");
    expect(dlg().queryByText("Discard changes?") !== null).toBe(true);
  });

  it("Done or Escape with typed text asks Discard changes?; Keep editing returns, Discard closes", async () => {
    const { user } = await mountShare();
    await openShare(user);
    type("leo@e");
    await user.click(dlgBtn("Done"));
    expect(dlg().queryByText("Discard changes?") !== null).toBe(true);
    await user.click(dlgBtn("Keep editing"));
    expect(dialog() !== null).toBe(true);
    await user.keyboard("{Escape}");
    expect(dlg().queryByText("Discard changes?") !== null).toBe(true);
    await user.click(dlgBtn("Discard"));
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("Share");
  });

  it("Tab reaches every control in order and wraps", async () => {
    const { user } = await mountShare({}, { members: [OWNER, ANA] });
    await openShare(user);
    const seen: string[] = [];
    for (let i = 0; i < 7; i++) {
      seen.push(focusName());
      await user.tab();
    }
    expect(seen.join("|")).toBe("share-email|share-role|Share|Done|Role for ana@example.com|Remove ana@example.com|share-email");
  });
});

describe("access changes inside the Share dialog", () => {
  it("lost: reason in the slot, Share, selects and Remove inert, typed email kept, Done reads Close, close goes to the list with the message", async () => {
    const { user } = await mountShare({ ...lostOnPut, [POST]: people(THREE) });
    await openShare(user);
    type("mia@example.com");
    fireEvent.change(sel(LEO.email), { target: { value: "editor" } });
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(aria(dlgBtn("Share"))).toBe("true");
    expect(aria(sel(ANA.email))).toBe("true");
    expect(aria(dlg().getByRole("button", { name: "Remove sam@example.com" }))).toBe("true");
    expect((dlg().getByLabelText(EMAIL) as HTMLInputElement).value).toBe("mia@example.com");
    expect(reasons()).toBe(MSG_LOST_REASON);
    await user.click(dlgBtn("Share"));
    await user.click(dlg().getByRole("button", { name: "Remove sam@example.com" }));
    expect(count(POST) + count(PUT) + count(DEL)).toBe(1);
    await user.click(dlgBtn("Close"));
    await user.click(dlgBtn("Discard"));
    expect(window.location.hash).toBe("#/trips");
    await waitFor(() => expect(document.body.textContent?.includes(MSG_UNSHARED)).toBe(true));
  });

  it("lost: typing an email (suggestions announced) and blurring leaves the lost reason in the slot", async () => {
    const { user } = await mountShare({ ...lostOnPut, [SEARCH("ma")]: () => json({ members: ["maria@example.com"] }) });
    await openShare(user);
    fireEvent.change(sel(LEO.email), { target: { value: "editor" } });
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    await user.type(dlg().getByLabelText(EMAIL), "ma");
    await screen.findByRole("listbox");
    expect(slot()).toBe(MSG_LOST_REASON);
    await user.tab();
    expect(screen.queryByRole("listbox") === null).toBe(true);
    expect(slot()).toBe(MSG_LOST_REASON);
  });

  it("view_only (fail closed): Share, selects and Remove are inert with the reason, Done stays Done", async () => {
    let role = "owner";
    const { user } = await mountShare({
      [VIEW]: () => viewJson({ trip: { ...LISBON, role }, items: [WALK], types: [], members: named(THREE) }),
      [POST]: () => {
        role = "viewer";
        return json({ error: "role_denied" }, 403);
      },
    });
    await openShare(user);
    type("mia@example.com");
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect(aria(dlgBtn("Share"))).toBe("true");
    expect(aria(sel(ANA.email))).toBe("true");
    expect(aria(dlg().getByRole("button", { name: "Remove leo@example.com" }))).toBe("true");
    expect(dlgBtn("Done").textContent).toBe("Done");
    expect(reasons()).toBe(MSG_VIEW_ONLY_REASON);
    await user.click(dlgBtn("Share"));
    expect(count(POST)).toBe(1);
  });

  it("expired: a share call answered 401 shows the sign-in text and the controls stay usable", async () => {
    const { user } = await mountShare({ [POST]: () => html(401) });
    await openShare(user);
    type("mia@example.com");
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    expect(aria(dlgBtn("Share"))).toBe(null);
    expect(aria(sel(ANA.email))).toBe(null);
    expect((dlg().getByLabelText(EMAIL) as HTMLInputElement).value).toBe("mia@example.com");
    await user.click(dlgBtn("Share"));
    expect(count(POST)).toBe(2);
  });

  it("a member search answered 401 sets the page banner and shows the sign-in text in the slot; closing the list keeps it", async () => {
    const { user } = await mountShare({ [SEARCH("ma")]: () => html(401) });
    await openShare(user);
    await user.type(dlg().getByLabelText(EMAIL), "ma");
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    expect(document.body.textContent?.includes("reloading loses what you typed")).toBe(true);
    await user.tab();
    expect(slot()).toBe(MSG_SIGN_IN_AGAIN);
  });

  it("the sign-in text is cleared by the next successful member call", async () => {
    let n = 0;
    const { user } = await mountShare({
      [POST]: () => {
        n += 1;
        return n === 1 ? html(401) : json({ members: named([...THREE, { email: "mia@example.com", role: "viewer" }]) });
      },
    });
    await openShare(user);
    type("mia@example.com");
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(slot()).toBe("Shared with mia@example.com."));
  });

  it("the lost reason outranks a sign-in text from a search", async () => {
    const { user } = await mountShare({ ...lostOnPut, [SEARCH("ma")]: () => html(401) });
    await openShare(user);
    await user.type(dlg().getByLabelText(EMAIL), "ma");
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    fireEvent.change(sel(LEO.email), { target: { value: "editor" } });
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
  });

  it("a field error survives the suggestion list closing (blur)", async () => {
    const { user } = await mountShare({ [POST]: () => json({ error: "self_share" }, 400) });
    await openShare(user);
    type("gio@example.com");
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(slot()).toBe("That's you. You already have this trip."));
    await user.tab();
    expect(slot()).toBe("That's you. You already have this trip.");
  });
});

describe("suggestion announcements", () => {
  it("reach the slot only, never the page region; the announcement is emptied when the list closes", async () => {
    const { user } = await mountShare({ [SEARCH("ma")]: () => json({ members: ["maria@example.com", "mateo@example.com"] }) });
    await openShare(user);
    await user.type(dlg().getByLabelText(EMAIL), "ma");
    await waitFor(() => expect(slot()).toBe("2 suggestions available"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(slot()).toBe(""));
    await user.click(dlgBtn("Done"));
    await user.click(dlgBtn("Discard"));
    expect(dialog() === null).toBe(true);
    expect(document.body.textContent?.includes("suggestions available")).toBe(false);
  });

  it("a pending 'Shared with' text survives a later suggestion announcement and its close", async () => {
    const { user } = await mountShare({
      [POST]: people([...THREE, { email: "mia@example.com", role: "viewer" }]),
      [SEARCH("ma")]: () => json({ members: ["maria@example.com"] }),
    });
    await openShare(user);
    type("mia@example.com");
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(slot()).toBe("Shared with mia@example.com."));
    await user.type(dlg().getByLabelText(EMAIL), "ma");
    await screen.findByRole("listbox");
    expect(slot()).toBe("Shared with mia@example.com.");
    await user.tab();
    expect(slot()).toBe("Shared with mia@example.com.");
    await user.click(dlgBtn("Done"));
    await user.click(dlgBtn("Discard"));
    expect(document.body.textContent?.includes("suggestions available")).toBe(false);
  });
});

describe("other failures", () => {
  it("an unavailable answer on Add shows its own text in the slot", async () => {
    const { user } = await mountShare({ [POST]: () => json({ error: "unavailable" }, 503) });
    await openShare(user);
    type("mia@example.com");
    await user.click(dlgBtn("Share"));
    await waitFor(() => expect(slot()).toBe(failureText("unavailable")));
  });
});
