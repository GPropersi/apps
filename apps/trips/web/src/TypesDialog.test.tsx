import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomType, Item } from "./api";
import { CONFLICT_HEADING, CONFLICT_INSTRUCTION, DELETED_HEADING, DELETED_INSTRUCTION, DELETE_CONFLICT_INSTRUCTION } from "./editing";
import { failureText, itemRefreshFailedText, MSG_DUPLICATE_TYPE, MSG_GENERIC, MSG_LOST_REASON, MSG_UNSHARED, typeInUseText } from "./messages";
import {
  bodyOf,
  btn,
  count,
  customTypeFx,
  dialog,
  dlgBtn,
  focusName,
  html,
  json,
  listOf,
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
  document.documentElement.removeAttribute("data-palette");
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

const flush = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));

const LISBON = trip({ id: 1, name: "Lisbon", start_date: "2027-06-05", end_date: "2027-06-07", time_zone: "Europe/Lisbon", version: 3 });
const VIEW = "GET /api/trips/1/view";
const POST = "POST /api/trips/1/types";
const PUT = (id: number) => `PUT /api/trips/1/types/${id}`;
const DEL = (id: number) => `DELETE /api/trips/1/types/${id}`;
const PHOTO = customTypeFx({ id: 7, name: "Photo walk", icon: "camera", tint: 3, version: 2 });
const CONCERT = customTypeFx({ id: 8, name: "Concert", icon: "music", tint: 5, version: 1 });
const WALK = planItem({ id: 1, title: "Walk", start_date: "2027-06-05" });
const ALFAMA = planItem({ id: 3, title: "Alfama at sunrise", type: "custom", custom_type_id: 7, start_date: "2027-06-07" });

const typeBody = (type: CustomType, status = 200) => json({ type }, status);
const typeConflict = (current: CustomType | null) => json({ error: "version_conflict", current }, 409);
const typeGone = () => json({ error: "item_gone" }, 410);
const inUse = () => json({ error: "type_in_use", items: [{ id: 3, title: "Alfama at sunrise", start_date: "2027-06-07", end_date: null }] }, 409);

// A fake server: the view handler always answers with the current types and items.
function server(types: CustomType[], items: Item[] = [WALK]) {
  const s = { types: [...types], items: [...items] };
  const view = () => viewJson({ trip: LISBON, items: [...s.items], types: [...s.types] });
  const add = (init?: RequestInit) => {
    const input = JSON.parse(String(init?.body)) as { name: string; icon: string; tint: number };
    const made = customTypeFx({ id: 9, ...input, version: 1 });
    s.types = [...s.types, made];
    return typeBody(made, 201);
  };
  const save = (id: number) => (init?: RequestInit) => {
    const input = JSON.parse(String(init?.body)) as { name: string; icon: string; tint: number };
    const saved = { ...(s.types.find((t) => t.id === id) as CustomType), ...input, version: 99 };
    s.types = s.types.map((t) => (t.id === id ? saved : t));
    return typeBody(saved);
  };
  const remove = (id: number) => () => {
    s.types = s.types.filter((t) => t.id !== id);
    return noContent();
  };
  return { s, view, add, save, remove };
}

// Answers the n-th call (0-based) with the n-th handler; the last handler repeats.
function seq(...handlers: ((init?: RequestInit) => Response)[]) {
  let n = 0;
  return (init?: RequestInit) => {
    const h = handlers[Math.min(n, handlers.length - 1)] as (init?: RequestInit) => Response;
    n += 1;
    return h(init);
  };
}

