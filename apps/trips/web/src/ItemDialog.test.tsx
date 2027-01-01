import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CustomType, Failure, Item, Trip } from "./api";
import { ApiContext } from "./apiContext";
import type { Api } from "./apiContext";
import { ItemDialog } from "./ItemDialog";
import type { ItemAction, ItemOutcome, ItemResult } from "./ItemDialog";
import { failureText, MSG_GONE_CUE, MSG_TYPE_DELETED, MSG_UNAVAILABLE } from "./messages";
import { MessageProvider } from "./messageStore";
import { alertLine, btn, focusName, maybeBtn, planItem, setField } from "./tripsTestKit";

const TRIP: Trip = {
  id: 1,
  name: "Ski",
  start_date: "2027-01-03",
  end_date: "2027-01-08",
  time_zone: "America/Los_Angeles",
  status: "active",
  version: 1,
  role: "owner",
  updated_at: "2026-12-01T00:00:00Z",
};
const TYPES: CustomType[] = [{ id: 7, name: "Spa", icon: "star", tint: 2, version: 1, updated_at: "2026-12-01T00:00:00Z" }];
const HIKE = planItem({ id: 5, title: "Hike", start_date: "2027-01-04", version: 3 });

type Script = (a: ItemAction) => ItemOutcome | Promise<ItemOutcome>;

function mount(opts: { item?: Item; script?: Script; types?: CustomType[]; defaultDate?: string } = {}) {
  const user = userEvent.setup();
  const calls: ItemAction[] = [];
  const onSubmit = vi.fn((a: ItemAction) => {
    calls.push(a);
    return Promise.resolve(opts.script === undefined ? ({ kind: "ok", item: null } as ItemOutcome) : opts.script(a));
  });
  const closed: (ItemResult | undefined)[] = [];
  const onClose = vi.fn((r?: ItemResult) => {
    closed.push(r);
  });
  const api: Api = { run: (call) => call(), pageDown: false, signInExpired: false, setNotice: () => undefined, email: null };
  render(
    <ApiContext.Provider value={api}>
      <MessageProvider setNotice={() => undefined} routeKey="r">
        <ItemDialog trip={TRIP} types={opts.types ?? TYPES} item={opts.item} defaultDate={opts.defaultDate} onSubmit={onSubmit} onClose={onClose} />
      </MessageProvider>
    </ApiContext.Provider>,
  );
  return { user, calls, closed, onSubmit, onClose };
}

// A scripted sequence of outcomes, one per call.
function seq(...outcomes: ItemOutcome[]): Script {
  let i = 0;
  return () => outcomes[Math.min(i++, outcomes.length - 1)] ?? { kind: "generic" };
}

const fail = (kind: Failure["kind"]) => ({ kind }) as Failure;
const conflict = (current: Item | null): ItemOutcome => ({ kind: "version_conflict", current });
const okItem = (item: Item | null): ItemOutcome => ({ kind: "ok", item });
const heading = (name: string) => screen.getByRole("heading", { name });
const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const checked = (name: string) => (screen.getByRole("radio", { name }) as HTMLInputElement).checked;
const THEIRS = planItem({ id: 5, title: "Theirs", start_date: "2027-01-05", version: 5 });

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});

