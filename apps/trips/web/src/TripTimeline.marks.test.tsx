// Step 7 of the trips-choices plan: the "I'm in" toggles on options and ideas. Each test name states the event and the
// behaviour that follows.
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Choice, Idea, Item, Mark } from "./api";
import { failureText, MSG_TRIP_GONE } from "./messages";
import { bodyOf, count, deferred, ideaFx, json, listOf, mountTrips, planItem, trip, viewJson } from "./tripsTestKit";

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
const MARKS = "PUT /api/trips/1/marks";
const DAY = "2027-06-05";
const BEACH = planItem({ id: 1, title: "Beach", start_date: DAY, start_time: "13:30", end_time: "18:00" });
const MUSEUM = planItem({ id: 2, title: "Museum", type: "explore", start_date: DAY, start_time: "14:00", end_time: "16:00" });
const CHOICE: Choice = { id: 7, version: 1, item_ids: [1, 2] };
const ANYTIME = ideaFx({ id: 10, title: "Fado night" });
const ON_DAY = ideaFx({ id: 11, title: "Pastel de nata", day: DAY });
const ME = "alex@example.com";

type Fx = { items: Item[]; choices: Choice[]; marks: Mark[]; ideas: Idea[]; role: string };

function fixture(over: Partial<Fx> = {}): Fx {
  return { items: [BEACH, MUSEUM], choices: [CHOICE], marks: [], ideas: [ANYTIME, ON_DAY], role: "owner", ...over };
}

