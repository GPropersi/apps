import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiContext } from "./apiContext";
import type { Api } from "./apiContext";
import {
  failureText,
  MSG_LOST_REASON,
  MSG_SIGN_IN_AGAIN,
  MSG_TRIP_CONFLICT_NOT_REFRESHED,
  MSG_TRIP_CONFLICT_REFRESH_FAILED,
  MSG_TRIP_REFRESHED,
  MSG_UNAVAILABLE,
  MSG_UNSHARED,
} from "./messages";
import { TripsList } from "./TripsList";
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
  rec,
  trip,
  viewJson,
} from "./tripsTestKit";

// Fixed "today": 2026-12-27 (local). Only Date is faked so waitFor and user-event keep working.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 27, 12, 0, 0));
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-palette");
  window.location.hash = "";
});

const NOW = trip({ id: 1, name: "Lisbon with the cousins", start_date: "2026-12-24", end_date: "2026-12-30", time_zone: "Europe/Lisbon" });
const SOON = trip({ id: 2, name: "Ski week", start_date: "2027-01-03", end_date: "2027-01-05" });
const FAR = trip({ id: 3, name: "Grandma's 90th", start_date: "2027-06-05", end_date: "2027-06-09", role: "viewer", time_zone: "America/Chicago" });
const PAST = trip({ id: 4, name: "Yosemite camping", start_date: "2026-08-10", end_date: "2026-08-14", role: "editor" });

const EXPIRED_WITH_DIALOG = "Sign in again in another tab, then try again; reloading loses what you typed.";
const slot = () => screen.getByRole("dialog").querySelector('[role="alert"]')?.textContent ?? "";
const region = () => Array.from(document.querySelectorAll(".notice p")).map((p) => p.textContent ?? "").join("|");

const rowText = (name: string) => screen.getByText(name).closest("li")?.textContent ?? "";

describe("states", () => {
  it("shows a Loading trips status with skeletons and no New trip, then the rows", async () => {
    const gate = deferred();
    mountTrips({ "GET /api/trips": () => gate.promise });
    const status = await screen.findByText("Loading trips…");
    expect(status.getAttribute("role")).toBe("status");
    expect(document.querySelectorAll("ul.skeletons .skeleton").length).toBe(3);
    expect(maybeBtn("New trip") === null).toBe(true);
    gate.resolve(json({ trips: [SOON] }));
    await screen.findByText("Ski week");
    expect(maybeBtn("New trip") !== null).toBe(true);
  });

  it("empty: copy and a Create a trip button, no New trip", async () => {
    mountTrips({ "GET /api/trips": listOf([]) });
    await screen.findByText("No trips yet.");
    expect(screen.getByText("Plan your first trip and share it with the people coming.")).toBeInTheDocument();
    expect(maybeBtn("Create a trip") !== null).toBe(true);
    expect(maybeBtn("New trip") === null).toBe(true);
  });

  it("error: alert with the failure message and Try again, which refetches and focuses the heading", async () => {
    let n = 0;
    const { user } = mountTrips({ "GET /api/trips": () => (++n === 1 ? html(503) : json({ trips: [SOON] })) });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(`Couldn't load your trips. ${MSG_UNAVAILABLE}Try again`);
    expect(maybeBtn("New trip") === null).toBe(true);
    await user.click(btn("Try again"));
    await screen.findByText("Ski week");
    await waitFor(() => expect(focusName()).toBe("Your trips"));
    expect(count("GET /api/trips")).toBe(2);
  });

  it("a failed retry shows the error block again and focuses the heading", async () => {
    const { user } = mountTrips({ "GET /api/trips": () => html(503) });
    await screen.findByRole("alert");
    await user.click(btn("Try again"));
    await waitFor(() => expect(count("GET /api/trips")).toBe(2));
    await screen.findByRole("alert");
    await waitFor(() => expect(focusName()).toBe("Your trips"));
  });

  it("a session failure on the initial read shows App's banner and the placeholder, not a list error", async () => {
    mountTrips({ "GET /api/trips": () => html(401) });
    await screen.findByText("Your sign-in has expired.");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    const status = screen.getByText("Your trips are unavailable until you reload.");
    expect(status.className).toBe("status");
    expect(screen.queryByText("Couldn't load your trips.", { exact: false }) === null).toBe(true);
    expect(maybeBtn("New trip") === null && maybeBtn("Try again") === null && maybeBtn("Create a trip") === null).toBe(true);
    await waitFor(() => expect(focusName()).toBe("Reload"));
  });

  it("a session failure while Try again is loading leaves focus to the Reload effect", async () => {
    let n = 0;
    const { user } = mountTrips({ "GET /api/trips": () => (++n === 1 ? html(503) : html(401)) });
    await screen.findByRole("alert");
    await user.click(btn("Try again"));
    await screen.findByText("Your sign-in has expired.");
    await waitFor(() => expect(focusName()).toBe("Reload"));
  });
});

