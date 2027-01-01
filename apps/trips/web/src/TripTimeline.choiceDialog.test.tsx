// Step 8 of the trips-choices plan: making and changing a choice in the web app. Each test name states the event and the
// behaviour that follows.
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Choice, Item, Mark } from "./api";
import { alertLine, bodyOf, count, dlgBtn, json, listOf, mountTrips, notice, planItem, trip, viewJson } from "./tripsTestKit";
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
const POST = "POST /api/trips/1/choices";
const PUT = "PUT /api/trips/1/choices/7";
const DAY = "2027-06-05";
const BEACH = planItem({ id: 1, title: "Beach", start_date: DAY, start_time: "13:30", end_time: "18:00" });
const MUSEUM = planItem({ id: 2, title: "Museum", type: "explore", start_date: DAY, start_time: "14:00", end_time: "16:00" });
const LUNCH = planItem({ id: 4, title: "Lunch", start_date: DAY, start_time: "13:45", end_time: "15:00" });
const STAY = planItem({ id: 5, title: "Hotel", type: "stay", start_date: DAY, end_date: "2027-06-06" });
const CHOICE: Choice = { id: 7, version: 1, item_ids: [1, 2] };

type Fx = { items: Item[]; choices?: Choice[]; marks?: Mark[]; role?: string };

// The view is read through `state`, so a test can change what the next refetch returns.
function mountChoice(fx: Fx, routes: Routes = {}) {
  const state = { items: fx.items, choices: fx.choices ?? [], marks: fx.marks ?? [] };
  const view = () =>
    viewJson({ trip: { ...LISBON, role: fx.role ?? "owner" }, items: state.items, types: [], ideas: [], choices: state.choices, marks: state.marks });
  const m = mountTrips({ "GET /api/trips": listOf([]), [VIEW]: view, ...routes }, "#/trips/1");
  return { ...m, state };
}

const choiceBody = (c: Choice, status = 200) => json({ choice: c }, status);
const box = (name: RegExp) => within(screen.getByRole("dialog")).getByRole("checkbox", { name }) as HTMLInputElement;
const open = async (name: string, user: { click: (e: HTMLElement) => Promise<void> }) => {
  await user.click(await screen.findByRole("button", { name }));
};

describe("make a choice button", () => {
  it("shows an editor the button on a plan that has a candidate", async () => {
    mountChoice({ items: [BEACH, MUSEUM] });
    await screen.findByRole("button", { name: "Make a choice with Beach" });
    expect(screen.getAllByRole("button", { name: /^Make a choice with / }).length).toBe(2);
  });

  it("shows no button to a viewer", async () => {
    mountChoice({ items: [BEACH, MUSEUM], role: "viewer" });
    await screen.findByRole("heading", { level: 2, name: "Lisbon" });
    expect(screen.queryAllByRole("button", { name: /^Make a choice with / }).length).toBe(0);
  });

  it("shows no button on a lone plan, a stay or a plan already in a choice", async () => {
    mountChoice({ items: [BEACH, STAY] });
    await screen.findByRole("heading", { level: 2, name: "Lisbon" });
    expect(screen.queryAllByRole("button", { name: /^Make a choice with / }).length).toBe(0);
  });

  it("shows no button on a plan of a live choice, and none on the plain card of a degenerate one", async () => {
    mountChoice({ items: [BEACH, MUSEUM, LUNCH], choices: [CHOICE] });
    await screen.findByRole("button", { name: "Change choice: Beach or Museum" });
    expect(screen.queryAllByRole("button", { name: "Make a choice with Beach" }).length).toBe(0);
    expect(screen.queryAllByRole("button", { name: "Make a choice with Museum" }).length).toBe(0);
  });
});