async function mountMarks(fx: Fx, put?: () => Response | Promise<Response>) {
  const view = () => viewJson({ trip: { ...LISBON, role: fx.role }, items: fx.items, types: [], ideas: fx.ideas, choices: fx.choices, marks: fx.marks });
  const m = mountTrips({ "GET /api/trips": listOf([]), [VIEW]: view, ...(put === undefined ? {} : { [MARKS]: put }) }, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  return m;
}

const toggle = (title: string) => screen.getByRole("button", { name: `I'm in: ${title}` });
const who = (id: string) => document.getElementById(id)?.textContent ?? "MISSING";
const region = () => Array.from(document.querySelectorAll(".notice p")).map((p) => p.textContent ?? "");
const focusedDay = () => document.activeElement?.getAttribute("data-day") ?? document.activeElement?.id ?? "none";

describe("I'm in toggles", () => {
  it("shows a pressed state that follows mine, with the who line as its description", async () => {
    await mountMarks(fixture({ marks: [{ kind: "option", id: 1, name: ME, mine: true }, { kind: "option", id: 2, name: "Ana", mine: false }] }));
    expect(toggle("Beach").getAttribute("aria-pressed")).toBe("true");
    expect(toggle("Museum").getAttribute("aria-pressed")).toBe("false");
    expect(toggle("Beach").getAttribute("aria-describedby")).toBe("who-1");
    expect(toggle("Fado night").getAttribute("aria-describedby")).toBe("who-idea-10");
  });

  it("sends one request when a press is double-tapped", async () => {
    const gate = deferred();
    await mountMarks(fixture(), () => gate.promise as unknown as Response);
    const b = toggle("Beach");
    fireEvent.click(b);
    fireEvent.click(b);
    await waitFor(() => expect(b.getAttribute("aria-disabled")).toBe("true"));
    gate.resolve(json({ kind: "option", id: 1, marks: [{ name: ME, mine: true }] }));
    await waitFor(() => expect(toggle("Beach").getAttribute("aria-pressed")).toBe("true"));
    expect(count(MARKS)).toBe(1);
    expect(bodyOf(MARKS)).toEqual({ kind: "option", id: 1, in: true });
  });

  it("waits for the server, then updates the who line and aria-pressed; a second press leaves", async () => {
    const answers = [
      json({ kind: "option", id: 1, marks: [{ name: "Ana", mine: false }, { name: ME, mine: true }] }),
      json({ kind: "option", id: 1, marks: [{ name: "Ana", mine: false }] }),
    ];
    const { user } = await mountMarks(fixture(), () => answers.shift() as Response);
    await user.click(toggle("Beach"));
    await waitFor(() => expect(who("who-1")).toBe("You and Ana are in"));
    expect(toggle("Beach").getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement === toggle("Beach")).toBe(true);
    await user.click(toggle("Beach"));
    await waitFor(() => expect(who("who-1")).toBe("Ana is in"));
    expect(toggle("Beach").getAttribute("aria-pressed")).toBe("false");
    expect(bodyOf(MARKS, 1)).toEqual({ kind: "option", id: 1, in: false });
  });

  it("updates the who line on an idea after a press", async () => {
    const { user } = await mountMarks(fixture(), () => json({ kind: "idea", id: 10, marks: [{ name: ME, mine: true }] }));
    expect(who("who-idea-10")).toBe("Nobody yet");
    await user.click(toggle("Fado night"));
    await waitFor(() => expect(who("who-idea-10")).toBe("You're in"));
    expect(toggle("Fado night").getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the mapped message and leaves the state when the write fails", async () => {
    const { user } = await mountMarks(fixture(), () => json({ error: "invalid_mark" }, 400));
    await user.click(toggle("Beach"));
    await waitFor(() => expect(region().includes(failureText("invalid_mark"))).toBe(true));
    expect(document.activeElement === toggle("Beach")).toBe(true);
    expect(toggle("Beach").getAttribute("aria-pressed")).toBe("false");
    expect(who("who-1")).toBe("Nobody yet");
    expect(toggle("Beach").getAttribute("aria-disabled")).toBe(null);
  });

  it("gives a viewer the toggles but no Edit", async () => {
    // Ideas the viewer did not add: no Edit idea either.
    await mountMarks(fixture({ role: "viewer", ideas: [{ ...ANYTIME, can_edit: false }, { ...ON_DAY, can_edit: false }] }));
    expect(toggle("Beach") !== null).toBe(true);
    expect(toggle("Fado night") !== null).toBe(true);
    expect(screen.queryAllByRole("button", { name: /^Edit / }).length).toBe(0);
  });

  it("moves focus to the day heading when a 410 removes the option's toggle", async () => {
    const fx = fixture();
    const { user } = await mountMarks(fx, () => {
      fx.items = [];
      fx.choices = [];
      return json({ error: "item_gone" }, 410);
    });
    await user.click(toggle("Beach"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "I'm in: Beach" }) === null).toBe(true));
    await waitFor(() => expect(focusedDay()).toBe(DAY));
  });

  it("moves focus to the day heading when not_markable removes the option's toggle", async () => {
    const fx = fixture();
    const { user } = await mountMarks(fx, () => {
      fx.choices = [];
      return json({ error: "not_markable" }, 409);
    });
    await user.click(toggle("Beach"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "I'm in: Beach" }) === null).toBe(true));
    await waitFor(() => expect(focusedDay()).toBe(DAY));
    expect(region().includes("That plan isn't part of a choice any more.")).toBe(true);
  });

  it("moves focus to the Anytime heading when a 410 removes an Anytime idea", async () => {
    const fx = fixture();
    const { user } = await mountMarks(fx, () => {
      fx.ideas = [ON_DAY];
      return json({ error: "item_gone" }, 410);
    });
    await user.click(toggle("Fado night"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "I'm in: Fado night" }) === null).toBe(true));
    await waitFor(() => expect(focusedDay()).toBe("anytime-heading"));
  });

  it("shows the gone block and posts no message on trip_not_found", async () => {
    const { user } = await mountMarks(fixture(), () => json({ error: "trip_not_found" }, 404));
    await user.click(toggle("Beach"));
    await waitFor(() => expect(screen.queryByText(MSG_TRIP_GONE) !== null).toBe(true));
    expect(region().includes(MSG_TRIP_GONE)).toBe(false);
    expect(document.querySelector(".emptystate") !== null).toBe(true);
  });
});
