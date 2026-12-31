import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  failureText,
  MSG_TRIP_CONFLICT_NOT_REFRESHED,
  MSG_TRIP_CONFLICT_REFRESH_FAILED,
  MSG_TRIP_DELETE_FAILED,
  MSG_TRIP_DELETE_FAILED_NOT_REFRESHED,
  MSG_TRIP_DELETE_FAILED_REFRESH_FAILED,
  MSG_LOST_REASON,
  MSG_TRIP_GONE,
  MSG_TRIP_REFRESHED,
  MSG_TRIP_SAVE_FAILED,
  MSG_TRIP_SAVE_FAILED_NOT_REFRESHED,
  MSG_TRIP_SAVE_FAILED_REFRESH_FAILED,
  MSG_TRIP_SAVED_REFRESH_FAILED,
  MSG_UNSHARED,
} from "./messages";
import {
  bodyOf,
  btn,
  count,
  deferred,
  dialog,
  fillTrip,
  focusName,
  html,
  json,
  listOf,
  maybeBtn,
  mountTrips,
  notice,
  planItem,
  trip,
  viewJson,
} from "./tripsTestKit";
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
});

const LISBON = trip({ id: 1, name: "Lisbon", start_date: "2027-06-05", end_date: "2027-06-07", time_zone: "Europe/Lisbon", version: 3 });
const VIEW = "GET /api/trips/1/view";
const PUT = "PUT /api/trips/1";
const DEL = "DELETE /api/trips/1";
const view = (t = LISBON) => () => viewJson({ trip: t, items: [planItem({ id: 1, start_date: "2027-06-05" })], types: [] });
const conflict = () => json({ error: "version_conflict", current: {} }, 409);
const failed = () => json({ error: "internal" }, 500);
const gone = () => json({ error: "trip_not_found" }, 404);

const statusText = () => document.querySelector('main [role="status"]:not([data-testid="app-notice"])')?.textContent ?? "MISSING";
const h2Text = () => document.querySelector("h2[data-screen-h]")?.textContent ?? "MISSING";
const goneBlock = () => document.querySelector('main .emptystate[role="alert"]')?.textContent ?? "";
const attr = (id: string, name: string) => document.getElementById(id)?.getAttribute(name) ?? "none";

// Every distinct non-empty text the global announcer showed.
function watchNotices(): string[] {
  const seen: string[] = [];
  let last = "";
  const el = screen.getByTestId("app-notice");
  new MutationObserver(() => {
    const t = el.textContent ?? "";
    if (t !== last && t !== "") {
      seen.push(t);
    }
    last = t;
  }).observe(el, { childList: true, characterData: true, subtree: true });
  return seen;
}

