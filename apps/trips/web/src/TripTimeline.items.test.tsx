import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Item } from "./api";
import { itemRefreshFailedText, MSG_ITEM_NOT_REFRESHED, MSG_LOST_REASON, MSG_TRIP_GONE } from "./messages";
import {
  bodyOf,
  btn,
  count,
  deferred,
  dialog,
  dlgBtn,
  fillItem,
  focusName,
  html,
  ideaFx,
  ITEM_DELETE,
  ITEM_PUT,
  ITEMS_POST,
  itemBody,
  itemConflict,
  itemGone,
  json,
  maybeBtn,
  mountTrips,
  noContent,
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
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

// Lets every pending promise and timer callback of a resolved fetch run.
const flush = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));

const LISBON = trip({ id: 1, name: "Lisbon", start_date: "2027-06-05", end_date: "2027-06-07", time_zone: "Europe/Lisbon", version: 3 });
const VIEW = "GET /api/trips/1/view";
const WALK = planItem({ id: 1, title: "Walk", start_date: "2027-06-05", version: 2 });
const DINNER = planItem({ id: 2, title: "Dinner", start_date: "2027-06-06", version: 4 });

type Role = "owner" | "editor" | "viewer";

// A fake server: the view handler always answers with the current items and role.
function server(initial: Item[], role: Role = "owner") {
  const s = { items: [...initial], role };
  const view = () => viewJson({ trip: { ...LISBON, role: s.role }, items: [...s.items], types: [] });
  const put = (id: number, over: Partial<Item>) => () => {
    const saved = { ...(s.items.find((i) => i.id === id) as Item), ...over, version: 99 };
    s.items = s.items.map((i) => (i.id === id ? saved : i));
    return itemBody(saved);
  };
  const del = (id: number) => () => {
    s.items = s.items.filter((i) => i.id !== id);
    return noContent();
  };
  return { s, view, put, del };
}

async function mountItems(routes: Routes, wait: string | null = "Edit Walk") {
  const m = mountTrips(routes, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  if (wait !== null) {
    await screen.findByRole("button", { name: wait });
  }
  return m;
}

const region = () =>
  Array.from(document.querySelectorAll(".notice p"))
    .map((p) => p.textContent ?? "")
    .join("|");
const slot = () => screen.getByRole("dialog").querySelector('[role="alert"]')?.textContent ?? "";
const statusText = () => document.querySelector('main [role="status"]:not([data-testid="app-notice"])')?.textContent ?? "MISSING";
const goneBlock = () => document.querySelector('main .emptystate[role="alert"]')?.textContent ?? "";
const activeDay = () => document.activeElement?.getAttribute("data-day") ?? `other:${document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName ?? "none"}`;
const dayOf = (el: Element | null) => el?.closest("li.day")?.querySelector("h3")?.getAttribute("data-day") ?? "none";
const h4s = () => Array.from(document.querySelectorAll("h4")).map((h) => (h.textContent ?? "").replace(/^[^:]*: /, ""));

describe("controls", () => {
  it.each(["owner", "editor"] as const)(
    "%s sees Add item and an Edit button per plan; a stay has check-in and check-out buttons for one record",
    async (role) => {
      const hotel = planItem({ id: 4, title: "Hotel", type: "stay", start_date: "2027-06-05", end_date: "2027-06-07", version: 1 });
      const { view } = server([WALK, hotel], role);
      const { user } = await mountItems({ [VIEW]: view });
      expect(maybeBtn("Add item") !== null).toBe(true);
      expect(maybeBtn("Edit Walk") !== null).toBe(true);
      expect(maybeBtn("Edit Hotel, check in") !== null && maybeBtn("Edit Hotel, check out") !== null).toBe(true);
      expect(maybeBtn("Edit Hotel") === null).toBe(true);
      await user.click(btn("Edit Hotel, check out"));
      expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Hotel");
      await user.click(dlgBtn("Cancel"));
      await user.click(btn("Edit Hotel, check in"));
      expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Hotel");
    },
  );

  it("viewers see no Add item, Types or Edit controls, on a populated or an empty trip", async () => {
    const full = server([WALK], "viewer");
    await mountItems({ [VIEW]: full.view }, null);
    await screen.findByRole("heading", { level: 4 });
    expect(document.querySelectorAll(".cardedit, .tripactions, [data-empty-add]").length).toBe(0);
    expect(maybeBtn("Add item") === null && maybeBtn("Types") === null && maybeBtn("Edit trip") === null).toBe(true);
  });

  it("viewers see the text-only empty state", async () => {
    const empty = server([], "viewer");
    await mountItems({ [VIEW]: empty.view }, null);
    await screen.findByText("Nothing planned yet.");
    expect(document.querySelectorAll("[data-empty-add], .tripactions").length).toBe(0);
  });

  it("an empty trip shows one Add item (header) and one Add item (first plan) (empty state)", async () => {
    const empty = server([]);
    await mountItems({ [VIEW]: empty.view }, "Add item (first plan)");
    expect(screen.getAllByRole("button", { name: "Add item" }).length).toBe(1);
    expect(screen.getAllByRole("button", { name: "Add item (first plan)" }).length).toBe(1);
    expect(btn("Add item (first plan)").textContent).toBe("Add item");
    expect(btn("Add item (first plan)").hasAttribute("data-empty-add")).toBe(true);
  });

  it("Edit and Add item are aria-disabled and inert after a session failure", async () => {
    const { s, view, put } = server([WALK]);
    let n = 0;
    const { user } = await mountItems({ [VIEW]: () => (++n === 1 ? view() : html(401)), [ITEM_PUT(1)]: put(1, { title: "Walk 2" }) });
    expect(s.items.length).toBe(1);
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toBe("Saved Walk 2."));
    expect(btn("Edit Walk 2").getAttribute("aria-disabled")).toBe("true");
    expect(btn("Add item").getAttribute("aria-disabled")).toBe("true");
    await user.click(btn("Edit Walk 2"));
    await user.click(btn("Add item"));
    expect(dialog() === null).toBe(true);
  });
});

