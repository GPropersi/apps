import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MSG_LOST_REASON, MSG_ROLE_UNCHANGED, MSG_TRIP_REFRESHED, MSG_UNSHARED, MSG_VIEW_ONLY_REASON } from "./messages";
import { count, dlgBtn, fillItem, fillTrip, ITEM_PUT, json, mountTrips, planItem, trip, viewJson } from "./tripsTestKit";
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
const WALK = planItem({ id: 1, title: "Walk", start_date: "2027-06-05", version: 2 });
const VIEW = "GET /api/trips/1/view";
const slot = () => screen.getByRole("dialog").querySelector('[role="alert"]')?.textContent ?? "";
const saveBtn = () => dlgBtn("Save");

function viewAs(role: "owner" | "editor" | "viewer") {
  return () => viewJson({ trip: { ...LISBON, role }, items: [WALK], types: [], members: [] });
}

async function openWalk(routes: Routes) {
  const m = mountTrips(routes, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  await m.user.click(await screen.findByRole("button", { name: "Edit Walk" }));
  fillItem({ title: "Walk 2" });
  return m;
}

describe("access changes during an item save", () => {
  it("role_denied with the role now viewer keeps the dialog and the input, shows the reason and then hides the edit controls", async () => {
    let n = 0;
    const { user } = await openWalk({
      [VIEW]: () => (++n === 1 ? viewAs("editor")() : viewAs("viewer")()),
      [ITEM_PUT(1)]: () => json({ error: "role_denied" }, 403),
    });
    await user.click(saveBtn());
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Walk 2");
    expect(saveBtn().getAttribute("aria-disabled")).toBe("true");
    expect(saveBtn().getAttribute("aria-describedby")).toBe("item-alert");
    expect(window.location.hash).toBe("#/trips/1");
    const puts = count(ITEM_PUT(1));
    await user.click(saveBtn());
    expect(count(ITEM_PUT(1))).toBe(puts);
    await user.click(dlgBtn("Cancel"));
    await user.click(dlgBtn("Discard"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBe(null));
    expect(document.querySelectorAll(".cardedit, .tripactions").length).toBe(0);
    expect(screen.queryByRole("button", { name: "Add item" })).toBe(null);
  });

  it("role_denied with the role unchanged shows the neutral text and keeps Save enabled", async () => {
    const { user } = await openWalk({ [VIEW]: viewAs("editor"), [ITEM_PUT(1)]: () => json({ error: "role_denied" }, 403) });
    await user.click(saveBtn());
    await waitFor(() => expect(slot()).toBe(MSG_ROLE_UNCHANGED));
    expect(saveBtn().getAttribute("aria-disabled")).toBe(null);
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Walk 2");
  });

  it("trip dialog on the list: role_denied with the role now viewer keeps the dialog and input and the chips follow the provider", async () => {
    const { user } = mountTrips({
      "GET /api/trips": () => json({ trips: [{ ...LISBON, role: "editor" }] }),
      "PUT /api/trips/1": () => json({ error: "role_denied" }, 403),
      [VIEW]: viewAs("viewer"),
    });
    await user.click(await screen.findByRole("button", { name: "Edit Lisbon" }));
    fillTrip({ name: "Lisbon 2" });
    await user.click(saveBtn());
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Lisbon 2");
    await user.click(dlgBtn("Cancel"));
    await user.click(dlgBtn("Discard"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBe(null));
    expect(screen.queryByRole("button", { name: "Edit Lisbon" })).toBe(null);
    // The opener's Edit button is gone, so focus lands on the list heading.
    expect(document.activeElement?.id).toBe("trips-h");
    // The chip follows the provider's refetched role, not the stale list row.
    expect(screen.queryByText("Viewer") !== null).toBe(true);
    expect(screen.queryByText("Editor")).toBe(null);
  });

  it("list edit with trip_not_found keeps the dialog and input with the lost reason; Close refetches the list and says the trip is no longer shared", async () => {
    let loads = 0;
    const { user } = mountTrips({
      "GET /api/trips": () => json({ trips: ++loads === 1 ? [{ ...LISBON, role: "editor" }] : [] }),
      "PUT /api/trips/1": () => json({ error: "trip_not_found" }, 404),
    });
    await user.click(await screen.findByRole("button", { name: "Edit Lisbon" }));
    fillTrip({ name: "Lisbon 2" });
    await user.click(saveBtn());
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Lisbon 2");
    expect(saveBtn().getAttribute("aria-disabled")).toBe("true");
    expect(document.body.textContent?.includes(MSG_TRIP_REFRESHED)).toBe(false);
    expect(loads).toBe(1);
    await user.click(dlgBtn("Close"));
    // The typed text is the only copy, so Close asks first: the dialog stays and nothing is refetched yet.
    expect(screen.getByRole("dialog").textContent?.includes("Discard changes?")).toBe(true);
    expect(loads).toBe(1);
    await user.click(dlgBtn("Discard"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBe(null));
    await waitFor(() => expect(loads).toBe(2));
    await waitFor(() => expect(document.body.textContent?.includes(MSG_UNSHARED)).toBe(true));
    expect(screen.queryByRole("button", { name: "Edit Lisbon" })).toBe(null);
    expect(document.activeElement?.id).toBe("trips-h");
  });

  it("types dialog: role_denied with the role unchanged shows the neutral text and keeps the name", async () => {
    const { user } = mountTrips({ [VIEW]: viewAs("editor"), "POST /api/trips/1/types": () => json({ error: "role_denied" }, 403) }, "#/trips/1");
    await screen.findByRole("heading", { level: 2, name: "Lisbon" });
    await user.click(await screen.findByRole("button", { name: "Types" }));
    await user.click(dlgBtn("Add type"));
    fillTrip({ name: "Spa" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_ROLE_UNCHANGED));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Spa");
  });

  it("trip page trip_not_found on an item save keeps the dialog and input with the lost reason; Close goes to the trips list with the unshared message", async () => {
    const { user } = await openWalk({
      "GET /api/trips": () => json({ trips: [] }),
      [VIEW]: viewAs("editor"),
      [ITEM_PUT(1)]: () => json({ error: "trip_not_found" }, 404),
    });
    await user.click(saveBtn());
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Walk 2");
    expect(saveBtn().getAttribute("aria-disabled")).toBe("true");
    expect(document.querySelector('main .emptystate[role="alert"]')).toBe(null);
    expect(window.location.hash).toBe("#/trips/1");
    await user.click(dlgBtn("Close"));
    await user.click(dlgBtn("Discard"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBe(null));
    await waitFor(() => expect(document.body.textContent?.includes(MSG_UNSHARED)).toBe(true));
  });
});