describe("fields", () => {
  it("shows the six built-in types then the trip's custom types in a radiogroup, with the title focused", () => {
    mount();
    const group = screen.getByRole("radiogroup", { name: "Type" });
    const names = within(group)
      .getAllByRole("radio")
      .map((r) => r.closest("label")?.textContent ?? "");
    expect(names.join(",")).toBe("Travel,Stay,Food,Activity,Rest,Explore,Spa");
    expect(checked("Activity")).toBe(true);
    expect(focusName()).toBe("item-title");
    expect(field("Date").value).toBe("2027-01-03");
  });

  it("the add dialog defaults to the given date", () => {
    mount({ defaultDate: "2027-01-06" });
    expect(field("Date").value).toBe("2027-01-06");
  });

  it("an activity shows Date and When, with times or a part of day only when chosen", async () => {
    const { user } = mount();
    expect(checked("Any time")).toBe(true);
    expect(screen.queryByLabelText("Start time")).toBe(null);
    await user.click(screen.getByRole("radio", { name: "Set times" }));
    expect(field("Start time").value).toBe("");
    expect(screen.getByLabelText("End time (optional)") !== null).toBe(true);
    expect(screen.getByLabelText("Time zone") !== null).toBe(true);
    await user.click(screen.getByRole("radio", { name: "Part of day" }));
    expect(screen.queryByLabelText("Start time")).toBe(null);
    expect(within(screen.getByRole("radiogroup", { name: "Part of day" })).getAllByRole("radio").length).toBe(3);
  });

  it("a stay shows check-in and check-out and no When", async () => {
    const { user } = mount();
    await user.click(screen.getByRole("radio", { name: "Stay" }));
    expect(screen.getByLabelText("Check-in date") !== null).toBe(true);
    expect(screen.getByLabelText("Check-out date") !== null).toBe(true);
    expect(screen.getByLabelText("Check-out time (optional)") !== null).toBe(true);
    expect(screen.queryByRole("radiogroup", { name: "When" })).toBe(null);
  });

  it("a travel shows departure and arrival with their own zones", async () => {
    const { user } = mount();
    await user.click(screen.getByRole("radio", { name: "Travel" }));
    for (const l of ["Departs date", "Departs time (optional)", "Departs time zone", "Arrives date (optional)", "Arrives time (optional)", "Arrives time zone"]) {
      expect(screen.getByLabelText(l) !== null).toBe(true);
    }
  });

  it("the zone select has both groups, names a zone in full and submits its id", async () => {
    const timed = planItem({ id: 7, title: "Dinner", start_date: "2027-01-04", start_time: "19:00", time_zone: "America/Los_Angeles" });
    const { user, calls } = mount({ item: timed, script: () => okItem(timed) });
    const select = screen.getByLabelText("Time zone") as HTMLSelectElement;
    const groups = Array.from(select.querySelectorAll("optgroup")).map((g) => g.label);
    expect(groups.includes("Common time zones")).toBe(true);
    const pacific = Array.from(select.options).find((o) => o.value === "America/Los_Angeles");
    expect(pacific?.textContent).toBe("Pacific Time (Los Angeles)");
    await user.click(btn("Save"));
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]).toMatchObject({ kind: "edit", input: { time_zone: "America/Los_Angeles" } });
  });

  it("an item zone outside the common list opens selected and saves the same id", async () => {
    const timed = planItem({ id: 8, title: "Trek", start_date: "2027-01-04", start_time: "08:00", time_zone: "Asia/Kathmandu" });
    const { user, calls } = mount({ item: timed, script: () => okItem(timed) });
    expect((screen.getByLabelText("Time zone") as HTMLSelectElement).value).toBe("Asia/Kathmandu");
    await user.click(btn("Save"));
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]).toMatchObject({ kind: "edit", input: { time_zone: "Asia/Kathmandu" } });
  });

  it("has the booking detail fields", () => {
    mount();
    for (const l of ["Confirmation number", "Address", "Link", "Cost", "Notes"]) {
      expect(screen.getByLabelText(l) !== null).toBe(true);
    }
  });

  it("switching type or mode keeps what was typed and restores it", async () => {
    const { user } = mount();
    await user.click(screen.getByRole("radio", { name: "Set times" }));
    fireEvent.change(field("Start time"), { target: { value: "09:30" } });
    await user.click(screen.getByRole("radio", { name: "Stay" }));
    await user.click(screen.getByRole("radio", { name: "Activity" }));
    expect(checked("Set times")).toBe(true);
    expect(field("Start time").value).toBe("09:30");
    await user.click(screen.getByRole("radio", { name: "Any time" }));
    await user.click(screen.getByRole("radio", { name: "Set times" }));
    expect(field("Start time").value).toBe("09:30");
  });
});