async function mountTimeline(routes: Routes = {}, role: "owner" | "editor" | "viewer" = "owner") {
  const t = { ...LISBON, role };
  const m = mountTrips({ [VIEW]: view(t), ...routes }, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  return m;
}

async function openAndSave(user: Awaited<ReturnType<typeof mountTimeline>>["user"], name?: string) {
  await user.click(btn("Edit trip"));
  if (name !== undefined) {
    fillTrip({ name });
  }
  await user.click(btn("Save"));
}

// A stale save, then "Use theirs" in the conflict view (the dialog stays open until the choice).
async function saveThenUseTheirs(user: Awaited<ReturnType<typeof mountTimeline>>["user"]) {
  await openAndSave(user);
  await user.click(await screen.findByRole("button", { name: "Use theirs" }));
}

const region = () =>
  Array.from(document.querySelectorAll(".notice p"))
    .map((p) => p.textContent ?? "")
    .join("|");
const slot = () => screen.getByRole("dialog").querySelector('[role="alert"]')?.textContent ?? "";

describe("strand list", () => {
  const strand = (items: unknown[]) => () => json({ error: "dates_strand_items", items }, 409);
  const THREE = [
    { id: 1, title: "Walk", start_date: "2027-06-05", end_date: null },
    { id: 2, title: "Hotel", start_date: "2027-06-06", end_date: "2027-06-08" },
    { id: 3, title: "Dinner", start_date: "2027-06-07", end_date: "2027-06-07" },
  ];

  it("lists each plan with its date or range, wires the aria attributes and clears on a date edit", async () => {
    const { user } = await mountTimeline({ [PUT]: strand(THREE) });
    await user.click(btn("Edit trip"));
    fillTrip({ end: "2027-06-06" });
    await user.click(btn("Save"));
    const list = await screen.findByRole("list", { name: /plans fall outside/ });
    expect([...list.querySelectorAll("li")].map((n) => n.textContent).join("|")).toBe("Walk · Jun 5|Hotel · Jun 6 – 8|Dinner · Jun 7");
    expect(list.getAttribute("tabindex")).toBe("0");
    expect(list.getAttribute("aria-labelledby")).toBe("trip-alert");
    expect(document.getElementById("trip-alert")?.textContent?.startsWith("3 plans fall outside the new dates.")).toBe(true);
    for (const id of ["trip-start", "trip-end"]) {
      expect(attr(id, "aria-invalid")).toBe("true");
      expect(attr(id, "aria-describedby")).toBe(list.id);
    }
    fillTrip({ start: "2027-06-04" });
    expect(screen.queryByRole("list", { name: /plans fall outside/ }) === null).toBe(true);
    expect(attr("trip-start", "aria-invalid")).toBe("none");
    expect(attr("trip-end", "aria-invalid")).toBe("none");
    expect(attr("trip-end", "aria-describedby")).toBe("none");
  });

  it("a date edit on the end input also clears the list", async () => {
    const { user } = await mountTimeline({ [PUT]: strand(THREE) });
    await openAndSave(user);
    await screen.findByRole("list", { name: /plans fall outside/ });
    fillTrip({ end: "2027-06-09" });
    expect(document.getElementById("trip-strand") === null).toBe(true);
  });

  it("a plan and an idea with the same id both show, the idea as an Idea row with no duplicate keys", async () => {
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errors.push(String(a[0])));
    const body = () =>
      json(
        {
          error: "dates_strand_items",
          items: [THREE[0]],
          ideas: [
            { id: 1, title: "Fado night", day: "2027-06-06" },
            { id: 2, title: "Boat trip", day: null },
          ],
        },
        409,
      );
    const { user } = await mountTimeline({ [PUT]: body });
    await openAndSave(user);
    const list = await screen.findByRole("list", { name: /fall outside/ });
    expect([...list.querySelectorAll("li")].map((n) => n.textContent).join("|")).toBe(
      "Walk · Jun 5|Idea: Fado night · Jun 6|Idea: Boat trip",
    );
    expect(document.getElementById("trip-alert")?.textContent?.startsWith("1 plan and 2 ideas fall outside the new dates.")).toBe(true);
    expect(errors.filter((e) => e.includes("same key")).length).toBe(0);
    spy.mockRestore();
  });

  it("an ideas-only refusal shows the list and headline and marks and describes the date fields", async () => {
    const body = () => json({ error: "dates_strand_items", items: [], ideas: [{ id: 5, title: "Fado night", day: "2027-06-06" }] }, 409);
    const { user } = await mountTimeline({ [PUT]: body });
    await openAndSave(user);
    const list = await screen.findByRole("list", { name: /idea falls outside/ });
    expect([...list.querySelectorAll("li")].map((n) => n.textContent).join("|")).toBe("Idea: Fado night · Jun 6");
    expect(document.getElementById("trip-alert")?.textContent?.startsWith("1 idea falls outside the new dates.")).toBe(true);
    for (const id of ["trip-start", "trip-end"]) {
      expect(attr(id, "aria-invalid")).toBe("true");
      expect(attr(id, "aria-describedby")).toBe(list.id);
    }
  });

  it("a malformed idea entry still lists the plans", async () => {
    const body = () => json({ error: "dates_strand_items", items: [THREE[0]], ideas: [{ id: "x" }] }, 409);
    const { user } = await mountTimeline({ [PUT]: body });
    await openAndSave(user);
    const list = await screen.findByRole("list", { name: /plan falls outside/ });
    expect([...list.querySelectorAll("li")].map((n) => n.textContent).join("|")).toBe("Walk · Jun 5");
  });

  it("an empty items array shows the fallback text and no list", async () => {
    const { user } = await mountTimeline({ [PUT]: strand([]) });
    await openAndSave(user);
    await waitFor(() => expect(document.getElementById("trip-alert")?.textContent).toBe(failureText("dates_strand_items")));
    expect(document.getElementById("trip-strand") === null).toBe(true);
    expect(dialog() !== null).toBe(true);
  });
});