async function mountTypes(routes: Routes, role: "owner" | "editor" | "viewer" = "owner") {
  const view = routes[VIEW];
  const m = mountTrips({ ...routes, [VIEW]: view ?? (() => viewJson({ trip: { ...LISBON, role }, items: [WALK], types: [] })) }, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  if (role !== "viewer") await screen.findByRole("button", { name: "Edit Walk" });
  else await screen.findByText("Walk");
  return m;
}

type User = Awaited<ReturnType<typeof mountTypes>>["user"];

async function openTypes(user: User) {
  await user.click(btn("Types"));
  await screen.findByRole("heading", { name: "Types" });
}

async function openEdit(user: User, name: string) {
  await openTypes(user);
  await user.click(dlgBtn(`Edit ${name}`));
}

const slot = () => screen.getByRole("dialog").querySelector('[role="alert"]')?.textContent ?? "";
const dlgHeading = () => screen.getByRole("dialog").querySelector("h2")?.textContent ?? "";
const region = () =>
  Array.from(document.querySelectorAll(".notice p"))
    .map((p) => p.textContent ?? "")
    .join("|");
const statusText = () => document.querySelector('main [role="status"]:not([data-testid="app-notice"])')?.textContent ?? "MISSING";
const goneBlock = () => document.querySelector('main .emptystate[role="alert"]')?.textContent ?? "";
const radios = (group: string) => within(screen.getByRole("radiogroup", { name: group })).getAllByRole("radio");
const radioNames = (group: string) => radios(group).map((r) => (r.closest("label")?.textContent ?? "").trim());

describe("entry and list", () => {
  it.each(["owner", "editor"] as const)("%s sees a Types button and the list names each type with its plan count", async (role) => {
    const { user } = await mountTypes({ [VIEW]: () => viewJson({ trip: { ...LISBON, role }, items: [WALK, ALFAMA], types: [PHOTO, CONCERT] }) });
    await openTypes(user);
    const rows = Array.from(screen.getByRole("dialog").querySelectorAll(".typelist li")).map((li) => li.textContent);
    expect(rows.join("|")).toBe("Photo walk1 itemEdit|ConcertNo itemsEdit");
    expect(focusName()).toBe("Add type");
  });

  it("the list counts ideas too, and a type used only by ideas does not read No items", async () => {
    const idea = (id: number, typeId: number | null) => ({
      id,
      type: typeId === null ? "food" : "custom",
      custom_type_id: typeId,
      title: `Idea ${id}`,
      note: "",
      item_id: null,
      day: null,
      author_email: "a@example.com",
      author_name: null,
      can_edit: true,
      version: 1,
      updated_at: "2026-12-30T10:00:00Z",
    });
    const ideas = [idea(1, 8), idea(2, 7), idea(3, 7), idea(4, null)];
    const { user } = await mountTypes({ [VIEW]: () => viewJson({ trip: LISBON, items: [WALK, ALFAMA], types: [PHOTO, CONCERT], ideas }) });
    await openTypes(user);
    const rows = Array.from(screen.getByRole("dialog").querySelectorAll(".typelist li")).map((li) => li.textContent);
    expect(rows.join("|")).toBe("Photo walk1 item, 2 ideasEdit|Concert1 ideaEdit");
  });

  it("an ideas-only refusal names the ideas, with a no-day row, and a headline that mentions ideas", async () => {
    const { view } = server([PHOTO], [WALK]);
    const body = () =>
      json({ error: "type_in_use", items: [], ideas: [{ id: 3, title: "Sunrise", day: "2027-06-07" }, { id: 4, title: "Boat", day: null }] }, 409);
    const { user } = await mountTypes({ [VIEW]: view, [DEL(7)]: body });
    await openEdit(user, "Photo walk");
    await user.click(dlgBtn("Delete type…"));
    await user.click(dlgBtn("Delete type"));
    await waitFor(() => expect(slot()).toBe(typeInUseText(0, 2)));
    expect(slot()).toContain("2 ideas use this type.");
    const rows = Array.from(document.querySelectorAll("#type-strand li")).map((n) => n.textContent);
    expect(rows.join("|")).toBe("Idea: Sunrise · Jun 7|Idea: Boat");
  });

  it("a viewer has no Types button", async () => {
    await mountTypes({}, "viewer");
    expect(maybeBtn("Types") === null).toBe(true);
  });

  it("Done and Escape close the dialog and focus returns to the Types button", async () => {
    const { view } = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: view });
    await openTypes(user);
    await user.click(dlgBtn("Done"));
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("Types");
    await openTypes(user);
    await user.keyboard("{Escape}");
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("Types");
  });
});

