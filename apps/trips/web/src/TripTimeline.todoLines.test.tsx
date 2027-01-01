// Step 8 of the trips-todos plan: the Still to book strip and the to-do lines on plan cards. Each test name states the
// event and the behaviour that follows.
import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Choice, Todo } from "./api";
import { json, listOf, mountTrips, planItem, todoFx, trip, viewJson } from "./tripsTestKit";

// "Today" is Dec 27, 2026 (local): yesterday is overdue, today is not.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 27, 12, 0, 0));
  window.localStorage.clear();
  Element.prototype.scrollIntoView = () => undefined;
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
const BEACH = planItem({ id: 1, title: "Beach", start_date: "2027-06-05", start_time: "13:30" });
const MUSEUM = planItem({ id: 2, title: "Museum", type: "explore", start_date: "2027-06-05", start_time: "14:00" });
const HOTEL = planItem({ id: 5, title: "Hotel", type: "stay", start_date: "2027-06-05", end_date: "2027-06-06" });
const ANA = { name: "Ana", mine: false };

type Fx = { todos: Todo[]; items?: ReturnType<typeof planItem>[]; choices?: Choice[] };

async function mountLines(fx: Fx) {
  const view = () =>
    viewJson({ trip: { ...LISBON, role: "owner" }, items: fx.items ?? [BEACH], types: [], ideas: [], choices: fx.choices ?? [], marks: [], todos: fx.todos });
  const m = mountTrips({ "GET /api/trips": listOf([]), [VIEW]: view, "PUT /api/trips/1/todos/1/done": () => json({}) }, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  return m;
}

const strip = () => document.querySelector("section.tobook");
const stripTexts = () => Array.from(document.querySelectorAll("ul.booklist button")).map((b) => (b.textContent ?? "").replace(/\s+/g, " ").trim());
const lineTexts = (root: Element | Document = document) =>
  Array.from(root.querySelectorAll("button.todoline")).map((b) => (b.textContent ?? "").replace(/\s+/g, " ").trim());
const box = (id: number) => document.querySelector(`input[data-todo="${id}"]`) as HTMLInputElement;
const cardOf = (title: string) => screen.getByRole("heading", { level: 4, name: new RegExp(title) }).closest(".card") as HTMLElement;

describe("Still to book strip", () => {
  it("lists open to-dos overdue first, with the word Overdue, and is drawn above the legend and days", async () => {
    await mountLines({
      todos: [
        todoFx({ id: 1, title: "Later", end_date: "2027-05-01" }),
        todoFx({ id: 2, title: "Late", end_date: "2026-12-26" }),
        todoFx({ id: 3, title: "Today", end_date: "2026-12-27" }),
      ],
    });
    expect(stripTexts()).toEqual(["Late · Overdue", "Today · by Dec 27", "Later · by May 1"]);
    expect(screen.getByRole("heading", { level: 3, name: "Still to book" }) !== null).toBe(true);
    const legend = document.querySelector("ul.legend") as Element;
    expect((strip() as Element).compareDocumentPosition(legend) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelectorAll("ul.booklist a").length).toBe(0);
  });

  it("shows 5 of 7 open to-dos and an and 2 more button that focuses the To-dos heading", async () => {
    const todos = [1, 2, 3, 4, 5, 6, 7].map((n) => todoFx({ id: n, title: `T${n}`, end_date: `2027-05-0${n}` }));
    const { user } = await mountLines({ todos });
    expect(stripTexts().length).toBe(6);
    expect(stripTexts()[5]).toBe("and 2 more");
    await user.click(screen.getByRole("button", { name: "and 2 more" }));
    expect(document.activeElement?.id).toBe("todos-heading");
    expect(window.location.hash).toBe("#/trips/1");
  });

  it("shows exactly 5 open to-dos with no more button", async () => {
    await mountLines({ todos: [1, 2, 3, 4, 5].map((n) => todoFx({ id: n, title: `T${n}`, end_date: `2027-05-0${n}` })) });
    expect(stripTexts().length).toBe(5);
    expect(document.querySelector("[data-book-more]")).toBeNull();
  });

  it("is not drawn when every to-do is done", async () => {
    await mountLines({ todos: [todoFx({ id: 1, title: "A", done: true, done_by: ANA, done_at: "2026-12-20T12:00:00Z" })] });
    expect(strip()).toBeNull();
  });

  it("is not drawn on a trip with no to-dos, and no card line is drawn", async () => {
    await mountLines({ todos: [] });
    expect(strip()).toBeNull();
    expect(document.querySelectorAll("button.todoline").length).toBe(0);
  });

  it("is drawn on an empty trip too", async () => {
    await mountLines({ todos: [todoFx({ id: 1, title: "Tickets" })], items: [] });
    expect(stripTexts()).toEqual(["Tickets · by Jan 5"]);
  });

  it("focuses the to-do's checkbox when an entry is activated, leaving the hash alone", async () => {
    const { user } = await mountLines({ todos: [todoFx({ id: 1, title: "Tickets" }), todoFx({ id: 2, title: "Hostel", end_date: "2027-06-01" })] });
    await user.click(screen.getByRole("button", { name: /^Hostel/ }));
    expect(document.activeElement === box(2)).toBe(true);
    expect(window.location.hash).toBe("#/trips/1");
    expect(document.querySelector('[data-todo="1"]')?.getAttribute("aria-label")).toBe("Done: Tickets");
  });

  it("renders a long unbroken title whole as one text run (the CSS wraps it)", async () => {
    const long = "X".repeat(120);
    await mountLines({ todos: [todoFx({ id: 1, title: long })] });
    expect(stripTexts()[0]).toBe(`${long} · by Jan 5`);
  });
});

describe("plan card to-do lines", () => {
  it("shows a line per linked to-do: open first (list order), then done, each as a button", async () => {
    await mountLines({
      todos: [
        todoFx({ id: 1, title: "Tickets", item_id: 1, end_date: "2026-12-26" }),
        todoFx({ id: 2, title: "Sunscreen", item_id: 1, end_date: "2027-06-01" }),
        todoFx({ id: 3, title: "Booked", item_id: 1, done: true, done_by: ANA, done_at: "2026-12-20T12:00:00Z" }),
        todoFx({ id: 4, title: "Other plan", item_id: null }),
      ],
    });
    expect(lineTexts(cardOf("Beach"))).toEqual(["To-do: Tickets · Overdue", "To-do: Sunscreen · by Jun 1", "To-do done: Booked"]);
    expect(cardOf("Beach").querySelectorAll("a").length).toBe(0);
  });

  it("orders done lines most recently done first", async () => {
    await mountLines({
      todos: [
        todoFx({ id: 1, title: "Old", item_id: 1, done: true, done_by: ANA, done_at: "2026-12-10T12:00:00Z" }),
        todoFx({ id: 2, title: "New", item_id: 1, done: true, done_by: ANA, done_at: "2026-12-25T12:00:00Z" }),
      ],
    });
    expect(lineTexts(cardOf("Beach"))).toEqual(["To-do done: New", "To-do done: Old"]);
  });

  it("shows 3 lines and an and N more to-dos button that focuses the To-dos heading", async () => {
    const todos = [1, 2, 3, 4, 5].map((n) => todoFx({ id: n, title: `T${n}`, item_id: 1, end_date: `2027-05-0${n}` }));
    const { user } = await mountLines({ todos });
    const texts = lineTexts(cardOf("Beach"));
    expect(texts.length).toBe(4);
    expect(texts[3]).toBe("and 2 more to-dos");
    await user.click(screen.getByRole("button", { name: "and 2 more to-dos" }));
    expect(document.activeElement?.id).toBe("todos-heading");
  });

  it("puts a stay's lines on the check-in card only, never the check-out card", async () => {
    await mountLines({ items: [HOTEL], todos: [todoFx({ id: 1, title: "Pay deposit", item_id: 5, end_date: "2027-06-01" })] });
    expect(lineTexts(cardOf("Check in: Hotel"))).toEqual(["To-do: Pay deposit · by Jun 1"]);
    expect(lineTexts(cardOf("Check out: Hotel"))).toEqual([]);
    expect(document.querySelectorAll("button.todoline").length).toBe(1);
  });

  it("puts a plan in a choice's lines on its option card", async () => {
    await mountLines({
      items: [BEACH, MUSEUM],
      choices: [{ id: 7, version: 1, item_ids: [1, 2] }],
      todos: [todoFx({ id: 1, title: "Book museum", item_id: 2, end_date: "2027-06-01" })],
    });
    expect(lineTexts(cardOf("Museum"))).toEqual(["To-do: Book museum · by Jun 1"]);
    expect(lineTexts(cardOf("Beach"))).toEqual([]);
  });

  it("focuses the row's checkbox when an open line is activated, without touching the hash", async () => {
    const { user } = await mountLines({ todos: [todoFx({ id: 1, title: "Tickets", item_id: 1 })] });
    await user.click(screen.getByRole("button", { name: /^To-do: Tickets/ }));
    expect(document.activeElement === box(1)).toBe(true);
    expect(window.location.hash).toBe("#/trips/1");
  });

  it("opens the closed Done fold and focuses the checkbox when a done line is activated", async () => {
    const { user } = await mountLines({ todos: [todoFx({ id: 1, title: "Booked", item_id: 1, done: true, done_by: ANA, done_at: "2026-12-20T12:00:00Z" })] });
    const fold = document.querySelector("details.donebox") as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    await user.click(screen.getByRole("button", { name: "To-do done: Booked" }));
    expect(fold.open).toBe(true);
    expect(document.activeElement === box(1)).toBe(true);
  });

  it("only focuses the checkbox when the Done fold is already open", async () => {
    const { user } = await mountLines({ todos: [todoFx({ id: 1, title: "Booked", item_id: 1, done: true, done_by: ANA, done_at: "2026-12-20T12:00:00Z" })] });
    await user.click(screen.getByText("Done (1)"));
    const fold = document.querySelector("details.donebox") as HTMLDetailsElement;
    expect(fold.open).toBe(true);
    await user.click(screen.getByRole("button", { name: "To-do done: Booked" }));
    expect(fold.open).toBe(true);
    expect(document.activeElement === box(1)).toBe(true);
  });

  it("keeps a long unbroken title whole on a card line and separates other plans' to-dos", async () => {
    const long = "Y".repeat(120);
    await mountLines({
      items: [BEACH, MUSEUM],
      todos: [todoFx({ id: 1, title: long, item_id: 1, end_date: "2027-06-01" }), todoFx({ id: 2, title: "Elsewhere", item_id: 2, end_date: "2027-06-01" })],
    });
    expect(lineTexts(cardOf("Beach"))).toEqual([`To-do: ${long} · by Jun 1`]);
    expect(lineTexts(cardOf("Museum"))).toEqual(["To-do: Elsewhere · by Jun 1"]);
  });

  it("keeps a done to-do out of the strip, which lists open to-dos only", async () => {
    await mountLines({ todos: [todoFx({ id: 1, title: "Booked", done: true, done_by: ANA, done_at: "2026-12-20T12:00:00Z" })] });
    expect(stripTexts()).toEqual([]);
  });
});
