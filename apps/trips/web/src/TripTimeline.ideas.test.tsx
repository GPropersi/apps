import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Idea, Item } from "./api";
import {
  addedAgainText,
  addedText,
  deletedText,
  ideaGoneText,
  itemRefreshFailedText,
  keptText,
  keptTheirsText,
  MSG_IDEA_DATES_CHANGED,
  MSG_IDEA_TYPE_DELETED,
  MSG_LOST_REASON,
  MSG_SIGN_IN_AGAIN,
  savedText,
} from "./messages";
import {
  alertLine,
  bodyOf,
  btn,
  count,
  dialog,
  focusName,
  dlgBtn,
  html,
  ideaFx,
  json,
  maybeBtn,
  mountTrips,
  noContent,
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
const IDEAS_POST = "POST /api/trips/1/ideas";
const IDEA_PUT = (id: number) => `PUT /api/trips/1/ideas/${id}`;
const IDEA_DELETE = (id: number) => `DELETE /api/trips/1/ideas/${id}`;
const WALK = planItem({ id: 1, title: "Walk", start_date: "2027-06-05", version: 2 });
const MINE = ideaFx({ id: 10, title: "Pastel de nata", note: "Near the river", author_email: "alex@example.com", day: null, version: 5 });
const THEIRS = ideaFx({ id: 11, title: "Fado night", author_email: "ana@example.com", can_edit: false, version: 2 });

type Role = "owner" | "editor" | "viewer";

function server(ideas: Idea[], role: Role = "owner", items: Item[] = [WALK]) {
  const s = { ideas: [...ideas], role };
  const view = () => viewJson({ trip: { ...LISBON, role: s.role }, items, types: [], ideas: [...s.ideas] });
  return { s, view };
}

async function mountIdeas(routes: Routes, wait: string | null = "Add idea to Anytime") {
  const m = mountTrips(routes, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  if (wait !== null) {
    await screen.findByRole("button", { name: wait });
  }
  return m;
}

const idea = (over: Partial<Idea> & { id: number }) => ideaFx({ author_email: "alex@example.com", ...over });
const ideaBody = (i: Idea, status = 200) => json({ idea: i }, status);
const slot = () => alertLine();
// Lets every pending promise and timer callback of a resolved fetch run.
const flushAll = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const editButtons = () => screen.queryAllByRole("button", { name: /^Edit idea / }).map((b) => b.getAttribute("aria-label") ?? "");

describe("controls", () => {
  it("a viewer sees Add idea and Edit only on their own idea", async () => {
    const { view } = server([MINE, THEIRS], "viewer");
    await mountIdeas({ [VIEW]: view });
    expect(maybeBtn("Add idea to Day 1") !== null).toBe(true);
    expect(editButtons().join("|")).toBe("Edit idea Pastel de nata");
  });

  it("an editor sees Edit on every idea", async () => {
    const { view } = server([MINE, idea({ id: 11, title: "Fado night", author_email: "ana@example.com" })], "editor");
    await mountIdeas({ [VIEW]: view });
    expect(editButtons().length).toBe(2);
  });

  it("the outside-dates group has no Add idea button", async () => {
    const outside = idea({ id: 12, title: "Out", day: "2027-07-01" });
    const { view } = server([outside]);
    await mountIdeas({ [VIEW]: view });
    expect(screen.getAllByRole("button", { name: /^Add idea to Day / }).length).toBe(3);
  });
});

describe("add", () => {
  it("adds an idea on a day, sends the day, posts the message and shows the idea before the refetch", async () => {
    const { s, view } = server([]);
    const { user } = await mountIdeas({
      [VIEW]: view,
      [IDEAS_POST]: () => {
        const saved = idea({ id: 20, title: "Tram 28", type: "explore", day: "2027-06-06" });
        s.ideas = [saved];
        return ideaBody(saved, 201);
      },
    });
    await user.click(btn("Add idea to Day 2"));
    expect((screen.getByLabelText("Attach to") as HTMLSelectElement).value).toBe("day:2027-06-06");
    setField("Idea", "Tram 28");
    await user.click(dlgBtn("Add idea"));
    await waitFor(() => expect(notice()).toBe(addedText("Tram 28")));
    expect(bodyOf(IDEAS_POST).day).toBe("2027-06-06");
    expect(dialog() === null).toBe(true);
    expect(maybeBtn("Edit idea Tram 28") !== null).toBe(true);
  });

  it("a blank title marks the field and sends nothing", async () => {
    const { view } = server([]);
    const { user } = await mountIdeas({ [VIEW]: view, [IDEAS_POST]: () => ideaBody(idea({ id: 1 }), 201) });
    await user.click(btn("Add idea to Anytime"));
    await user.click(dlgBtn("Add idea"));
    expect(screen.getByLabelText("Idea").getAttribute("aria-invalid")).toBe("true");
    expect(count(IDEAS_POST)).toBe(0);
    expect(dialog() !== null).toBe(true);
  });

  it("an over-long note marks the note field and sends nothing", async () => {
    const { view } = server([]);
    const { user } = await mountIdeas({ [VIEW]: view });
    await user.click(btn("Add idea to Anytime"));
    setField("Idea", "Fine");
    setField("Note (optional)", "x".repeat(5000));
    await user.click(dlgBtn("Add idea"));
    expect(screen.getByLabelText("Note (optional)").getAttribute("aria-invalid")).toBe("true");
    expect(count(IDEAS_POST)).toBe(0);
  });

  it("an expired session keeps the dialog and input, and a retry sends a second request", async () => {
    const { view } = server([]);
    const { user } = await mountIdeas({ [VIEW]: view, [IDEAS_POST]: () => html(401) });
    await user.click(btn("Add idea to Anytime"));
    setField("Idea", "Keep me");
    await user.click(dlgBtn("Add idea"));
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    expect((screen.getByLabelText("Idea") as HTMLInputElement).value).toBe("Keep me");
    await user.click(dlgBtn("Add idea"));
    await waitFor(() => expect(count(IDEAS_POST)).toBe(2));
  });

  it("outside_trip_dates keeps the input and says the dates changed", async () => {
    const { view } = server([]);
    const { user } = await mountIdeas({ [VIEW]: view, [IDEAS_POST]: () => json({ error: "outside_trip_dates" }, 422) });
    await user.click(btn("Add idea to Day 1"));
    setField("Idea", "Late");
    await user.click(dlgBtn("Add idea"));
    await waitFor(() => expect(slot()).toBe(MSG_IDEA_DATES_CHANGED));
    expect((screen.getByLabelText("Idea") as HTMLInputElement).value).toBe("Late");
  });

  it("Cancel returns focus to the opening button", async () => {
    const { view } = server([]);
    const { user } = await mountIdeas({ [VIEW]: view });
    await user.click(btn("Add idea to Anytime"));
    await user.click(dlgBtn("Cancel"));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Add idea to Anytime");
  });
});

describe("edit and delete", () => {
  it("saves an edit with the opened version", async () => {
    const { s, view } = server([MINE]);
    const { user } = await mountIdeas({
      [VIEW]: view,
      [IDEA_PUT(10)]: () => {
        const saved = { ...MINE, title: "Pastel", version: 6 };
        s.ideas = [saved];
        return ideaBody(saved);
      },
    });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Idea", "Pastel");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toBe(savedText("Pastel")));
    expect(bodyOf(IDEA_PUT(10)).version).toBe(5);
  });

  it("a stale save shows Keep mine and Use theirs, and Keep mine retries with their version", async () => {
    const newer = { ...MINE, title: "Theirs", version: 7 };
    const { view } = server([MINE]);
    const { user } = await mountIdeas({
      [VIEW]: view,
      [IDEA_PUT(10)]: (init) => {
        const v = (JSON.parse(String(init?.body)) as { version: number }).version;
        return v === 5 ? json({ error: "version_conflict", current: newer }, 409) : ideaBody({ ...newer, title: "Mine", version: 8 });
      },
    });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Idea", "Mine");
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(count(IDEA_PUT(10))).toBe(2));
    expect(bodyOf(IDEA_PUT(10), 1).version).toBe(7);
  });

  it("Delete idea asks first, declining sends nothing, confirming deletes", async () => {
    const { s, view } = server([MINE]);
    const { user } = await mountIdeas({
      [VIEW]: view,
      [IDEA_DELETE(10)]: () => {
        s.ideas = [];
        return noContent();
      },
    });
    await user.click(btn("Edit idea Pastel de nata"));
    await user.click(dlgBtn("Delete idea…"));
    await user.click(dlgBtn("Cancel"));
    expect(count(IDEA_DELETE(10))).toBe(0);
    await user.click(dlgBtn("Delete idea…"));
    await user.click(dlgBtn("Delete idea"));
    await waitFor(() => expect(notice()).toBe(deletedText("Pastel de nata")));
    expect(bodyOf(IDEA_DELETE(10)).version).toBe(5);
  });

  it("a stale delete asks Delete anyway or Keep it and removes nothing until chosen", async () => {
    const { view } = server([MINE]);
    const { user } = await mountIdeas({
      [VIEW]: view,
      [IDEA_DELETE(10)]: () => json({ error: "version_conflict", current: { ...MINE, version: 9 } }, 409),
    });
    await user.click(btn("Edit idea Pastel de nata"));
    await user.click(dlgBtn("Delete idea…"));
    await user.click(dlgBtn("Delete idea"));
    expect((await screen.findAllByRole("button", { name: "Delete anyway" })).length).toBe(1);
    expect(maybeBtn("Keep it") !== null).toBe(true);
    expect(count(IDEA_DELETE(10))).toBe(1);
  });

  it("an idea that was removed or added to the plan says so on Use theirs", async () => {
    const { view } = server([MINE]);
    const { user } = await mountIdeas({ [VIEW]: view, [IDEA_PUT(10)]: () => json({ error: "item_gone" }, 410) });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Idea", "Mine");
    await user.click(dlgBtn("Save"));
    await screen.findByRole("button", { name: "Keep mine" });
    await user.click(btn("Use theirs"));
    await waitFor(() => expect(notice()).toBe(ideaGoneText("Pastel de nata")));
  });

  it("a deleted custom type drops the choice and asks for another", async () => {
    const withType = idea({ id: 13, title: "Custom", type: "custom", custom_type_id: 4 });
    const { view } = server([withType]);
    const { user } = await mountIdeas({ [VIEW]: view, [IDEA_PUT(13)]: () => json({ error: "invalid_type" }, 422) });
    await user.click(btn("Edit idea Custom"));
    setField("Idea", "Custom 2");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_IDEA_TYPE_DELETED));
  });
});