describe("grouping, chips and roles", () => {
  it("groups by the end date and shows the count, dates, days, zone and chips", async () => {
    mountTrips({ "GET /api/trips": listOf([PAST, NOW, SOON, FAR]) });
    await screen.findByText("Ski week");
    expect(screen.getByText("4 trips")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "Now and coming up" })).toBeInTheDocument();
    expect(rowText("Lisbon with the cousins")).toBe("Lisbon with the cousinsDec 24 – 30 · 7 days · Europe/LisbonNowEdit");
    expect(rowText("Ski week")).toBe("Ski weekJan 3 – 5, 2027 · 3 days · Pacific Time (Los Angeles)in 7 daysEdit");
    expect(rowText("Grandma's 90th")).toBe("Grandma's 90thJun 5 – 9, 2027 · 5 days · Central Time (Chicago)in 5 monthsViewer");
    expect(screen.getByText("Past · 1").tagName).toBe("SUMMARY");
    expect(screen.getByText("Past · 1").closest("details")?.hasAttribute("open")).toBe(false);
    expect(rowText("Yosemite camping")).toBe("Yosemite campingAug 10 – 14 · 5 days · Pacific Time (Los Angeles)EndedEditorEdit");
  });

  it("a single trip reads 1 trip", async () => {
    mountTrips({ "GET /api/trips": listOf([SOON]) });
    await screen.findByText("1 trip");
  });

  it("the tile tint is id % 6", async () => {
    mountTrips({ "GET /api/trips": listOf([SOON, trip({ id: 7, name: "Seven" })]) });
    await screen.findByText("Seven");
    expect(screen.getByText("Ski week").closest("li")?.querySelector(".tile")?.className).toBe("tile tint2");
    expect(screen.getByText("Seven").closest("li")?.querySelector(".tile")?.className).toBe("tile tint1");
  });

  it("owner and editor get Edit; a viewer and an unknown role get none and read Viewer", async () => {
    const odd = { ...trip({ id: 9, name: "Odd role" }), role: "admin" };
    mountTrips({ "GET /api/trips": listOf([NOW, PAST, FAR, odd]) });
    await screen.findByText("Odd role");
    expect(maybeBtn("Edit Lisbon with the cousins") !== null).toBe(true);
    expect(maybeBtn("Edit Yosemite camping") !== null).toBe(true);
    expect(maybeBtn("Edit Grandma's 90th") === null).toBe(true);
    expect(maybeBtn("Edit Odd role") === null).toBe(true);
    expect(rowText("Odd role").includes("Viewer")).toBe(true);
  });

  it("only Past trips: No upcoming trips. shows above the Past group", async () => {
    mountTrips({ "GET /api/trips": listOf([PAST]) });
    await screen.findByText("No upcoming trips.");
    expect(screen.queryByRole("heading", { level: 3, name: "Now and coming up" }) === null).toBe(true);
    expect(screen.getByText("Past · 1")).toBeInTheDocument();
  });

  it.each(["focus", "visibilitychange"])("moving Date past midnight then %s updates the chips", async (eventName) => {
    mountTrips({ "GET /api/trips": listOf([NOW]) });
    await screen.findByText("Lisbon with the cousins");
    expect(rowText("Lisbon with the cousins").includes("Now")).toBe(true);
    vi.setSystemTime(new Date(2026, 11, 31, 0, 5, 0));
    act(() => {
      if (eventName === "focus") {
        window.dispatchEvent(new Event("focus"));
      } else {
        document.dispatchEvent(new Event("visibilitychange"));
      }
    });
    await waitFor(() => expect(rowText("Lisbon with the cousins").includes("Ended")).toBe(true));
    expect(screen.getByText("Past · 1")).toBeInTheDocument();
  });
});

