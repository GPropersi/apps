import { screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Idea, Item } from "./api";
import { failureText, MSG_TRIP_GONE } from "./messages";
import {
  btn,
  count,
  customTypeFx,
  deferred,
  focusName,
  html,
  ideaFx,
  json,
  listOf,
  maybeBtn,
  mountTrips,
  planItem,
  trip,
  viewJson,
  viewOf,
} from "./tripsTestKit";

// Fixed "today" 2026-12-27 (local); only Date is faked so waitFor and user-event keep working.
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

const LISBON = trip({ id: 1, name: "Lisbon", start_date: "2027-06-05", end_date: "2027-06-07", time_zone: "Europe/Lisbon" });
const VIEW = "GET /api/trips/1/view";

const texts = (selector: string) => [...document.querySelectorAll(selector)].map((n) => n.textContent ?? "");
const dayHeadings = () => texts("h3[data-day]");
// The status regions of the trip screen only (App's own notice and sign-in line carry other roles or test ids).
const statusRegions = () => document.querySelectorAll('main [role="status"]:not([data-testid="app-notice"])');
const statusText = () => statusRegions()[0]?.textContent ?? "MISSING";
const h2Text = () => document.querySelector("h2[data-screen-h]")?.textContent ?? "MISSING";
const cardOf = (title: string) => screen.getByText(title, { selector: "h4", exact: false }).closest(".card");
const rowOfTitle = (title: string) => screen.getAllByText(title, { selector: "h4", exact: false })[0]?.closest("li");