describe("client checks", () => {
  it("refuses a blank title before sending, shows the error by the field and focuses it", async () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll as unknown as typeof Element.prototype.scrollIntoView;
    const { user, onSubmit } = mount();
    await user.click(btn("Add item"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.getElementById("item-title-err")?.textContent).toBe("Enter a title of 1 to 120 characters.");
    expect(field("Title").getAttribute("aria-invalid")).toBe("true");
    expect(field("Title").getAttribute("aria-describedby")).toBe("item-title-err");
    expect(alertLine()).toBe("Enter a title of 1 to 120 characters.");
    expect(focusName()).toBe("item-title");
    // the last focus call is on the title, without scrolling, and the scroll to the middle comes after it
    const last = focus.mock.calls.length - 1;
    expect(JSON.stringify(focus.mock.calls[last])).toBe(JSON.stringify([{ preventScroll: true }]));
    expect(focus.mock.contexts[last] === field("Title")).toBe(true);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(scroll.mock.calls[0])).toBe(JSON.stringify([{ block: "center" }]));
    expect(scroll.mock.contexts[0] === field("Title")).toBe(true);
    expect((focus.mock.invocationCallOrder[last] ?? 0) < (scroll.mock.invocationCallOrder[0] ?? 0)).toBe(true);
  });

  it("focuses the first invalid field in form order and clears an error when the field is edited", async () => {
    Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
    const { user, onSubmit } = mount();
    setField("Title", "Hike");
    setField("Date", "2027-02-01");
    setField("Notes", "x".repeat(2001));
    await user.click(btn("Add item"));
    expect(focusName()).toBe("item-start-date");
    expect(document.getElementById("item-start-date-err")?.textContent).toBe("Choose a date from Jan 3 to Jan 8.");
    expect(document.getElementById("item-details-err")?.textContent).toBe("Notes can be at most 2000 characters.");
    setField("Date", "2027-01-04");
    expect(document.getElementById("item-start-date-err")?.textContent).toBe("");
    expect(field("Date").getAttribute("aria-invalid")).toBe(null);
    await user.click(btn("Add item"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.activeElement?.id).toBe("item-detail-notes");
  });

  it("refuses an oversized booking field and a link that is not an http address", async () => {
    Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
    const { user, onSubmit } = mount();
    setField("Title", "Hike");
    setField("Cost", "x".repeat(51));
    setField("Link", "example.com");
    await user.click(btn("Add item"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(focusName()).toBe("item-link");
    expect(field("Cost").getAttribute("aria-invalid")).toBe("true");
  });

  it("refuses an end before the start on the same day and arrival before departure across zones", async () => {
    Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
    const { user, onSubmit } = mount();
    setField("Title", "Hike");
    await user.click(screen.getByRole("radio", { name: "Set times" }));
    setField("Start time", "10:00");
    setField("End time (optional)", "09:00");
    await user.click(btn("Add item"));
    expect(document.getElementById("item-end-time-err")?.textContent).toBe("The end time must be after the start time.");
    await user.click(screen.getByRole("radio", { name: "Travel" }));
    setField("Departs time (optional)", "10:00");
    setField("Arrives time (optional)", "18:30");
    setField("Arrives time zone", "Europe/Paris");
    await user.click(btn("Add item"));
    expect(document.getElementById("item-end-date-err")?.textContent).toBe("Arrival must be after departure.");
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("a travel arrival time without a departure time is refused on the departure time", async () => {
    Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
    const { user, onSubmit } = mount();
    setField("Title", "Flight");
    await user.click(screen.getByRole("radio", { name: "Travel" }));
    setField("Arrives time (optional)", "10:00");
    await user.click(btn("Add item"));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(focusName()).toBe("item-start-time");
  });

  it("an item whose custom type was removed shows Custom (removed) and needs a new pick", async () => {
    Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
    const { user, calls } = mount({ item: planItem({ id: 9, type: "custom", custom_type_id: 99, title: "Orphan" }) });
    expect(checked("Custom (removed)")).toBe(true);
    await user.click(btn("Save"));
    expect(calls.length).toBe(0);
    expect(alertLine()).toBe("Pick a type.");
    expect(document.activeElement === screen.getByRole("radio", { name: "Custom (removed)" })).toBe(true);
    await user.click(screen.getByRole("radio", { name: "Spa" }));
    await user.click(btn("Save"));
    expect(calls[0]).toMatchObject({ kind: "edit", input: { type: "custom", custom_type_id: 7 } });
  });
});

describe("saving", () => {
  it("an add sends the create and closes with its message", async () => {
    const { user, calls, closed } = mount({ script: () => okItem(HIKE) });
    setField("Title", "  Dinner  ");
    await user.click(screen.getByRole("radio", { name: "Food" }));
    await user.click(btn("Add item"));
    await waitFor(() => expect(closed.length).toBe(1));
    expect(calls[0]).toMatchObject({ kind: "create", input: { type: "food", title: "Dinner", start_date: "2027-01-03", start_time: null, slot: null, end_date: null } });
    expect(closed[0]).toEqual({ message: "Added Dinner.", refresh: true });
  });

  it("an edit sends the item with its version and closes with Saved", async () => {
    const { user, calls, closed } = mount({ item: HIKE, script: () => okItem({ ...HIKE, version: 4 }) });
    expect(field("Title").value).toBe("Hike");
    setField("Title", "Long hike");
    await user.click(btn("Save"));
    await waitFor(() => expect(closed.length).toBe(1));
    expect(calls[0]).toMatchObject({ kind: "edit", item: { id: 5, version: 3 }, input: { title: "Long hike" } });
    expect(closed[0]).toEqual({ message: "Saved Long hike.", refresh: true });
  });

  it("a stored end date on an activity survives an edit unchanged and never raises Discard changes", async () => {
    const multi = planItem({ id: 6, title: "Cabin day", start_date: "2027-01-04", end_date: "2027-01-06", start_time: "09:00", end_time: "10:00" });
    const { user, closed } = mount({ item: multi });
    expect(screen.queryByLabelText("Check-out date")).toBe(null);
    await user.click(btn("Cancel"));
    expect(closed.length).toBe(1);
    expect(closed[0]).toBe(undefined);
  });

  it("a stored end date is sent back unchanged on save", async () => {
    const multi = planItem({ id: 6, title: "Cabin day", start_date: "2027-01-04", end_date: "2027-01-06", start_time: "09:00", end_time: "10:00" });
    const { user, calls } = mount({ item: multi, script: () => okItem(multi) });
    setField("Title", "Cabin days");
    await user.click(btn("Save"));
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]).toMatchObject({ kind: "edit", input: { end_date: "2027-01-06", start_time: "09:00", end_time: "10:00" } });
  });

  it("a kept end date before the start date is refused on the start date", async () => {
    Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
    const multi = planItem({ id: 6, title: "Cabin day", start_date: "2027-01-04", end_date: "2027-01-05" });
    const { user, calls } = mount({ item: multi });
    setField("Date", "2027-01-07");
    await user.click(btn("Save"));
    expect(calls.length).toBe(0);
    expect(document.getElementById("item-start-date-err")?.textContent).toBe("The start date can't be after this plan's end date, Jan 5.");
  });

  it("a field failure from the server shows by that field and keeps the dialog open", async () => {
    Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
    const { user, closed } = mount({ script: () => fail("invalid_link") });
    setField("Title", "Hike");
    await user.click(btn("Add item"));
    await waitFor(() => expect(alertLine()).toBe(failureText("invalid_link")));
    expect(document.getElementById("item-link-err")?.textContent).toBe(failureText("invalid_link"));
    expect(focusName()).toBe("item-link");
    expect(closed.length).toBe(0);
  });

  it("an unreadable failure keeps the input and shows the text in the slot", async () => {
    const { user } = mount({ script: () => fail("unavailable") });
    setField("Title", "Hike");
    await user.click(btn("Add item"));
    await waitFor(() => expect(alertLine()).toBe(MSG_UNAVAILABLE));
    expect(field("Title").value).toBe("Hike");
  });
});

describe("discard rule", () => {
  it("closes at once when nothing changed, including after switching a mode and back", async () => {
    const { user, closed } = mount({ item: HIKE });
    await user.click(screen.getByRole("radio", { name: "Set times" }));
    await user.click(screen.getByRole("radio", { name: "Any time" }));
    await user.click(btn("Cancel"));
    expect(closed.length).toBe(1);
    expect(screen.queryByText("Discard changes?")).toBe(null);
  });

  it("asks after a change, declining keeps the input and Discard closes", async () => {
    const { user, closed } = mount({ item: HIKE });
    setField("Title", "Changed");
    await user.click(btn("Cancel"));
    expect(screen.getByText("Discard changes?") !== null).toBe(true);
    expect(closed.length).toBe(0);
    await user.click(btn("Keep editing"));
    expect(field("Title").value).toBe("Changed");
    expect(screen.queryByText("Discard changes?")).toBe(null);
    await user.keyboard("{Escape}");
    expect(screen.getByText("Discard changes?") !== null).toBe(true);
    await user.click(btn("Discard"));
    expect(closed.length).toBe(1);
    expect(closed[0]).toBe(undefined);
  });
});

describe("conflict", () => {
  async function toConflict(current: Item | null) {
    const m = mount({ item: HIKE, script: seq(conflict(current), okItem(THEIRS)) });
    setField("Title", "Mine");
    await m.user.click(btn("Save"));
    await screen.findByRole("heading", { name: "Changed by someone else" });
    return m;
  }

  it("keeps the typed values, shows which differ in text, takes focus on the heading and ignores Escape", async () => {
    const { user, closed } = await toConflict(THEIRS);
    expect(document.activeElement === heading("Changed by someone else")).toBe(true);
    expect(alertLine()).toBe("Your changes are kept. Choose Keep mine to save them over theirs, or Use theirs to drop them.");
    const rows = Array.from(screen.getByRole("dialog").querySelectorAll("tbody tr")).map((r) => r.textContent ?? "");
    expect(rows.some((r) => r.startsWith("TitleChanged") && r.includes("Mine") && r.includes("Theirs"))).toBe(true);
    expect(rows.some((r) => r.startsWith("DateChanged"))).toBe(true);
    expect(rows.some((r) => r.startsWith("Type") && !r.includes("Changed"))).toBe(true);
    await user.keyboard("{Escape}");
    expect(closed.length).toBe(0);
    expect(screen.queryByText("Discard changes?")).toBe(null);
    expect(heading("Changed by someone else") !== null).toBe(true);
  });

  it("Keep mine sends the edit with the newer version and closes with Saved", async () => {
    const { user, calls, closed } = await toConflict(THEIRS);
    await user.click(btn("Keep mine"));
    await waitFor(() => expect(closed.length).toBe(1));
    expect(calls[1]).toMatchObject({ kind: "edit", item: { version: 5 }, input: { title: "Mine" } });
    expect(closed[0]).toEqual({ message: "Saved Mine.", refresh: true });
  });

  it("Use theirs closes with the kept-newer message and sends nothing", async () => {
    const { user, calls, closed } = await toConflict(THEIRS);
    await user.click(btn("Use theirs"));
    expect(calls.length).toBe(1);
    expect(closed[0]).toEqual({ message: "Kept the newer version of Theirs.", refresh: true });
  });

  it("with an unreadable newer record, Keep mine refetches first and sends the fetched version", async () => {
    const m = mount({ item: HIKE, script: seq(conflict(null), okItem({ ...THEIRS, version: 9 }), okItem(THEIRS)) });
    setField("Title", "Mine");
    await m.user.click(btn("Save"));
    await screen.findByRole("heading", { name: "Changed by someone else" });
    expect(screen.queryByRole("table")).toBe(null);
    await m.user.click(btn("Keep mine"));
    await waitFor(() => expect(m.closed.length).toBe(1));
    expect(m.calls[1]).toMatchObject({ kind: "reload", item: { id: 5 } });
    expect(m.calls[2]).toMatchObject({ kind: "edit", item: { version: 9 }, input: { title: "Mine" } });
  });

  it("a failed refetch keeps the conflict view with the failure in the slot and the input intact", async () => {
    const m = mount({ item: HIKE, script: seq(conflict(null), fail("unavailable"), okItem({ ...THEIRS, version: 9 }), okItem(THEIRS)) });
    setField("Title", "Mine");
    await m.user.click(btn("Save"));
    await screen.findByRole("heading", { name: "Changed by someone else" });
    await m.user.click(btn("Keep mine"));
    await waitFor(() => expect(alertLine()).toBe(MSG_UNAVAILABLE));
    expect(heading("Changed by someone else") !== null).toBe(true);
    expect(m.calls.length).toBe(2);
    // the input is intact: a second try reloads, then sends the typed title with the fetched version
    await m.user.click(btn("Keep mine"));
    await waitFor(() => expect(m.closed.length).toBe(1));
    expect(m.calls[2]).toMatchObject({ kind: "reload" });
    expect(m.calls[3]).toMatchObject({ kind: "edit", item: { version: 9 }, input: { title: "Mine" } });
  });

  it("an item gone from the refetch switches to the deleted view", async () => {
    const m = mount({ item: HIKE, script: seq(conflict(null), { kind: "gone" }) });
    setField("Title", "Mine");
    await m.user.click(btn("Save"));
    await screen.findByRole("heading", { name: "Changed by someone else" });
    await m.user.click(btn("Keep mine"));
    await screen.findByRole("heading", { name: "Deleted by someone else" });
  });

  it("a Keep mine refused for another reason returns to the form with the error and remembers the newer record", async () => {
    Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
    const m = mount({ item: HIKE, script: seq(conflict(THEIRS), fail("invalid_link"), okItem(THEIRS)) });
    setField("Title", "Mine");
    await m.user.click(btn("Save"));
    await screen.findByRole("heading", { name: "Changed by someone else" });
    await m.user.click(btn("Keep mine"));
    await waitFor(() => expect(document.getElementById("item-link-err")?.textContent).toBe(failureText("invalid_link")));
    expect(field("Title").value).toBe("Mine");
    expect(focusName()).toBe("item-link");
    setField("Link", "");
    await m.user.click(btn("Save"));
    await waitFor(() => expect(m.closed.length).toBe(1));
    expect(m.calls[2]).toMatchObject({ kind: "edit", item: { version: 5 } });
  });

  it("a second conflict re-shows the view with the newest record", async () => {
    const newest = planItem({ id: 5, title: "Newest", version: 8 });
    const m = mount({ item: HIKE, script: seq(conflict(THEIRS), conflict(newest), okItem(newest)) });
    setField("Title", "Mine");
    await m.user.click(btn("Save"));
    await screen.findByRole("heading", { name: "Changed by someone else" });
    await m.user.click(btn("Keep mine"));
    await waitFor(() => expect(screen.getByRole("dialog").textContent?.includes("Newest")).toBe(true));
    expect(document.activeElement === heading("Changed by someone else")).toBe(true);
    await m.user.click(btn("Keep mine"));
    await waitFor(() => expect(m.closed.length).toBe(1));
    expect(m.calls[2]).toMatchObject({ kind: "edit", item: { version: 8 } });
  });
});

describe("deleted by someone else", () => {
  async function toDeleted(script: Script) {
    const m = mount({ item: HIKE, script });
    setField("Title", "Mine");
    await m.user.click(btn("Save"));
    await screen.findByRole("heading", { name: "Deleted by someone else" });
    return m;
  }

  it("takes focus on the heading, ignores Escape and Keep mine creates the typed values", async () => {
    const m = await toDeleted(seq(fail("item_gone"), okItem(HIKE)));
    expect(document.activeElement === heading("Deleted by someone else")).toBe(true);
    expect(alertLine()).toBe("Your changes are kept. Choose Keep mine to add it again, or Use theirs to leave it deleted.");
    await m.user.keyboard("{Escape}");
    expect(m.closed.length).toBe(0);
    expect(screen.queryByText("Discard changes?")).toBe(null);
    await m.user.click(btn("Keep mine"));
    await waitFor(() => expect(m.closed.length).toBe(1));
    expect(m.calls[1]).toMatchObject({ kind: "create", input: { title: "Mine" } });
    expect(m.closed[0]).toEqual({ message: "Added Mine again.", refresh: true });
  });

  it("Use theirs closes with the deleted-by-someone message", async () => {
    const m = await toDeleted(seq(fail("item_gone")));
    await m.user.click(btn("Use theirs"));
    expect(m.calls.length).toBe(1);
    expect(m.closed[0]).toEqual({ message: "Hike was deleted by someone else.", refresh: true });
  });

  it("remembers the record is gone: a failed re-create returns to the form with the cue, and Save creates", async () => {
    Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
    const m = await toDeleted(seq(fail("item_gone"), fail("invalid_link"), okItem(HIKE)));
    await m.user.click(btn("Keep mine"));
    await waitFor(() => expect(document.getElementById("item-link-err")?.textContent).toBe(failureText("invalid_link")));
    expect(screen.getByText(MSG_GONE_CUE) !== null).toBe(true);
    expect(maybeBtn("Delete item…")).toBe(null);
    setField("Link", "");
    await m.user.click(btn("Save"));
    await waitFor(() => expect(m.closed.length).toBe(1));
    expect(m.calls[2]).toMatchObject({ kind: "create", input: { title: "Mine", link: "" } });
    expect(m.closed[0]).toEqual({ message: "Added Mine again.", refresh: true });
  });

  it("a re-create refused with invalid_type shows the alert and focuses the type group", async () => {
    Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
    const m = mount({ item: planItem({ id: 9, type: "custom", custom_type_id: 7, title: "Massage" }), script: seq(fail("item_gone"), fail("invalid_type")) });
    setField("Title", "Massage 2");
    await m.user.click(btn("Save"));
    await screen.findByRole("heading", { name: "Deleted by someone else" });
    await m.user.click(btn("Keep mine"));
    await waitFor(() => expect(alertLine()).toBe(MSG_TYPE_DELETED));
    expect(screen.getByRole("radiogroup", { name: "Type" }).contains(document.activeElement)).toBe(true);
  });
});

describe("delete", () => {
  it("asks for confirmation with focus on Cancel, and Cancel or Escape return focus to the opener", async () => {
    const { user } = mount({ item: HIKE });
    await user.click(btn("Delete item…"));
    expect(heading("Delete Hike?") !== null).toBe(true);
    expect(document.activeElement === btn("Cancel")).toBe(true);
    await user.click(btn("Cancel"));
    expect(document.activeElement === btn("Delete item…")).toBe(true);
    await user.click(btn("Delete item…"));
    await user.keyboard("{Escape}");
    expect(document.activeElement === btn("Delete item…")).toBe(true);
  });

  it("an add dialog has no delete button", () => {
    mount();
    expect(maybeBtn("Delete item…")).toBe(null);
  });

  it("Delete item sends the delete and closes with its message", async () => {
    const { user, calls, closed } = mount({ item: HIKE, script: () => okItem(null) });
    await user.click(btn("Delete item…"));
    await user.click(btn("Delete item"));
    await waitFor(() => expect(closed.length).toBe(1));
    expect(calls[0]).toMatchObject({ kind: "delete", item: { id: 5, version: 3 } });
    expect(closed[0]).toEqual({ message: "Deleted Hike.", refresh: true });
  });

  it("an item that is already gone closes with the already-deleted message", async () => {
    const { user, closed } = mount({ item: HIKE, script: () => fail("item_gone") });
    await user.click(btn("Delete item…"));
    await user.click(btn("Delete item"));
    await waitFor(() => expect(closed.length).toBe(1));
    expect(closed[0]).toEqual({ message: "Hike was already deleted.", refresh: true });
  });

  async function toDeleteConflict(script: Script) {
    const m = mount({ item: HIKE, script });
    await m.user.click(btn("Delete item…"));
    await m.user.click(btn("Delete item"));
    await screen.findByRole("heading", { name: "Changed by someone else" });
    return m;
  }

  it("a delete that hits a conflict offers Delete anyway and Keep it, with focus on the heading and Escape ignored", async () => {
    const m = await toDeleteConflict(seq(conflict(THEIRS), okItem(null)));
    expect(document.activeElement === heading("Changed by someone else")).toBe(true);
    expect(alertLine()).toBe("Choose Delete anyway to delete the newer version, or Keep it.");
    expect(screen.getByText('The newer version is "Theirs", Jan 5.') !== null).toBe(true);
    await m.user.keyboard("{Escape}");
    expect(m.closed.length).toBe(0);
    await m.user.click(btn("Delete anyway"));
    await waitFor(() => expect(m.closed.length).toBe(1));
    expect(m.calls[1]).toMatchObject({ kind: "delete", item: { version: 5 } });
    expect(m.closed[0]).toEqual({ message: "Deleted Theirs.", refresh: true });
  });

  it("Keep it closes with the kept message", async () => {
    const m = await toDeleteConflict(seq(conflict(THEIRS)));
    await m.user.click(btn("Keep it"));
    expect(m.calls.length).toBe(1);
    expect(m.closed[0]).toEqual({ message: "Kept Theirs.", refresh: true });
  });

  it("with an unreadable newer record, Delete anyway reloads first and deletes with the fetched version", async () => {
    const m = await toDeleteConflict(seq(conflict(null), okItem({ ...THEIRS, version: 9 }), okItem(null)));
    await m.user.click(btn("Delete anyway"));
    await waitFor(() => expect(m.closed.length).toBe(1));
    expect(m.calls[1]).toMatchObject({ kind: "reload" });
    expect(m.calls[2]).toMatchObject({ kind: "delete", item: { version: 9 } });
  });

  it("a failed reload keeps the view with the failure in the slot", async () => {
    const m = await toDeleteConflict(seq(conflict(null), fail("unavailable")));
    await m.user.click(btn("Delete anyway"));
    await waitFor(() => expect(alertLine()).toBe(MSG_UNAVAILABLE));
    expect(heading("Changed by someone else") !== null).toBe(true);
    expect(m.calls.length).toBe(2);
    expect(m.closed.length).toBe(0);
  });

  it("an item absent from the reload closes with the already-deleted message", async () => {
    const m = await toDeleteConflict(seq(conflict(null), { kind: "gone" }));
    await m.user.click(btn("Delete anyway"));
    await waitFor(() => expect(m.closed.length).toBe(1));
    expect(m.closed[0]).toEqual({ message: "Hike was already deleted.", refresh: true });
    expect(m.calls.length).toBe(2);
  });

  it("a second conflict on Delete anyway re-shows the view with the newest record", async () => {
    const newest = planItem({ id: 5, title: "Newest", version: 8 });
    const m = await toDeleteConflict(seq(conflict(THEIRS), conflict(newest), okItem(null)));
    await m.user.click(btn("Delete anyway"));
    await screen.findByText('The newer version is "Newest", Jan 3.');
    expect(document.activeElement === heading("Changed by someone else")).toBe(true);
    await m.user.click(btn("Delete anyway"));
    await waitFor(() => expect(m.closed.length).toBe(1));
    expect(m.calls[2]).toMatchObject({ kind: "delete", item: { version: 8 } });
  });

  it("any other failure of Delete anyway switches to the confirm view with the failure shown and focus on Cancel", async () => {
    const m = await toDeleteConflict(seq(conflict(THEIRS), fail("unavailable")));
    await m.user.click(btn("Delete anyway"));
    await waitFor(() => expect(alertLine()).toBe(MSG_UNAVAILABLE));
    expect(heading("Delete Theirs?") !== null).toBe(true);
    expect(document.activeElement === btn("Cancel")).toBe(true);
    expect(m.closed.length).toBe(0);
  });
});