describe("pickers", () => {
  it("offers exactly the 18 allowed icons in the server's order, six named colours and focuses the name input", async () => {
    const { view } = server([]);
    const { user } = await mountTypes({ [VIEW]: view });
    await openTypes(user);
    await user.click(dlgBtn("Add type"));
    expect(focusName()).toBe("type-name");
    expect(radioNames("Icon").join(",")).toBe(
      "travel,stay,food,activity,rest,explore,star,heart,camera,music,bag,sun,mountain,car,boat,bike,gift,flag",
    );
    expect(radioNames("Colour").join(",")).toBe("Peach,Butter,Mint,Sky,Lavender,Pink");
  });

  it.each([
    ["frosting", "Lilac,Rose,Seafoam,Periwinkle,Cream,Apricot"],
    ["candle", "Mist,Wheat,Sage,Heather,Clay,Slate"],
  ] as const)("the colour names follow the %s scheme", async (scheme, names) => {
    const { view } = server([]);
    const { user } = await mountTypes({
      [VIEW]: view,
      "GET /api/me": () => json({ email: "alex@example.com", notifs: false, settings: { color_scheme: scheme, display_name: "" } }),
    });
    await waitFor(() => expect(document.documentElement.getAttribute("data-palette")).toBe(scheme));
    await openTypes(user);
    await user.click(dlgBtn("Add type"));
    expect(radioNames("Colour").join(",")).toBe(names);
  });

  it("the preview follows the form and a checked icon and colour are exposed as checked", async () => {
    const { view } = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: view });
    await openEdit(user, "Photo walk");
    expect((screen.getByRole("radio", { name: "camera" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole("radio", { name: "Sky" }) as HTMLInputElement).checked).toBe(true);
    await user.click(screen.getByRole("radio", { name: "Pink" }));
    setField("Name", "Hike");
    expect(screen.getByRole("dialog").querySelector(".preview .pill")?.textContent).toBe("Hike");
    expect(screen.getByRole("dialog").querySelector(".preview .pill")?.className).toBe("pill tint5");
  });
});

