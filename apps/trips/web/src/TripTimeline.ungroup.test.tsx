// Step 8 of the trips-choices plan: ungrouping a choice, directly or after the confirm.
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Choice, Item, Mark } from "./api";
import { bodyOf, count, deferred, json, listOf, mountTrips, noContent, notice, planItem, trip, viewJson } from "./tripsTestKit";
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
const VIEW = "GET /api/trips/1/view";
const DEL = "DELETE /api/trips/1/choices/7";
const DAY = "2027-06-05";
const BEACH = planItem({ id: 1, title: "Beach", start_date: DAY, start_time: "13:30", end_time: "18:00" });
const MUSEUM = planItem({ id: 2, title: "Museum", type: "explore", start_date: DAY, start_time: "14:00", end_time: "16:00" });
const CHOICE: Choice = { id: 7, version: 1, item_ids: [1, 2] };
const ONE: Choice = { id: 7, version: 1, item_ids: [1] };
const MARK: Mark = { kind: "option", id: 2, name: "Ana", mine: false };
const MARK2: Mark = { kind: "option", id: 1, name: "Bo", mine: false };

function mountUngroup(fx: { items: Item[]; choices: Choice[]; marks?: Mark[]; role?: string }, routes: Routes = {}) {
  const view = () =>
    viewJson({ trip: { ...LISBON, role: fx.role ?? "owner" }, items: fx.items, types: [], ideas: [], choices: fx.choices, marks: fx.marks ?? [] });
  return mountTrips({ "GET /api/trips": listOf([]), [VIEW]: view, ...routes }, "#/trips/1");
}

const ungroupBtn = () => screen.findByRole("button", { name: "Ungroup Beach or Museum" });
const confirm = () => screen.getByRole("alertdialog");
const inConfirm = (name: string) => within(confirm()).getByRole("button", { name });

describe("ungroup without marks", () => {
  it("deletes at once with the version, says Ungrouped and focuses the first former option's Edit", async () => {
    const fx = { items: [BEACH, MUSEUM], choices: [CHOICE] };
    const { user } = mountUngroup(fx, {
      [DEL]: () => {
        fx.choices = [];
        return noContent();
      },
    });
    await user.click(await ungroupBtn());
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    await waitFor(() => expect(notice()).toBe("Ungrouped."));
    expect(bodyOf(DEL)).toEqual({ version: 1 });
    expect(screen.queryAllByRole("group").length).toBe(0);
    await waitFor(() => expect(document.activeElement === screen.getByRole("button", { name: "Edit Beach" })).toBe(true));
  });

  it("sends one request for a double press and marks the button aria-disabled while in flight", async () => {
    const gate = deferred();
    const { user } = mountUngroup({ items: [BEACH, MUSEUM], choices: [CHOICE] }, { [DEL]: () => gate.promise });
    const b = await ungroupBtn();
    await user.click(b);
    await user.click(b);
    expect(b.getAttribute("aria-disabled")).toBe("true");
    gate.resolve(noContent());
    await waitFor(() => expect(notice()).toBe("Ungrouped."));
    expect(count(DEL)).toBe(1);
  });

  it("leaves the fork as it was and says why after a generic failure", async () => {
    const { user } = mountUngroup({ items: [BEACH, MUSEUM], choices: [CHOICE] }, { [DEL]: () => json({ error: "boom" }, 500) });
    await user.click(await ungroupBtn());
    await waitFor(() => expect(count(DEL)).toBe(1));
    expect(screen.getAllByRole("group").length).toBe(1);
    await waitFor(() => expect(notice() !== "").toBe(true));
  });

  it("refreshes with the mapped text after a 410", async () => {
    const { user } = mountUngroup({ items: [BEACH, MUSEUM], choices: [CHOICE] }, { [DEL]: () => json({ error: "item_gone" }, 410) });
    await user.click(await ungroupBtn());
    await waitFor(() => expect(notice()).toBe("That choice was ungrouped."));
    await waitFor(() => expect(count(VIEW)).toBeGreaterThan(1));
  });

  it("shows the gone block and no message after trip_not_found", async () => {
    const { user } = mountUngroup({ items: [BEACH, MUSEUM], choices: [CHOICE] }, { [DEL]: () => json({ error: "trip_not_found" }, 404) });
    await user.click(await ungroupBtn());
    await screen.findByRole("link", { name: "Back to your trips" });
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    expect(notice()).toBe("");
  });
});