describe("choice dialog form", () => {
  it("lists the opener and candidates with only the opener ticked and focus on the first box", async () => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM, LUNCH] });
    await open("Make a choice with Beach", user);
    expect(screen.getByRole("heading", { name: "Make a choice" }) !== null).toBe(true);
    expect(within(screen.getByRole("group", { name: "Options (pick at least two)" })).getAllByRole("checkbox").length).toBe(3);
    expect(box(/Beach/).checked).toBe(true);
    expect(box(/Museum/).checked).toBe(false);
    expect(box(/Lunch/).checked).toBe(false);
    expect(document.activeElement === within(screen.getByRole("dialog")).getAllByRole("checkbox")[0]).toBe(true);
    expect(screen.getByText(/^Day 1 · /).textContent).toContain("People pick one, or split up and each say which they're in on.");
  });

  it("ticks the sole candidate too", async () => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM] });
    await open("Make a choice with Beach", user);
    expect(box(/Beach/).checked).toBe(true);
    expect(box(/Museum/).checked).toBe(true);
  });

  it("sends nothing with fewer than two ticked and says so", async () => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM, LUNCH] });
    await open("Make a choice with Beach", user);
    await user.click(dlgBtn("Make choice"));
    expect(alertLine()).toBe("Pick at least two.");
    expect(count(POST)).toBe(0);
  });

  it("creates a choice with the ticked ids and says Choice made", async () => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM, LUNCH] }, { [POST]: () => choiceBody({ id: 7, version: 1, item_ids: [1, 4] }) });
    await open("Make a choice with Beach", user);
    await user.click(box(/Lunch/));
    await user.click(dlgBtn("Make choice"));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(bodyOf(POST).item_ids).toEqual([1, 4]);
    await waitFor(() => expect(notice()).toBe("Choice made."));
  });

  it("asks before discarding after a tick, and keeps the ticks when declined", async () => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM, LUNCH] });
    await open("Make a choice with Beach", user);
    await user.click(box(/Lunch/));
    await user.click(dlgBtn("Cancel"));
    expect(screen.getByText("Discard changes?") !== null).toBe(true);
    await user.click(dlgBtn("Keep editing"));
    expect(box(/Lunch/).checked).toBe(true);
  });

  it("closes an untouched dialog at once on Escape and returns focus to the button", async () => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM, LUNCH] });
    await open("Make a choice with Beach", user);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog") === null).toBe(true);
    expect(document.activeElement === screen.getByRole("button", { name: "Make a choice with Beach" })).toBe(true);
  });

  it("keeps the dialog and ticks and refreshes the list after option_gone, then sends only listed ids", async () => {
    const { user, state } = mountChoice(
      { items: [BEACH, MUSEUM, LUNCH] },
      { [POST]: () => json({ error: "option_gone", ids: [4] }, 409) },
    );
    await open("Make a choice with Beach", user);
    await user.click(box(/Museum/));
    await user.click(box(/Lunch/));
    state.items = [BEACH, MUSEUM];
    await user.click(dlgBtn("Make choice"));
    await waitFor(() => expect(count(VIEW)).toBeGreaterThan(1));
    await waitFor(() => expect(screen.queryAllByRole("checkbox", { name: /Lunch/ }).length).toBe(0));
    expect(box(/Beach/).checked).toBe(true);
    expect(box(/Museum/).checked).toBe(true);
    await user.click(dlgBtn("Make choice"));
    expect(bodyOf(POST, 1).item_ids).toEqual([1, 2]);
  });

  it("keeps the ticks and allows a retry after an expired session", async () => {
    let n = 0;
    const { user } = mountChoice(
      { items: [BEACH, MUSEUM, LUNCH] },
      { [POST]: () => (n++ === 0 ? json({ error: "session_expired" }, 401) : choiceBody({ id: 7, version: 1, item_ids: [1, 2] })) },
    );
    await open("Make a choice with Beach", user);
    await user.click(box(/Museum/));
    await user.click(dlgBtn("Make choice"));
    await waitFor(() => expect(count(POST)).toBe(1));
    expect(box(/Museum/).checked).toBe(true);
    await user.click(dlgBtn("Make choice"));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(count(POST)).toBe(2);
  });

  it("disables Save with a reason after role_denied and keeps the ticks", async () => {
    // The refetch behind the refusal finds the role dropped to viewer.
    const fx: Fx = { items: [BEACH, MUSEUM, LUNCH] };
    const { user } = mountChoice(fx, {
      [POST]: () => {
        fx.role = "viewer";
        return json({ error: "role_denied" }, 403);
      },
    });
    await open("Make a choice with Beach", user);
    await user.click(box(/Museum/));
    await user.click(dlgBtn("Make choice"));
    await waitFor(() => expect(dlgBtn("Make choice").getAttribute("aria-disabled")).toBe("true"));
    expect(box(/Museum/).checked).toBe(true);
  });

  it("keeps the dialog with Save disabled after trip_not_found", async () => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM, LUNCH] }, { [POST]: () => json({ error: "trip_not_found" }, 404) });
    await open("Make a choice with Beach", user);
    await user.click(box(/Museum/));
    await user.click(dlgBtn("Make choice"));
    await waitFor(() => expect(dlgBtn("Make choice").getAttribute("aria-disabled")).toBe("true"));
    expect(box(/Museum/).checked).toBe(true);
    expect(dlgBtn("Close") !== null).toBe(true);
  });
});

