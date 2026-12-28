import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  failureText,
  MSG_TRIP_CONFLICT_NOT_REFRESHED,
  MSG_TRIP_CONFLICT_REFRESH_FAILED,
  MSG_TRIP_DELETE_FAILED,
  MSG_TRIP_DELETE_FAILED_NOT_REFRESHED,
  MSG_TRIP_DELETE_FAILED_REFRESH_FAILED,
  MSG_TRIP_GONE,
  MSG_TRIP_REFRESHED,
  MSG_TRIP_SAVE_FAILED,
  MSG_TRIP_SAVE_FAILED_NOT_REFRESHED,
  MSG_TRIP_SAVE_FAILED_REFRESH_FAILED,
  MSG_TRIP_SAVED_REFRESH_FAILED,
} from "./messages";
import {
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

  it.each([
    ["500", failed],
    ["conflict", conflict],
    ["trip_not_found", gone],
  ] as const)("a %s on the list's edit closes the dialog and announces the list wording", async (n, put) => {
    const list = trip({ id: 2, name: "Porto", version: 1 });
    const { user } = mountTrips({ "GET /api/trips": listOf([list]), "PUT /api/trips/2": put });
    await user.click(await screen.findByRole("button", { name: "Edit Porto" }));
    await user.click(btn("Save"));
    const want = n === "conflict" ? failureText("version_conflict") : MSG_TRIP_REFRESHED;
    await waitFor(() => expect(notice()).toBe(want));
    expect(dialog() === null).toBe(true);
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

  it("a 404 on PUT", async () => {
    const { user } = await mountTimeline({ [PUT]: gone });
    const seen = watchNotices();
    await openAndSave(user);
    await expectGone(seen);
    expect(count(VIEW)).toBe(1);
  });

  it("a 404 on DELETE", async () => {
    const { user } = await mountTimeline({ [DEL]: gone });
    const seen = watchNotices();
    await user.click(btn("Edit trip"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await expectGone(seen);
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
  it("a conflict keeps the old view while the refetch is pending, then announces the neutral text once", async () => {
    const gate = deferred();
    let n = 0;
    const { user } = await mountTimeline({
      [PUT]: conflict,
      [VIEW]: () => (++n === 1 ? view()() : gate.promise),
    });
    const seen = watchNotices();
    await openAndSave(user);
    await waitFor(() => expect(count(VIEW)).toBe(2));
    expect(dialog() === null).toBe(true);
    expect(h2Text()).toBe("Lisbon");
    expect(notice()).toBe("");
    gate.resolve(viewJson({ trip: { ...LISBON, version: 5 }, items: [], types: [] }));
    await waitFor(() => expect(notice()).toBe(failureText("version_conflict")));
    expect(seen.join("|")).toBe(failureText("version_conflict"));
    expect(failureText("version_conflict")).toBe("This trip was changed somewhere else. It has been refreshed; try again.");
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

  it("a DELETE version_conflict recovers through Try again and announces the conflict text once", async () => {
    let n = 0;
    const { user } = await mountTimeline({ [DEL]: conflict, [VIEW]: () => (++n === 2 ? html(503) : view()()) });
    const seen = watchNotices();
    await user.click(btn("Edit trip"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await waitFor(() => expect(statusText()).toBe(MSG_TRIP_CONFLICT_REFRESH_FAILED));
    await user.click(btn("Try again"));
    await waitFor(() => expect(notice()).toBe(failureText("version_conflict")));
    expect(seen.join("|")).toBe(failureText("version_conflict"));
  });
});

describe("refresh failure and Try again", () => {
  const CASES = [
    ["saved edit", MSG_TRIP_SAVED_REFRESH_FAILED, "Trip saved.", () => json({ trip: { ...LISBON, version: 4 } }), "edit"],
    ["conflict", MSG_TRIP_CONFLICT_REFRESH_FAILED, failureText("version_conflict"), conflict, "edit"],
    ["failed edit", MSG_TRIP_SAVE_FAILED_REFRESH_FAILED, MSG_TRIP_SAVE_FAILED, failed, "edit"],
    ["failed delete", MSG_TRIP_DELETE_FAILED_REFRESH_FAILED, MSG_TRIP_DELETE_FAILED, failed, "delete"],
  ] as const;

  async function write(user: Awaited<ReturnType<typeof mountTimeline>>["user"], kind: "edit" | "delete") {
    if (kind === "edit") {
      await openAndSave(user);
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
    ["conflict", conflict, MSG_TRIP_CONFLICT_NOT_REFRESHED, "edit"],
    ["failed edit", failed, MSG_TRIP_SAVE_FAILED_NOT_REFRESHED, "edit"],
    ["failed delete", failed, MSG_TRIP_DELETE_FAILED_NOT_REFRESHED, "delete"],
  ] as const)("%s keeps the view, shows no status and announces only the no-refresh text", async (_n, put, msg, kind) => {
    let n = 0;
    const { user } = await mountTimeline({ [PUT]: put, [DEL]: put, [VIEW]: () => (++n === 1 ? view()() : html(401)) });
    const seen = watchNotices();
    if (kind === "edit") {
      await openAndSave(user);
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

  it("a conflict whose refetch returns role viewer removes Edit trip and focuses the h2", async () => {
    let n = 0;
    const { user } = await mountTimeline({
      [PUT]: conflict,
      [VIEW]: () => (++n === 1 ? view()() : view({ ...LISBON, version: 4, role: "viewer" })()),
    });
    await openAndSave(user);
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
    await waitFor(() => expect(goneBlock()).toContain(MSG_TRIP_GONE));
    gate.resolve(viewJson({ trip: { ...LISBON, version: 4 }, items: [], types: [] }));
    await new Promise((r) => setTimeout(r, 30));
    expect(goneBlock()).toContain(MSG_TRIP_GONE);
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
    await waitFor(() => expect(notice()).toBe("Trip saved."));
    expect(dialog() !== null).toBe(true);
    expect(focusName()).toBe(before);
  });
});