describe("ungroup with marks", () => {
  it("asks first, names the plans and the marks, and opens on Keep the choice", async () => {
    const { user } = mountUngroup({ items: [BEACH, MUSEUM], choices: [CHOICE], marks: [MARK, MARK2] });
    await user.click(await ungroupBtn());
    expect(within(confirm()).getByText("Ungroup this choice?") !== null).toBe(true);
    expect(within(confirm()).getByText(/become ordinary plans again\. The 2 “I'm in” marks on them are cleared\./).textContent).toContain("Beach and Museum");
    expect(document.activeElement === inConfirm("Keep the choice")).toBe(true);
    expect(count(DEL)).toBe(0);
  });

  it("uses the singular for one mark", async () => {
    const { user } = mountUngroup({ items: [BEACH, MUSEUM], choices: [CHOICE], marks: [MARK] });
    await user.click(await ungroupBtn());
    expect(within(confirm()).getByText(/The “I'm in” mark on them is cleared\./) !== null).toBe(true);
  });

  it("returns focus to Ungroup on Keep the choice and on Escape", async () => {
    const { user } = mountUngroup({ items: [BEACH, MUSEUM], choices: [CHOICE], marks: [MARK] });
    await user.click(await ungroupBtn());
    await user.click(inConfirm("Keep the choice"));
    expect(document.activeElement === (await ungroupBtn())).toBe(true);
    await user.click(await ungroupBtn());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    expect(document.activeElement === (await ungroupBtn())).toBe(true);
    expect(count(DEL)).toBe(0);
  });

  it("confirms with one request for a double press and ignores Escape in flight", async () => {
    const gate = deferred();
    const { user } = mountUngroup({ items: [BEACH, MUSEUM], choices: [CHOICE], marks: [MARK] }, { [DEL]: () => gate.promise });
    await user.click(await ungroupBtn());
    await user.click(inConfirm("Ungroup"));
    await user.click(inConfirm("Ungroup"));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog") !== null).toBe(true);
    gate.resolve(noContent());
    await waitFor(() => expect(notice()).toBe("Ungrouped."));
    expect(count(DEL)).toBe(1);
    await waitFor(() => expect(document.activeElement === screen.getByRole("button", { name: "Edit Beach" })).toBe(true));
  });

  it("closes the confirm and refreshes after a 409, focus staying on the Ungroup button", async () => {
    const { user } = mountUngroup(
      { items: [BEACH, MUSEUM], choices: [CHOICE], marks: [MARK] },
      { [DEL]: () => json({ error: "version_conflict", current: { id: 7, version: 2, item_ids: [1, 2] } }, 409) },
    );
    await user.click(await ungroupBtn());
    await user.click(inConfirm("Ungroup"));
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    await waitFor(() => expect(count(VIEW)).toBeGreaterThan(1));
    expect(document.activeElement === (await ungroupBtn())).toBe(true);
  });

  it("closes the confirm with the mapped text after a 410", async () => {
    const { user } = mountUngroup({ items: [BEACH, MUSEUM], choices: [CHOICE], marks: [MARK] }, { [DEL]: () => json({ error: "item_gone" }, 410) });
    await user.click(await ungroupBtn());
    await user.click(inConfirm("Ungroup"));
    await waitFor(() => expect(screen.queryByRole("alertdialog") === null).toBe(true));
    await waitFor(() => expect(notice()).toBe("That choice was ungrouped."));
  });

  it("keeps the confirm with Ungroup disabled after role_denied, and closing lands on the day heading", async () => {
    // The refetch behind the refusal finds the role dropped to viewer.
    const fx = { items: [BEACH, MUSEUM], choices: [CHOICE], marks: [MARK], role: "owner" };
    const { user } = mountUngroup(fx, {
      [DEL]: () => {
        fx.role = "viewer";
        return json({ error: "role_denied" }, 403);
      },
    });
    await user.click(await ungroupBtn());
    await user.click(inConfirm("Ungroup"));
    await waitFor(() => expect(inConfirm("Ungroup").getAttribute("aria-disabled")).toBe("true"));
    await user.click(inConfirm("Keep the choice"));
    expect(screen.queryByRole("alertdialog") === null).toBe(true);
    expect(document.activeElement?.tagName).toBe("H3");
  });

  it("keeps the confirm with Ungroup disabled after trip_not_found, and closing goes to the trips list", async () => {
    const { user } = mountUngroup(
      { items: [BEACH, MUSEUM], choices: [CHOICE], marks: [MARK] },
      { [DEL]: () => json({ error: "trip_not_found" }, 404) },
    );
    await user.click(await ungroupBtn());
    await user.click(inConfirm("Ungroup"));
    await waitFor(() => expect(inConfirm("Ungroup").getAttribute("aria-disabled")).toBe("true"));
    await user.click(inConfirm("Keep the choice"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
  });

  it("keeps the confirm usable after an expired session", async () => {
    const { user } = mountUngroup(
      { items: [BEACH, MUSEUM], choices: [CHOICE], marks: [MARK] },
      { [DEL]: () => json({ error: "session_expired" }, 401) },
    );
    await user.click(await ungroupBtn());
    await user.click(inConfirm("Ungroup"));
    await waitFor(() => expect(count(DEL)).toBe(1));
    expect(screen.queryByRole("alertdialog") !== null).toBe(true);
    expect(inConfirm("Ungroup").getAttribute("aria-disabled")).not.toBe("true");
  });
});

describe("ungroup without marks, refusals", () => {
  it("after a 409 refreshes with the mapped text and keeps focus on the Ungroup button", async () => {
    const { user } = mountUngroup(
      { items: [BEACH, MUSEUM], choices: [CHOICE] },
      { [DEL]: () => json({ error: "version_conflict", current: { id: 7, version: 2, item_ids: [1, 2] } }, 409) },
    );
    const b = await ungroupBtn();
    await user.click(b);
    await waitFor(() => expect(count(VIEW)).toBeGreaterThan(1));
    await waitFor(() => expect(notice() !== "").toBe(true));
    expect(document.activeElement === (await ungroupBtn())).toBe(true);
  });

  it("after a 410 that removed the control, focus goes to the day heading", async () => {
    const fx = { items: [BEACH, MUSEUM], choices: [CHOICE] };
    const { user } = mountUngroup(fx, {
      [DEL]: () => {
        fx.choices = [];
        return json({ error: "item_gone" }, 410);
      },
    });
    await user.click(await ungroupBtn());
    await waitFor(() => expect(notice()).toBe("That choice was ungrouped."));
    await waitFor(() => expect(document.activeElement?.tagName).toBe("H3"));
  });

  it("after role_denied with the role dropped, says so and focuses the day heading", async () => {
    const fx = { items: [BEACH, MUSEUM], choices: [CHOICE], role: "owner" };
    const { user } = mountUngroup(fx, {
      [DEL]: () => {
        fx.role = "viewer";
        return json({ error: "role_denied" }, 403);
      },
    });
    await user.click(await ungroupBtn());
    await waitFor(() => expect(screen.queryAllByRole("button", { name: /^Ungroup / }).length).toBe(0));
    expect(screen.getAllByRole("group").length).toBe(1);
    await waitFor(() => expect(document.activeElement?.tagName).toBe("H3"));
  });

  it("after an expired session leaves the fork and says to sign in again", async () => {
    const { user } = mountUngroup({ items: [BEACH, MUSEUM], choices: [CHOICE] }, { [DEL]: () => json({ error: "session_expired" }, 401) });
    await user.click(await ungroupBtn());
    await waitFor(() => expect(count(DEL)).toBe(1));
    expect(screen.getAllByRole("group").length).toBe(1);
    await waitFor(() => expect(notice() !== "").toBe(true));
  });
});

describe("degenerate choice", () => {
  it("shows an editor Ungroup on the plain card and ungroups it", async () => {
    const { user } = mountUngroup({ items: [BEACH], choices: [ONE] }, { [DEL]: noContent });
    await user.click(await screen.findByRole("button", { name: "Ungroup Beach" }));
    await waitFor(() => expect(notice()).toBe("Ungrouped."));
    expect(count(DEL)).toBe(1);
  });

  it("shows a viewer no Ungroup", async () => {
    mountUngroup({ items: [BEACH], choices: [ONE], role: "viewer" });
    await screen.findByRole("heading", { level: 2, name: "Lisbon" });
    expect(screen.queryAllByRole("button", { name: /^Ungroup / }).length).toBe(0);
  });
});
