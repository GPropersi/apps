// Step 6 of the trips-choices plan: a live choice draws as one fork with its options stacked one per row. Each test name states
// the event and the behaviour that follows.
import { screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Choice, Idea, Item, Mark } from "./api";
import { btn, count, dlgBtn, ideaFx, json, listOf, mountTrips, planItem, trip, viewJson } from "./tripsTestKit";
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
const BEACH = planItem({ id: 1, title: "Beach", start_date: DAY, start_time: "13:30", end_time: "18:00", address: "Praia de Cascais", notes: "Train from Cais" });
const MUSEUM = planItem({ id: 2, title: "Museum", type: "explore", start_date: DAY, start_time: "14:00", end_time: "16:00" });
const NAP = planItem({ id: 3, title: "Nap", type: "rest", start_date: DAY, slot: "afternoon" });
const LUNCH = planItem({ id: 4, title: "Lunch", start_date: DAY, start_time: "13:45", end_time: "15:00" });
const CHOICE: Choice = { id: 7, version: 1, item_ids: [1, 2] };

type Fx = { items: Item[]; choices: Choice[]; marks?: Mark[]; ideas?: Idea[]; role?: string };

async function mountFork(fx: Fx, routes: Routes = {}) {
  const view = () =>
    viewJson({ trip: { ...LISBON, role: fx.role ?? "owner" }, items: fx.items, types: [], ideas: fx.ideas ?? [], choices: fx.choices, marks: fx.marks ?? [] });
  const m = mountTrips({ "GET /api/trips": listOf([]), [VIEW]: view, ...routes }, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  return m;
}

const group = (name: string) => screen.getByRole("group", { name });
const optionTitles = (g: HTMLElement) => within(g).getAllByRole("heading", { level: 4 }).map((h) => h.textContent ?? "");

describe("fork", () => {
  it("draws a 2-option choice as one labelled group with its options, once", async () => {
    await mountFork({ items: [BEACH, MUSEUM], choices: [CHOICE] });
    const g = group("Afternoon · pick one or split up");
    const titles = optionTitles(g);
    expect(titles.length).toBe(2);
    expect(titles[0].endsWith("Beach")).toBe(true);
    expect(titles[1].endsWith("Museum")).toBe(true);
    expect(screen.getAllByRole("heading", { level: 4, name: /Beach/ }).length).toBe(1);
    expect(screen.getAllByRole("group").length).toBe(1);
  });

  it("draws a 3-option choice, a slot option ahead of a timed one at the same hour, under the same label", async () => {
    await mountFork({ items: [BEACH, MUSEUM, NAP], choices: [{ id: 7, version: 1, item_ids: [1, 2, 3] }] });
    const g = group("Afternoon · pick one or split up");
    expect(within(g).getAllByRole("listitem").length).toBe(3);
    expect(optionTitles(g)[0]).toContain("Nap");
  });

  it("shows each option's type name and a type icon beside its time", async () => {
    await mountFork({ items: [BEACH, MUSEUM], choices: [CHOICE] });
    const g = group("Afternoon · pick one or split up");
    const cards = within(g).getAllByRole("listitem");
    expect(cards.length).toBe(2);
    const tints = cards.map((card) => {
      expect(card.querySelector(".optline .opticon svg") !== null).toBe(true);
      return card.querySelector(".opticon")?.className ?? "";
    });
    expect(tints.join("|")).toBe("opticon tint0|opticon tint5");
    expect(optionTitles(g)[1]).toContain("Explore");
  });

  it("shows who is in on each option", async () => {
    const marks: Mark[] = [
      { kind: "option", id: 1, name: "Ana", mine: false },
      { kind: "option", id: 1, name: "alex@example.com", mine: true },
    ];
    await mountFork({ items: [BEACH, MUSEUM], choices: [CHOICE], marks });
    expect(document.getElementById("who-1")?.textContent).toBe("You and Ana are in");
    expect(document.getElementById("who-2")?.textContent).toBe("Nobody yet");
  });

  it("labels an option's ideas by that option and keeps them out of the other option", async () => {
    const ideas = [ideaFx({ id: 10, title: "Ice cream", item_id: 2 })];
    await mountFork({ items: [BEACH, MUSEUM], choices: [CHOICE], ideas });
    const list = screen.getByRole("list", { name: "Ideas for Museum" });
    expect(within(list).getByText("Ice cream") !== null).toBe(true);
    expect(screen.queryByRole("list", { name: "Ideas for Beach" }) === null).toBe(true);
  });

  it("shows an editor Edit on every option", async () => {
    await mountFork({ items: [BEACH, MUSEUM], choices: [CHOICE] });
    expect(screen.getAllByRole("button", { name: /^Edit (Beach|Museum)$/ }).length).toBe(2);
  });

  it("shows a viewer no Edit on the options", async () => {
    await mountFork({ items: [BEACH, MUSEUM], choices: [CHOICE], role: "viewer" });
    expect(screen.queryAllByRole("button", { name: /^Edit (Beach|Museum)$/ }).length).toBe(0);
    expect(screen.getAllByRole("group").length).toBe(1);
  });

  it("draws a degenerate choice as plain cards", async () => {
    await mountFork({ items: [BEACH], choices: [{ id: 7, version: 1, item_ids: [1] }] });
    expect(screen.queryAllByRole("group").length).toBe(0);
    expect(screen.getAllByRole("heading", { level: 4, name: /Beach/ }).length).toBe(1);
  });

  it("keeps the maps link and the overlap line for a plan outside the choice on an option", async () => {
    await mountFork({ items: [BEACH, MUSEUM, LUNCH], choices: [CHOICE] });
    const g = group("Afternoon · pick one or split up");
    expect(within(g).getByRole("link", { name: /Open in maps/ }).getAttribute("href")?.length).toBeGreaterThan(0);
    expect(within(g).getAllByText("Overlaps with Lunch").length).toBe(2);
    expect(within(g).queryAllByText(/Overlaps with .*(Beach|Museum)/).length).toBe(0);
  });

  it("drops a removed person from the who line after the quiet refetch of a member removal", async () => {
    const SAM = { email: "sam@example.com", name: "sam", role: "viewer" };
    const OWNER = { email: "gio@example.com", name: "gio", role: "owner" };
    const fx = { members: [OWNER, SAM], marks: [{ kind: "option", id: 1, name: "sam@example.com", mine: false }] };
    const view = () =>
      viewJson({ trip: { ...LISBON, role: "owner", status: "active" }, items: [BEACH, MUSEUM], types: [], members: fx.members, ideas: [], choices: [CHOICE], marks: fx.marks });
    const { user } = mountTrips(
      {
        "GET /api/trips": listOf([]),
        [VIEW]: view,
        "DELETE /api/trips/1/members": () => {
          fx.members = [OWNER];
          fx.marks = [];
          return json({ members: fx.members });
        },
      },
      "#/trips/1",
    );
    await screen.findByRole("heading", { level: 2, name: "Lisbon" });
    expect(document.getElementById("who-1")?.textContent).toBe("sam@example.com is in");
    await user.click(btn("Share"));
    await screen.findByRole("heading", { name: "Share Lisbon" });
    const before = count(VIEW);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Remove sam@example.com" }));
    await user.click(dlgBtn("Yes, remove"));
    await waitFor(() => expect(count(VIEW)).toBe(before + 1));
    await waitFor(() => expect(document.getElementById("who-1")?.textContent).toBe("Nobody yet"));
  });
});