describe("add, rename and delete", () => {
  it("adds a type: the body, the slot message, no page announcement, focus on its Edit button, the legend and the region after Done", async () => {
    const { view, add } = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: view, [POST]: add });
    await openTypes(user);
    await user.click(dlgBtn("Add type"));
    setField("Name", "  Gig  ");
    await user.click(screen.getByRole("radio", { name: "music" }));
    await user.click(screen.getByRole("radio", { name: "Mint" }));
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe("Added type Gig."));
    expect(bodyOf(POST)).toEqual({ name: "Gig", icon: "music", tint: 2 });
    expect(dlgHeading()).toBe("Types");
    expect(notice()).toBe("");
    expect(focusName()).toBe("Edit Gig");
    expect(count(VIEW)).toBe(2);
    await user.click(dlgBtn("Done"));
    expect(region()).toBe("Added type Gig.");
    expect(notice()).toBe("");
    expect(document.querySelector(".legend")?.textContent).toContain("Gig");
  });

  it("a rename shows on the legend and the next open of the item type picker", async () => {
    const { s, view, save } = server([PHOTO], [WALK, ALFAMA]);
    const { user } = await mountTypes({ [VIEW]: view, [PUT(7)]: save(7) });
    await openEdit(user, "Photo walk");
    setField("Name", "Stroll");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe("Saved type Stroll."));
    expect(bodyOf(PUT(7))).toEqual({ name: "Stroll", icon: "camera", tint: 3, version: 2 });
    expect(focusName()).toBe("Edit Stroll");
    expect(s.types[0]?.name).toBe("Stroll");
    await user.click(dlgBtn("Done"));
    expect(document.querySelector(".legend")?.textContent).toContain("Stroll");
    expect(document.querySelector(".legend")?.textContent).not.toContain("Photo walk");
    await user.click(btn("Add item"));
    expect(screen.getByRole("radio", { name: "Stroll" }) !== null).toBe(true);
  });

  it("a save outcome is announced once, cleared by the next view change and not repeated when the dialog closes", async () => {
    const { view, save } = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: view, [PUT(7)]: save(7) });
    await openEdit(user, "Photo walk");
    setField("Name", "Stroll");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe("Saved type Stroll."));
    expect(notice()).toBe("");
    await user.click(dlgBtn("Edit Stroll"));
    expect(slot()).toBe("");
    await user.click(dlgBtn("Cancel"));
    expect(slot()).toBe("");
    await user.click(dlgBtn("Done"));
    expect(region()).toBe("");
  });

  it("a delete outcome is announced once and carried to the page region on close", async () => {
    const { view, remove } = server([PHOTO, CONCERT]);
    const { user } = await mountTypes({ [VIEW]: view, [DEL(8)]: remove(8) });
    await openEdit(user, "Concert");
    await user.click(dlgBtn("Delete type…"));
    await user.click(dlgBtn("Delete type"));
    await waitFor(() => expect(slot()).toBe("Deleted type Concert."));
    expect(notice()).toBe("");
    await user.click(dlgBtn("Done"));
    expect(region()).toBe("Deleted type Concert.");
  });

  it("a duplicate name shows the field error and stays on the form", async () => {
    const { view } = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: view, [POST]: () => json({ error: "duplicate_type" }, 409) });
    await openTypes(user);
    await user.click(dlgBtn("Add type"));
    setField("Name", "Travel");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(document.getElementById("type-name-err")?.textContent).toBe(MSG_DUPLICATE_TYPE));
    expect(dlgHeading()).toBe("Add type");
    expect(focusName()).toBe("type-name");
    expect(document.getElementById("type-name")?.getAttribute("aria-invalid")).toBe("true");
  });

  it("too_many_types shows an alert and stays on the form", async () => {
    const { view } = server([]);
    const { user } = await mountTypes({ [VIEW]: view, [POST]: () => json({ error: "too_many_types" }, 409) });
    await openTypes(user);
    await user.click(dlgBtn("Add type"));
    setField("Name", "Gig");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(failureText("too_many_types")));
    expect(dlgHeading()).toBe("Add type");
  });

  it("an empty name is refused without a request", async () => {
    const { view } = server([]);
    const { user } = await mountTypes({ [VIEW]: view });
    await openTypes(user);
    await user.click(dlgBtn("Add type"));
    await user.click(dlgBtn("Save"));
    expect(document.getElementById("type-name-err")?.textContent).toBe("Enter a name of 1 to 40 characters.");
    expect(count(POST)).toBe(0);
  });

  it("delete asks first with focus on Cancel, Escape returns to Delete type…, and a delete removes the type and says so", async () => {
    const { s, view, remove } = server([PHOTO, CONCERT]);
    const { user } = await mountTypes({ [VIEW]: view, [DEL(8)]: remove(8) });
    await openEdit(user, "Concert");
    await user.click(dlgBtn("Delete type…"));
    expect(dlgHeading()).toBe("Delete type Concert?");
    expect(focusName()).toBe("Cancel");
    await user.keyboard("{Escape}");
    expect(dlgHeading()).toBe("Edit Concert");
    expect(focusName()).toBe("Delete type…");
    await user.click(dlgBtn("Delete type…"));
    await user.click(dlgBtn("Delete type"));
    await waitFor(() => expect(slot()).toBe("Deleted type Concert."));
    expect(bodyOf(DEL(8))).toEqual({ version: 1 });
    expect(s.types.length).toBe(1);
    expect(focusName()).toBe("Add type");
    await user.click(dlgBtn("Done"));
    expect(document.querySelector(".legend")?.textContent).not.toContain("Concert");
  });

  it("a type in use is refused: the plans are named, nothing changes and Delete type is aria-disabled", async () => {
    const { view } = server([PHOTO], [WALK, ALFAMA]);
    const { user } = await mountTypes({ [VIEW]: view, [DEL(7)]: inUse });
    await openEdit(user, "Photo walk");
    await user.click(dlgBtn("Delete type…"));
    await user.click(dlgBtn("Delete type"));
    await waitFor(() => expect(slot()).toBe(typeInUseText(1)));
    expect(document.getElementById("type-strand")?.textContent).toBe("Alfama at sunrise · Jun 7");
    expect(document.getElementById("type-strand")?.getAttribute("aria-labelledby")).toBe("type-alert");
    expect(dlgBtn("Delete type").getAttribute("aria-disabled")).toBe("true");
    expect(focusName()).toBe("Cancel");
    await user.click(dlgBtn("Delete type"));
    expect(count(DEL(7))).toBe(1);
    expect(count(VIEW)).toBe(1);
  });

  it("a delete answering item_gone returns to the list saying it was already deleted", async () => {
    const { view } = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: view, [DEL(7)]: typeGone });
    await openEdit(user, "Photo walk");
    await user.click(dlgBtn("Delete type…"));
    await user.click(dlgBtn("Delete type"));
    await waitFor(() => expect(slot()).toBe("Photo walk was already deleted."));
    expect(focusName()).toBe("Add type");
  });
});