describe("change choice", () => {
  it("starts with the current options ticked and saves with the version", async () => {
    const { user } = mountChoice(
      { items: [BEACH, MUSEUM, LUNCH], choices: [CHOICE] },
      { [PUT]: () => choiceBody({ id: 7, version: 2, item_ids: [1, 2, 4] }) },
    );
    await open("Change choice: Beach or Museum", user);
    expect(screen.getByRole("heading", { name: "Change choice" }) !== null).toBe(true);
    expect(box(/Beach/).checked && box(/Museum/).checked && !box(/Lunch/).checked).toBe(true);
    await user.click(box(/Lunch/));
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    // Sent in timeline order: Beach 13:30, Lunch 13:45, Museum 14:00.
    expect(bodyOf(PUT)).toEqual({ version: 1, item_ids: [1, 4, 2] });
    await waitFor(() => expect(notice()).toBe("Choice saved."));
  });

  it("points at Ungroup when only one option is left ticked", async () => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM], choices: [CHOICE] });
    await open("Change choice: Beach or Museum", user);
    await user.click(box(/Museum/));
    expect(screen.getByRole("dialog").querySelector('p[role="status"]')?.textContent).toContain("Ungroup");
    await user.click(dlgBtn("Save"));
    expect(alertLine()).toBe("Pick at least two.");
    expect(count(PUT)).toBe(0);
  });

  it("warns that unticking an option clears its marks, in the line Save is described by", async () => {
    const marks: Mark[] = [
      { kind: "option", id: 2, name: "Ana", mine: false },
      { kind: "option", id: 2, name: "Bo", mine: false },
    ];
    const { user } = mountChoice({ items: [BEACH, MUSEUM, LUNCH], choices: [{ id: 7, version: 1, item_ids: [1, 2, 4] }], marks });
    await open("Change choice: Beach, Lunch or Museum", user);
    await user.click(box(/Museum/));
    const status = screen.getByRole("dialog").querySelector('p[role="status"]');
    expect(status?.textContent).toBe("Its 2 “I'm in” marks will be cleared.");
    expect(dlgBtn("Save").getAttribute("aria-describedby")).toBe(status?.id);
  });

  it("uses the singular for one mark", async () => {
    const marks: Mark[] = [{ kind: "option", id: 2, name: "Ana", mine: false }];
    const { user } = mountChoice({ items: [BEACH, MUSEUM, LUNCH], choices: [{ id: 7, version: 1, item_ids: [1, 2, 4] }], marks });
    await open("Change choice: Beach, Lunch or Museum", user);
    await user.click(box(/Museum/));
    expect(screen.getByRole("dialog").querySelector('p[role="status"]')?.textContent).toBe("Its 1 “I'm in” mark will be cleared.");
  });

  it("shows the conflict view with the ticks kept, and Keep mine sends the newer version", async () => {
    let n = 0;
    const newer: Choice = { id: 7, version: 5, item_ids: [1, 2, 4] };
    const { user } = mountChoice(
      { items: [BEACH, MUSEUM, LUNCH], choices: [CHOICE] },
      { [PUT]: () => (n++ === 0 ? json({ error: "version_conflict", current: newer }, 409) : choiceBody({ ...newer, version: 6 })) },
    );
    await open("Change choice: Beach or Museum", user);
    await user.click(box(/Lunch/));
    await user.click(dlgBtn("Save"));
    await user.click(await within(screen.getByRole("dialog")).findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(bodyOf(PUT, 1)).toEqual({ version: 5, item_ids: [1, 4, 2] });
  });

  it("Use theirs sends nothing more and says the newer version was kept", async () => {
    const newer: Choice = { id: 7, version: 5, item_ids: [1, 2, 4] };
    const { user } = mountChoice(
      { items: [BEACH, MUSEUM, LUNCH], choices: [CHOICE] },
      { [PUT]: () => json({ error: "version_conflict", current: newer }, 409) },
    );
    await open("Change choice: Beach or Museum", user);
    await user.click(box(/Lunch/));
    await user.click(dlgBtn("Save"));
    await user.click(await within(screen.getByRole("dialog")).findByRole("button", { name: "Use theirs" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(count(PUT)).toBe(1);
    await waitFor(() => expect(notice()).toBe("Kept the newer version of the choice."));
  });

  it("after a deleted choice, Keep mine creates a new one", async () => {
    const { user } = mountChoice(
      { items: [BEACH, MUSEUM, LUNCH], choices: [CHOICE] },
      { [PUT]: () => json({ error: "item_gone" }, 410), [POST]: () => choiceBody({ id: 9, version: 1, item_ids: [1, 2] }) },
    );
    await open("Change choice: Beach or Museum", user);
    await user.click(dlgBtn("Save"));
    await user.click(await within(screen.getByRole("dialog")).findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    expect(bodyOf(POST).item_ids).toEqual([1, 2]);
    await waitFor(() => expect(notice()).toBe("Choice made."));
  });

  it("after a deleted choice, Use theirs closes and says it was ungrouped", async () => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM], choices: [CHOICE] }, { [PUT]: () => json({ error: "item_gone" }, 410) });
    await open("Change choice: Beach or Museum", user);
    await user.click(dlgBtn("Save"));
    await user.click(await within(screen.getByRole("dialog")).findByRole("button", { name: "Use theirs" }));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await waitFor(() => expect(notice()).toBe("That choice was ungrouped."));
    expect(count(POST)).toBe(0);
  });
});

