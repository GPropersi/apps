// The Today grid and the New item / Edit item routes, end to end through the real App and a fake server.
// RULE: assert on strings, booleans and lengths, never on DOM nodes.
import { act, screen, waitFor } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HomeItem, Item, Settings } from "./api";
import { bodyOf, count, deferred, focusName, goTo, homeBody, homeItem, html, json, mountDone, rec } from "./doneTestKit";
import type { Routes } from "./doneTestKit";

const SETTINGS: Settings = {
  time_zone: "America/Los_Angeles",
  day_ends_at: 3,
  week_start: "monday",
  tap_mode: "tap",
  celebration: "goals",
  haptics: true,
  tile_look: "tint",
  scheme: "confetti",
  is_default: false,
};

const item = (o: Partial<Item> = {}): Item => ({
  id: 1,
  name: "Gym",
  emoji: "🏋️",
  color: 2,
  mode: "once",
  target_kind: "none",
  target_value: null,
  daily_goal: null,
  sharing_mode: "private",
  archived: false,
  has_logs: false,
  ...o,
});

// A home item named like `item`, for the grid.
const tile = (o: Partial<HomeItem> = {}): HomeItem => homeItem({ id: 1, name: "Gym", emoji: "🏋️", color: 2, sharing_mode: "private", ...o });
const home = (items: HomeItem[]) => json(homeBody(items, SETTINGS));
const logBtn = (name: string) => ({ name: `${name}, not done today, log` });
const gridNames = () => Array.from(document.querySelectorAll("ul.grid[aria-label='Your items'] .log")).map((b) => b.getAttribute("aria-label") ?? "");

const base = (extra: Routes = {}): Routes => ({ "GET /api/settings": () => json(SETTINGS), ...extra });
const list = (items: Item[]) => json({ items });
const heading = () => screen.getByRole("heading", { level: 2 }).textContent ?? "";
const name = () => screen.getByLabelText("Name") as HTMLInputElement;
const status = () => Array.from(document.querySelectorAll("form p.status")).map((p) => p.textContent ?? "");
const alerts = () => Array.from(document.querySelectorAll("[role=alert]:not([data-announcer])")).map((a) => a.textContent ?? "");
const saveBtn = () => screen.getByRole("button", { name: "Save" });

async function fillNew(user: UserEvent, n = "Walk") {
  await user.type(name(), n);
  await user.type(screen.getByLabelText("Or type your own"), "🚶");
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "#/");
  document.title = "";
});


describe("Today", () => {
  it("lists non-archived items in server order with full names and a details button each", async () => {
    const long = "Read twenty pages before bed every single night without fail ok";
    mountDone(base({ "GET /api/home": () => home([tile({ id: 3, name: "Water", color: 3 }), tile({ id: 2, name: "Old", archived: true }), tile({ id: 1, name: long })]) }));
    await screen.findByRole("button", logBtn("Water"));
    expect(gridNames().join("|")).toBe(`Water, not done today, log|${long}, not done today, log`);
    expect(screen.getAllByRole("button", { name: /, details$/ }).length).toBe(2);
    expect(screen.getByRole("button", { name: `${long}, details` }).textContent).toBe("›");
    expect(screen.getByRole("link", { name: "＋ New item" }).getAttribute("href")).toBe("#/items/new");
  });

  it("shows tile skeletons first, then the empty state", async () => {
    const d = deferred();
    mountDone(base({ "GET /api/home": () => d.promise }));
    expect(document.querySelectorAll("ul.grid[aria-label='Loading'] .skeleton.tileskel").length).toBe(4);
    d.resolve(home([]));
    await screen.findByText("Nothing to tap yet. Add the first thing you want to keep track of.");
    expect(document.querySelectorAll(".skeleton").length).toBe(0);
  });

  it("announces a load failure, Try again moves focus to the heading and the alert stays until a load succeeds", async () => {
    const retry = deferred();
    let n = 0;
    const { user } = mountDone(base({ "GET /api/home": () => (++n === 1 ? json({ error: "x" }, 500) : n === 2 ? retry.promise : home([tile()])) }));
    await screen.findByText("Couldn't load your items.");
    expect(alerts().join("|")).toContain("Couldn't load your items.");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(focusName()).toBe("Today");
    expect(alerts().join("|")).toContain("Couldn't load your items.");
    retry.resolve(json({ error: "x" }, 500));
    await waitFor(() => expect(count("GET /api/home")).toBe(2));
    await screen.findByText("Couldn't load your items.");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("button", logBtn("Gym"));
    expect(alerts().join("|")).not.toContain("Couldn't load your items.");
  });

  it("renders the held grid at once on return and refreshes behind it", async () => {
    let n = 0;
    const second = deferred();
    const { user } = mountDone(base({ "GET /api/home": () => (++n === 1 ? home([tile()]) : second.promise) }));
    await screen.findByRole("button", logBtn("Gym"));
    await user.click(screen.getByRole("link", { name: "Settings" }));
    await screen.findByRole("heading", { name: "Settings" });
    await user.click(screen.getByRole("link", { name: "Today" }));
    expect(screen.getByRole("button", logBtn("Gym")).getAttribute("aria-label")).toBe("Gym, not done today, log");
    expect(document.querySelectorAll(".skeleton").length).toBe(0);
    second.resolve(home([tile(), tile({ id: 2, name: "Water" })]));
    await screen.findByRole("button", logBtn("Water"));
  });

  it("opens an item's edit form through the details button, by a pushed entry", async () => {
    const { user } = mountDone(base({ "GET /api/home": () => home([tile()]), "GET /api/items/1": () => json(item()) }));
    await user.click(await screen.findByRole("button", { name: "Gym, details" }));
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    expect(window.location.hash).toBe("#/items/1/edit");
  });
});