describe("conflicts", () => {
  const NEWER = { ...PHOTO, name: "Photo stroll", icon: "sun", tint: 1, version: 5 };

  it("a stale save offers Keep mine and Use theirs with the input kept; the heading takes focus and Escape does nothing", async () => {
    const { view } = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: view, [PUT(7)]: seq(() => typeConflict(NEWER), () => typeBody({ ...NEWER, name: "Mine", version: 6 })) });
    await openEdit(user, "Photo walk");
    setField("Name", "Mine");
    await user.click(dlgBtn("Save"));
    await screen.findByRole("heading", { name: CONFLICT_HEADING });
    expect(focusName()).toBe(CONFLICT_HEADING);
    expect(slot()).toBe(CONFLICT_INSTRUCTION);
    const rows = Array.from(screen.getByRole("dialog").querySelectorAll("tbody tr")).map((r) => r.textContent);
    expect(rows.join("|")).toContain("Photo stroll");
    await user.keyboard("{Escape}");
    expect(focusName()).toBe(CONFLICT_HEADING);
    await user.click(dlgBtn("Keep mine"));
    await waitFor(() => expect(slot()).toBe("Saved type Mine."));
    expect(bodyOf(PUT(7), 1)).toEqual({ name: "Mine", icon: "camera", tint: 3, version: 5 });
  });

  it("Use theirs drops the edits, returns to the list and says so", async () => {
    const { view } = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: view, [PUT(7)]: () => typeConflict(NEWER) });
    await openEdit(user, "Photo walk");
    setField("Name", "Mine");
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Use theirs" }));
    await waitFor(() => expect(slot()).toBe("Kept the newer version of Photo stroll."));
    expect(dlgHeading()).toBe("Types");
    expect(focusName()).toBe("Edit Photo walk");
    expect(count(PUT(7))).toBe(1);
  });

  it("an unreadable current: Keep mine refetches and sends the typed input with the fetched version", async () => {
    const s = server([{ ...PHOTO, version: 6 }]);
    const { user } = await mountTypes({ [VIEW]: s.view, [PUT(7)]: seq(() => typeConflict(null), s.save(7)) });
    await openEdit(user, "Photo walk");
    setField("Name", "Mine");
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe("Saved type Mine."));
    expect(count(VIEW)).toBeGreaterThanOrEqual(2);
    expect(bodyOf(PUT(7), 1)).toEqual({ name: "Mine", icon: "camera", tint: 3, version: 6 });
  });

  it("an unreadable current whose refetch fails keeps the dialog open with the input and the failure in the slot", async () => {
    const s = server([PHOTO]);
    const { user } = await mountTypes({
      [VIEW]: seq(s.view, () => json({ error: "internal" }, 500)),
      [PUT(7)]: () => typeConflict(null),
    });
    await openEdit(user, "Photo walk");
    setField("Name", "Mine");
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_GENERIC));
    expect(screen.getByRole("heading", { name: CONFLICT_HEADING }) !== null).toBe(true);
    expect(count(PUT(7))).toBe(1);
  });

  it("a null-current reload answering trip_not_found keeps the conflict view with the lost reason", async () => {
    const s = server([PHOTO]);
    const { user } = await mountTypes({
      [VIEW]: seq(s.view, () => json({ error: "trip_not_found" }, 404)),
      [PUT(7)]: () => typeConflict(null),
    });
    await openEdit(user, "Photo walk");
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(dialog() !== null).toBe(true);
    expect(goneBlock()).toBe("");
    expect(dlgBtn("Keep mine").getAttribute("aria-disabled")).toBe("true");
  });

  it("lost after a conflict reload: Keep mine is disabled and sends nothing, Use theirs (onTypesChanged) ends on the trips list with the unshared message", async () => {
    const s = server([PHOTO]);
    const { user } = await mountTypes({
      [VIEW]: seq(s.view, () => json({ error: "trip_not_found" }, 404)),
      [PUT(7)]: () => typeConflict(null),
      "GET /api/trips": listOf([]),
    });
    await openEdit(user, "Photo walk");
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    await user.click(dlgBtn("Keep mine"));
    expect(count(PUT(7))).toBe(1);
    expect(dlgBtn("Use theirs").getAttribute("aria-disabled")).toBe(null);
    await user.click(dlgBtn("Use theirs"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(region().includes(MSG_UNSHARED)).toBe(true));
    expect(dialog() === null).toBe(true);
    expect(count(PUT(7))).toBe(1);
  });

  it("lost after a delete conflict reload: Delete anyway is disabled and sends nothing, Keep it ends on the trips list with the unshared message", async () => {
    const s = server([PHOTO]);
    const { user } = await mountTypes({
      [VIEW]: seq(s.view, () => json({ error: "trip_not_found" }, 404)),
      [DEL(7)]: () => typeConflict(null),
      "GET /api/trips": listOf([]),
    });
    await openEdit(user, "Photo walk");
    await user.click(dlgBtn("Delete type…"));
    await user.click(dlgBtn("Delete type"));
    await user.click(await screen.findByRole("button", { name: "Delete anyway" }));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(dlgBtn("Delete anyway").getAttribute("aria-disabled")).toBe("true");
    await user.click(dlgBtn("Delete anyway"));
    expect(count(DEL(7))).toBe(1);
    await user.click(dlgBtn("Keep it"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(region().includes(MSG_UNSHARED)).toBe(true));
  });

  it("trip_not_found from a write keeps the dialog and the form with the lost reason, Save disabled", async () => {
    const s = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: s.view, [PUT(7)]: () => json({ error: "trip_not_found" }, 404) });
    await openEdit(user, "Photo walk");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(dialog() !== null).toBe(true);
    expect(goneBlock()).toBe("");
    expect(dlgBtn("Save").getAttribute("aria-disabled")).toBe("true");
    expect(dlgBtn("Close") !== null).toBe(true);
  });
});