describe("writes and focus", () => {
  it("create sends the four fields, shows the row, announces and focuses the row's Edit button", async () => {
    const created = trip({ id: 50, name: "Paris", start_date: "2027-03-01", end_date: "2027-03-04", time_zone: "Europe/Paris" });
    const { user } = mountTrips({ "GET /api/trips": listOf([SOON]), "POST /api/trips": () => json({ trip: created }, 201) });
    await screen.findByText("Ski week");
    await user.click(btn("New trip"));
    fillTrip({ name: "Paris", start: "2027-03-01", end: "2027-03-04", zone: "Europe/Paris" });
    await user.click(btn("Create trip"));
    await screen.findByText("Paris");
    expect(bodyOf("POST /api/trips")).toEqual({ name: "Paris", start_date: "2027-03-01", end_date: "2027-03-04", time_zone: "Europe/Paris" });
    expect(dialog() === null).toBe(true);
    expect(notice()).toBe("Trip created.");
    expect(focusName()).toBe("Edit Paris");
    expect(count("GET /api/trips")).toBe(1);
  });

  it("edit sends the version and the new values, re-sorts and announces Trip saved.", async () => {
    const saved = { ...SOON, name: "Ski week 2", start_date: "2026-12-29", end_date: "2027-01-02", version: 2 };
    const { user } = mountTrips({ "GET /api/trips": listOf([NOW, SOON]), "PUT /api/trips/2": () => json({ trip: saved }) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    fillTrip({ name: "Ski week 2", start: "2026-12-29", end: "2027-01-02" });
    await user.click(btn("Save"));
    await screen.findByText("Ski week 2");
    expect(bodyOf("PUT /api/trips/2")).toEqual({
      name: "Ski week 2",
      start_date: "2026-12-29",
      end_date: "2027-01-02",
      time_zone: "America/Los_Angeles",
      version: 1,
    });
    expect(notice()).toBe("Trip saved.");
    expect(focusName()).toBe("Edit Ski week 2");
  });

  it("an edit that moves a trip into the closed Past group opens it and focuses the row's Edit button", async () => {
    const saved = { ...SOON, start_date: "2026-11-01", end_date: "2026-11-03", version: 2 };
    const { user } = mountTrips({ "GET /api/trips": listOf([NOW, SOON]), "PUT /api/trips/2": () => json({ trip: saved }) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    fillTrip({ start: "2026-11-01", end: "2026-11-03" });
    await user.click(btn("Save"));
    await screen.findByText("Past · 1");
    await waitFor(() => expect(focusName()).toBe("Edit Ski week"));
    expect(screen.getByText("Past · 1").closest("details")?.hasAttribute("open")).toBe(true);
  });

  it("delete: the confirm view opens on Cancel, Cancel returns to Delete trip…, Delete sends the version", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([NOW, SOON]), "DELETE /api/trips/2": () => new Response(null, { status: 204 }) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    expect(screen.getByRole("dialog", { name: "Edit trip" })).toBeInTheDocument();
    await user.click(btn("Delete trip…"));
    expect(screen.getByRole("dialog", { name: "Delete Ski week?" })).toBeInTheDocument();
    expect(focusName()).toBe("Cancel");
    expect(
      screen.getByText("This removes the trip and everything on it for everyone it's shared with. It can't be undone."),
    ).toBeInTheDocument();
    await user.click(btn("Cancel"));
    expect(screen.getByRole("dialog", { name: "Edit trip" })).toBeInTheDocument();
    expect(focusName()).toBe("Delete trip…");
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await waitFor(() => expect(screen.queryByText("Ski week") === null).toBe(true));
    expect(bodyOf("DELETE /api/trips/2")).toEqual({ version: 1 });
    expect(notice()).toBe("Trip deleted.");
    expect(focusName()).toBe("Your trips");
    expect(count("GET /api/trips")).toBe(1);
  });

  it("an editor sees Save but no Delete trip…", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([PAST]) });
    await screen.findByText("Past · 1");
    await user.click(screen.getByText("Past · 1"));
    await user.click(btn("Edit Yosemite camping"));
    expect(maybeBtn("Delete trip…") === null).toBe(true);
    expect(maybeBtn("Save") !== null).toBe(true);
  });

  it("announces the same message again for a second create", async () => {
    let n = 100;
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "POST /api/trips": () => json({ trip: trip({ id: n++, name: `New ${n}` }) }, 201),
    });
    await screen.findByText("Ski week");
    const seen: string[] = [];
    const node = screen.getByTestId("app-notice");
    const obs = new MutationObserver(() => seen.push(node.textContent ?? ""));
    obs.observe(node, { childList: true, characterData: true, subtree: true });
    for (let i = 0; i < 2; i++) {
      await user.click(btn("New trip"));
      fillTrip({ name: `Trip ${i}`, start: "2027-02-01", end: "2027-02-02" });
      await user.click(btn("Create trip"));
      await waitFor(() => expect(dialog() === null).toBe(true));
      await act(async () => {
        await Promise.resolve();
      });
    }
    obs.disconnect();
    expect(seen.filter((s) => s === "Trip created.")).toHaveLength(2);
    // The first announce clears an already-empty region (no DOM change); the second one's clear is what makes a
    // repeated identical message re-announce.
    expect(seen.filter((s) => s === "")).toHaveLength(1);
  });
});