describe("more failures and closes", () => {
  it("anchor_gone moves Attach to Anytime and keeps the typed fields", async () => {
    const { view } = server([]);
    const { user } = await mountIdeas({ [VIEW]: view, [IDEAS_POST]: () => json({ error: "anchor_gone" }, 422) });
    await user.click(btn("Add idea to Day 1"));
    setField("Idea", "Keep this");
    await user.click(dlgBtn("Add idea"));
    await waitFor(() => expect((screen.getByLabelText("Attach to") as HTMLSelectElement).value).toBe("any"));
    expect((screen.getByLabelText("Idea") as HTMLInputElement).value).toBe("Keep this");
    expect(dialog() !== null).toBe(true);
  });

  it("an idea on a plan outside the trip dates keeps its place on a title edit, then falls back to Anytime after outside_trip_dates", async () => {
    const far = planItem({ id: 5, title: "Far trip", start_date: "2027-08-01", version: 1 });
    const onFar = idea({ id: 14, title: "Far idea", item_id: 5 });
    const { view } = server([onFar], "owner", [WALK, far]);
    let n = 0;
    const { user } = await mountIdeas({
      [VIEW]: view,
      [IDEA_PUT(14)]: () => (++n === 1 ? json({ error: "outside_trip_dates" }, 422) : ideaBody({ ...onFar, item_id: null, version: 2 })),
    });
    await user.click(btn("Edit idea Far idea"));
    expect((screen.getByLabelText("Attach to") as HTMLSelectElement).value).toBe("item:5");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_IDEA_DATES_CHANGED));
    expect((screen.getByLabelText("Attach to") as HTMLSelectElement).value).toBe("any");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(IDEA_PUT(14))).toBe(2));
    expect(bodyOf(IDEA_PUT(14), 1).item_id ?? null).toBe(null);
  });

  it("Escape with unsaved changes asks before discarding", async () => {
    const { view } = server([]);
    const { user } = await mountIdeas({ [VIEW]: view });
    await user.click(btn("Add idea to Anytime"));
    setField("Idea", "Draft");
    await user.keyboard("{Escape}");
    expect(maybeBtn("Keep editing") !== null).toBe(true);
    await user.click(btn("Discard"));
    expect(dialog() === null).toBe(true);
  });
});