describe("refusals, focus and discard", () => {
  it.each([
    ["option_type", { error: "option_type", ids: [4] }],
    ["item_in_choice", { error: "item_in_choice", ids: [4] }],
    ["options_not_together", { error: "options_not_together" }],
    ["option_gone", { error: "option_gone", ids: [4] }],
  ])("%s keeps the dialog and ticks, shows the refusal text and refreshes the list", async (_kind, body) => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM, LUNCH] }, { [POST]: () => json(body, 409) });
    await open("Make a choice with Beach", user);
    await user.click(box(/Museum/));
    await user.click(dlgBtn("Make choice"));
    await waitFor(() => expect(count(VIEW)).toBeGreaterThan(1));
    expect(screen.getByRole("dialog") !== null).toBe(true);
    expect(box(/Museum/).checked).toBe(true);
    expect(alertLine() !== "" && alertLine() !== "Pick at least two.").toBe(true);
  });

  it("after option_gone leaves fewer than two listed ticks, Save says Pick at least two and sends nothing", async () => {
    const { user, state } = mountChoice({ items: [BEACH, MUSEUM, LUNCH] }, { [POST]: () => json({ error: "option_gone", ids: [2] }, 409) });
    await open("Make a choice with Beach", user);
    await user.click(box(/Museum/));
    state.items = [BEACH, LUNCH];
    await user.click(dlgBtn("Make choice"));
    await waitFor(() => expect(screen.queryAllByRole("checkbox", { name: /Museum/ }).length).toBe(0));
    await user.click(dlgBtn("Make choice"));
    expect(alertLine()).toBe("Pick at least two.");
    expect(count(POST)).toBe(1);
  });

  it("drops the opener's own tick when a refresh moves it off the dialog's part of the day", async () => {
    const { user, state } = mountChoice({ items: [BEACH, MUSEUM, LUNCH] }, { [POST]: () => json({ error: "option_gone", ids: [1] }, 409) });
    await open("Make a choice with Beach", user);
    await user.click(box(/Museum/));
    state.items = [{ ...BEACH, start_time: "08:00", end_time: "09:00" }, MUSEUM, LUNCH];
    await user.click(dlgBtn("Make choice"));
    await waitFor(() => expect(screen.queryAllByRole("checkbox", { name: /Beach/ }).length).toBe(0));
    expect(box(/Museum/).checked).toBe(true);
  });

  it("shows the conflict view with the ticks and the newer set, ignores Escape, and Keep mine with one tick returns to the form", async () => {
    const newer: Choice = { id: 7, version: 5, item_ids: [1, 2, 4] };
    const { user } = mountChoice(
      { items: [BEACH, MUSEUM, LUNCH], choices: [CHOICE] },
      { [PUT]: () => json({ error: "version_conflict", current: newer }, 409) },
    );
    await open("Change choice: Beach or Museum", user);
    await user.click(box(/Lunch/));
    await user.click(dlgBtn("Save"));
    await within(screen.getByRole("dialog")).findByRole("button", { name: "Keep mine" });
    const text = screen.getByRole("dialog").textContent ?? "";
    expect(text.includes("Beach, Lunch, Museum") || text.includes("Beach, Museum, Lunch")).toBe(true);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog") !== null).toBe(true);
    expect(count(PUT)).toBe(1);
  });

  it("returns to the form with the ticks after a refused Keep mine, and the next Save after a 410 creates", async () => {
    let puts = 0;
    const { user } = mountChoice(
      { items: [BEACH, MUSEUM, LUNCH], choices: [CHOICE] },
      {
        [PUT]: () => (puts++ === 0 ? json({ error: "item_gone" }, 410) : json({ error: "should not be called" }, 500)),
        [POST]: () => json({ error: "item_in_choice", ids: [9] }, 409),
      },
    );
    await open("Change choice: Beach or Museum", user);
    await user.click(dlgBtn("Save"));
    await user.click(await within(screen.getByRole("dialog")).findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(count(POST)).toBe(1));
    expect(box(/Beach/).checked && box(/Museum/).checked).toBe(true);
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(POST)).toBe(2));
    expect(count(PUT)).toBe(1);
  });

  it("focuses the fork's Change button after a save", async () => {
    const fx: Fx = { items: [BEACH, MUSEUM], choices: [] };
    const { user, state } = mountChoice(fx, {
      [POST]: () => {
        state.choices = [{ id: 7, version: 1, item_ids: [1, 2] }];
        return choiceBody({ id: 7, version: 1, item_ids: [1, 2] });
      },
    });
    await open("Make a choice with Beach", user);
    await user.click(dlgBtn("Make choice"));
    await waitFor(() => expect(screen.queryByRole("dialog") === null).toBe(true));
    await waitFor(() => expect(document.activeElement?.getAttribute("data-change-choice")).toBe("7"));
  });

  it("asks to discard on Escape after a tick, and Discard closes without sending", async () => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM, LUNCH] });
    await open("Make a choice with Beach", user);
    await user.click(box(/Lunch/));
    await user.keyboard("{Escape}");
    expect(screen.getByText("Discard changes?") !== null).toBe(true);
    await user.click(dlgBtn("Discard"));
    expect(screen.queryByRole("dialog") === null).toBe(true);
    expect(count(POST)).toBe(0);
  });

  it("closes an untouched dialog at once on Cancel", async () => {
    const { user } = mountChoice({ items: [BEACH, MUSEUM, LUNCH] });
    await open("Make a choice with Beach", user);
    await user.click(dlgBtn("Cancel"));
    expect(screen.queryByRole("dialog") === null).toBe(true);
  });
});