describe("close and refetch", () => {
  const conflict = () => json({ error: "internal" }, 500);

  it("a failed edit keeps the rows, refetches silently, then announces and focuses the row's Edit button", async () => {
    const gate = deferred();
    let reads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => (++reads === 1 ? json({ trips: [SOON] }) : gate.promise),
      "PUT /api/trips/2": conflict,
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(count("GET /api/trips")).toBe(2));
    expect(dialog() === null).toBe(true);
    expect(maybeBtn("Edit Ski week") !== null).toBe(true);
    expect(screen.queryByText("Loading trips…") === null).toBe(true);
    expect(notice()).toBe("");
    gate.resolve(json({ trips: [{ ...SOON, version: 2 }] }));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_REFRESHED));
    expect(focusName()).toBe("Edit Ski week");
  });

  it("a generic failure on edit announces the changed-or-gone notice; the row gone falls back to the heading", async () => {
    let reads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => json({ trips: ++reads === 1 ? [NOW, SOON] : [NOW] }),
      "PUT /api/trips/2": () => json({ error: "internal" }, 500),
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_REFRESHED));
    expect(screen.queryByText("Ski week") === null).toBe(true);
    expect(focusName()).toBe("Your trips");
  });

  it("a generic failure on delete closes, refetches and focuses the row's Edit button when it is still there", async () => {
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "DELETE /api/trips/2": () => json({ error: "internal" }, 500),
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_REFRESHED));
    expect(count("GET /api/trips")).toBe(2);
    expect(focusName()).toBe("Edit Ski week");
  });

  it("a 404 trip_not_found on edit keeps the dialog with the lost reason; Close refetches, says the trip is no longer shared and focuses the heading", async () => {
    let reads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => json({ trips: ++reads === 1 ? [SOON] : [] }),
      "PUT /api/trips/2": () => json({ error: "trip_not_found" }, 404),
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(dialog() !== null).toBe(true);
    expect(btn("Save").getAttribute("aria-disabled")).toBe("true");
    expect(count("GET /api/trips")).toBe(1);
    await user.click(btn("Close"));
    await waitFor(() => expect(dialog() === null).toBe(true));
    await waitFor(() => expect(count("GET /api/trips")).toBe(2));
    await waitFor(() => expect(region()).toBe(MSG_UNSHARED));
    expect(screen.queryByText("Ski week") === null).toBe(true);
    expect(focusName()).toBe("Your trips");
  });

  it("a 404 trip_not_found on delete takes the same path", async () => {
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "DELETE /api/trips/2": () => json({ error: "trip_not_found" }, 404),
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_REFRESHED));
    expect(dialog() === null).toBe(true);
    expect(count("GET /api/trips")).toBe(2);
  });

  it("a generic failure on create stays in the dialog with no refetch", async () => {
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "POST /api/trips": () => json({ error: "internal" }, 500),
    });
    await screen.findByText("Ski week");
    await user.click(btn("New trip"));
    fillTrip({ name: "X", start: "2027-02-01", end: "2027-02-02" });
    await user.click(btn("Create trip"));
    await waitFor(() => expect(screen.getByRole("dialog").querySelector('[role="alert"]')?.textContent).toBe("Something went wrong on our side. Try again in a minute."));
    expect(count("GET /api/trips")).toBe(1);
    expect(focusName()).toBe("Create trip");
  });

  it("a failed non-session refetch still announces, keeps the rows and focuses the heading", async () => {
    let reads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => (++reads === 1 ? json({ trips: [SOON] }) : html(503)),
      "PUT /api/trips/2": conflict,
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_REFRESHED));
    expect(maybeBtn("Edit Ski week") !== null).toBe(true);
    expect(focusName()).toBe("Your trips");
  });

  it("a refetch ending in session_expired shows App's banner with focus on Reload and announces nothing", async () => {
    let reads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => (++reads === 1 ? json({ trips: [SOON] }) : html(401)),
      "PUT /api/trips/2": conflict,
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await screen.findByText("Your sign-in has expired.");
    await waitFor(() => expect(focusName()).toBe("Reload"));
    expect(notice()).toBe("");
    expect(maybeBtn("Edit Ski week") !== null).toBe(true);
  });

  it("a local create during the refetch is never overwritten; the superseded refetch still announces", async () => {
    const gate = deferred();
    let reads = 0;
    const created = trip({ id: 60, name: "Fresh", start_date: "2027-03-01", end_date: "2027-03-02" });
    const { user } = mountTrips({
      "GET /api/trips": () => (++reads === 1 ? json({ trips: [SOON] }) : gate.promise),
      "PUT /api/trips/2": conflict,
      "POST /api/trips": () => json({ trip: created }, 201),
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(count("GET /api/trips")).toBe(2));
    await user.click(btn("New trip"));
    fillTrip({ name: "Fresh", start: "2027-03-01", end: "2027-03-02" });
    await user.click(btn("Create trip"));
    await screen.findByText("Fresh");
    expect(notice()).toBe("Trip created.");
    gate.resolve(json({ trips: [SOON] }));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_REFRESHED));
    expect(screen.queryByText("Fresh") !== null).toBe(true);
  });

  it("an older list response resolving after a newer one never overwrites it", async () => {
    const older = deferred();
    let reads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => {
        reads += 1;
        return reads === 1 ? json({ trips: [SOON] }) : reads === 2 ? older.promise : json({ trips: [{ ...SOON, name: "Newest" }] });
      },
      "PUT /api/trips/2": conflict,
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(count("GET /api/trips")).toBe(2));
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await screen.findByText("Newest");
    older.resolve(json({ trips: [{ ...SOON, name: "Stale" }] }));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.queryByText("Stale") === null).toBe(true);
    expect(screen.queryByText("Newest") !== null).toBe(true);
  });

  it("a dialog opened while the refetch is in flight is not stolen from at settle time", async () => {
    const gate = deferred();
    let reads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => (++reads === 1 ? json({ trips: [SOON] }) : gate.promise),
      "PUT /api/trips/2": conflict,
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(count("GET /api/trips")).toBe(2));
    await user.click(btn("New trip"));
    expect(focusName()).toBe("trip-name");
    gate.resolve(json({ trips: [SOON] }));
    // The new dialog is open, so the outcome goes to the page region only, unannounced.
    await waitFor(() => expect(region()).toBe(MSG_TRIP_REFRESHED));
    expect(notice()).toBe("");
    expect(focusName()).toBe("trip-name");
    expect(dialog() !== null).toBe(true);
  });

  it("a session failure raised by the silent refetch while a dialog is open keeps the primary action enabled, adds no Reload to the dialog and raises the banner with the dialog-open copy without moving focus", async () => {
    const gate = deferred();
    let reads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => (++reads === 1 ? json({ trips: [SOON] }) : gate.promise),
      "PUT /api/trips/2": conflict,
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(count("GET /api/trips")).toBe(2));
    await user.click(btn("New trip"));
    gate.resolve(html(401));
    await waitFor(() => expect(document.body.textContent?.includes(EXPIRED_WITH_DIALOG)).toBe(true));
    const d = screen.getByRole("dialog");
    expect(btn("Create trip").getAttribute("aria-disabled")).toBe(null);
    expect(within(d).queryByRole("button", { name: "Reload" })).toBe(null);
    expect(focusName()).toBe("trip-name");
    expect(notice()).toBe("");
  });

  it("unmounting during the refetch still announces but moves no focus into the old screen", async () => {
    const gate = deferred();
    let reads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => (++reads === 1 ? json({ trips: [SOON] }) : gate.promise),
      "PUT /api/trips/2": conflict,
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(count("GET /api/trips")).toBe(2));
    await user.click(screen.getByRole("link", { name: "Settings" }));
    const h2 = await screen.findByRole("heading", { level: 2, name: "Settings" });
    gate.resolve(json({ trips: [SOON] }));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_REFRESHED));
    expect(document.activeElement === h2).toBe(true);
  });
});