describe("access", () => {
  it("a downgraded editor loses Edit on another person's idea after role_denied", async () => {
    const other = idea({ id: 11, title: "Fado night", author_email: "ana@example.com" });
    const s = { role: "editor" as Role };
    const view = () => viewJson({ trip: { ...LISBON, role: s.role }, items: [WALK], types: [], ideas: [other].map((i) => ({ ...i, can_edit: s.role === "editor" })) });
    const { user } = await mountIdeas({
      [VIEW]: view,
      [IDEA_PUT(11)]: () => {
        s.role = "viewer";
        return json({ error: "role_denied" }, 403);
      },
    });
    await user.click(btn("Edit idea Fado night"));
    setField("Idea", "Fado");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(VIEW) >= 2).toBe(true));
    await waitFor(() => expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBe("true"));
  });
});

const statusText = () => document.querySelector('main [role="status"]:not([data-testid="app-notice"])')?.textContent ?? "MISSING";

describe("deleted, conflict and refetch outcomes", () => {
  it("Keep mine on a deleted idea posts a new idea and says it was added again", async () => {
    const { view } = server([MINE]);
    const { user } = await mountIdeas({
      [VIEW]: view,
      [IDEA_PUT(10)]: () => json({ error: "item_gone" }, 410),
      [IDEAS_POST]: () => ideaBody(idea({ id: 30, title: "Mine" }), 201),
    });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Idea", "Mine");
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(notice()).toBe(addedAgainText("Mine")));
    expect(count(IDEAS_POST)).toBe(1);
  });

  it("a delete answered 410 says the idea was already removed or added to the plan", async () => {
    const { view } = server([MINE]);
    const { user } = await mountIdeas({ [VIEW]: view, [IDEA_DELETE(10)]: () => json({ error: "item_gone" }, 410) });
    await user.click(btn("Edit idea Pastel de nata"));
    await user.click(dlgBtn("Delete idea…"));
    await user.click(dlgBtn("Delete idea"));
    await waitFor(() => expect(notice()).toBe(ideaGoneText("Pastel de nata")));
  });

  it("Use theirs on a conflict says it kept the newer version", async () => {
    const newer = { ...MINE, title: "Theirs", version: 7 };
    const { view } = server([MINE]);
    const { user } = await mountIdeas({ [VIEW]: view, [IDEA_PUT(10)]: () => json({ error: "version_conflict", current: newer }, 409) });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Idea", "Mine");
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Use theirs" }));
    await waitFor(() => expect(notice()).toBe(keptTheirsText("Theirs")));
  });

  it("Keep it on a stale delete says it kept the idea and deletes nothing", async () => {
    const { view } = server([MINE]);
    const { user } = await mountIdeas({
      [VIEW]: view,
      [IDEA_DELETE(10)]: () => json({ error: "version_conflict", current: { ...MINE, version: 9 } }, 409),
    });
    await user.click(btn("Edit idea Pastel de nata"));
    await user.click(dlgBtn("Delete idea…"));
    await user.click(dlgBtn("Delete idea"));
    await user.click(await screen.findByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(notice()).toBe(keptText("Pastel de nata")));
    expect(count(IDEA_DELETE(10))).toBe(1);
  });

  it("a failed refetch after a save names the idea and offers Try again", async () => {
    const { view } = server([MINE]);
    let n = 0;
    const { user } = await mountIdeas({
      [VIEW]: () => (++n === 1 ? view() : html(503)),
      [IDEA_PUT(10)]: () => ideaBody({ ...MINE, title: "Pastel", version: 6 }),
    });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Idea", "Pastel");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(statusText()).toBe(itemRefreshFailedText("Pastel")));
    expect(maybeBtn("Try again") !== null).toBe(true);
    expect(maybeBtn("Edit idea Pastel") !== null).toBe(true);
  });
});

