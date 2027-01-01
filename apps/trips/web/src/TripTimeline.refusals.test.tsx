// Step 9 of the trips-choices plan: the new limits are explained where people hit them (item dialog, delete confirm, Undo
// and the "Added" message). Each test name states the event and the behaviour that follows.
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Choice, Item, Mark } from "./api";
import { addedToPlanText, clearedMarksText, deleteDissolvesText, inChoiceHintText, undoInChoiceText } from "./messages";
import {
  alertLine,
  btn,
  count,
  dialog,
  dlgBtn,
  fillItem,
  ideaFx,
  ITEM_DELETE,
  ITEM_PUT,
  itemConflict,
  json,
  listOf,
  mountTrips,
  notice,
  planItem,
  setField,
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

const LISBON = trip({ id: 1, name: "Lisbon", start_date: "2027-06-05", end_date: "2027-06-07", time_zone: "Europe/Lisbon", version: 3 });
const VIEW = "GET /api/trips/1/view";
const DAY = "2027-06-05";
const BEACH = planItem({ id: 1, title: "Beach", start_date: DAY, start_time: "13:30", version: 2 });
const MUSEUM = planItem({ id: 2, title: "Museum", type: "explore", start_date: DAY, start_time: "14:00" });
const NAP = planItem({ id: 3, title: "Nap", type: "rest", start_date: DAY, slot: "afternoon", version: 2 });
const CHOICE: Choice = { id: 7, version: 1, item_ids: [1, 2] };
const REFUSED = () => json({ error: "item_in_choice", choice: { id: 7, titles: ["Museum"] } }, 409);

type Fx = { items: Item[]; choices: Choice[]; marks?: Mark[] };

async function mountFx(fx: Fx, routes: Routes = {}, edit = "Edit Beach") {
  const view = () => viewJson({ trip: { ...LISBON, role: "owner" }, items: fx.items, types: [], ideas: [], choices: fx.choices, marks: fx.marks ?? [] });
  const m = mountTrips({ "GET /api/trips": listOf([]), [VIEW]: view, ...routes }, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  await screen.findByRole("button", { name: edit });
  return m;
}

const flushAll = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const hint = () => document.getElementById("item-choice-hint")?.textContent ?? "NONE";
const invalidIds = () =>
  Array.from(document.querySelectorAll('[aria-invalid="true"]'))
    .map((e) => e.id)
    .join("|");
const radio = (name: string) => screen.getByRole("radio", { name });

describe("the hint in the item dialog", () => {
  it("opening a plan in a live choice shows the hint with the other titles", async () => {
    const { user } = await mountFx({ items: [BEACH, MUSEUM], choices: [CHOICE] });
    await user.click(btn("Edit Beach"));
    expect(hint()).toBe(inChoiceHintText(["Museum"]));
    expect(hint()).toBe("In a choice with Museum. To move it to another day or part of the day, ungroup the choice first.");
  });

  it("a degenerate choice (one option) shows the hint without titles", async () => {
    const { user } = await mountFx({ items: [BEACH], choices: [{ id: 7, version: 1, item_ids: [1] }] });
    await user.click(btn("Edit Beach"));
    expect(hint()).toBe("In a choice. To move it to another day or part of the day, ungroup the choice first.");
  });

  it("a plan in no choice shows no hint", async () => {
    const { user } = await mountFx({ items: [BEACH, MUSEUM], choices: [] });
    await user.click(btn("Edit Beach"));
    expect(hint()).toBe("NONE");
  });

  it("when the held view lacks the choice, the refusal's titles show it", async () => {
    const { user } = await mountFx({ items: [BEACH, MUSEUM], choices: [] }, { [ITEM_PUT(1)]: REFUSED });
    await user.click(btn("Edit Beach"));
    fillItem({ date: "2027-06-06" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(hint()).toBe(inChoiceHintText(["Museum"])));
  });
});

describe("an item_in_choice refusal", () => {
  async function refuse(change: () => void, item = BEACH, others: Item[] = [MUSEUM]) {
    const fx = { items: [item, ...others], choices: [{ id: 7, version: 1, item_ids: [item.id, others[0].id] }] };
    const m = await mountFx(fx, { [ITEM_PUT(item.id)]: REFUSED }, `Edit ${item.title}`);
    await m.user.click(btn(`Edit ${item.title}`));
    change();
    await m.user.click(dlgBtn("Save"));
    await waitFor(() => expect(alertLine()).toContain("Ungroup the choice first"));
    return m;
  }

  it.each([
    [
      "the type picker (changed to stay)",
      () => {
        fireEvent.click(radio("Stay"));
        setField("Check-out date", "2027-06-06");
      },
      BEACH,
      "item-type",
    ],
    ["the date field", () => fillItem({ date: "2027-06-06" }), BEACH, "item-start-date"],
    ["the When group (time mode)", () => fireEvent.click(radio("Any time")), BEACH, "item-when"],
    ["the slot group", () => fireEvent.click(radio("Evening")), NAP, "item-slot"],
    ["the start time", () => setField("Start time", "18:00"), BEACH, "item-start-time"],
  ] as [string, () => void, Item, string][])("marks %s, focuses it and keeps the alert", async (_n, change, item, id) => {
    await refuse(change, item, item.id === 3 ? [planItem({ id: 4, title: "Siesta", slot: "afternoon", start_date: DAY })] : [MUSEUM]);
    expect(invalidIds()).toBe(id);
    const el = document.getElementById(id) as HTMLElement;
    expect(el.getAttribute("aria-describedby")?.includes("item-choice-hint")).toBe(true);
    const focused = document.activeElement as HTMLElement;
    expect(focused === el || el.contains(focused)).toBe(true);
    expect(alertLine().startsWith("This plan is in a choice with")).toBe(true);
  });

  it("keeps the dialog open with the typed title and the changed field, and refetches quietly", async () => {
    await refuse(() => {
      fillItem({ title: "Beach day", date: "2027-06-06" });
    });
    expect(dialog() !== null).toBe(true);
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Beach day");
    expect((screen.getByLabelText("Date") as HTMLInputElement).value).toBe("2027-06-06");
    await waitFor(() => expect(count(VIEW)).toBe(2));
    expect(dialog() !== null).toBe(true);
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Beach day");
    expect((screen.getByLabelText("Date") as HTMLInputElement).value).toBe("2027-06-06");
  });

  it("editing the marked control clears its aria-invalid", async () => {
    await refuse(() => fillItem({ date: "2027-06-06" }));
    expect(invalidIds()).toBe("item-start-date");
    fillItem({ date: "2027-06-07" });
    await waitFor(() => expect(invalidIds()).toBe(""));
  });

  it("a refused Keep mine marks and focuses the changed control again", async () => {
    const THEIRS = planItem({ id: 1, title: "Beach (theirs)", start_date: DAY, start_time: "13:30", version: 7 });
    let n = 0;
    const { user } = await mountFx(
      { items: [BEACH, MUSEUM], choices: [CHOICE] },
      { [ITEM_PUT(1)]: () => (++n === 1 ? itemConflict(THEIRS) : REFUSED()) },
    );
    await user.click(btn("Edit Beach"));
    fillItem({ date: "2027-06-06" });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(invalidIds()).toBe("item-start-date"));
    expect(document.activeElement?.id).toBe("item-start-date");
    expect(alertLine()).toContain("Ungroup the choice first");
    expect((screen.getByLabelText("Date") as HTMLInputElement).value).toBe("2027-06-06");
  });
});

describe("the delete confirm", () => {
  const SOLO = [BEACH, MUSEUM];

  it("warns that deleting a 2-option choice's plan ungroups the other one", async () => {
    const { user } = await mountFx({ items: SOLO, choices: [CHOICE] });
    await user.click(btn("Edit Beach"));
    await user.click(dlgBtn("Delete item…"));
    expect(screen.getByText(deleteDissolvesText("Museum", 0)) !== null).toBe(true);
    expect(deleteDissolvesText("Museum", 0)).toBe("This also ungroups “Museum”, and its “I'm in” marks are cleared.");
  });

  it("counts the other plan's marks, singular and plural", () => {
    expect(deleteDissolvesText("Museum", 1)).toBe("This also ungroups “Museum”, and its 1 “I'm in” mark is cleared.");
    expect(deleteDissolvesText("Museum", 2)).toBe("This also ungroups “Museum”, and its 2 “I'm in” marks are cleared.");
  });

  it("shows the mark count from the held view", async () => {
    const marks: Mark[] = [
      { kind: "option", id: 2, name: "Ana", mine: false },
      { kind: "option", id: 2, name: "Leo", mine: false },
      { kind: "option", id: 1, name: "Ana", mine: false },
    ];
    const { user } = await mountFx({ items: SOLO, choices: [CHOICE], marks });
    await user.click(btn("Edit Beach"));
    await user.click(dlgBtn("Delete item…"));
    expect(screen.getByText(deleteDissolvesText("Museum", 2)) !== null).toBe(true);
  });

  it("says nothing when the choice keeps two or more options", async () => {
    const NAP2 = planItem({ id: 3, title: "Nap", type: "rest", start_date: DAY, start_time: "15:00" });
    const { user } = await mountFx({ items: [BEACH, MUSEUM, NAP2], choices: [{ id: 7, version: 1, item_ids: [1, 2, 3] }] });
    await user.click(btn("Edit Beach"));
    await user.click(dlgBtn("Delete item…"));
    expect(screen.queryByText(/This also ungroups/) === null).toBe(true);
  });

  it("says nothing for a plan in no choice", async () => {
    const { user } = await mountFx({ items: SOLO, choices: [] });
    await user.click(btn("Edit Beach"));
    await user.click(dlgBtn("Delete item…"));
    expect(screen.queryByText(/This also ungroups/) === null).toBe(true);
  });

  it("repeats the sentence in the Delete anyway view", async () => {
    const THEIRS = planItem({ id: 1, title: "Beach (theirs)", start_date: DAY, start_time: "13:30", version: 7 });
    const { user } = await mountFx({ items: SOLO, choices: [CHOICE] }, { [ITEM_DELETE(1)]: () => itemConflict(THEIRS) });
    await user.click(btn("Edit Beach"));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await screen.findByRole("button", { name: "Delete anyway" });
    expect(screen.getByText(/This also ungroups “Museum”, and/) !== null).toBe(true);
  });
});

describe("Undo and Added after a conversion", () => {
  const ADD = "POST /api/trips/1/ideas/11/add-to-plan";
  const UNDO = "POST /api/trips/1/items/50/undo-add-to-plan";
  const ON_DAY = ideaFx({ id: 11, title: "Fado night", day: "2027-06-06", version: 2, author_email: "alex@example.com" });
  const NEW_ITEM = planItem({ id: 50, title: "Fado night", start_date: "2027-06-06", version: 1 });
  const undoBtn = () => document.querySelector<HTMLElement>("section.notices button.primary");

  async function mountConversion(cleared: number | undefined, undo?: () => Response) {
    let added = false;
    const body = cleared === undefined ? { item: NEW_ITEM } : { item: NEW_ITEM, cleared_marks: cleared };
    const routes: Routes = {
      "GET /api/trips": listOf([]),
      [VIEW]: () =>
        viewJson({ trip: { ...LISBON, role: "owner" }, items: added ? [BEACH, NEW_ITEM] : [BEACH], types: [], ideas: added ? [] : [ON_DAY], choices: [], marks: [] }),
      [ADD]: () => {
        added = true;
        return json(body, 201);
      },
    };
    if (undo !== undefined) {
      routes[UNDO] = undo;
    }
    const m = mountTrips(routes, "#/trips/1");
    await screen.findByRole("heading", { level: 2, name: "Lisbon" });
    await screen.findByRole("button", { name: "Add to plan: Fado night" });
    await m.user.click(btn("Add to plan: Fado night"));
    await flushAll();
    return m;
  }

  it("undo_in_choice posts the reason with no Undo, leaves the plan and refetches", async () => {
    await mountConversion(undefined, () => json({ error: "undo_in_choice" }, 409));
    await waitFor(() => expect(undoBtn() !== null).toBe(true));
    const before = count(VIEW);
    await act(async () => {
      fireEvent.click(undoBtn() as HTMLElement);
    });
    await waitFor(() => expect(notice()).toBe(undoInChoiceText("Fado night")));
    expect(notice()).toBe("“Fado night” is part of a choice now, so it stays in the plan.");
    expect(undoBtn() === null).toBe(true);
    await waitFor(() => expect(count(VIEW)).toBeGreaterThan(before));
    expect(screen.getAllByText(/Fado night/).length > 0).toBe(true);
  });

  it("appends the cleared count to Added: 1 is singular, N is plural, 0 or absent adds nothing", async () => {
    await mountConversion(1);
    await waitFor(() => expect(notice()).toBe(`${addedToPlanText("Fado night", 2)} ${clearedMarksText(1)}`));
    expect(notice().endsWith("Its 1 “I'm in” mark was cleared.")).toBe(true);
  });

  it("plural count", async () => {
    await mountConversion(3);
    await waitFor(() => expect(notice()).toBe(`${addedToPlanText("Fado night", 2)} Its 3 “I'm in” marks were cleared.`));
  });

  it("no cleared marks leaves the message unchanged", async () => {
    await mountConversion(0);
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Fado night", 2)));
  });
});