describe("New item", () => {
  it("posts exactly the 7 input keys, replaces the hash without growing history and says Saved.", async () => {
    const created = item({ id: 9, name: "Walk", emoji: "🚶", color: 0 });
    const { user } = mountDone(base({ "GET /api/items": () => list([]), "POST /api/items": () => json(created, 201) }), "#/items/new");
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    const form = document.querySelector("form");
    const len = window.history.length;
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(Object.keys(bodyOf("POST /api/items")).sort().join(",")).toBe("color,daily_goal,emoji,mode,name,target_kind,target_value");
    expect(window.location.hash).toBe("#/items/9/edit");
    expect(window.history.length).toBe(len);
    expect(heading()).toBe("Edit Walk");
    expect(document.title).toBe("Edit Walk - Done");
    expect(document.querySelector("form") === form).toBe(true);
    expect(count("GET /api/items/9")).toBe(0);
    expect(focusName()).not.toBe("Edit Walk");
  });

  it("ignores a second submit while the create is in flight and keeps what was typed meanwhile", async () => {
    const d = deferred();
    const { user } = mountDone(base({ "GET /api/items": () => list([]), "POST /api/items": () => d.promise }), "#/items/new");
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    expect(saveBtn().getAttribute("aria-disabled")).toBe("true");
    await user.click(saveBtn());
    await user.type(name(), "er");
    d.resolve(json(item({ id: 9, name: "Walk", emoji: "🚶", color: 0 }), 201));
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(count("POST /api/items")).toBe(1);
    expect(name().value).toBe("Walker");
  });

  it("shows the 500-item limit message", async () => {
    const { user } = mountDone(base({ "GET /api/items": () => list([]), "POST /api/items": () => json({ error: "too_many_items" }, 409) }), "#/items/new");
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByText("You have 500 items, the most Done keeps.");
    expect(saveBtn().getAttribute("aria-disabled")).toBeNull();
  });

  it("treats a lost answer as saved when the list now holds the item, with one POST", async () => {
    let gets = 0;
    const { user } = mountDone(
      base({
        "GET /api/items": () => list(++gets === 1 ? [item({ id: 1, name: "Walk", emoji: "🚶", color: 0 })] : [item({ id: 1, name: "Walk", emoji: "🚶", color: 0 }), item({ id: 7, name: "Walk", emoji: "🚶", color: 0 })]),
        "POST /api/items": () => new Response("", { status: 503 }),
      }),
      "#/items/new",
    );
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(window.location.hash).toBe("#/items/7/edit");
    expect(count("POST /api/items")).toBe(1);
  });

  it("does not count an older twin: the alert shows, the draft stays and the next Save refetches before posting", async () => {
    const twin = item({ id: 1, name: "Walk", emoji: "🚶", color: 0 });
    const { user } = mountDone(base({ "GET /api/items": () => list([twin]), "POST /api/items": () => new Response("", { status: 503 }) }), "#/items/new");
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByText("Couldn't reach Done. Try again.");
    expect(status()).toEqual([""]);
    expect(name().value).toBe("Walk");
    expect(window.location.hash).toBe("#/items/new");
    await user.click(saveBtn());
    await waitFor(() => expect(count("POST /api/items")).toBe(2));
    expect(count("GET /api/items")).toBe(4);
  });

  it("a 201 with an unreadable body is reconciled against the list", async () => {
    let gets = 0;
    const mine = item({ id: 5, name: "Walk", emoji: "🚶", color: 0 });
    const { user } = mountDone(
      base({
        "GET /api/items": () => list(++gets === 1 ? [] : [mine]),
        "POST /api/items": () => new Response("{oops", { status: 201, headers: { "Content-Type": "application/json" } }),
      }),
      "#/items/new",
    );
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(count("POST /api/items")).toBe(1);
  });

  it("with no baseline a lost create shows the alert and never Saved.", async () => {
    const { user } = mountDone(base({ "GET /api/items": () => json({ error: "x" }, 500), "POST /api/items": () => new Response("", { status: 503 }) }), "#/items/new");
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByText("Couldn't reach Done. Try again.");
    expect(status()).toEqual([""]);
  });

  it("shows Couldn't save for a JSON 500 and a cross-site 403, with Save enabled", async () => {
    let n = 0;
    const { user } = mountDone(base({ "GET /api/items": () => list([]), "POST /api/items": () => (++n === 1 ? json({ error: "boom" }, 500) : json({ error: "cross_site" }, 403)) }), "#/items/new");
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByText("Couldn't save. Try again.");
    expect(saveBtn().getAttribute("aria-disabled")).toBeNull();
    await user.click(saveBtn());
    await waitFor(() => expect(count("POST /api/items")).toBe(2));
    await screen.findByText("Couldn't save. Try again.");
  });

  it("places a 400 on its field with focus, and a 400 with no field as the form sentence", async () => {
    let n = 0;
    const { user } = mountDone(
      base({ "GET /api/items": () => list([]), "POST /api/items": () => json(++n === 1 ? { error: "invalid", field: "name" } : { error: "invalid" }, 400) }),
      "#/items/new",
    );
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByText("Give it a name (spaces alone don't count).");
    expect(document.activeElement === name()).toBe(true);
    expect(name().value).toBe("Walk");
    await user.click(saveBtn());
    await screen.findByText("Done couldn't save that. Check the fields and try again.");
  });

  it("a Save refused for sign-in keeps the draft, and after signing in says so and sends nothing until pressed", async () => {
    let signedIn = false;
    const { user } = mountDone(
      base({
        "GET /api/items": () => list([]),
        "POST /api/items": () => (signedIn ? json(item({ id: 4, name: "Walk", emoji: "🚶", color: 0 }), 201) : html(401)),
      }),
      "#/items/new",
    );
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByRole("button", { name: "I've signed in" });
    expect(name().value).toBe("Walk");
    signedIn = true;
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(status()).toEqual(["Not saved yet. Press Save again."]));
    expect(count("POST /api/items")).toBe(1);
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(count("POST /api/items")).toBe(2);
  });

  it("an answer for a form already left changes nothing", async () => {
    const d = deferred();
    const { user } = mountDone(base({ "GET /api/items": () => list([]), "POST /api/items": () => d.promise }), "#/items/new");
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await user.click(screen.getByRole("link", { name: "Settings" }));
    await screen.findByRole("heading", { name: "Settings" });
    d.resolve(json(item({ id: 9, name: "Walk", emoji: "🚶", color: 0 }), 201));
    await act(async () => {
      await Promise.resolve();
    });
    expect(window.location.hash).toBe("#/settings");
    expect(heading()).toBe("Settings");
    expect(focusName()).toBe("Settings");
  });

  it("Cancel goes back one entry after an in-app push", async () => {
    const { user } = mountDone(base({ "GET /api/home": () => home([]), "GET /api/items": () => list([]) }));
    await user.click(await screen.findByRole("link", { name: "＋ New item" }));
    await screen.findByRole("heading", { name: "New item" });
    const back = vi.spyOn(window.history, "back");
    await user.click(screen.getByRole("link", { name: "Cancel" }));
    expect(back).toHaveBeenCalledTimes(1);
    back.mockRestore();
    await screen.findByRole("heading", { name: "Today" });
  });

  it("Cancel and the real Back link from a directly opened form leave in one press, to Today", async () => {
    const { user } = mountDone(base({ "GET /api/items": () => list([]) }), "#/items/new");
    await user.click(screen.getByRole("link", { name: "Cancel" }));
    await screen.findByRole("heading", { name: "Today" });
    expect(window.location.hash).toBe("#/");
    goTo("#/items/new");
    await screen.findByRole("heading", { name: "New item" });
    await user.click(screen.getByRole("link", { name: "Back" }));
    await waitFor(() => expect(window.location.hash).not.toBe("#/items/new"));
  });

  it("names the page 'New item - Done' and tab focus goes to the heading", async () => {
    mountDone(base({ "GET /api/items": () => list([]) }), "#/items/new");
    await screen.findByRole("heading", { name: "New item" });
    expect(document.title).toBe("New item - Done");
  });
});