describe("discard rule and conflict view", () => {
  const NEWER = { ...SOON, name: "Ski week (tickets)", version: 2 };
  const stale = (current: unknown = NEWER) => () => json({ error: "version_conflict", current }, 409);
  const slot = () => screen.getByRole("dialog").querySelector('[role="alert"]')?.textContent ?? "";

  async function openAndType(user: ReturnType<typeof mountTrips>["user"]) {
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    fillTrip({ name: "Ski week, extended" });
  }

  it("an untouched dialog closes at once on Cancel and Escape, returning focus to the opener", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SOON]) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Cancel"));
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("Edit Ski week");
    await user.click(btn("Edit Ski week"));
    await user.keyboard("{Escape}");
    expect(dialog() === null).toBe(true);
  });

  it("a typed dialog asks Discard changes? with focus on Keep editing; declining keeps the input and the asking element", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SOON]) });
    await openAndType(user);
    await user.click(btn("Cancel"));
    expect(screen.getByRole("group", { name: "Discard changes?" }) !== null).toBe(true);
    expect(focusName()).toBe("Keep editing");
    await user.click(btn("Keep editing"));
    expect(screen.queryByRole("group", { name: "Discard changes?" }) === null).toBe(true);
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Ski week, extended");
    expect(focusName()).toBe("Cancel");
    // Escape from a field comes back to that field, and Escape in the prompt is Keep editing.
    screen.getByLabelText("Name").focus();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("group", { name: "Discard changes?" }) !== null).toBe(true);
    await user.keyboard("{Escape}");
    expect(focusName()).toBe("trip-name");
    // Returning the field to its original value makes the dialog clean again.
    fillTrip({ name: "Ski week" });
    await user.keyboard("{Escape}");
    expect(dialog() === null).toBe(true);
  });

  it("Discard closes the dialog without a request", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SOON]) });
    await openAndType(user);
    await user.keyboard("{Escape}");
    await user.click(btn("Discard"));
    expect(dialog() === null).toBe(true);
    expect(count("PUT /api/trips/2")).toBe(0);
  });

  it("a stale save keeps the dialog and input, shows the newer values and both choices; Keep mine sends the newer version", async () => {
    let puts = 0;
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "PUT /api/trips/2": () => (++puts === 1 ? stale()() : json({ trip: { ...NEWER, name: "Ski week, extended", version: 3 } })),
    });
    await openAndType(user);
    await user.click(btn("Save"));
    await screen.findByRole("heading", { level: 3, name: "Changed by someone else" });
    expect(focusName()).toBe("Changed by someone else");
    expect(slot()).toBe("Your changes are kept. Choose Keep mine to save them over theirs, or Use theirs to drop them.");
    expect(screen.getByRole("table").textContent).toContain("Ski week (tickets)");
    expect(screen.getByRole("table").textContent).toContain("Ski week, extended");
    expect(maybeBtn("Use theirs") !== null).toBe(true);
    await user.keyboard("{Escape}");
    expect(dialog() !== null).toBe(true);
    await user.click(btn("Keep mine"));
    await waitFor(() => expect(dialog() === null).toBe(true));
    expect(bodyOf("PUT /api/trips/2", 1)).toMatchObject({ name: "Ski week, extended", version: 2 });
    expect(notice()).toBe("Trip saved.");
  });

  it("Use theirs sends nothing, closes, refetches and posts the kept-newer message in the region", async () => {
    let reads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => json({ trips: [++reads === 1 ? SOON : NEWER] }),
      "PUT /api/trips/2": stale(),
    });
    await openAndType(user);
    await user.click(btn("Save"));
    await user.click(await screen.findByRole("button", { name: "Use theirs" }));
    await waitFor(() => expect(dialog() === null).toBe(true));
    await screen.findByText("Ski week (tickets)");
    expect(count("PUT /api/trips/2")).toBe(1);
    expect(count("GET /api/trips")).toBe(2);
    await waitFor(() => expect(region()).toBe("Kept the newer version of Ski week (tickets)."));
    expect(notice()).toBe("Kept the newer version of Ski week (tickets).");
  });

  it("Use theirs whose refetch fails shows the refresh-failed text instead, and a session failure the not-refreshed text", async () => {
    let reads = 0;
    const first = mountTrips({
      "GET /api/trips": () => (++reads === 1 ? json({ trips: [SOON] }) : html(503)),
      "PUT /api/trips/2": stale(),
    });
    await openAndType(first.user);
    await first.user.click(btn("Save"));
    await first.user.click(await screen.findByRole("button", { name: "Use theirs" }));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_CONFLICT_REFRESH_FAILED));
    expect(region()).toBe("");
  });

  it("Use theirs whose refetch hits a session failure announces the not-refreshed text and no kept message", async () => {
    let reads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => (++reads === 1 ? json({ trips: [SOON] }) : html(401)),
      "PUT /api/trips/2": stale(),
    });
    await openAndType(user);
    await user.click(btn("Save"));
    await user.click(await screen.findByRole("button", { name: "Use theirs" }));
    await screen.findByText("Your sign-in has expired.");
    expect(notice()).toBe(MSG_TRIP_CONFLICT_NOT_REFRESHED);
    expect(region()).toBe("");
  });

  it("an unreadable current still offers both choices without a table; Keep mine refetches the trip, then sends the typed input", async () => {
    let puts = 0;
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "GET /api/trips/2/view": () => viewJson({ trip: NEWER, items: [], types: [] }),
      "PUT /api/trips/2": () => (++puts === 1 ? stale(null)() : json({ trip: { ...NEWER, version: 3 } })),
    });
    await openAndType(user);
    await user.click(btn("Save"));
    await screen.findByRole("heading", { level: 3, name: "Changed by someone else" });
    expect(screen.queryByRole("table") === null).toBe(true);
    expect(maybeBtn("Use theirs") !== null).toBe(true);
    await user.click(btn("Keep mine"));
    await waitFor(() => expect(dialog() === null).toBe(true));
    expect(count("GET /api/trips/2/view")).toBe(1);
    expect(bodyOf("PUT /api/trips/2", 1)).toMatchObject({ name: "Ski week, extended", version: 2 });
  });

  it("a failed refetch on Keep mine keeps the conflict view and the input with the failure in the slot", async () => {
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "GET /api/trips/2/view": () => html(503),
      "PUT /api/trips/2": stale(null),
    });
    await openAndType(user);
    await user.click(btn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(failureText("unavailable")));
    expect(maybeBtn("Keep mine") !== null).toBe(true);
    expect(count("PUT /api/trips/2")).toBe(1);
  });

  it("a reload answering trip_not_found closes the dialog and refetches the list", async () => {
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "GET /api/trips/2/view": () => json({ error: "trip_not_found" }, 404),
      "PUT /api/trips/2": stale(null),
    });
    await openAndType(user);
    await user.click(btn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(dialog() === null).toBe(true));
    await waitFor(() => expect(count("GET /api/trips")).toBe(2));
    await waitFor(() => expect(notice()).toBe(MSG_TRIP_REFRESHED));
  });

  it("a failed Keep mine returns to the form with the error, and the next Save sends the newer version", async () => {
    let puts = 0;
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "PUT /api/trips/2": () => (++puts === 1 ? stale()() : puts === 2 ? json({ error: "invalid_name" }, 400) : json({ trip: { ...NEWER, version: 3 } })),
    });
    await openAndType(user);
    await user.click(btn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(screen.getByLabelText("Name").getAttribute("aria-invalid")).toBe("true"));
    expect(maybeBtn("Save") !== null).toBe(true);
    await user.click(btn("Save"));
    await waitFor(() => expect(dialog() === null).toBe(true));
    expect(bodyOf("PUT /api/trips/2", 2)).toMatchObject({ version: 2 });
  });

  it("a second conflict on Keep mine shows the conflict view again with the newest record", async () => {
    let puts = 0;
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "PUT /api/trips/2": () => (++puts === 1 ? stale()() : stale({ ...NEWER, name: "Third", version: 3 })()),
    });
    await openAndType(user);
    await user.click(btn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(screen.getByRole("table").textContent).toContain("Third"));
    expect(focusName()).toBe("Changed by someone else");
  });

  it("a session failure on Keep mine's reload puts the sign-in-again text in the slot", async () => {
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "GET /api/trips/2/view": () => html(401),
      "PUT /api/trips/2": stale(null),
    });
    await openAndType(user);
    await user.click(btn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    expect(btn("Keep mine").getAttribute("aria-disabled")).toBe(null);
  });

  it("a delete conflict offers Delete anyway and Keep it; Delete anyway sends the newer version", async () => {
    let dels = 0;
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "DELETE /api/trips/2": () => (++dels === 1 ? stale()() : new Response(null, { status: 204 })),
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await screen.findByRole("heading", { level: 3, name: "Changed by someone else" });
    expect(focusName()).toBe("Changed by someone else");
    expect(slot()).toBe("Choose Delete anyway to delete the newer version, or Keep it.");
    await user.keyboard("{Escape}");
    expect(dialog() !== null).toBe(true);
    await user.click(btn("Delete anyway"));
    await waitFor(() => expect(dialog() === null).toBe(true));
    expect(bodyOf("DELETE /api/trips/2", 1)).toMatchObject({ version: 2 });
    expect(screen.queryByText("Ski week") === null).toBe(true);
    expect(notice()).toBe("Trip deleted.");
  });

  it("Keep it closes, refetches and posts Kept <name>. once the refetch settled", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SOON]), "DELETE /api/trips/2": stale() });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await user.click(await screen.findByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(region()).toBe("Kept Ski week (tickets)."));
    expect(count("DELETE /api/trips/2")).toBe(1);
    expect(count("GET /api/trips")).toBe(2);
    expect(dialog() === null).toBe(true);
  });

  it("a second conflict on Delete anyway re-shows the delete-conflict view; another failure returns to the confirm with the failure shown", async () => {
    let dels = 0;
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "DELETE /api/trips/2": () => (++dels <= 2 ? stale({ ...NEWER, version: dels + 1 })() : json({ error: "rate_limited" }, 429)),
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await user.click(await screen.findByRole("button", { name: "Delete anyway" }));
    await waitFor(() => expect(count("DELETE /api/trips/2")).toBe(2));
    await screen.findByRole("heading", { level: 3, name: "Changed by someone else" });
    await user.click(btn("Delete anyway"));
    await waitFor(() => expect(slot()).toBe(failureText("rate_limited")));
    expect(bodyOf("DELETE /api/trips/2", 2)).toMatchObject({ version: 3 });
    expect(within(screen.getByRole("dialog")).queryByRole("heading", { level: 3 }) === null).toBe(true);
    expect(focusName()).toBe("Cancel");
  });

  it("a delete conflict with an unreadable current reloads first; a failed reload keeps the view with the failure in the slot", async () => {
    let views = 0;
    const { user } = mountTrips({
      "GET /api/trips": listOf([SOON]),
      "GET /api/trips/2/view": () => (++views === 1 ? html(503) : viewJson({ trip: NEWER, items: [], types: [] })),
      "DELETE /api/trips/2": (() => {
        let n = 0;
        return () => (++n === 1 ? stale(null)() : new Response(null, { status: 204 }));
      })(),
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await user.click(await screen.findByRole("button", { name: "Delete anyway" }));
    await waitFor(() => expect(slot()).toBe(failureText("unavailable")));
    expect(maybeBtn("Delete anyway") !== null).toBe(true);
    await user.click(btn("Delete anyway"));
    await waitFor(() => expect(dialog() === null).toBe(true));
    expect(bodyOf("DELETE /api/trips/2", 1)).toMatchObject({ version: 2 });
  });
});