describe("add, edit and delete", () => {
  it("adds from the header: one POST, one message, the new plan shown and focus back on Add item", async () => {
    const { s, view } = server([WALK]);
    const created = planItem({ id: 9, title: "Tea", start_date: "2027-06-05", version: 1 });
    const { user } = await mountItems({
      [VIEW]: view,
      [ITEMS_POST()]: () => {
        s.items = [...s.items, created];
        return itemBody(created, 201);
      },
    });
    await user.click(btn("Add item"));
    expect((screen.getByLabelText("Date") as HTMLInputElement).value).toBe("2027-06-05");
    fillItem({ title: "Tea" });
    await user.click(dlgBtn("Add item"));
    await waitFor(() => expect(notice()).toBe("Added Tea."));
    expect(count(ITEMS_POST())).toBe(1);
    expect(bodyOf(ITEMS_POST())).toMatchObject({ title: "Tea" });
    expect(region()).toBe("Added Tea.");
    expect(h4s().sort().join("|")).toBe("Tea|Walk");
    expect(count(VIEW)).toBe(2);
    expect(focusName()).toBe("Add item");
  });

  it("adds from the empty state and returns focus to the header Add item once the empty-state opener is gone", async () => {
    const { s, view } = server([]);
    const created = planItem({ id: 9, title: "Tea", start_date: "2027-06-06" });
    const { user } = await mountItems(
      {
        [VIEW]: view,
        [ITEMS_POST()]: () => {
          s.items = [created];
          return itemBody(created, 201);
        },
      },
      "Add item (first plan)",
    );
    await user.click(btn("Add item (first plan)"));
    fillItem({ title: "Tea" });
    await user.click(dlgBtn("Add item"));
    await waitFor(() => expect(notice()).toBe("Added Tea."));
    await waitFor(() => expect(focusName()).toBe("Add item"));
    expect(h4s().join("|")).toBe("Tea");
  });

  it("edits: sends the version, patches the view, posts Saved once and keeps focus on the plan's Edit button", async () => {
    const { view, put } = server([WALK, DINNER]);
    const { user } = await mountItems({ [VIEW]: view, [ITEM_PUT(1)]: put(1, { title: "Walk 2" }) });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toBe("Saved Walk 2."));
    expect(bodyOf(ITEM_PUT(1))).toMatchObject({ title: "Walk 2", version: 2 });
    expect(region()).toBe("Saved Walk 2.");
    expect(h4s().join("|")).toBe("Walk 2|Dinner");
    expect(focusName()).toBe("Edit Walk 2");
  });

  it("deleting lands focus on the plan's day heading, scrolled in, with one message", async () => {
    const { view, del } = server([WALK, DINNER]);
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll as unknown as typeof Element.prototype.scrollIntoView;
    const { user } = await mountItems({ [VIEW]: view, [ITEM_DELETE(2)]: del(2) });
    await user.click(btn("Edit Dinner"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(notice()).toBe("Deleted Dinner."));
    expect(bodyOf(ITEM_DELETE(2))).toMatchObject({ version: 4 });
    expect(h4s().join("|")).toBe("Walk");
    expect(activeDay()).toBe("2027-06-06");
    expect(region()).toBe("Deleted Dinner.");
    // Focus sits on the day heading, so the message region's scroll is skipped (only the focused heading is kept in view).
    expect(scroll.mock.calls.length > 0 && scroll.mock.contexts.every((c) => c === document.activeElement)).toBe(true);
  });

  it("a delete answering item_gone says it was already deleted and lands on the day heading", async () => {
    const { s, view } = server([WALK, DINNER]);
    const { user } = await mountItems({
      [VIEW]: view,
      [ITEM_DELETE(2)]: () => {
        s.items = s.items.filter((i) => i.id !== 2);
        return itemGone();
      },
    });
    await user.click(btn("Edit Dinner"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(notice()).toBe("Dinner was already deleted."));
    expect(activeDay()).toBe("2027-06-06");
  });

  it("Cancel closes without any message or request", async () => {
    const { view } = server([WALK]);
    const { user } = await mountItems({ [VIEW]: view });
    await user.click(btn("Edit Walk"));
    await user.click(dlgBtn("Cancel"));
    expect(dialog() === null).toBe(true);
    expect(count(VIEW)).toBe(1);
    expect(region()).toBe("");
    expect(focusName()).toBe("Edit Walk");
  });
});

describe("conflicts", () => {
  const THEIRS = planItem({ id: 1, title: "Walk (theirs)", start_date: "2027-06-06", version: 7 });

  it("Keep mine sends the newer version and posts Saved", async () => {
    const { s, view, put } = server([WALK]);
    let n = 0;
    const { user } = await mountItems({
      [VIEW]: view,
      [ITEM_PUT(1)]: () => {
        if (++n === 1) {
          s.items = [THEIRS];
          return itemConflict(THEIRS);
        }
        return put(1, { title: "Mine" })();
      },
    });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Mine" });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(notice()).toBe("Saved Mine."));
    expect(bodyOf(ITEM_PUT(1), 1)).toMatchObject({ title: "Mine", version: 7 });
    expect(h4s().join("|")).toBe("Mine");
  });

  it("Use theirs drops the edit, sends nothing more and posts the kept-newer text once", async () => {
    const { s, view } = server([WALK]);
    const { user } = await mountItems({
      [VIEW]: view,
      [ITEM_PUT(1)]: () => {
        s.items = [THEIRS];
        return itemConflict(THEIRS);
      },
    });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Mine" });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Use theirs" }));
    await waitFor(() => expect(notice()).toBe("Kept the newer version of Walk (theirs)."));
    expect(count(ITEM_PUT(1))).toBe(1);
    expect(h4s().join("|")).toBe("Walk (theirs)");
    expect(region()).toBe("Kept the newer version of Walk (theirs).");
  });

  it("deleted by someone else: Keep mine adds it again", async () => {
    const { s, view } = server([WALK]);
    const { user } = await mountItems({
      [VIEW]: view,
      [ITEM_PUT(1)]: () => {
        s.items = [];
        return itemGone();
      },
      [ITEMS_POST()]: () => {
        const again = planItem({ id: 12, title: "Mine", start_date: "2027-06-05" });
        s.items = [again];
        return itemBody(again, 201);
      },
    });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Mine" });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(notice()).toBe("Added Mine again."));
    expect(count(ITEMS_POST())).toBe(1);
    expect(h4s().join("|")).toBe("Mine");
  });

  it("deleted by someone else: Use theirs leaves it deleted and focuses the day heading", async () => {
    const { s, view } = server([WALK, DINNER]);
    const { user } = await mountItems({
      [VIEW]: view,
      [ITEM_PUT(2)]: () => {
        s.items = [WALK];
        return itemGone();
      },
    });
    await user.click(btn("Edit Dinner"));
    fillItem({ title: "Mine" });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Use theirs" }));
    await waitFor(() => expect(notice()).toBe("Dinner was deleted by someone else."));
    expect(h4s().join("|")).toBe("Walk");
    expect(activeDay()).toBe("2027-06-06");
  });

  it("a delete that hits a conflict: Keep it posts Kept, Delete anyway deletes the newer version", async () => {
    const { s, view } = server([WALK]);
    let n = 0;
    const { user } = await mountItems({
      [VIEW]: view,
      [ITEM_DELETE(1)]: () => {
        if (++n < 3) {
          return itemConflict(THEIRS);
        }
        s.items = [];
        return noContent();
      },
    });
    await user.click(btn("Edit Walk"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await user.click(await screen.findByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(notice()).toBe("Kept Walk (theirs)."));
    expect(count(ITEM_DELETE(1))).toBe(1);
    await user.click(btn("Edit Walk"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await user.click(await screen.findByRole("button", { name: "Delete anyway" }));
    await waitFor(() => expect(notice()).toBe("Deleted Walk (theirs)."));
    expect(bodyOf(ITEM_DELETE(1), 2)).toMatchObject({ version: 7 });
  });
});

describe("focus after a close", () => {
  it("falls back to the first day heading when the outside group's last plan was deleted", async () => {
    const away = planItem({ id: 5, title: "Away", start_date: "2027-07-20", version: 1 });
    const { view, del } = server([WALK, away]);
    const { user } = await mountItems({ [VIEW]: view, [ITEM_DELETE(5)]: del(5) });
    expect(document.querySelector('h3[data-day="outside"]') !== null).toBe(true);
    await user.click(btn("Edit Away"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(notice()).toBe("Deleted Away."));
    expect(document.querySelector('h3[data-day="outside"]') === null).toBe(true);
    expect(activeDay()).toBe("2027-06-05");
  });

  it("falls back to the empty-state Add item when the trip's last plan was deleted", async () => {
    const { view, del } = server([WALK]);
    const { user } = await mountItems({ [VIEW]: view, [ITEM_DELETE(1)]: del(1) });
    await user.click(btn("Edit Walk"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(notice()).toBe("Deleted Walk."));
    expect(document.activeElement === document.querySelector("[data-empty-add]")).toBe(true);
  });

  it("falls back to the day heading when there is no empty-state Add item (a viewer's trip)", async () => {
    const { s, view, del } = server([WALK]);
    const { user } = await mountItems({
      [VIEW]: view,
      [ITEM_DELETE(1)]: () => {
        s.role = "viewer";
        return del(1)();
      },
    });
    await user.click(btn("Edit Walk"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(notice()).toBe("Deleted Walk."));
    await waitFor(() => expect(activeDay()).toBe("2027-06-05"));
  });

  it("with no plans left, focus goes to the empty-state Add item ahead of the day headings", async () => {
    const { view, del } = server([WALK, DINNER]);
    const { user } = await mountItems({ [VIEW]: view, [ITEM_DELETE(1)]: del(1), [ITEM_DELETE(2)]: del(2) });
    await user.click(btn("Edit Walk"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(notice()).toBe("Deleted Walk."));
    await user.click(btn("Edit Dinner"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(notice()).toBe("Deleted Dinner."));
    expect(document.querySelectorAll("h3[data-day]").length).toBe(3);
    await waitFor(() => expect(document.activeElement === document.querySelector("[data-empty-add]")).toBe(true));
  });

  it("a deleted plan's ideas show on its day before the refetch finishes", async () => {
    const { s, del } = server([WALK]);
    const idea = ideaFx({ id: 5, title: "Tram 28", item_id: 1 });
    const viewWithIdea = () => viewJson({ trip: { ...LISBON, role: s.role }, items: [...s.items], types: [], ideas: [idea] });
    const gate = deferred();
    let n = 0;
    const { user } = await mountItems({ [VIEW]: () => (++n === 1 ? viewWithIdea() : gate.promise), [ITEM_DELETE(1)]: del(1) });
    expect(document.querySelectorAll('ul.ideas[aria-label="Ideas for Walk"]').length).toBe(1);
    await user.click(btn("Edit Walk"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(document.querySelectorAll('ul.ideas[aria-label="Ideas for Day 1"]').length).toBe(1));
    expect(document.querySelectorAll("li.r.dayideas").length).toBe(1);
    expect(document.querySelectorAll("section.anytime li.idea").length).toBe(0);
  });

  it("a save into another day moves focus to that plan's Edit button, overriding the old day heading", async () => {
    const { view, put } = server([WALK, DINNER]);
    const { user } = await mountItems({ [VIEW]: view, [ITEM_PUT(1)]: put(1, { start_date: "2027-06-07" }) });
    await user.click(btn("Edit Walk"));
    fillItem({ date: "2027-06-07" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toBe("Saved Walk."));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Edit Walk");
    expect(dayOf(document.activeElement)).toBe("2027-06-07");
  });

  it("leaves focus alone when the person moved it into the page while the refetch ran", async () => {
    const { view, put } = server([WALK, DINNER]);
    const gate = deferred();
    let n = 0;
    const { user } = await mountItems({ [VIEW]: () => (++n === 1 ? view() : gate.promise), [ITEM_PUT(1)]: put(1, { start_date: "2027-06-07" }) });
    await user.click(btn("Edit Walk"));
    fillItem({ date: "2027-06-07" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(dialog() === null).toBe(true));
    const back = document.querySelector<HTMLElement>("a.back");
    act(() => back?.focus());
    gate.resolve(view());
    await waitFor(() => expect(notice()).toBe("Saved Walk."));
    expect(document.activeElement === back).toBe(true);
  });

  it("a silent refetch settling under an open item dialog leaves focus in the dialog", async () => {
    const { view, put } = server([WALK, DINNER]);
    const gate = deferred();
    let n = 0;
    const { user } = await mountItems({ [VIEW]: () => (++n === 1 ? view() : gate.promise), [ITEM_PUT(1)]: put(1, { title: "Walk 2" }) });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(dialog() === null).toBe(true));
    await user.click(btn("Edit Dinner"));
    gate.resolve(view());
    await waitFor(() => expect(count(VIEW)).toBe(2));
    await flush();
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
  });
});

describe("a trip that is gone", () => {
  const lostSlot = () => screen.getByRole("dialog").querySelector('[role="alert"]')?.textContent ?? "";

  it("trip_not_found from a write keeps the dialog and input with the lost reason, no gone block", async () => {
    const { view } = server([WALK]);
    const { user } = await mountItems({ [VIEW]: view, [ITEM_PUT(1)]: () => json({ error: "trip_not_found" }, 404) });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(lostSlot()).toBe(MSG_LOST_REASON));
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Walk 2");
    expect(dlgBtn("Save").getAttribute("aria-disabled")).toBe("true");
    expect(goneBlock()).toBe("");
    expect(region()).toBe("");
    expect(notice()).toBe("");
  });

  it("trip_not_found from the null-current reload keeps the conflict view with the lost reason", async () => {
    const { view } = server([WALK]);
    let n = 0;
    const { user } = await mountItems({
      [VIEW]: () => (++n === 1 ? view() : json({ error: "trip_not_found" }, 404)),
      [ITEM_PUT(1)]: () => itemConflict(null),
    });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Mine" });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(lostSlot()).toBe(MSG_LOST_REASON));
    expect(goneBlock()).toBe("");
    expect(dialog() !== null).toBe(true);
    expect(dlgBtn("Keep mine").getAttribute("aria-disabled")).toBe("true");
    expect(region()).toBe("");
  });

  it("a gone refetch drops the parked message", async () => {
    const { view, put } = server([WALK]);
    let n = 0;
    const { user } = await mountItems({ [VIEW]: () => (++n === 1 ? view() : json({ error: "trip_not_found" }, 404)), [ITEM_PUT(1)]: put(1, { title: "Walk 2" }) });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(goneBlock()).toContain(MSG_TRIP_GONE));
    expect(region()).toBe("");
    expect(notice()).toBe("");
  });
});

describe("outcome x refetch result", () => {
  it("refetch failed: the status line names the item, Try again shows, no success message", async () => {
    const { view, put } = server([WALK]);
    let n = 0;
    const { user } = await mountItems({ [VIEW]: () => (++n === 1 ? view() : html(503)), [ITEM_PUT(1)]: put(1, { title: "Walk 2" }) });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(statusText()).toBe(itemRefreshFailedText("Walk 2")));
    expect(maybeBtn("Try again") !== null).toBe(true);
    expect(region()).toBe("");
    expect(notice()).toBe("");
  });

  it("refetch session failure: only the outcome text is announced, with no status line and no region message", async () => {
    const { view, del } = server([WALK, DINNER]);
    let n = 0;
    const { user } = await mountItems({ [VIEW]: () => (++n === 1 ? view() : html(401)), [ITEM_DELETE(2)]: del(2) });
    await user.click(btn("Edit Dinner"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(notice()).toBe("Deleted Dinner."));
    expect(statusText()).toBe("");
    expect(region()).toBe("");
    expect(maybeBtn("Try again") === null).toBe(true);
  });

  it("an outcome that wrote nothing (Use theirs) never claims a server state when the refetch fails", async () => {
    const { view } = server([WALK]);
    let n = 0;
    const { user } = await mountItems({
      [VIEW]: () => {
        n += 1;
        return n === 1 ? view() : n === 2 ? html(401) : view();
      },
      [ITEM_PUT(1)]: () => itemConflict(planItem({ id: 1, title: "Theirs", start_date: "2027-06-05", version: 8 })),
    });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Mine" });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Use theirs" }));
    await waitFor(() => expect(notice()).toBe(MSG_ITEM_NOT_REFRESHED));
    expect(region()).toBe("");
  });

  it("a saved edit whose refetch session-fails announces the saved text", async () => {
    const { view, put } = server([WALK]);
    let n = 0;
    const { user } = await mountItems({ [VIEW]: () => (++n === 1 ? view() : html(401)), [ITEM_PUT(1)]: put(1, { title: "Walk 2" }) });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toBe("Saved Walk 2."));
    expect(region()).toBe("");
  });

  it("refetch ok: exactly one message, announced once", async () => {
    const { view, put } = server([WALK]);
    const { user } = await mountItems({ [VIEW]: view, [ITEM_PUT(1)]: put(1, { title: "Walk 2" }) });
    const seen: string[] = [];
    const el = screen.getByTestId("app-notice");
    const watcher = new MutationObserver(() => {
      const t = el.textContent ?? "";
      if (t !== "" && seen[seen.length - 1] !== t) {
        seen.push(t);
      }
    });
    watcher.observe(el, { childList: true, characterData: true, subtree: true });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toBe("Saved Walk 2."));
    watcher.disconnect();
    expect(seen.join("|")).toBe("Saved Walk 2.");
    expect(document.querySelectorAll(".notice p").length).toBe(1);
  });

  it("a message whose refetch settles while a different dialog is open goes to the region only, never that dialog's slot", async () => {
    const { view, put } = server([WALK]);
    const gate = deferred();
    let n = 0;
    const { user } = await mountItems({ [VIEW]: () => (++n === 1 ? view() : gate.promise), [ITEM_PUT(1)]: put(1, { title: "Walk 2" }) });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(dialog() === null).toBe(true));
    await user.click(btn("Edit trip"));
    gate.resolve(view());
    await waitFor(() => expect(region()).toBe("Saved Walk 2."));
    expect(slot()).toBe("");
    expect(notice()).toBe("");
  });

  it("a refetch started before a write never paints over the write's result", async () => {
    const { s, view, put } = server([WALK]);
    const stale = deferred();
    let n = 0;
    const { user } = await mountItems({
      [VIEW]: () => {
        n += 1;
        return n === 2 ? stale.promise : view();
      },
      [ITEM_PUT(1)]: () => {
        const title = count(ITEM_PUT(1)) === 1 ? "Walk A" : "Walk B";
        return put(1, { title })();
      },
    });
    await user.click(btn("Edit Walk"));
    fillItem({ title: "Walk A" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(VIEW)).toBe(2));
    await user.click(btn("Edit Walk A"));
    fillItem({ title: "Walk B" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toBe("Saved Walk B."));
    stale.resolve(viewJson({ trip: LISBON, items: [WALK], types: [] }));
    await flush();
    expect(h4s().join("|")).toBe("Walk B");
    expect(s.items.length).toBe(1);
    expect(within(document.body).queryByRole("heading", { level: 4, name: /Walk A/ }) === null).toBe(true);
  });
});