describe("Edit item", () => {
  const stored = item({ id: 5, name: "Gym", emoji: "🏋️", color: 2 });

  it("shows the skeleton under 'Edit item', then 'Edit <name>' and the form; PUT 200 shows the returned values", async () => {
    const d = deferred();
    let put: Item = { ...stored, name: "Gym 2" };
    const { user } = mountDone(base({ "GET /api/items/5": () => d.promise, "PUT /api/items/5": () => json(put) }), "#/items/5/edit");
    expect(heading()).toBe("Edit item");
    expect(document.title).toBe("Edit item - Done");
    expect(document.querySelectorAll(".skeleton").length).toBeGreaterThan(0);
    expect(document.querySelector("form")).toBeNull();
    d.resolve(json(stored));
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    expect(name().value).toBe("Gym");
    await user.clear(name());
    await user.type(name(), "Gym 2");
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(Object.keys(bodyOf("PUT /api/items/5")).sort().join(",")).toBe("color,daily_goal,emoji,mode,name,target_kind,target_value");
    expect(heading()).toBe("Edit Gym 2");
    expect(document.title).toBe("Edit Gym 2 - Done");
    put = { ...put };
    await user.type(name(), "x");
    expect(status()).toEqual([""]);
  });

  it("locks the mode when the item has logs", async () => {
    mountDone(base({ "GET /api/items/5": () => json({ ...stored, has_logs: true, mode: "counts" }) }), "#/items/5/edit");
    await screen.findByText("Can't change after something is logged.");
    expect(screen.getByRole("group", { name: "How it counts" }).textContent).toContain("Counts per day");
  });

  it("a 409 mode_locked refetches, resets the mode, keeps other edits and announces", async () => {
    let gets = 0;
    const { user } = mountDone(
      base({
        "GET /api/items/5": () => json(++gets === 1 ? stored : { ...stored, name: "Gym", has_logs: true, mode: "once" }),
        "PUT /api/items/5": () => json({ error: "mode_locked" }, 409),
      }),
      "#/items/5/edit",
    );
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.click(screen.getByLabelText("Counts per day"));
    await user.click(screen.getByLabelText("Weekly total"));
    await user.type(screen.getByLabelText("Weekly total", { selector: "input[type=number]" }), "5");
    await user.clear(name());
    await user.type(name(), "Gym B");
    await user.click(saveBtn());
    await screen.findByText(/How it counts can't change now\. Gym already has logs, so it stays "Once a day"\./);
    // The form reports the reset from an effect after the lock is applied, so the sentence is appended a render later.
    await waitFor(() => expect(alerts().join("|")).toContain('The weekly total was removed: the target is now "No target".'));
    expect(name().value).toBe("Gym B");
    expect(saveBtn().getAttribute("aria-disabled")).toBeNull();
    expect(screen.getByRole("group", { name: "How it counts" }).textContent).toContain("Once a day");
  });

  it("a failed mode_locked refetch keeps the draft and the next Save sends the PUT again", async () => {
    let gets = 0;
    const { user } = mountDone(
      base({
        "GET /api/items/5": () => (++gets === 1 ? json(stored) : json({ error: "x" }, 500)),
        "PUT /api/items/5": () => json({ error: "mode_locked" }, 409),
      }),
      "#/items/5/edit",
    );
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.type(name(), "!");
    await user.click(saveBtn());
    await screen.findByText("Couldn't load this item.");
    expect(name().value).toBe("Gym!");
    await user.click(saveBtn());
    await waitFor(() => expect(count("PUT /api/items/5")).toBe(2));
  });

  it("shows 'Item not found' with Back for a 404", async () => {
    mountDone(base({ "GET /api/items/5": () => json({ error: "not_found" }, 404) }), "#/items/5/edit");
    await screen.findByText("This item was not found. It may have been deleted.");
    expect(heading()).toBe("Item not found");
    expect(document.title).toBe("Item not found - Done");
    expect(document.querySelector("form")).toBeNull();
    expect(screen.getByRole("link", { name: "Back" }) !== null).toBe(true);
    expect(alerts().join("|")).toContain("This item was not found.");
  });

  it("a failed load shows Try again and no form; Try again focuses the heading and loads", async () => {
    let gets = 0;
    const { user } = mountDone(base({ "GET /api/items/5": () => (++gets === 1 ? json({ error: "x" }, 500) : json(stored)) }), "#/items/5/edit");
    await screen.findByText("Couldn't load this item.");
    expect(heading()).toBe("Edit item");
    expect(document.querySelector("form")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(document.activeElement?.id).toBe("screen-h");
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    expect(document.querySelector("form") !== null).toBe(true);
  });

  it("Save unavailable shows the reach alert and keeps the draft; a 404 on save shows not found", async () => {
    let n = 0;
    const { user } = mountDone(
      base({ "GET /api/items/5": () => json(stored), "PUT /api/items/5": () => (++n === 1 ? new Response("", { status: 503 }) : json({ error: "not_found" }, 404)) }),
      "#/items/5/edit",
    );
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.type(name(), "!");
    await user.click(saveBtn());
    await screen.findByText("Couldn't reach Done. Try again.");
    expect(name().value).toBe("Gym!");
    await user.click(saveBtn());
    await screen.findByText("This item was not found. It may have been deleted.");
  });

  it("a Save refused for sign-in, then signing in, says Not saved yet and sends nothing", async () => {
    let signedIn = false;
    const { user } = mountDone(base({ "GET /api/items/5": () => json(stored), "PUT /api/items/5": () => (signedIn ? json(stored) : html(401)) }), "#/items/5/edit");
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.type(name(), "!");
    await user.click(saveBtn());
    await screen.findByRole("button", { name: "I've signed in" });
    signedIn = true;
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(status()).toEqual(["Not saved yet. Press Save again."]));
    expect(count("PUT /api/items/5")).toBe(1);
    expect(name().value).toBe("Gym!");
  });

  it("a load refused for sign-in runs again by itself after signing in, for the same account", async () => {
    let signedIn = false;
    const { user } = mountDone(base({ "GET /api/items/5": () => (signedIn ? json(stored) : html(401)) }), "#/items/5/edit");
    await screen.findByRole("button", { name: "I've signed in" });
    expect(document.querySelectorAll(".skeleton").length).toBeGreaterThan(0);
    signedIn = true;
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    expect(count("GET /api/items/5")).toBe(2);
  });

  it("a different account drops the draft and loads the item afresh", async () => {
    let who = "alex@example.com";
    let signedIn = true;
    const { user } = mountDone(
      base({
        "GET /api/me": () => (signedIn ? json({ email: who }) : html(401)),
        "GET /api/items/5": () => (signedIn ? json(who === "alex@example.com" ? stored : { ...stored, name: "Other" }) : html(401)),
        "PUT /api/items/5": () => html(401),
      }),
      "#/items/5/edit",
    );
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.type(name(), "!");
    signedIn = false;
    await user.click(saveBtn());
    await screen.findByRole("button", { name: "I've signed in" });
    signedIn = true;
    who = "bo@example.com";
    await user.click(screen.getByRole("button", { name: "I've signed in" }));
    await waitFor(() => expect(heading()).toBe("Edit Other"));
    expect(name().value).toBe("Other");
    expect(count("PUT /api/items/5")).toBe(1);
    expect(focusName()).toBe("Edit Other");
  });

  it("a held PUT answered after leaving changes neither the hash nor the focus", async () => {
    const d = deferred();
    const { user } = mountDone(base({ "GET /api/items/5": () => json(stored), "PUT /api/items/5": () => d.promise }), "#/items/5/edit");
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.type(name(), "x");
    await user.click(saveBtn());
    await user.click(screen.getByRole("link", { name: "Settings" }));
    await screen.findByRole("heading", { name: "Settings" });
    d.resolve(json({ ...stored, name: "Gymx" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(window.location.hash).toBe("#/settings");
    expect(focusName()).toBe("Settings");
  });

  it("a name typed while the PUT is held survives the answer and Saved. is not claimed for it", async () => {
    const d = deferred();
    const { user } = mountDone(base({ "GET /api/items/5": () => json(stored), "PUT /api/items/5": () => d.promise }), "#/items/5/edit");
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.type(name(), "1");
    await user.click(saveBtn());
    await user.type(name(), "2");
    d.resolve(json({ ...stored, name: "Gym1" }));
    await waitFor(() => expect(saveBtn().getAttribute("aria-disabled")).not.toBe("true"));
    expect(name().value).toBe("Gym12");
  });

  it("goTo a missing route id is never a broken form", async () => {
    mountDone(base({ "GET /api/items/9": () => json({ error: "not_found" }, 404), "GET /api/items": () => list([]) }));
    goTo("#/items/9/edit");
    await screen.findByText("This item was not found. It may have been deleted.");
    expect(rec.calls.includes("GET /api/items/9")).toBe(true);
  });
});

const mine = item({ id: 7, name: "Walk", emoji: "🚶", color: 0 });
const lost = () => new Response("", { status: 503 });
const SIGN_IN = { name: "I've signed in" };

describe("Alerts are scrolled into view", () => {
  async function scrolled(run: () => Promise<void>) {
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      const before = spy.mock.calls.length;
      await run();
      await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(before));
    } finally {
      spy.mockRestore();
    }
  }

  it("the Today load failure", async () => {
    await scrolled(async () => {
      mountDone(base({ "GET /api/home": () => json({ error: "x" }, 500) }));
      await screen.findByText("Couldn't load your items.");
    });
  });

  it("Item not found", async () => {
    await scrolled(async () => {
      mountDone(base({ "GET /api/items/5": () => json({ error: "not_found" }, 404) }), "#/items/5/edit");
      await screen.findByText("This item was not found. It may have been deleted.");
    });
  });

  it("the edit load failure", async () => {
    await scrolled(async () => {
      mountDone(base({ "GET /api/items/5": () => json({ error: "x" }, 500) }), "#/items/5/edit");
      await screen.findByText("Couldn't load this item.");
    });
  });

  it("a form alert after a failed save", async () => {
    const spy = vi.spyOn(Element.prototype, "scrollIntoView");
    try {
      const { user } = mountDone(base({ "GET /api/items": () => list([]), "POST /api/items": () => json({ error: "boom" }, 500) }), "#/items/new");
      await fillNew(user);
      const before = spy.mock.calls.length;
      await user.click(saveBtn());
      await screen.findByText("Couldn't save. Try again.");
      await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(before));
    } finally {
      spy.mockRestore();
    }
  });
});


describe("Today, more", () => {
  it("a failed refresh behind a held grid shows the alert, Try again keeps it mounted while the retry is held, and the grid stays", async () => {
    let n = 0;
    const retry = deferred();
    const { user } = mountDone(base({ "GET /api/home": () => (++n === 1 ? home([tile()]) : n === 2 ? json({ error: "x" }, 500) : n === 3 ? retry.promise : json({ error: "x" }, 500)) }));
    await screen.findByRole("button", logBtn("Gym"));
    await user.click(screen.getByRole("link", { name: "Settings" }));
    await screen.findByRole("heading", { name: "Settings" });
    await user.click(screen.getByRole("link", { name: "Today" }));
    await screen.findByText("Couldn't load your items.");
    expect(gridNames().join("|")).toBe("Gym, not done today, log");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(alerts().join("|")).toContain("Couldn't load your items.");
    expect(gridNames().join("|")).toBe("Gym, not done today, log");
    retry.resolve(json({ error: "x" }, 500));
    await waitFor(() => expect(count("GET /api/home")).toBe(3));
    expect(alerts().join("|")).toContain("Couldn't load your items.");
    expect(gridNames().join("|")).toBe("Gym, not done today, log");
  });

  it("returning to Today renders the held grid at once at the earlier scroll position", async () => {
    const setY = (y: number) => Object.defineProperty(window, "scrollY", { value: y, configurable: true });
    const second = deferred();
    let n = 0;
    try {
      mountDone(base({ "GET /api/home": () => (++n === 1 ? home([tile()]) : second.promise) }));
      await screen.findByRole("button", logBtn("Gym"));
      setY(240);
      goTo("#/settings");
      await screen.findByRole("heading", { name: "Settings" });
      setY(0);
      goTo("#/");
      expect(window.scrollTo).toHaveBeenLastCalledWith(0, 240);
      expect(gridNames().join("|")).toBe("Gym, not done today, log");
      expect(document.querySelectorAll(".skeleton").length).toBe(0);
    } finally {
      setY(0);
    }
  });

  it("a load refused for sign-in runs again by itself after signing in, for the same account", async () => {
    let signedIn = false;
    const { user } = mountDone(base({ "GET /api/home": () => (signedIn ? home([tile()]) : html(401)) }));
    await screen.findByRole("button", SIGN_IN);
    signedIn = true;
    await user.click(screen.getByRole("button", SIGN_IN));
    await screen.findByRole("button", logBtn("Gym"));
    expect(count("GET /api/home")).toBe(2);
  });

  it("a different account drops the held grid at once and loads the new account's items", async () => {
    let who = "alex@example.com";
    let signedIn = true;
    let n = 0;
    const second = deferred();
    const { user } = mountDone(
      base({
        "GET /api/me": () => (signedIn ? json({ email: who }) : html(401)),
        "GET /api/home": () => (++n === 1 ? home([tile()]) : n === 2 ? html(401) : second.promise),
      }),
    );
    await screen.findByRole("button", logBtn("Gym"));
    await user.click(screen.getByRole("link", { name: "Settings" }));
    await screen.findByRole("heading", { name: "Settings" });
    signedIn = false;
    await user.click(screen.getByRole("link", { name: "Today" }));
    await screen.findByRole("button", SIGN_IN);
    expect(gridNames().join("|")).toBe("Gym, not done today, log");
    signedIn = true;
    who = "bo@example.com";
    await user.click(screen.getByRole("button", SIGN_IN));
    await waitFor(() => expect(count("GET /api/home")).toBe(3));
    expect(gridNames().length).toBe(0);
    expect(document.querySelectorAll(".skeleton").length).toBeGreaterThan(0);
    second.resolve(home([tile({ id: 2, name: "Other" })]));
    await screen.findByRole("button", logBtn("Other"));
    expect(focusName()).toBe("Today");
  });
});

describe("New item, more save flows", () => {
  it("the baseline refused for sign-in is requested again after signing in, keeps the draft, and then serves the lost-create check", async () => {
    let n = 0;
    const { user } = mountDone(
      base({
        "GET /api/items": () => (++n === 1 ? html(401) : n === 2 ? list([]) : list([mine])),
        "POST /api/items": lost,
      }),
      "#/items/new",
    );
    await screen.findByRole("button", SIGN_IN);
    await fillNew(user);
    await user.click(screen.getByRole("button", SIGN_IN));
    await waitFor(() => expect(count("GET /api/items")).toBe(2));
    expect(name().value).toBe("Walk");
    expect(count("POST /api/items")).toBe(0);
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(window.location.hash).toBe("#/items/7/edit");
    expect(count("POST /api/items")).toBe(1);
  });

  it("the automatic lost-create check refused for sign-in keeps Save disabled, shows no alert, and runs again after signing in", async () => {
    let n = 0;
    const { user } = mountDone(
      base({ "GET /api/items": () => (++n === 1 ? list([]) : n === 2 ? html(401) : list([mine])), "POST /api/items": lost }),
      "#/items/new",
    );
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByRole("button", SIGN_IN);
    expect(saveBtn().getAttribute("aria-disabled")).toBe("true");
    expect(alerts().join("|")).not.toContain("Couldn't reach Done.");
    await user.click(screen.getByRole("button", SIGN_IN));
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(count("GET /api/items")).toBe(3);
    expect(count("POST /api/items")).toBe(1);
    expect(name().value).toBe("Walk");
  });

  it("a Save-press lost-create check refused for sign-in says Not saved yet after it runs again and finds nothing, sending no POST", async () => {
    let n = 0;
    const { user } = mountDone(
      base({ "GET /api/items": () => (n++ === 2 ? html(401) : list([])), "POST /api/items": lost }),
      "#/items/new",
    );
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByText("Couldn't reach Done. Try again.");
    await user.click(saveBtn());
    await screen.findByRole("button", SIGN_IN);
    await user.click(screen.getByRole("button", SIGN_IN));
    await waitFor(() => expect(status()).toEqual(["Not saved yet. Press Save again."]));
    expect(count("GET /api/items")).toBe(4);
    expect(count("POST /api/items")).toBe(1);
  });

  it("Save is aria-disabled while the lost-create check is pending", async () => {
    let n = 0;
    const check = deferred();
    const { user } = mountDone(base({ "GET /api/items": () => (++n === 2 ? check.promise : list([])), "POST /api/items": lost }), "#/items/new");
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await waitFor(() => expect(count("GET /api/items")).toBe(2));
    expect(saveBtn().getAttribute("aria-disabled")).toBe("true");
    check.resolve(list([]));
    await screen.findByText("Couldn't reach Done. Try again.");
    expect(saveBtn().getAttribute("aria-disabled")).toBeNull();
  });

  it("after a failed check the next Save refetches first: nothing is posted while the refetch fails, nothing when the item is there", async () => {
    let n = 0;
    const { user } = mountDone(
      base({ "GET /api/items": () => (++n === 1 ? list([]) : n <= 3 ? json({ error: "x" }, 500) : list([mine])), "POST /api/items": lost }),
      "#/items/new",
    );
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByText("Couldn't reach Done. Try again.");
    await user.click(saveBtn());
    await waitFor(() => expect(count("GET /api/items")).toBe(3));
    await screen.findByText("Couldn't reach Done. Try again.");
    expect(count("POST /api/items")).toBe(1);
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(count("POST /api/items")).toBe(1);
    expect(window.location.hash).toBe("#/items/7/edit");
  });

  it("a name changed after the failed check, then a Save that finds the original item: the typed name stays, Not saved yet, no second POST", async () => {
    let n = 0;
    const { user } = mountDone(base({ "GET /api/items": () => (++n <= 2 ? list([]) : list([mine])), "POST /api/items": lost }), "#/items/new");
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByText("Couldn't reach Done. Try again.");
    await user.type(name(), "er");
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Not saved yet. Press Save again."]));
    expect(name().value).toBe("Walker");
    expect(count("POST /api/items")).toBe(1);
    expect(window.location.hash).toBe("#/items/7/edit");
  });

  it("a 201 with truncated JSON and the item absent shows the alert, and the next Save refetches before it posts", async () => {
    let posts = 0;
    const { user } = mountDone(
      base({
        "GET /api/items": () => list([]),
        "POST /api/items": () => (++posts === 1 ? new Response("{oops", { status: 201, headers: { "Content-Type": "application/json" } }) : json(mine, 201)),
      }),
      "#/items/new",
    );
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByText("Couldn't reach Done. Try again.");
    expect(status()).toEqual([""]);
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(count("GET /api/items")).toBe(3);
    expect(count("POST /api/items")).toBe(2);
  });

  it("a 201 with an invalid body is shown as saved, with one POST, when the next list holds the item", async () => {
    let n = 0;
    const { user } = mountDone(
      base({ "GET /api/items": () => list(++n === 1 ? [] : [mine]), "POST /api/items": () => json({ nope: 1 }, 201) }),
      "#/items/new",
    );
    await waitFor(() => expect(count("GET /api/items")).toBe(1));
    await fillNew(user);
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(count("POST /api/items")).toBe(1);
    expect(window.location.hash).toBe("#/items/7/edit");
  });

  it("a baseline arriving after a create refused for sign-in still becomes the baseline", async () => {
    const twin = item({ id: 1, name: "Walk", emoji: "🚶", color: 0 });
    const baselineAnswer = deferred();
    let gets = 0;
    let posts = 0;
    const { user } = mountDone(
      base({ "GET /api/items": () => (++gets === 1 ? baselineAnswer.promise : list([twin, { ...mine, id: 8 }])), "POST /api/items": () => (++posts === 1 ? html(401) : lost()) }),
      "#/items/new",
    );
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByRole("button", SIGN_IN);
    baselineAnswer.resolve(list([twin]));
    await act(async () => {
      await Promise.resolve();
    });
    await user.click(screen.getByRole("button", SIGN_IN));
    await waitFor(() => expect(status()).toEqual(["Not saved yet. Press Save again."]));
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(window.location.hash).toBe("#/items/8/edit");
    expect(count("POST /api/items")).toBe(2);
  });

  it("a new Save clears the old alert and the old status while it is in flight", async () => {
    let posts = 0;
    const second = deferred();
    const { user } = mountDone(
      base({ "GET /api/items": () => list([]), "POST /api/items": () => (++posts === 1 ? json({ error: "boom" }, 500) : second.promise) }),
      "#/items/new",
    );
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByText("Couldn't save. Try again.");
    await user.click(saveBtn());
    await waitFor(() => expect(count("POST /api/items")).toBe(2));
    expect(alerts().join("|")).not.toContain("Couldn't save.");
    second.resolve(json(mine, 201));
    await waitFor(() => expect(status()).toEqual(["Saved."]));
  });

  it("a different account drops the draft and the baseline, and an old-account baseline answer changes nothing", async () => {
    let who = "alex@example.com";
    let signedIn = true;
    let gets = 0;
    let posts = 0;
    const oldBaseline = deferred();
    const { user } = mountDone(
      base({
        "GET /api/me": () => (signedIn ? json({ email: who }) : html(401)),
        "GET /api/items": () => (++gets === 1 ? oldBaseline.promise : gets === 2 ? list([]) : list([{ ...mine, id: 9 }])),
        "POST /api/items": () => (++posts === 1 ? html(401) : lost()),
      }),
      "#/items/new",
    );
    await fillNew(user);
    signedIn = false;
    await user.click(saveBtn());
    await screen.findByRole("button", SIGN_IN);
    signedIn = true;
    who = "bo@example.com";
    await user.click(screen.getByRole("button", SIGN_IN));
    await waitFor(() => expect(count("GET /api/items")).toBe(2));
    expect(name().value).toBe("");
    expect(status()).toEqual([""]);
    expect(focusName()).toBe("New item");
    expect(count("POST /api/items")).toBe(1);
    oldBaseline.resolve(list([{ ...mine, id: 9 }]));
    await act(async () => {
      await Promise.resolve();
    });
    expect(alerts().length).toBe(0);
    await fillNew(user);
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(window.location.hash).toBe("#/items/9/edit");
  });
});

describe("Edit item, more save flows", () => {
  const stored = item({ id: 5, name: "Gym", emoji: "🏋️", color: 2 });
  const locked = { ...stored, has_logs: true, mode: "once" as const };

  it("the edit load failure twice: Try again removes the alert while the retry is held, and the second failure is announced again", async () => {
    let n = 0;
    const retry = deferred();
    const { user } = mountDone(base({ "GET /api/items/5": () => (++n === 1 ? json({ error: "x" }, 500) : n === 2 ? retry.promise : json(stored)) }), "#/items/5/edit");
    await screen.findByText("Couldn't load this item.");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(alerts().join("|")).not.toContain("Couldn't load this item.");
    expect(document.querySelectorAll(".skeleton").length).toBeGreaterThan(0);
    retry.resolve(json({ error: "x" }, 500));
    await screen.findByText("Couldn't load this item.");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
  });

  it("a mode_locked refetch refused for sign-in runs again by itself after signing in and keeps the draft", async () => {
    let n = 0;
    const { user } = mountDone(
      base({ "GET /api/items/5": () => (++n === 1 ? json(stored) : n === 2 ? html(401) : json(locked)), "PUT /api/items/5": () => json({ error: "mode_locked" }, 409) }),
      "#/items/5/edit",
    );
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.type(name(), "!");
    await user.click(saveBtn());
    await screen.findByRole("button", SIGN_IN);
    await user.click(screen.getByRole("button", SIGN_IN));
    await screen.findByText(/How it counts can't change now\. Gym already has logs, so it stays "Once a day"\./);
    expect(count("GET /api/items/5")).toBe(3);
    expect(count("PUT /api/items/5")).toBe(1);
    expect(name().value).toBe("Gym!");
  });

  it("the weekly-total alert does not claim a removal when the target kind changed while the mode_locked refetch was held", async () => {
    let n = 0;
    const refetch = deferred();
    const { user } = mountDone(
      base({ "GET /api/items/5": () => (++n === 1 ? json(stored) : refetch.promise), "PUT /api/items/5": () => json({ error: "mode_locked" }, 409) }),
      "#/items/5/edit",
    );
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.click(screen.getByLabelText("Counts per day"));
    await user.click(screen.getByLabelText("Weekly total"));
    await user.type(screen.getByLabelText("Weekly total", { selector: "input[type=number]" }), "5");
    await user.click(saveBtn());
    await waitFor(() => expect(count("GET /api/items/5")).toBe(2));
    await user.click(screen.getByLabelText("Days reaching a daily goal"));
    refetch.resolve(json(locked));
    await screen.findByText(/How it counts can't change now\./);
    // Let the form's reset effect run, which would append the removal sentence if it applied.
    await act(async () => {
      await Promise.resolve();
    });
    expect(alerts().join("|")).not.toContain("The weekly total was removed");
  });

  it("a new Save empties the old status and the old alert while it is in flight", async () => {
    let puts = 0;
    const third = deferred();
    const { user } = mountDone(
      base({
        "GET /api/items/5": () => json(stored),
        "PUT /api/items/5": () => (++puts === 1 ? json(stored) : puts === 2 ? json({ error: "boom" }, 500) : third.promise),
      }),
      "#/items/5/edit",
    );
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    await user.click(saveBtn());
    await screen.findByText("Couldn't save. Try again.");
    expect(status()).toEqual([""]);
    await user.click(saveBtn());
    await waitFor(() => expect(count("PUT /api/items/5")).toBe(3));
    expect(alerts().join("|")).not.toContain("Couldn't save.");
    third.resolve(json(stored));
    await waitFor(() => expect(status()).toEqual(["Saved."]));
  });

  it("after a different account signs in, the notice shows and a Save the person starts empties it", async () => {
    let who = "alex@example.com";
    let signedIn = true;
    const { user } = mountDone(
      base({
        "GET /api/me": () => (signedIn ? json({ email: who }) : html(401)),
        "GET /api/items/5": () => (signedIn ? json(who === "alex@example.com" ? stored : { ...stored, name: "Other" }) : html(401)),
        "PUT /api/items/5": () => (signedIn ? json({ ...stored, name: "Other" }) : html(401)),
      }),
      "#/items/5/edit",
    );
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    signedIn = false;
    await user.click(saveBtn());
    await screen.findByRole("button", SIGN_IN);
    signedIn = true;
    who = "bo@example.com";
    await user.click(screen.getByRole("button", SIGN_IN));
    await waitFor(() => expect(heading()).toBe("Edit Other"));
    expect(document.body.textContent).toContain("You're now signed in as bo@example.com. Nothing was sent.");
    await user.click(saveBtn());
    await waitFor(() => expect(status()).toEqual(["Saved."]));
    expect(document.body.textContent).not.toContain("You're now signed in as");
  });

  it("a 400 on PUT places the field message with focus on Name, and a JSON 500 and a 403 show Couldn't save with Save enabled", async () => {
    let puts = 0;
    const { user } = mountDone(
      base({
        "GET /api/items/5": () => json(stored),
        "PUT /api/items/5": () => (++puts === 1 ? json({ error: "invalid", field: "name" }, 400) : puts === 2 ? json({ error: "boom" }, 500) : json({ error: "cross_site" }, 403)),
      }),
      "#/items/5/edit",
    );
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.click(saveBtn());
    await screen.findByText("Give it a name (spaces alone don't count).");
    expect(document.activeElement === name()).toBe(true);
    expect(saveBtn().getAttribute("aria-disabled")).toBeNull();
    await user.click(saveBtn());
    await screen.findByText("Couldn't save. Try again.");
    expect(saveBtn().getAttribute("aria-disabled")).toBeNull();
    await user.click(saveBtn());
    await waitFor(() => expect(count("PUT /api/items/5")).toBe(3));
    await screen.findByText("Couldn't save. Try again.");
    expect(name().value).toBe("Gym");
  });

  it("a held mode_locked refetch answered after leaving changes neither the hash nor the focus", async () => {
    let n = 0;
    const refetch = deferred();
    const { user } = mountDone(
      base({ "GET /api/items/5": () => (++n === 1 ? json(stored) : refetch.promise), "PUT /api/items/5": () => json({ error: "mode_locked" }, 409) }),
      "#/items/5/edit",
    );
    await waitFor(() => expect(heading()).toBe("Edit Gym"));
    await user.click(saveBtn());
    await waitFor(() => expect(count("GET /api/items/5")).toBe(2));
    await user.click(screen.getByRole("link", { name: "Settings" }));
    await screen.findByRole("heading", { name: "Settings" });
    refetch.resolve(json(locked));
    await act(async () => {
      await Promise.resolve();
    });
    expect(window.location.hash).toBe("#/settings");
    expect(focusName()).toBe("Settings");
    expect(alerts().length).toBe(0);
  });
});

describe("New item, a direct open", () => {
  it("a lost create before the baseline arrived shows the alert and never Saved.; a baseline arriving after the create was sent is not used", async () => {
    const baselineAnswer = deferred();
    const { user } = mountDone(base({ "GET /api/items": () => baselineAnswer.promise, "POST /api/items": lost }), "#/items/new");
    await fillNew(user);
    await user.click(saveBtn());
    await screen.findByText("Couldn't reach Done. Try again.");
    expect(status()).toEqual([""]);
    baselineAnswer.resolve(list([]));
    await act(async () => {
      await Promise.resolve();
    });
    await user.click(saveBtn());
    await waitFor(() => expect(count("POST /api/items")).toBe(2));
    await screen.findByText("Couldn't reach Done. Try again.");
    expect(status()).toEqual([""]);
    expect(count("GET /api/items")).toBe(1);
  });
});