describe("no signed-in email, downgrade and lost access", () => {
  it("with /api/me unavailable a viewer saves and deletes their own idea", async () => {
    const { s, view } = server([MINE], "viewer");
    const { user } = await mountIdeas({
      "GET /api/me": () => html(503),
      [VIEW]: view,
      [IDEA_PUT(10)]: () => {
        s.ideas = [{ ...MINE, title: "Own", version: 6 }];
        return ideaBody(s.ideas[0]);
      },
      [IDEA_DELETE(10)]: () => noContent(),
    });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Idea", "Own");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toBe(savedText("Own")));
    await user.click(btn("Edit idea Own"));
    await user.click(dlgBtn("Delete idea…"));
    await user.click(dlgBtn("Delete idea"));
    await waitFor(() => expect(notice()).toBe(deletedText("Own")));
  });

  it("an editor downgraded to viewer keeps Save enabled on their own idea", async () => {
    const s = { role: "editor" as Role };
    const view = () => viewJson({ trip: { ...LISBON, role: s.role }, items: [WALK], types: [], ideas: [MINE] });
    const { user } = await mountIdeas({
      [VIEW]: view,
      [IDEA_PUT(10)]: () => {
        s.role = "viewer";
        return json({ error: "role_denied" }, 403);
      },
    });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Idea", "Own");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(VIEW) >= 2).toBe(true));
    await flushAll();
    expect(dlgBtn("Save").getAttribute("aria-disabled")).toBe(null);
    expect((screen.getByLabelText("Idea") as HTMLInputElement).value).toBe("Own");
  });

  it("lost access keeps the dialog with the lost reason, and closing goes to the trips list", async () => {
    const { view } = server([MINE]);
    const { user } = await mountIdeas({ [VIEW]: view, [IDEA_PUT(10)]: () => json({ error: "trip_not_found" }, 404), "GET /api/trips": () => json({ trips: [] }) });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Idea", "Own");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(dlgBtn("Save").getAttribute("aria-disabled")).toBe("true");
    expect((screen.getByLabelText("Idea") as HTMLInputElement).value).toBe("Own");
    await user.click(dlgBtn("Close"));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
  });
});