describe("close rule", () => {
  it.each([
    ["session failure", () => html(401)],
    ["rate_limited", () => json({ error: "rate_limited" }, 429)],
    ["unavailable", () => html(503)],
    ["invalid_name", () => json({ error: "invalid_name" }, 400)],
    ["strand refusal", () => json({ error: "dates_strand_items", items: [] }, 409)],
  ] as const)("a %s on edit keeps the dialog open, announces nothing and starts no refetch", async (_n, put) => {
    const { user } = await mountTimeline({ [PUT]: put });
    await openAndSave(user);
    await waitFor(() => expect(count(PUT)).toBe(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(dialog() !== null).toBe(true);
    expect(notice()).toBe("");
    expect(count(VIEW)).toBe(1);
  });

  it.each([
    ["session failure", () => html(401)],
    ["rate_limited", () => json({ error: "rate_limited" }, 429)],
    ["unavailable", () => html(503)],
  ] as const)("a %s on delete keeps the dialog open", async (_n, del) => {
    const { user } = await mountTimeline({ [DEL]: del });
    await user.click(btn("Edit trip"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await waitFor(() => expect(count(DEL)).toBe(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(dialog() !== null).toBe(true);
    expect(count(VIEW)).toBe(1);
  });

  it("a create failure on the list keeps the dialog open", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([]), "POST /api/trips": () => json({ error: "too_many_trips" }, 409) });
    await user.click(await screen.findByRole("button", { name: "Create a trip" }));
    fillTrip({ name: "X", start: "2027-02-01", end: "2027-02-02", zone: "Europe/Paris" });
    await user.click(btn("Create trip"));
    await screen.findByText(failureText("too_many_trips"), { selector: "p" });
    expect(dialog() !== null).toBe(true);
    expect(notice()).toBe("");
  });

  // A trip_not_found on the list's edit keeps the dialog (the lost flow, covered in TripTimeline.access.test.tsx).
  it("a 500 on the list's edit closes the dialog and announces the list wording", async () => {
    const list = trip({ id: 2, name: "Porto", version: 1 });
    const { user } = mountTrips({ "GET /api/trips": listOf([list]), "PUT /api/trips/2": failed });
    await user.click(await screen.findByRole("button", { name: "Edit Porto" }));
    await user.click(btn("Save"));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_REFRESHED));
    expect(dialog() === null).toBe(true);
  });

  it("a conflict on the list's edit keeps the dialog open on the conflict view", async () => {
    const list = trip({ id: 2, name: "Porto", version: 1 });
    const { user } = mountTrips({ "GET /api/trips": listOf([list]), "PUT /api/trips/2": conflict });
    await user.click(await screen.findByRole("button", { name: "Edit Porto" }));
    await user.click(btn("Save"));
    await screen.findByRole("heading", { level: 3, name: "Changed by someone else" });
    expect(dialog() !== null).toBe(true);
    expect(notice()).toBe("");
  });
});

describe("edit trip button", () => {
  it.each([
    ["owner", true],
    ["editor", true],
    ["viewer", false],
  ] as const)("%s: shown is %s", async (role, shown) => {
    await mountTimeline({}, role);
    expect(maybeBtn("Edit trip") !== null).toBe(shown);
  });

  it.each(["Cancel", "Escape"] as const)("%s returns focus to Edit trip", async (how) => {
    const { user } = await mountTimeline();
    await user.click(btn("Edit trip"));
    if (how === "Cancel") {
      await user.click(btn("Cancel"));
    } else {
      await user.keyboard("{Escape}");
    }
    await waitFor(() => expect(dialog() === null).toBe(true));
    expect(focusName()).toBe("Edit trip");
  });

  it("delete returns to the trips list and announces Trip deleted. once", async () => {
    const { user } = await mountTimeline({ [DEL]: () => new Response(null, { status: 204 }), "GET /api/trips": listOf([]) });
    const seen = watchNotices();
    await user.click(btn("Edit trip"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await screen.findByRole("heading", { level: 2, name: "Your trips" });
    expect(window.location.hash).toBe("#/trips");
    expect(notice()).toBe("Trip deleted.");
    expect(seen.join("|")).toBe("Trip deleted.");
    expect(count(VIEW)).toBe(1);
  });
});

describe("gone paths", () => {
  async function expectGone(seen: string[]) {
    await waitFor(() => expect(goneBlock()).toContain(MSG_TRIP_GONE));
    expect(goneBlock()).toContain("Back to your trips");
    expect(screen.getByRole("link", { name: "Back to your trips" }).getAttribute("href")).toBe("#/trips");
    expect(seen.length).toBe(0);
    expect(dialog() === null).toBe(true);
    expect(statusText()).toBe("");
    await waitFor(() => expect(focusName()).toBe(h2Text()));
  }

  // A write's 404 with the trip dialog open: the dialog stays with its input and the lost reason, nothing is announced,
  // and Close goes back to the trips list with the unshared message.
  it("a 404 on PUT keeps the dialog with the lost reason and Close goes to the trips list", async () => {
    const { user } = await mountTimeline({ [PUT]: gone, "GET /api/trips": listOf([]) });
    const seen = watchNotices();
    await openAndSave(user, "Lisbon 2");
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Lisbon 2");
    expect(btn("Save").getAttribute("aria-disabled")).toBe("true");
    expect(count(VIEW)).toBe(1);
    await user.click(btn("Close"));
    await user.click(btn("Discard"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(document.body.textContent?.includes(MSG_UNSHARED)).toBe(true));
    expect(seen.includes(MSG_TRIP_REFRESHED)).toBe(false);
  });

  it("a 404 on DELETE keeps the confirm view with the lost reason and Close goes to the trips list", async () => {
    const { user } = await mountTimeline({ [DEL]: gone, "GET /api/trips": listOf([]) });
    const seen = watchNotices();
    await user.click(btn("Edit trip"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(btn("Delete trip").getAttribute("aria-disabled")).toBe("true");
    expect(goneBlock()).toBe("");
    expect(seen.length).toBe(0);
    await user.click(btn("Cancel"));
    await user.click(btn("Close"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(document.body.textContent?.includes(MSG_UNSHARED)).toBe(true));
  });

  it("a 404 on the silent refetch", async () => {
    let n = 0;
    const { user } = await mountTimeline({ [PUT]: () => json({ trip: { ...LISBON, version: 4 } }), [VIEW]: () => (++n === 1 ? view()() : gone()) });
    const seen = watchNotices();
    await openAndSave(user);
    await expectGone(seen);
  });

  it("a 404 on the initial load", async () => {
    mountTrips({ [VIEW]: gone }, "#/trips/1");
    await waitFor(() => expect(goneBlock()).toContain(MSG_TRIP_GONE));
    expect(statusText()).toBe("");
    expect(notice()).toBe("");
  });
});

describe("saved", () => {
  it("patches the held trip before the refetch, never reverts it, announces once and focuses Edit trip", async () => {
    const gate = deferred();
    let n = 0;
    const saved = { ...LISBON, name: "Lisbon 2", version: 4 };
    const { user } = await mountTimeline({
      [PUT]: () => json({ trip: saved }),
      [VIEW]: () => {
        n += 1;
        return n === 1 ? view()() : gate.promise;
      },
    });
    const seen = watchNotices();
    await openAndSave(user, "Lisbon 2");
    await screen.findByRole("heading", { level: 2, name: "Lisbon 2" });
    expect(notice()).toBe("");
    // The refetch returns the older trip version with fresh items: the name stays, the items update.
    gate.resolve(viewJson({ trip: LISBON, items: [planItem({ id: 7, title: "Fado", start_date: "2027-06-05" })], types: [] }));
    await waitFor(() => expect(notice()).toBe("Trip saved."));
    expect(h2Text()).toBe("Lisbon 2");
    expect(screen.getByText("Fado", { selector: "h4", exact: false }) !== null).toBe(true);
    expect(seen.join("|")).toBe("Trip saved.");
    await waitFor(() => expect(focusName()).toBe("Edit trip"));
  });
});

describe("conflict and failed", () => {
  it("a conflict keeps the dialog open; Use theirs closes it, keeps the old view while the refetch is pending, then posts the kept-newer message once", async () => {
    const gate = deferred();
    let n = 0;
    const { user } = await mountTimeline({
      [PUT]: conflict,
      [VIEW]: () => (++n === 1 ? view()() : gate.promise),
    });
    const seen = watchNotices();
    await openAndSave(user);
    await screen.findByRole("heading", { level: 3, name: "Changed by someone else" });
    expect(count(VIEW)).toBe(1);
    expect(dialog() !== null).toBe(true);
    expect(focusName()).toBe("Changed by someone else");
    expect(slot()).toBe("Your changes are kept. Choose Keep mine to save them over theirs, or Use theirs to drop them.");
    await user.keyboard("{Escape}");
    expect(dialog() !== null).toBe(true);
    await user.click(btn("Use theirs"));
    await waitFor(() => expect(count(VIEW)).toBe(2));
    expect(count(PUT)).toBe(1);
    expect(dialog() === null).toBe(true);
    expect(h2Text()).toBe("Lisbon");
    expect(notice()).toBe("");
    gate.resolve(viewJson({ trip: { ...LISBON, version: 5 }, items: [], types: [] }));
    await waitFor(() => expect(notice()).toBe("Kept the newer version of Lisbon."));
    expect(seen.join("|")).toBe("Kept the newer version of Lisbon.");
    expect(region()).toBe("Kept the newer version of Lisbon.");
  });

  it("Keep mine with a readable current sends the newer version; a null current reloads the trip first", async () => {
    let puts = 0;
    const newer = { ...LISBON, name: "Lisbon (new)", version: 7 };
    const { user } = await mountTimeline({
      [PUT]: () => (++puts === 1 ? json({ error: "version_conflict", current: newer }, 409) : puts === 2 ? conflict() : json({ trip: { ...LISBON, version: 9 } })),
    });
    await openAndSave(user, "Lisbon, extended");
    await screen.findByRole("table");
    await user.click(btn("Keep mine"));
    await waitFor(() => expect(count(PUT)).toBe(2));
    expect(bodyOf(PUT, 1)).toMatchObject({ name: "Lisbon, extended", version: 7 });
    // The second conflict has no readable current: the table goes and Keep mine refetches the trip first.
    await waitFor(() => expect(screen.queryByRole("table") === null).toBe(true));
    const views = count(VIEW);
    await user.click(btn("Keep mine"));
    await waitFor(() => expect(count(PUT)).toBe(3));
    expect(count(VIEW)).toBeGreaterThan(views);
    expect(bodyOf(PUT, 2)).toMatchObject({ name: "Lisbon, extended", version: 3 });
  });

  it("a reload answering trip_not_found on Keep mine keeps the conflict view with the lost reason and Keep mine disabled", async () => {
    let n = 0;
    const { user } = await mountTimeline({ [PUT]: conflict, [VIEW]: () => (++n === 1 ? view()() : gone()) });
    await openAndSave(user);
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(goneBlock()).toBe("");
    expect(dialog() !== null).toBe(true);
    expect(btn("Keep mine").getAttribute("aria-disabled")).toBe("true");
    expect(btn("Use theirs").getAttribute("aria-disabled")).toBe(null);
  });

  it("Keep it after a delete conflict closes and posts Kept <name>. after the refetch", async () => {
    const newer = { ...LISBON, version: 8 };
    const { user } = await mountTimeline({ [DEL]: () => json({ error: "version_conflict", current: newer }, 409) });
    await user.click(btn("Edit trip"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await screen.findByRole("heading", { level: 3, name: "Changed by someone else" });
    expect(slot()).toBe("Choose Delete anyway to delete the newer version, or Keep it.");
    await user.click(btn("Keep it"));
    await waitFor(() => expect(notice()).toBe("Kept Lisbon."));
    expect(count(DEL)).toBe(1);
    expect(dialog() === null).toBe(true);
    expect(region()).toBe("Kept Lisbon.");
  });

  it("Delete anyway sends the newer version and navigates to the list", async () => {
    const newer = { ...LISBON, version: 8 };
    let dels = 0;
    const { user } = await mountTimeline({
      [DEL]: () => (++dels === 1 ? json({ error: "version_conflict", current: newer }, 409) : new Response(null, { status: 204 })),
      "GET /api/trips": listOf([]),
    });
    await user.click(btn("Edit trip"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await user.click(await screen.findByRole("button", { name: "Delete anyway" }));
    await screen.findByRole("heading", { level: 2, name: "Your trips" });
    expect(bodyOf(DEL, 1)).toMatchObject({ version: 8 });
    expect(notice()).toBe("Trip deleted.");
  });

  it("a typed edit asks Discard changes? on Cancel and Escape, and Discard returns focus to Edit trip", async () => {
    const { user } = await mountTimeline();
    await user.click(btn("Edit trip"));
    fillTrip({ name: "Lisbon!" });
    await user.keyboard("{Escape}");
    expect(focusName()).toBe("Keep editing");
    await user.click(btn("Keep editing"));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Lisbon!");
    await user.click(btn("Cancel"));
    await user.click(btn("Discard"));
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("Edit trip");
  });

  it("a 500 PUT announces MSG_TRIP_SAVE_FAILED once", async () => {
    const { user } = await mountTimeline({ [PUT]: failed });
    const seen = watchNotices();
    await openAndSave(user);
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_SAVE_FAILED));
    expect(seen.join("|")).toBe(MSG_TRIP_SAVE_FAILED);
  });

  it("a 500 DELETE announces MSG_TRIP_DELETE_FAILED once", async () => {
    const { user } = await mountTimeline({ [DEL]: failed });
    const seen = watchNotices();
    await user.click(btn("Edit trip"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_DELETE_FAILED));
    expect(seen.join("|")).toBe(MSG_TRIP_DELETE_FAILED);
  });

  it("Keep it after a delete conflict recovers through Try again and posts the kept message once", async () => {
    let n = 0;
    const { user } = await mountTimeline({ [DEL]: conflict, [VIEW]: () => (++n === 2 ? html(503) : view()()) });
    const seen = watchNotices();
    await user.click(btn("Edit trip"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await user.click(await screen.findByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(statusText()).toBe(MSG_TRIP_CONFLICT_REFRESH_FAILED));
    await user.click(btn("Try again"));
    await waitFor(() => expect(notice()).toBe("Kept Lisbon."));
    expect(seen.join("|")).toBe("Kept Lisbon.");
  });
});

describe("refresh failure and Try again", () => {
  const CASES = [
    ["saved edit", MSG_TRIP_SAVED_REFRESH_FAILED, "Trip saved.", () => json({ trip: { ...LISBON, version: 4 } }), "edit"],
    ["use theirs", MSG_TRIP_CONFLICT_REFRESH_FAILED, "Kept the newer version of Lisbon.", conflict, "theirs"],
    ["failed edit", MSG_TRIP_SAVE_FAILED_REFRESH_FAILED, MSG_TRIP_SAVE_FAILED, failed, "edit"],
    ["failed delete", MSG_TRIP_DELETE_FAILED_REFRESH_FAILED, MSG_TRIP_DELETE_FAILED, failed, "delete"],
  ] as const;

  async function write(user: Awaited<ReturnType<typeof mountTimeline>>["user"], kind: "edit" | "delete" | "theirs") {
    if (kind === "edit") {
      await openAndSave(user);
      return;
    }
    if (kind === "theirs") {
      await saveThenUseTheirs(user);
      return;
    }
    await user.click(btn("Edit trip"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
  }

  it.each(CASES)("%s: failed refetch keeps the view with the line and Try again, announces nothing, and Try again keeps the outcome", async (_n, line, msg, put, kind) => {
    let n = 0;
    let pending = deferred();
    const { user } = await mountTimeline({
      [PUT]: put,
      [DEL]: put,
      [VIEW]: () => {
        n += 1;
        if (n === 1) {
          return view()();
        }
        return n === 2 ? html(503) : pending.promise;
      },
    });
    const seen = watchNotices();
    await write(user, kind);
    await waitFor(() => expect(statusText()).toBe(line));
    expect(h2Text()).toBe("Lisbon");
    expect(document.querySelector("main .alert") === null).toBe(true);
    expect(seen.length).toBe(0);
    expect(maybeBtn("Try again") !== null).toBe(true);
    // Try again: Retrying… with aria-busy, still enabled and focused.
    await user.click(btn("Try again"));
    await waitFor(() => expect(statusText()).toBe("Retrying…"));
    expect(btn("Try again").getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement === btn("Try again")).toBe(true);
    pending.resolve(viewJson({ trip: { ...LISBON, version: 9 }, items: [], types: [] }));
    await waitFor(() => expect(notice()).toBe(msg));
    expect(statusText()).toBe("");
    expect(maybeBtn("Try again") === null).toBe(true);
    expect(seen.join("|")).toBe(msg);
    await waitFor(() => expect(focusName()).toBe("Edit trip"));
  });

  it("a repeat failure sets the line back with focus still on the button", async () => {
    let n = 0;
    const { user } = await mountTimeline({ [PUT]: failed, [VIEW]: () => (++n === 1 ? view()() : html(503)) });
    await openAndSave(user);
    await waitFor(() => expect(statusText()).toBe(MSG_TRIP_SAVE_FAILED_REFRESH_FAILED));
    await user.click(btn("Try again"));
    await waitFor(() => expect(count(VIEW)).toBe(3));
    await waitFor(() => expect(statusText()).toBe(MSG_TRIP_SAVE_FAILED_REFRESH_FAILED));
    expect(document.activeElement === btn("Try again")).toBe(true);
  });

  it("Try again returning 404 shows the gone block, empty region and nothing announced", async () => {
    let n = 0;
    const { user } = await mountTimeline({ [PUT]: failed, [VIEW]: () => (++n === 1 ? view()() : n === 2 ? html(503) : gone()) });
    const seen = watchNotices();
    await openAndSave(user);
    await waitFor(() => expect(statusText()).toBe(MSG_TRIP_SAVE_FAILED_REFRESH_FAILED));
    await user.click(btn("Try again"));
    await waitFor(() => expect(goneBlock()).toContain(MSG_TRIP_GONE));
    expect(statusText()).toBe("");
    expect(seen.length).toBe(0);
  });

  it("Try again hitting a session failure empties the region, announces the no-refresh text and disables Edit trip", async () => {
    let n = 0;
    const { user } = await mountTimeline({ [PUT]: failed, [VIEW]: () => (++n === 1 ? view()() : n === 2 ? html(503) : html(401)) });
    const seen = watchNotices();
    await openAndSave(user);
    await waitFor(() => expect(statusText()).toBe(MSG_TRIP_SAVE_FAILED_REFRESH_FAILED));
    await user.click(btn("Try again"));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_SAVE_FAILED_NOT_REFRESHED));
    expect(statusText()).toBe("");
    expect(maybeBtn("Try again") === null).toBe(true);
    expect(seen.join("|")).toBe(MSG_TRIP_SAVE_FAILED_NOT_REFRESHED);
    expect(btn("Edit trip").getAttribute("aria-disabled")).toBe("true");
  });
});

describe("session failure in the silent refetch", () => {
  it.each([
    ["saved edit", () => json({ trip: { ...LISBON, version: 4 } }), "Trip saved.", "edit"],
    ["use theirs", conflict, MSG_TRIP_CONFLICT_NOT_REFRESHED, "theirs"],
    ["failed edit", failed, MSG_TRIP_SAVE_FAILED_NOT_REFRESHED, "edit"],
    ["failed delete", failed, MSG_TRIP_DELETE_FAILED_NOT_REFRESHED, "delete"],
  ] as const)("%s keeps the view, shows no status and announces only the no-refresh text", async (_n, put, msg, kind) => {
    let n = 0;
    const { user } = await mountTimeline({ [PUT]: put, [DEL]: put, [VIEW]: () => (++n === 1 ? view()() : html(401)) });
    const seen = watchNotices();
    if (kind === "edit") {
      await openAndSave(user);
    } else if (kind === "theirs") {
      await saveThenUseTheirs(user);
    } else {
      await user.click(btn("Edit trip"));
      await user.click(btn("Delete trip…"));
      await user.click(btn("Delete trip"));
    }
    await waitFor(() => expect(notice()).toBe(msg));
    expect(seen.join("|")).toBe(msg);
    expect(statusText()).toBe("");
    expect(maybeBtn("Try again") === null).toBe(true);
    expect(h2Text()).toBe("Lisbon");
    expect(btn("Edit trip").getAttribute("aria-disabled")).toBe("true");
  });

  it("empties a refetch failure line left by an earlier write", async () => {
    let n = 0;
    const { user } = await mountTimeline({ [PUT]: failed, [VIEW]: () => (++n === 1 ? view()() : n === 2 ? html(503) : html(401)) });
    await openAndSave(user);
    await waitFor(() => expect(statusText()).toBe(MSG_TRIP_SAVE_FAILED_REFRESH_FAILED));
    await user.click(btn("Edit trip"));
    await user.click(btn("Save"));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_SAVE_FAILED_NOT_REFRESHED));
    expect(statusText()).toBe("");
    expect(maybeBtn("Try again") === null).toBe(true);
  });
});

describe("viewer downgrade and stale fetches", () => {
  it("a save whose refetch returns role viewer removes Edit trip and focuses the h2", async () => {
    let n = 0;
    const { user } = await mountTimeline({
      [PUT]: () => json({ trip: { ...LISBON, version: 4 } }),
      [VIEW]: () => (++n === 1 ? view()() : view({ ...LISBON, version: 4, role: "viewer" })()),
    });
    await openAndSave(user);
    await waitFor(() => expect(maybeBtn("Edit trip") === null).toBe(true));
    await waitFor(() => expect(focusName()).toBe("Lisbon"));
  });

  it("a Use theirs whose refetch returns role viewer removes Edit trip and focuses the h2", async () => {
    let n = 0;
    const { user } = await mountTimeline({
      [PUT]: conflict,
      [VIEW]: () => (++n === 1 ? view()() : view({ ...LISBON, version: 4, role: "viewer" })()),
    });
    await saveThenUseTheirs(user);
    await waitFor(() => expect(maybeBtn("Edit trip") === null).toBe(true));
    await waitFor(() => expect(focusName()).toBe("Lisbon"));
  });

  it("an overtaken refetch that ends in a session failure announces nothing and keeps the outcome for the newer fetch", async () => {
    const first = deferred();
    const second = deferred();
    let n = 0;
    const { user } = await mountTimeline({
      [PUT]: () => json({ trip: { ...LISBON, version: 4 } }),
      [VIEW]: () => {
        n += 1;
        if (n === 1) {
          return view()();
        }
        return n === 2 ? first.promise : second.promise;
      },
    });
    const seen = watchNotices();
    await openAndSave(user);
    await waitFor(() => expect(count(VIEW)).toBe(2));
    await user.click(btn("Edit trip"));
    await user.click(btn("Save"));
    await waitFor(() => expect(count(VIEW)).toBe(3));
    first.resolve(html(401));
    await new Promise((r) => setTimeout(r, 30));
    expect(seen.length).toBe(0);
    second.resolve(viewJson({ trip: { ...LISBON, version: 5 }, items: [], types: [] }));
    await waitFor(() => expect(notice()).toBe("Trip saved."));
    expect(seen.join("|")).toBe("Trip saved.");
  });

  it("a gone result while an earlier refetch is in flight is not painted over by that refetch", async () => {
    const gate = deferred();
    let n = 0;
    const { user } = await mountTimeline({
      [PUT]: () => (count(PUT) === 1 ? json({ trip: { ...LISBON, version: 4 } }) : gone()),
      [VIEW]: () => (++n === 1 ? view()() : gate.promise),
    });
    await openAndSave(user);
    await waitFor(() => expect(count(VIEW)).toBe(2));
    await user.click(btn("Edit trip"));
    await user.click(btn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    gate.resolve(viewJson({ trip: { ...LISBON, version: 4 }, items: [], types: [] }));
    await new Promise((r) => setTimeout(r, 30));
    // The stale refetch neither paints a result nor brings back the outcome message: the dialog keeps its lost reason.
    expect(slot()).toBe(MSG_LOST_REASON);
    expect(goneBlock()).toBe("");
    expect(notice()).toBe("");
  });

  it("a save's refetch overtaken by a newer fetch announces once across both settles", async () => {
    const first = deferred();
    const second = deferred();
    let n = 0;
    const { user } = await mountTimeline({
      [PUT]: () => json({ trip: { ...LISBON, version: 4 } }),
      [VIEW]: () => {
        n += 1;
        if (n === 1) {
          return view()();
        }
        return n === 2 ? first.promise : second.promise;
      },
    });
    const seen = watchNotices();
    await openAndSave(user);
    await waitFor(() => expect(count(VIEW)).toBe(2));
    // A second write starts a newer refetch before the first settles.
    await user.click(btn("Edit trip"));
    await user.click(btn("Save"));
    await waitFor(() => expect(count(VIEW)).toBe(3));
    first.resolve(viewJson({ trip: { ...LISBON, version: 4 }, items: [], types: [] }));
    await new Promise((r) => setTimeout(r, 30));
    expect(seen.length).toBe(0);
    second.resolve(viewJson({ trip: { ...LISBON, version: 5 }, items: [], types: [] }));
    await waitFor(() => expect(notice()).toBe("Trip saved."));
    expect(seen.join("|")).toBe("Trip saved.");
  });

  it("unmounting before the refetch settles leaves focus and the announcer alone", async () => {
    const gate = deferred();
    let n = 0;
    const { user } = await mountTimeline({
      [PUT]: () => json({ trip: { ...LISBON, version: 4 } }),
      [VIEW]: () => (++n === 1 ? view()() : gate.promise),
      "GET /api/trips": listOf([]),
    });
    await openAndSave(user);
    await waitFor(() => expect(count(VIEW)).toBe(2));
    window.location.hash = "#/trips";
    await screen.findByRole("heading", { level: 2, name: "Your trips" });
    const before = focusName();
    gate.resolve(viewJson({ trip: { ...LISBON, version: 4 }, items: [], types: [] }));
    await new Promise((r) => setTimeout(r, 30));
    expect(focusName()).toBe(before);
    expect(notice()).toBe("");
  });

  it("reopening the dialog before the refetch resolves causes no focus change when it settles", async () => {
    const gate = deferred();
    let n = 0;
    const { user } = await mountTimeline({
      [PUT]: () => json({ trip: { ...LISBON, version: 4 } }),
      [VIEW]: () => (++n === 1 ? view()() : gate.promise),
    });
    await openAndSave(user);
    await waitFor(() => expect(count(VIEW)).toBe(2));
    await user.click(btn("Edit trip"));
    const before = focusName();
    gate.resolve(viewJson({ trip: { ...LISBON, version: 4 }, items: [], types: [] }));
    // The reopened dialog is not the one that started the write: the message goes to the region only, unannounced.
    await waitFor(() => expect(region()).toBe("Trip saved."));
    expect(notice()).toBe("");
    expect(dialog() !== null).toBe(true);
    expect(focusName()).toBe(before);
  });
});