describe("deleted types", () => {
  it("item_gone on a save shows the deleted view; Keep mine adds it again", async () => {
    const s = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: s.view, [PUT(7)]: typeGone, [POST]: s.add });
    await openEdit(user, "Photo walk");
    setField("Name", "Mine");
    await user.click(dlgBtn("Save"));
    await screen.findByRole("heading", { name: DELETED_HEADING });
    expect(focusName()).toBe(DELETED_HEADING);
    expect(slot()).toBe(DELETED_INSTRUCTION);
    await user.keyboard("{Escape}");
    expect(focusName()).toBe(DELETED_HEADING);
    await user.click(dlgBtn("Keep mine"));
    await waitFor(() => expect(slot()).toBe("Added type Mine."));
    expect(bodyOf(POST)).toEqual({ name: "Mine", icon: "camera", tint: 3 });
  });

  it("Use theirs on a deleted type says it was deleted by someone else", async () => {
    const s = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: s.view, [PUT(7)]: typeGone });
    await openEdit(user, "Photo walk");
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Use theirs" }));
    await waitFor(() => expect(slot()).toBe("Photo walk was deleted by someone else."));
    expect(focusName()).toBe("Add type");
  });

  it("after item_gone Save keeps creating, with the visible cue, until the dialog closes: a failed re-create corrected then saves", async () => {
    const s = server([PHOTO]);
    const { user } = await mountTypes({
      [VIEW]: s.view,
      [PUT(7)]: typeGone,
      [POST]: seq(() => json({ error: "duplicate_type" }, 409), s.add),
    });
    await openEdit(user, "Photo walk");
    setField("Name", "Mine");
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(document.getElementById("type-name-err")?.textContent).toBe(MSG_DUPLICATE_TYPE));
    expect(screen.getByText("This type was deleted. Saving adds it again as a new type.") !== null).toBe(true);
    expect(maybeBtn("Delete type…") === null).toBe(true);
    setField("Name", "Mine two");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe("Added type Mine two."));
    expect(count(POST)).toBe(2);
    expect(count(PUT(7))).toBe(1);
  });
});