describe("page down with a loaded list", () => {
  it("New trip and Edit are aria-disabled, clicking Edit opens nothing and sends no request, and there is no list alert", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SOON]), "PUT /api/trips/2": () => html(401) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await screen.findByText("Your sign-in has expired.", { selector: "strong" });
    await user.click(btn("Cancel"));
    expect(btn("New trip").getAttribute("aria-disabled")).toBe("true");
    expect(btn("Edit Ski week").getAttribute("aria-disabled")).toBe("true");
    const before = rec.calls.length;
    await user.click(btn("Edit Ski week"));
    await user.click(btn("New trip"));
    expect(dialog() === null).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(rec.calls.length).toBe(before);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.queryByText("Ski week") !== null).toBe(true);
  });

  it("the empty state's Create a trip is aria-disabled and opens no dialog", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([]), "POST /api/trips": () => html(401) });
    await screen.findByText("No trips yet.");
    await user.click(btn("Create a trip"));
    fillTrip({ name: "X", start: "2027-02-01", end: "2027-02-02" });
    await user.click(btn("Create trip"));
    await screen.findByText("Your sign-in has expired.", { selector: "strong" });
    await user.click(btn("Cancel"));
    await user.click(btn("Discard"));
    expect(btn("Create a trip").getAttribute("aria-disabled")).toBe("true");
    await user.click(btn("Create a trip"));
    expect(dialog() === null).toBe(true);
  });
});

describe("TripsList with a bare context", () => {
  it("reports dialog state through onDialogOpenChange and false again on unmount", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(json({ trips: [SOON] }))),
    );
    const api: Api = {
      run: (call) => call(),
      pageDown: false,
      signInExpired: false,
      setNotice: vi.fn(),
      email: null,
    };
    const onOpen = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <ApiContext.Provider value={api}>
        <TripsList onDialogOpenChange={onOpen} />
      </ApiContext.Provider>,
    );
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    expect(onOpen).toHaveBeenLastCalledWith(true);
    view.unmount();
    expect(onOpen).toHaveBeenLastCalledWith(false);
  });
});