async function mountView(items = [planItem({ id: 1, start_date: "2027-06-05" })], types = [customTypeFx({ id: 9 })], routes = {}) {
  const m = mountTrips({ [VIEW]: viewOf(LISBON, items, types), ...routes }, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  return m;
}

describe("populated timeline", () => {
  it("renders the day headings in order, with the header, meta line and back link", async () => {
    await mountView();
    expect(dayHeadings()).toEqual(["Day 1 Sat, Jun 5", "Day 2 Sun, Jun 6", "Day 3 Mon, Jun 7"]);
    expect(texts("h3[data-day]").length).toBe(3);
    expect(document.querySelector(".triphead .meta")?.textContent).toBe("Jun 5 – 7, 2027 · 3 days · Lisbon time");
    expect(document.querySelector("a.back")?.getAttribute("href")).toBe("#/trips");
    expect(count(VIEW)).toBe(1);
  });

  it("orders a mixed day's rows and shows the time, slot and Any time labels", async () => {
    await mountView([
      planItem({ id: 1, title: "Late dinner", type: "food", start_date: "2027-06-05", slot: "evening", time_zone: "Europe/Lisbon" }),
      planItem({ id: 2, title: "Museum", start_date: "2027-06-05", start_time: "10:00", end_time: "12:00", time_zone: "Europe/Lisbon" }),
      planItem({ id: 3, title: "Wander", type: "explore", start_date: "2027-06-05", time_zone: "Europe/Lisbon" }),
    ]);
    expect(texts("li.day:first-child li.r h4")).toEqual(["Activity: Museum", "Food: Late dinner", "Explore: Wander"]);
    expect(texts("li.day:first-child .time")).toEqual(["10:00 AM – 12:00 PM", "Evening", "Any time"]);
  });

  it("names the type in sr-only text and draws the tint class and icon for every built-in", async () => {
    const types = ["travel", "stay", "food", "activity", "rest", "explore"] as const;
    await mountView(
      types.map((t, i) => planItem({ id: i + 1, type: t, title: `T-${t}`, start_date: "2027-06-06", time_zone: "Europe/Lisbon", end_date: t === "stay" ? "2027-06-07" : null })),
    );
    const tint = { travel: 3, stay: 4, food: 1, activity: 0, rest: 2, explore: 5 };
    const names = { travel: "Travel", stay: "Stay", food: "Food", activity: "Activity", rest: "Rest", explore: "Explore" };
    for (const t of types) {
      const row = rowOfTitle(`T-${t}`);
      expect(row?.querySelector(".node")?.className, t).toBe(`node tint${tint[t]}`);
      expect(row?.querySelector(".node svg")?.getAttribute("data-icon"), t).toBe(t);
      expect(row?.querySelector("h4 .sr-only")?.textContent, t).toBe(`${names[t]}: `);
    }
  });

  it("uses a custom type's own tint, icon and name, and a missing custom type as Custom, star, tint 0", async () => {
    await mountView(
      [
        planItem({ id: 1, type: "custom", custom_type_id: 9, title: "Alfama sunrise", start_date: "2027-06-06" }),
        planItem({ id: 2, type: "custom", custom_type_id: 77, title: "Mystery", start_date: "2027-06-06" }),
      ],
      [customTypeFx({ id: 9, name: "Photo walk", icon: "camera", tint: 3 })],
    );
    const a = rowOfTitle("Alfama sunrise");
    expect(a?.querySelector(".node")?.className).toBe("node tint3");
    expect(a?.querySelector(".node svg")?.getAttribute("data-icon")).toBe("camera");
    expect(a?.querySelector("h4 .sr-only")?.textContent).toBe("Photo walk: ");
    const m = rowOfTitle("Mystery");
    expect(m?.querySelector(".node")?.className).toBe("node tint0");
    expect(m?.querySelector(".node svg")?.getAttribute("data-icon")).toBe("star");
    expect(m?.querySelector("h4 .sr-only")?.textContent).toBe("Custom: ");
    expect(screen.queryByRole("alert") === null).toBe(true);
    expect(texts("li.r h4").length).toBe(2);
  });

  it("lists the six built-ins plus each present custom type in the legend, and nothing for a missing one", async () => {
    await mountView(
      [planItem({ id: 1, type: "custom", custom_type_id: 77, title: "Mystery" })],
      [customTypeFx({ id: 9, name: "Photo walk", icon: "camera", tint: 3 })],
    );
    expect(texts('ul[aria-label="Types on this trip"] li')).toEqual(["Travel", "Stay", "Food", "Activity", "Rest", "Explore", "Photo walk"]);
  });

  it("draws a stay as a check-in card, a check-out card and a band", async () => {
    await mountView([
      planItem({ id: 1, type: "stay", title: "Casa", start_date: "2027-06-05", end_date: "2027-06-07", start_time: "15:00", end_time: "10:00", time_zone: "Europe/Lisbon", notes: "Ring twice" }),
    ]);
    expect(cardOf("Check in: Casa")?.querySelector(".meta")?.textContent).toBe("2 nights · Ring twice");
    expect(cardOf("Check in: Casa")?.querySelector(".time")?.textContent).toBe("3:00 PM");
    const out = cardOf("Check out: Casa");
    expect(out?.querySelector("h4 .sr-only")?.textContent).toBe("Stay, check out: ");
    expect(out?.querySelector(".time")?.textContent).toBe("10:00 AM");
    expect(texts(".band span")).toEqual(["Casa"]);
    expect(document.querySelectorAll(".band.on").length).toBe(3);
  });

  it("shows each overlapping item naming the other, and the pill under the travel line on a travel row", async () => {
    await mountView([
      planItem({ id: 1, type: "travel", title: "Train", start_date: "2027-06-06", start_time: "11:30", end_time: "14:40", time_zone: "Europe/Lisbon" }),
      planItem({ id: 2, type: "food", title: "Lunch", start_date: "2027-06-06", start_time: "12:30", end_time: "13:15", time_zone: "Europe/Lisbon" }),
    ]);
    expect(rowOfTitle("Lunch")?.querySelector(".overlap")?.textContent).toBe("Overlaps with Train");
    const train = rowOfTitle("Train");
    expect(train?.querySelector(".overlap")?.textContent).toBe("Overlaps with Lunch");
    expect(train?.className).toBe("r travel");
    const order = [...(train?.querySelectorAll(".card > *") ?? [])].map((n) => n.className || n.tagName);
    // The Edit button's row (the owner sees it) closes the card, after the overlap pill.
    expect(order).toEqual(["time", "H4", "overlap", "cardactions"]);
    expect(train?.querySelector(".time")?.textContent).toBe("11:30 AM – 2:40 PM");
  });

  it("shows the notes meta line, the gap row and Nothing planned on a clear day", async () => {
    await mountView([planItem({ id: 1, title: "Walk", start_date: "2027-06-05", notes: "Bring water" })]);
    expect(cardOf("Walk")?.querySelector(".meta")?.textContent).toBe("Bring water");
    expect(texts(".gapnote")).toEqual(["No stay for the night of Sat, Jun 5", "No stay for the night of Sun, Jun 6"]);
    expect(texts("li.r.clear")).toEqual(["Nothing planned.", "Nothing planned."]);
  });

  it("shows a travel line per data shape, never undefined or null", async () => {
    await mountView([
      planItem({ id: 1, type: "travel", title: "Fly", start_date: "2027-06-05", start_time: "20:35", time_zone: "America/New_York", end_date: "2027-06-06", end_time: "09:20", end_time_zone: "Europe/Lisbon" }),
      planItem({ id: 2, type: "travel", title: "Bus", start_date: "2027-06-06", start_time: "08:00" }),
      planItem({ id: 3, type: "travel", title: "Ferry", start_date: "2027-06-07", end_date: "2027-06-08", time_zone: "Europe/Lisbon", end_time_zone: "Europe/Madrid" }),
    ]);
    expect(texts("li.r.travel .time")).toEqual([
      "Departs 8:35 PM (New York) · lands 9:20 AM Jun 6 (Lisbon)",
      "Departs 8:00 AM",
      "Any time · lands Jun 8 (Madrid)",
    ]);
    expect(texts("li.r.travel .time").join(" ").includes("undefined")).toBe(false);
  });

  it("shows the zone city for a non-travel item in another zone and none for one in the trip zone", async () => {
    await mountView([
      planItem({ id: 1, title: "Away", start_date: "2027-06-05", start_time: "10:00", time_zone: "Asia/Tokyo" }),
      planItem({ id: 2, title: "Home", start_date: "2027-06-05", start_time: "11:00", time_zone: "Europe/Lisbon" }),
    ]);
    expect(cardOf("Away")?.querySelector(".time")?.textContent).toBe("10:00 AM (Tokyo)");
    expect(cardOf("Home")?.querySelector(".time")?.textContent).toBe("11:00 AM");
  });

  it("puts an out-of-range item under a final Outside the trip dates heading with its own date and no gap row", async () => {
    await mountView([planItem({ id: 1, title: "Early bird", start_date: "2027-06-03" })]);
    expect(dayHeadings().at(-1)).toBe("Outside the trip dates");
    const outside = document.querySelector('h3[data-day="outside"]')?.closest("li.day");
    expect(outside?.querySelector(".card .meta")?.textContent).toBe("Thu, Jun 3");
    expect(outside?.querySelectorAll(".gapnote").length).toBe(0);
    expect(outside?.querySelectorAll("li.r").length).toBe(1);
  });

  it("has no inline style attribute on the rendered timeline", async () => {
    await mountView([planItem({ id: 1, address: "1 Main St", type: "stay", end_date: "2027-06-06" })]);
    expect(document.querySelectorAll("[style]").length).toBe(0);
  });
});

describe("open in maps", () => {
  it("links an address with spaces and an ampersand to the maps search, in a new tab", async () => {
    await mountView([planItem({ id: 1, title: "Castle", address: "Rua A & B 12, Lisboa" })]);
    const a = screen.getByRole("link", { name: /Open in maps/ });
    expect(a.getAttribute("href")).toBe("https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent("Rua A & B 12, Lisboa"));
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(a.querySelector(".sr-only")?.textContent).toBe(": Castle (opens in a new tab)");
  });

  it("shows no maps link without an address", async () => {
    await mountView([planItem({ id: 1, title: "Castle", address: "   " })]);
    expect(screen.queryByRole("link", { name: /Open in maps/ }) === null).toBe(true);
  });
});

describe("states", () => {
  it("empty trip: the empty-state card sits above every day and the Anytime section, with no stay notes", async () => {
    await mountView([]);
    expect(screen.getByText("Nothing planned yet.")).toBeInTheDocument();
    expect(document.querySelectorAll("li.day").length).toBe(3);
    expect(document.querySelectorAll("li.r.gap").length).toBe(0);
    expect(document.querySelectorAll("section.anytime").length).toBe(1);
    expect(document.querySelector(".emptystate")?.nextElementSibling?.className).toBe("days");
    expect(statusText()).toBe("");
  });
});

async function mountIdeas(items: Item[], ideas: Idea[]) {
  const m = mountTrips({ [VIEW]: viewOf(LISBON, items, [customTypeFx({ id: 9, name: "Pastry", tint: 3 })], ideas) }, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  return m;
}

const lists = () => texts("ul.ideas").length;
const labelsOfLists = () => [...document.querySelectorAll("ul.ideas")].map((n) => n.getAttribute("aria-label") ?? "").join("|");

describe("ideas on the timeline", () => {
  it("shows an item's ideas beside its card, and no list on a row without ideas", async () => {
    await mountIdeas(
      [planItem({ id: 1, title: "Castle", start_date: "2027-06-05" }), planItem({ id: 2, title: "Lunch", start_date: "2027-06-05", slot: "afternoon" })],
      [ideaFx({ id: 1, title: "Tram 28", note: "Go early", item_id: 1, author_name: "Ana" })],
    );
    expect(labelsOfLists()).toBe("Ideas for Castle");
    expect(lists()).toBe(1);
    expect(rowOfTitle("Lunch")?.querySelectorAll("ul.ideas").length).toBe(0);
    expect(rowOfTitle("Castle")?.querySelectorAll("ul.ideas").length).toBe(1);
    expect(texts("li.idea")[0]).toBe("Idea: ExploreTram 28Go earlyAdded by AnaNobody yetI'm in+ Add to planEdit");
  });

  it("shows a stay's ideas once, on the check-in row", async () => {
    await mountIdeas(
      [planItem({ id: 1, title: "Hotel", type: "stay", start_date: "2027-06-05", end_date: "2027-06-07" })],
      [ideaFx({ id: 1, title: "Rooftop bar", item_id: 1 })],
    );
    expect(document.querySelectorAll("li.idea").length).toBe(1);
    expect(labelsOfLists()).toBe("Ideas for Hotel");
    expect(document.querySelectorAll("li.r.hasideas").length).toBe(1);
    expect(rowOfTitle("Check in: Hotel")?.querySelectorAll("ul.ideas").length).toBe(1);
  });

  it("shows day ideas first in their day, even on a trip with no plans", async () => {
    await mountIdeas([], [ideaFx({ id: 1, title: "Walk the old town", day: "2027-06-06" })]);
    expect(screen.getByText("Nothing planned yet.")).toBeInTheDocument();
    expect(labelsOfLists()).toBe("Ideas for Day 2");
    expect(document.querySelectorAll("li.r.dayideas").length).toBe(1);
    expect(texts("li.day")[1]).toContain("Walk the old town");
    expect(document.querySelectorAll("li.day")[1]?.querySelector("li.r")?.className).toContain("dayideas");
  });

  it("draws the Anytime section after the days, with the hint while empty and the ideas once there are some", async () => {
    await mountIdeas([planItem({ id: 1, start_date: "2027-06-05" })], []);
    expect(document.querySelector("section.anytime h3")?.textContent).toBe("Anytime ideas");
    expect(document.querySelector("section.anytime .hint")?.textContent).toContain("Ideas with no day yet");
    expect(document.querySelector("ol.days")?.nextElementSibling?.className).toBe("anytime");
    expect(document.querySelectorAll("section.anytime h3[data-day]").length).toBe(0);
    expect(document.querySelector("section.anytime h3")?.getAttribute("tabindex")).toBe("-1");
  });

  it("lists Anytime ideas, and an idea whose item is missing falls into Anytime", async () => {
    await mountIdeas(
      [planItem({ id: 1, start_date: "2027-06-05" })],
      [ideaFx({ id: 1, title: "Fado night" }), ideaFx({ id: 2, title: "Orphan", item_id: 77 })],
    );
    expect(texts("section.anytime li.idea").length).toBe(2);
    expect(document.querySelectorAll("section.anytime .hint").length).toBe(0);
  });

  it("reads the Added by line from the name, then the email, then former member; custom types use their tint", async () => {
    await mountIdeas(
      [],
      [
        ideaFx({ id: 1, title: "A", author_name: "Ana", author_email: "ana@example.com" }),
        ideaFx({ id: 2, title: "B", author_name: null, author_email: "leo@example.com" }),
        ideaFx({ id: 3, title: "C", author_name: null, author_email: null, type: "custom", custom_type_id: 9 }),
      ],
    );
    expect(texts("li.idea .by").join("|")).toBe("Added by Ana|Added by leo@example.com|Added by former member");
    expect(document.querySelectorAll("li.idea .pill.tint3").length).toBe(1);
    expect(texts("li.idea .pill")[2]).toBe("Pastry");
  });
});

describe("loading and error states", () => {

  it("loading: skeleton and Loading trip in the one status region, h2 reads Trip; cleared when it settles", async () => {
    const gate = deferred();
    mountTrips({ [VIEW]: () => gate.promise }, "#/trips/1");
    await waitFor(() => expect(statusText()).toBe("Loading trip…"));
    expect(statusRegions().length).toBe(1);
    expect(h2Text()).toBe("Trip");
    expect(document.querySelectorAll('[aria-hidden="true"] .skeleton').length).toBe(3);
    gate.resolve(viewJson({ trip: LISBON, items: [], types: [] }));
    await screen.findByRole("heading", { level: 2, name: "Lisbon" });
    expect(statusText()).toBe("");
    expect(statusRegions().length).toBe(1);
  });

  it("gone: alert with the message and a Back to your trips link; the h2 reads Trip", async () => {
    mountTrips({ [VIEW]: () => json({ error: "trip_not_found" }, 404) }, "#/trips/1");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(`${MSG_TRIP_GONE}Back to your trips`);
    expect(screen.getByRole("link", { name: "Back to your trips" }).getAttribute("href")).toBe("#/trips");
    expect(h2Text()).toBe("Trip");
    expect(statusText()).toBe("");
    expect(statusRegions().length).toBe(1);
  });

  it("error: alert with Try again that refetches and focuses the h2; the h2 reads Trip meanwhile", async () => {
    let n = 0;
    const { user } = mountTrips({ [VIEW]: () => (++n === 1 ? html(503) : viewJson({ trip: LISBON, items: [], types: [] })) }, "#/trips/1");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(`Couldn't load this trip. ${failureText("unavailable")}Try again`);
    expect(h2Text()).toBe("Trip");
    expect(statusRegions().length).toBe(1);
    expect(statusText()).toBe("");
    await user.click(btn("Try again"));
    await screen.findByRole("heading", { level: 2, name: "Lisbon" });
    await waitFor(() => expect(focusName()).toBe("Lisbon"));
    expect(count(VIEW)).toBe(2);
  });

  it("role_denied on the page read lands in the error state with the neutral text", async () => {
    mountTrips({ [VIEW]: () => json({ error: "role_denied" }, 403) }, "#/trips/1");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Couldn't load this trip. You can't do that on this trip.Try again");
  });

  it("a session failure with no trip loaded shows the placeholder and no Try again", async () => {
    mountTrips({ [VIEW]: () => html(401) }, "#/trips/1");
    await screen.findByText("This trip is unavailable until you reload.");
    await screen.findByText("Your sign-in has expired.");
    expect(maybeBtn("Try again") === null).toBe(true);
    expect(h2Text()).toBe("Trip");
    expect(statusRegions().length).toBe(1);
  });

  it.each(["viewer", "editor"] as const)("a %s sees the same timeline", async (role) => {
    const items = [planItem({ id: 1, title: "Walk", start_date: "2027-06-05" })];
    mountTrips({ [VIEW]: () => viewJson({ trip: { ...LISBON, role }, items, types: [] }) }, "#/trips/1");
    await screen.findByRole("heading", { level: 2, name: "Lisbon" });
    expect(dayHeadings().join("|") + "#" + texts("h4").join("|")).toBe("Day 1 Sat, Jun 5|Day 2 Sun, Jun 6|Day 3 Mon, Jun 7#Activity: Walk");
  });
});

describe("routing", () => {
  it("the list's name link opens the timeline and focuses the h2", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([LISBON]), [VIEW]: viewOf(LISBON, [planItem({ id: 1 })]) });
    await user.click(await screen.findByRole("link", { name: "Lisbon" }));
    await screen.findAllByText("Day 1", { exact: false });
    await waitFor(() => expect(focusName()).toBe("Lisbon"));
    expect(window.location.hash).toBe("#/trips/1");
  });

  it("moving from trip 1 to trip 2 while trip 1 is pending remounts, and a late trip 1 never paints", async () => {
    const one = deferred();
    const two = trip({ id: 2, name: "Porto", start_date: "2027-07-01", end_date: "2027-07-02" });
    mountTrips({ "GET /api/trips/1/view": () => one.promise, "GET /api/trips/2/view": viewOf(two, [planItem({ id: 5, start_date: "2027-07-01" })]) }, "#/trips/1");
    await waitFor(() => expect(statusText()).toBe("Loading trip…"));
    window.location.hash = "#/trips/2";
    await screen.findByRole("heading", { level: 2, name: "Porto" });
    one.resolve(viewJson({ trip: LISBON, items: [planItem({ id: 1 })], types: [] }));
    await new Promise((r) => setTimeout(r, 20));
    expect(h2Text()).toBe("Porto");
    expect(dayHeadings()).toEqual(["Day 1 Thu, Jul 1", "Day 2 Fri, Jul 2"]);
    expect(document.body.textContent?.includes("Lisbon")).toBe(false);
  });
});