describe("delete conflicts", () => {
  const NEWER = { ...PHOTO, version: 5 };

  async function reachConflict(routes: Routes, s = server([PHOTO], [WALK, ALFAMA])) {
    const { user } = await mountTypes({ [VIEW]: s.view, ...routes });
    await openEdit(user, "Photo walk");
    await user.click(dlgBtn("Delete type…"));
    await user.click(dlgBtn("Delete type"));
    await screen.findByRole("button", { name: "Delete anyway" });
    return { user, s };
  }

  it("shows Delete anyway and Keep it; Delete anyway re-sends the delete with the newer version", async () => {
    const s = server([PHOTO]);
    const { user } = await reachConflict({ [DEL(7)]: seq(() => typeConflict(NEWER), s.remove(7)) }, s);
    expect(focusName()).toBe(CONFLICT_HEADING);
    expect(slot()).toBe(DELETE_CONFLICT_INSTRUCTION);
    expect(dlgHeading()).toBe("Delete type Photo walk?");
    await user.keyboard("{Escape}");
    expect(focusName()).toBe(CONFLICT_HEADING);
    await user.click(dlgBtn("Delete anyway"));
    await waitFor(() => expect(slot()).toBe("Deleted type Photo walk."));
    expect(bodyOf(DEL(7), 1)).toEqual({ version: 5 });
  });

  it("Keep it returns to the list saying Kept <name>.", async () => {
    const { user } = await reachConflict({ [DEL(7)]: () => typeConflict(NEWER) });
    await user.click(dlgBtn("Keep it"));
    await waitFor(() => expect(slot()).toBe("Kept Photo walk."));
    expect(focusName()).toBe("Edit Photo walk");
    expect(count(DEL(7))).toBe(1);
  });

  it("a stale delete of an in-use type shows the conflict first; Delete anyway then lands on the confirm with the named plans", async () => {
    const { user } = await reachConflict({ [DEL(7)]: seq(() => typeConflict(NEWER), inUse) });
    await user.click(dlgBtn("Delete anyway"));
    await waitFor(() => expect(slot()).toBe(typeInUseText(1)));
    expect(dlgHeading()).toBe("Delete type Photo walk?");
    expect(document.getElementById("type-strand")?.textContent).toBe("Alfama at sunrise · Jun 7");
    expect(dlgBtn("Delete type").getAttribute("aria-disabled")).toBe("true");
    expect(focusName()).toBe("Cancel");
  });

  it("a second conflict re-shows the delete-conflict view with the newest record", async () => {
    const { user } = await reachConflict({ [DEL(7)]: seq(() => typeConflict(NEWER), () => typeConflict({ ...NEWER, version: 6 }), () => noContent()) });
    await user.click(dlgBtn("Delete anyway"));
    await waitFor(() => expect(count(DEL(7))).toBe(2));
    await waitFor(() => expect(focusName()).toBe(CONFLICT_HEADING));
    await user.click(dlgBtn("Delete anyway"));
    await waitFor(() => expect(slot()).toBe("Deleted type Photo walk."));
    expect(bodyOf(DEL(7), 2)).toEqual({ version: 6 });
  });

  it("a generic failure after Delete anyway lands on the confirm with the failure in the slot and focus on Cancel", async () => {
    const { user } = await reachConflict({ [DEL(7)]: seq(() => typeConflict(NEWER), () => json({ error: "internal" }, 500)) });
    await user.click(dlgBtn("Delete anyway"));
    await waitFor(() => expect(slot()).toBe(MSG_GENERIC));
    expect(dlgHeading()).toBe("Delete type Photo walk?");
    expect(focusName()).toBe("Cancel");
  });

  it("an unreadable current: Delete anyway reloads first and sends DELETE with the fetched version", async () => {
    const s = server([{ ...PHOTO, version: 8 }]);
    const { user } = await reachConflict({ [DEL(7)]: seq(() => typeConflict(null), s.remove(7)) }, s);
    await user.click(dlgBtn("Delete anyway"));
    await waitFor(() => expect(slot()).toBe("Deleted type Photo walk."));
    expect(bodyOf(DEL(7), 1)).toEqual({ version: 8 });
  });

  it("a failed reload keeps the view with the failure in the slot", async () => {
    const s = server([PHOTO]);
    const routes: Routes = { [DEL(7)]: () => typeConflict(null), [VIEW]: seq(s.view, () => json({ error: "internal" }, 500)) };
    const { user } = await reachConflict(routes, s);
    await user.click(dlgBtn("Delete anyway"));
    await waitFor(() => expect(slot()).toBe(MSG_GENERIC));
    expect(screen.getByRole("button", { name: "Delete anyway" }) !== null).toBe(true);
    expect(count(DEL(7))).toBe(1);
  });

  it("a type absent from the reload goes to the already-deleted outcome", async () => {
    const s = server([PHOTO]);
    const view = vi.fn(() => viewJson({ trip: LISBON, items: [WALK], types: s.s.types }));
    const { user } = await reachConflict({ [DEL(7)]: () => typeConflict(null), [VIEW]: view }, s);
    s.s.types = [];
    await user.click(dlgBtn("Delete anyway"));
    await waitFor(() => expect(slot()).toBe("Photo walk was already deleted."));
    expect(count(DEL(7))).toBe(1);
    expect(focusName()).toBe("Add type");
  });
});