describe("focus, empty trip and page down", () => {
  it("after a delete removes the opener, focus is on the Anytime heading", async () => {
    const { view } = server([MINE]);
    const { user } = await mountIdeas({ [VIEW]: view, [IDEA_DELETE(10)]: () => noContent() });
    await user.click(btn("Edit idea Pastel de nata"));
    await user.click(dlgBtn("Delete idea…"));
    await user.click(dlgBtn("Delete idea"));
    await waitFor(() => expect(notice()).toBe(deletedText("Pastel de nata")));
    await waitFor(() => expect(document.activeElement?.tagName === "H3" && (document.activeElement.textContent ?? "").startsWith("Anytime")).toBe(true));
  });

  it("after a move, focus is on the idea's Edit button in its new place", async () => {
    const { s, view } = server([MINE]);
    const { user } = await mountIdeas({
      [VIEW]: view,
      [IDEA_PUT(10)]: () => {
        s.ideas = [{ ...MINE, day: "2027-06-06", version: 6 }];
        return ideaBody(s.ideas[0]);
      },
    });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Attach to", "day:2027-06-06");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toBe(savedText("Pastel de nata")));
    await waitFor(() => expect(focusName()).toBe("Edit idea Pastel de nata"));
  });

  it("a viewer can add a day idea and an Anytime idea on a trip with no plans", async () => {
    const { view } = server([], "viewer", []);
    const { user } = await mountIdeas({ [VIEW]: view, [IDEAS_POST]: () => ideaBody(idea({ id: 40, title: "Day idea", day: "2027-06-05" }), 201) });
    expect(maybeBtn("Add idea to Anytime") !== null && maybeBtn("Add idea to Day 1") !== null).toBe(true);
    await user.click(btn("Add idea to Day 1"));
    setField("Idea", "Day idea");
    await user.click(dlgBtn("Add idea"));
    await waitFor(() => expect(notice()).toBe(addedText("Day idea")));
    expect(bodyOf(IDEAS_POST).day).toBe("2027-06-05");
  });

  it("Edit is aria-disabled and inert while the page is down", async () => {
    const { view } = server([MINE]);
    let n = 0;
    const { user } = await mountIdeas({
      [VIEW]: () => (++n === 1 ? view() : html(401)),
      [IDEA_PUT(10)]: () => ideaBody({ ...MINE, title: "X", version: 6 }),
    });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Idea", "X");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toBe(savedText("X")));
    expect(btn("Edit idea X").getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      fireEvent.click(btn("Edit idea X"));
    });
    expect(dialog() === null).toBe(true);
  });
});

describe("page down", () => {
  it("Add idea is aria-disabled and inert after a session failure", async () => {
    let n = 0;
    const { view } = server([MINE]);
    const { user } = await mountIdeas({ [VIEW]: () => (++n === 1 ? view() : html(401)), [IDEA_PUT(10)]: () => ideaBody({ ...MINE, title: "X", version: 6 }) });
    await user.click(btn("Edit idea Pastel de nata"));
    setField("Idea", "X");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(notice()).toBe(savedText("X")));
    expect(btn("Add idea to Anytime").getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      fireEvent.click(btn("Add idea to Anytime"));
    });
    expect(dialog() === null).toBe(true);
  });
});