describe("focus on view switches", () => {
  it("Cancel on a clean form and Escape return to that type's Edit button; a dirty form asks first", async () => {
    const { view } = server([PHOTO, CONCERT]);
    const { user } = await mountTypes({ [VIEW]: view });
    await openEdit(user, "Concert");
    await user.click(dlgBtn("Cancel"));
    expect(focusName()).toBe("Edit Concert");
    await user.click(dlgBtn("Edit Concert"));
    await user.keyboard("{Escape}");
    expect(dlgHeading()).toBe("Types");
    expect(focusName()).toBe("Edit Concert");
    await user.click(dlgBtn("Edit Concert"));
    setField("Name", "Gig");
    await user.click(dlgBtn("Cancel"));
    expect(screen.getByText("Discard changes?") !== null).toBe(true);
    expect(focusName()).toBe("Keep editing");
    await user.click(dlgBtn("Keep editing"));
    expect(focusName()).toBe("Cancel");
    await user.click(dlgBtn("Cancel"));
    await user.click(dlgBtn("Discard"));
    expect(dlgHeading()).toBe("Types");
    expect(focusName()).toBe("Edit Concert");
    await user.click(dlgBtn("Edit Concert"));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Concert");
    expect(screen.queryByText("Discard changes?") === null).toBe(true);
    await user.click(dlgBtn("Cancel"));
    expect(dlgHeading()).toBe("Types");
  });

  it("Cancel from an add form focuses Add type", async () => {
    const { view } = server([]);
    const { user } = await mountTypes({ [VIEW]: view });
    await openTypes(user);
    await user.click(dlgBtn("Add type"));
    await user.click(dlgBtn("Cancel"));
    expect(focusName()).toBe("Add type");
  });
});

describe("refetch trouble with the dialog open", () => {
  it("a failed refetch shows the refresh-failed text in the slot as well as the status line, with Try again", async () => {
    const s = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: seq(s.view, () => json({ error: "internal" }, 500)), [POST]: s.add });
    await openTypes(user);
    await user.click(dlgBtn("Add type"));
    setField("Name", "Gig");
    await user.click(dlgBtn("Save"));
    const text = itemRefreshFailedText("Gig");
    await waitFor(() => expect(slot()).toBe(text));
    expect(statusText()).toBe(text);
    expect(maybeBtn("Try again") !== null).toBe(true);
    await flush();
    expect(notice()).toBe("");
    await user.click(dlgBtn("Add type"));
    expect(slot()).toBe("");
  });

  it("a session-failed refetch leaves the slot on the note and raises the banner with the dialog-open copy: no status line text and no page announcement", async () => {
    const s = server([PHOTO]);
    const { user } = await mountTypes({ [VIEW]: seq(s.view, () => html(401)), [POST]: s.add });
    await openTypes(user);
    await user.click(dlgBtn("Add type"));
    setField("Name", "Gig");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(document.body.textContent?.includes("reloading loses what you typed")).toBe(true));
    expect(slot()).toBe("Added type Gig.");
    expect(dlgBtn("Add type").getAttribute("aria-disabled")).toBe(null);
    expect(statusText()).toBe("");
    expect(notice()).toBe("");
    expect(maybeBtn("Try again") === null).toBe(true);
  });
});
