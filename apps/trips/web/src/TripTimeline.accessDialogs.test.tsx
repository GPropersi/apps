// Step 5 of the trips-sharing plan: the trip, item and type dialogs keep the person's input when access changes. Each test
// name states the access event and the behaviour that follows.
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { failureText, MSG_LOST_REASON, MSG_SIGN_IN_AGAIN, MSG_TRIP_GONE, MSG_UNSHARED, MSG_VIEW_ONLY_REASON } from "./messages";
import {
  btn,
  count,
  customTypeFx,
  deferred,
  dialog,
  dlgBtn,
  fillItem,
  fillTrip,
  focusName,
  ITEM_DELETE,
  ITEM_PUT,
  itemConflict,
  json,
  listOf,
  mountTrips,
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
const WALK = planItem({ id: 1, title: "Walk", start_date: "2027-06-05", version: 2 });
const PHOTO = customTypeFx({ id: 7, name: "Photo walk", icon: "camera", tint: 3, version: 2 });
const VIEW = "GET /api/trips/1/view";
const TRIP_PUT = "PUT /api/trips/1";
const TRIP_DEL = "DELETE /api/trips/1";
const TYPES_POST = "POST /api/trips/1/types";
const TYPE_DEL = "DELETE /api/trips/1/types/7";
const LIST = "GET /api/trips";

type Role = "owner" | "editor" | "viewer";

// A fake server whose role (and whether the trip still exists) the tests change as a write fails.
function server(role: Role = "editor") {
  const s = { role, gone: false };
  const view = () => (s.gone ? json({ error: "trip_not_found" }, 404) : viewJson({ trip: { ...LISBON, role: s.role }, items: [WALK], types: [PHOTO] }));
  const demote = () => {
    s.role = "viewer";
    return json({ error: "role_denied" }, 403);
  };
  const lose = () => {
    s.gone = true;
    return json({ error: "trip_not_found" }, 404);
  };
  return { s, view, demote, lose };
}

async function mountPage(routes: Routes) {
  const m = mountTrips({ [LIST]: listOf([]), ...routes }, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  return m;
}

const slot = () => screen.getByRole("dialog").querySelector('[role="alert"]')?.textContent ?? "";
const aria = (name: string, attr = "aria-disabled") => dlgBtn(name).getAttribute(attr);
const headingFocused = () => document.activeElement === document.querySelector("h2[data-screen-h]");
const NOIDENTITY_BANNER = "We couldn't confirm your sign-in.";
const bodyHas =(text: string) => document.body.textContent?.includes(text) === true;

async function openWalk(routes: Routes) {
  const m = await mountPage(routes);
  await m.user.click(await screen.findByRole("button", { name: "Edit Walk" }));
  fillItem({ title: "Walk 2" });
  return m;
}

async function openTypes(routes: Routes) {
  const m = await mountPage(routes);
  await m.user.click(await screen.findByRole("button", { name: "Types" }));
  await screen.findByRole("heading", { name: "Types" });
  return m;
}

describe("downgrade to viewer while a dialog is open", () => {
  it("item dialog keeps the text, disables Save and Delete item with the reason, sends no request and returns focus to the trip heading", async () => {
    const { view, demote } = server();
    const { user } = await openWalk({ [VIEW]: view, [ITEM_PUT(1)]: demote, [ITEM_DELETE(1)]: () => json({}, 204) });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Walk 2");
    expect(aria("Save")).toBe("true");
    expect(aria("Save", "aria-describedby")).toBe("item-alert");
    expect(aria("Delete item…")).toBe("true");
    expect(window.location.hash).toBe("#/trips/1");
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Save"));
    expect(count(ITEM_PUT(1))).toBe(1);
    expect(count(ITEM_DELETE(1))).toBe(0);
    // The input stays editable.
    fillItem({ title: "Walk 3" });
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Walk 3");
    await user.click(dlgBtn("Cancel"));
    await user.click(dlgBtn("Discard"));
    await waitFor(() => expect(dialog()).toBe(null));
    expect(headingFocused()).toBe(true);
    expect(document.querySelectorAll(".cardedit, .tripactions").length).toBe(0);
  });

  it("types dialog keeps the name, disables Save, Add type and every row Edit with no request and returns focus to the trip heading", async () => {
    const { view, demote } = server();
    const { user } = await openTypes({ [VIEW]: view, [TYPES_POST]: demote });
    await user.click(dlgBtn("Add type"));
    setField("Name", "Spa");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Spa");
    expect(aria("Save")).toBe("true");
    expect(aria("Save", "aria-describedby")).toBe("type-alert");
    await user.click(dlgBtn("Save"));
    expect(count(TYPES_POST)).toBe(1);
    await user.click(dlgBtn("Cancel"));
    await user.click(dlgBtn("Discard"));
    expect(aria("Add type")).toBe("true");
    expect(aria("Edit Photo walk")).toBe("true");
    await user.click(dlgBtn("Add type"));
    await user.click(dlgBtn("Edit Photo walk"));
    expect(screen.getByRole("heading", { name: "Types" }) !== null).toBe(true);
    expect(count(TYPES_POST)).toBe(1);
    await user.click(dlgBtn("Done"));
    expect(dialog()).toBe(null);
    expect(headingFocused()).toBe(true);
  });

  it("trip dialog keeps the text, disables Save and Delete trip with the reason, sends no request and returns focus to the trip heading", async () => {
    const { view, demote } = server("owner");
    const { user } = await mountPage({ [VIEW]: view, [TRIP_PUT]: demote, [TRIP_DEL]: () => json({}, 204) });
    await user.click(btn("Edit trip"));
    fillTrip({ name: "Lisbon 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Lisbon 2");
    expect(aria("Save")).toBe("true");
    expect(aria("Save", "aria-describedby")).toBe("trip-alert");
    expect(window.location.hash).toBe("#/trips/1");
    // The delete entry stays on screen (disabled) so focus on it is not lost when the role flips.
    expect(aria("Delete trip…")).toBe("true");
    await user.click(dlgBtn("Delete trip…"));
    await user.click(dlgBtn("Save"));
    expect(screen.getByRole("dialog", { name: "Edit trip" }) !== null).toBe(true);
    expect(count(TRIP_PUT)).toBe(1);
    expect(count(TRIP_DEL)).toBe(0);
    await user.click(dlgBtn("Cancel"));
    await user.click(dlgBtn("Discard"));
    await waitFor(() => expect(dialog()).toBe(null));
    expect(headingFocused()).toBe(true);
  });

  it("Use theirs stays enabled in view only and sends no request while Keep mine is disabled", async () => {
    const { view, s } = server();
    let puts = 0;
    const { user } = await openWalk({
      [VIEW]: view,
      [ITEM_PUT(1)]: () => {
        puts += 1;
        if (puts === 1) {
          return itemConflict({ ...WALK, title: "Walk theirs", version: 5 });
        }
        s.role = "viewer";
        return json({ error: "role_denied" }, 403);
      },
    });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_VIEW_ONLY_REASON));
    expect(aria("Keep mine")).toBe("true");
    expect(aria("Use theirs")).toBe(null);
    await user.click(dlgBtn("Keep mine"));
    expect(count(ITEM_PUT(1))).toBe(2);
    await user.click(dlgBtn("Use theirs"));
    await waitFor(() => expect(dialog()).toBe(null));
    expect(count(ITEM_PUT(1))).toBe(2);
  });
});

describe("the trip is no longer shared while a dialog is open", () => {
  it("item dialog: Delete item confirm hit by trip_not_found keeps the confirm view with the lost reason and Close goes to the trips list", async () => {
    const { view, lose } = server();
    const { user } = await mountPage({ [VIEW]: view, [ITEM_DELETE(1)]: lose });
    await user.click(await screen.findByRole("button", { name: "Edit Walk" }));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(aria("Delete item")).toBe("true");
    expect(count(ITEM_DELETE(1))).toBe(1);
    await user.click(dlgBtn("Delete item"));
    expect(count(ITEM_DELETE(1))).toBe(1);
    await user.click(dlgBtn("Cancel"));
    expect(aria("Delete item…")).toBe("true");
    expect(aria("Save")).toBe("true");
    await user.click(dlgBtn("Close"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(bodyHas(MSG_UNSHARED)).toBe(true));
    expect(dialog()).toBe(null);
  });

  it("item dialog: Use theirs and Escape both end on the trips list with the unshared message", async () => {
    const { view, s } = server();
    let puts = 0;
    const { user } = await openWalk({
      [VIEW]: view,
      [ITEM_PUT(1)]: () => {
        puts += 1;
        if (puts === 1) {
          return itemConflict({ ...WALK, title: "Walk theirs", version: 5 });
        }
        s.gone = true;
        return json({ error: "trip_not_found" }, 404);
      },
    });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(aria("Use theirs")).toBe(null);
    await user.click(dlgBtn("Use theirs"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(bodyHas(MSG_UNSHARED)).toBe(true));
    expect(count(ITEM_PUT(1))).toBe(2);
  });

  it("item dialog: Escape on a pristine lost dialog goes to the trips list", async () => {
    const { view, lose } = server();
    const { user } = await mountPage({ [VIEW]: view, [ITEM_DELETE(1)]: lose });
    await user.click(await screen.findByRole("button", { name: "Edit Walk" }));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    await user.click(dlgBtn("Cancel"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(bodyHas(MSG_UNSHARED)).toBe(true));
  });

  it("types dialog: Save hit by trip_not_found keeps the name with the lost reason, disables every write control and Close asks to discard first", async () => {
    const { view, lose } = server();
    const { user } = await openTypes({ [VIEW]: view, [TYPES_POST]: lose });
    await user.click(dlgBtn("Add type"));
    setField("Name", "Spa");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Spa");
    expect(aria("Save")).toBe("true");
    expect(goneBlockText()).toBe("");
    await user.click(dlgBtn("Close"));
    expect(dlgBtn("Discard") !== null).toBe(true);
    expect(window.location.hash).toBe("#/trips/1");
    await user.click(dlgBtn("Discard"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    expect(count(TYPES_POST)).toBe(1);
    await waitFor(() => expect(bodyHas(MSG_UNSHARED)).toBe(true));
  });

  it("types dialog: Delete type confirm hit by trip_not_found keeps the confirm view with the lost reason", async () => {
    const { view, lose } = server();
    const { user } = await openTypes({ [VIEW]: view, [TYPE_DEL]: lose });
    await user.click(dlgBtn("Edit Photo walk"));
    await user.click(dlgBtn("Delete type…"));
    await user.click(dlgBtn("Delete type"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(aria("Delete type")).toBe("true");
    await user.click(dlgBtn("Delete type"));
    expect(count(TYPE_DEL)).toBe(1);
    expect(goneBlockText()).toBe("");
  });

  it("types dialog: a silent refetch that finds the trip gone keeps the dialog, records lost and never publishes the saved message", async () => {
    const { view, s } = server();
    const { user } = await openTypes({
      [VIEW]: view,
      [TYPES_POST]: () => {
        s.gone = true;
        return json({ type: customTypeFx({ id: 9, name: "Spa", version: 1 }) }, 201);
      },
    });
    await user.click(dlgBtn("Add type"));
    setField("Name", "Spa");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(dialog() !== null).toBe(true);
    expect(goneBlockText()).toBe("");
    expect(bodyHas("Added type Spa.")).toBe(false);
    expect(aria("Add type")).toBe("true");
    expect(aria("Edit Photo walk")).toBe("true");
    await user.click(dlgBtn("Add type"));
    await user.click(dlgBtn("Edit Photo walk"));
    expect(count(TYPES_POST)).toBe(1);
    await user.click(dlgBtn("Close"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(bodyHas(MSG_UNSHARED)).toBe(true));
  });
});

describe("trip dialog and gone block on the page", () => {
  it("trip dialog: an edit save hit by trip_not_found keeps the text with the lost reason and Close then Discard ends on the trips list with the message", async () => {
    const { view, lose } = server("owner");
    const { user } = await mountPage({ [VIEW]: view, [TRIP_PUT]: lose });
    await user.click(btn("Edit trip"));
    fillTrip({ name: "Lisbon 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Lisbon 2");
    expect(aria("Save")).toBe("true");
    expect(aria("Delete trip…")).toBe("true");
    expect(goneBlockText()).toBe("");
    await user.click(dlgBtn("Close"));
    expect(window.location.hash).toBe("#/trips/1");
    await user.click(dlgBtn("Discard"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(bodyHas(MSG_UNSHARED)).toBe(true));
    expect(count(TRIP_PUT)).toBe(1);
  });

  it("trip dialog: Delete trip confirm hit by trip_not_found keeps the dialog with the lost reason and sends no second request", async () => {
    const { view, lose } = server("owner");
    const { user } = await mountPage({ [VIEW]: view, [TRIP_DEL]: lose });
    await user.click(btn("Edit trip"));
    await user.click(dlgBtn("Delete trip…"));
    await user.click(dlgBtn("Delete trip"));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(aria("Delete trip")).toBe("true");
    await user.click(dlgBtn("Delete trip"));
    expect(count(TRIP_DEL)).toBe(1);
    expect(goneBlockText()).toBe("");
  });

  it("trip dialog: an unauthenticated save shows its own text, Save stays enabled and a second Save sends a second request", async () => {
    const { view } = server("owner");
    const { user } = await mountPage({ [VIEW]: view, [TRIP_PUT]: () => json({ error: "unauthenticated" }, 401) });
    await user.click(btn("Edit trip"));
    fillTrip({ name: "Lisbon 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(failureText("unauthenticated")));
    expect(aria("Save")).toBe(null);
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(TRIP_PUT)).toBe(2));
    expect(bodyHas(NOIDENTITY_BANNER)).toBe(true);
    expect(aria("Save")).toBe(null);
  });

  it("with no dialog open a silent refetch that finds the trip gone shows the gone block and no saved message", async () => {
    const { view, s } = server();
    const { user } = await openWalk({
      [VIEW]: view,
      [ITEM_PUT(1)]: () => {
        s.gone = true;
        return json({ item: { ...WALK, title: "Walk 2", version: 3 } });
      },
    });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(goneBlockText()).toContain(MSG_TRIP_GONE));
    expect(dialog()).toBe(null);
    expect(bodyHas("Saved")).toBe(false);
  });

  it("with no dialog open Try again that finds the trip gone shows the gone block", async () => {
    let n = 0;
    const m = mountTrips(
      {
        [LIST]: listOf([]),
        [VIEW]: () => {
          n += 1;
          return n === 1 ? json({ error: "unavailable" }, 503) : json({ error: "trip_not_found" }, 404);
        },
      },
      "#/trips/1",
    );
    await m.user.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(goneBlockText()).toContain(MSG_TRIP_GONE));
  });

  it("with no dialog open the initial load finding the trip gone shows the gone block", async () => {
    mountTrips({ [LIST]: listOf([]), [VIEW]: () => json({ error: "trip_not_found" }, 404) }, "#/trips/1");
    await waitFor(() => expect(goneBlockText()).toContain(MSG_TRIP_GONE));
  });
});

// Answers the first view read normally and every later one with trip_not_found.
function goneAfterFirst(view: () => Response) {
  let n = 0;
  return () => {
    n += 1;
    return n === 1 ? view() : json({ error: "trip_not_found" }, 404);
  };
}

describe("lost during a conflict view", () => {
  it("item dialog: a conflict reload hit by trip_not_found disables Keep mine, and Use theirs ends on the trips list with the message", async () => {
    const { view } = server();
    const { user } = await openWalk({ [VIEW]: goneAfterFirst(view), [ITEM_PUT(1)]: () => itemConflict(null) });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(aria("Keep mine")).toBe("true");
    await user.click(dlgBtn("Keep mine"));
    expect(count(ITEM_PUT(1))).toBe(1);
    expect(goneBlockText()).toBe("");
    await user.click(dlgBtn("Use theirs"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(bodyHas(MSG_UNSHARED)).toBe(true));
  });

  it("item dialog: a delete conflict reload hit by trip_not_found disables Delete anyway, and Keep it ends on the trips list with the message", async () => {
    const { view } = server();
    const { user } = await mountPage({ [VIEW]: goneAfterFirst(view), [ITEM_DELETE(1)]: () => itemConflict(null) });
    await user.click(await screen.findByRole("button", { name: "Edit Walk" }));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await user.click(await screen.findByRole("button", { name: "Delete anyway" }));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(aria("Delete anyway")).toBe("true");
    await user.click(dlgBtn("Delete anyway"));
    expect(count(ITEM_DELETE(1))).toBe(1);
    await user.click(dlgBtn("Keep it"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(bodyHas(MSG_UNSHARED)).toBe(true));
  });

  it("trip dialog: a conflict reload hit by trip_not_found disables Keep mine, and Use theirs (onChanged) ends on the trips list with the message", async () => {
    const { view } = server("owner");
    const { user } = await mountPage({ [VIEW]: goneAfterFirst(view), [TRIP_PUT]: () => itemConflict(null) });
    await user.click(btn("Edit trip"));
    fillTrip({ name: "Lisbon 2" });
    await user.click(dlgBtn("Save"));
    await user.click(await screen.findByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(aria("Keep mine")).toBe("true");
    await user.click(dlgBtn("Keep mine"));
    expect(count(TRIP_PUT)).toBe(1);
    expect(goneBlockText()).toBe("");
    await user.click(dlgBtn("Use theirs"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(bodyHas(MSG_UNSHARED)).toBe(true));
  });

  it("trip dialog: a delete conflict reload hit by trip_not_found disables Delete anyway, and Keep it ends on the trips list with the message", async () => {
    const { view } = server("owner");
    const { user } = await mountPage({ [VIEW]: goneAfterFirst(view), [TRIP_DEL]: () => itemConflict(null) });
    await user.click(btn("Edit trip"));
    await user.click(dlgBtn("Delete trip…"));
    await user.click(dlgBtn("Delete trip"));
    await user.click(await screen.findByRole("button", { name: "Delete anyway" }));
    await waitFor(() => expect(slot()).toBe(MSG_LOST_REASON));
    expect(aria("Delete anyway")).toBe("true");
    await user.click(dlgBtn("Delete anyway"));
    expect(count(TRIP_DEL)).toBe(1);
    await user.click(dlgBtn("Keep it"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
    await waitFor(() => expect(bodyHas(MSG_UNSHARED)).toBe(true));
  });
});

describe("a stale refetch never paints over the gone block", () => {
  it("an older in-flight refetch resolving after a newer one found the trip gone leaves the gone block and the focused heading", async () => {
    const { view } = server();
    const older = deferred();
    let n = 0;
    const { user } = await mountPage({
      [VIEW]: () => {
        n += 1;
        if (n === 1) {
          return view();
        }
        return n === 2 ? older.promise : json({ error: "trip_not_found" }, 404);
      },
      [ITEM_PUT(1)]: () => json({ item: { ...WALK, title: "Walk 2", version: 3 } }),
      [ITEM_DELETE(1)]: () => new Response(null, { status: 204 }),
    });
    await user.click(await screen.findByRole("button", { name: "Edit Walk" }));
    fillItem({ title: "Walk 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(VIEW)).toBe(2));
    await user.click(await screen.findByRole("button", { name: "Edit Walk 2" }));
    await user.click(dlgBtn("Delete item…"));
    await user.click(dlgBtn("Delete item"));
    await waitFor(() => expect(goneBlockText()).toContain(MSG_TRIP_GONE));
    older.resolve(view());
    await act(() => new Promise<void>((r) => setTimeout(r, 0)));
    expect(goneBlockText()).toContain(MSG_TRIP_GONE);
    expect(screen.queryByRole("button", { name: "Edit Walk" })).toBe(null);
    expect(document.activeElement?.tagName).toBe("H2");
  });
});

const goneBlockText = () => document.querySelector('main .emptystate[role="alert"]')?.textContent ?? "";

describe("session failures keep the dialogs usable", () => {
  it("item dialog: unauthenticated shows its own text, Save stays enabled and a second Save sends a second request", async () => {
    const { view } = server();
    const { user } = await openWalk({ [VIEW]: view, [ITEM_PUT(1)]: () => json({ error: "unauthenticated" }, 401) });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(failureText("unauthenticated")));
    expect(aria("Save")).toBe(null);
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Walk 2");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(ITEM_PUT(1))).toBe(2));
    // The page state is noidentity (App's unconfirmed banner), and the dialog still never disables.
    expect(bodyHas(NOIDENTITY_BANNER)).toBe(true);
    expect(aria("Save")).toBe(null);
  });

  it("types dialog: unauthenticated shows its own text, Save stays enabled and a second Save sends a second request", async () => {
    const { view } = server();
    const { user } = await openTypes({ [VIEW]: view, [TYPES_POST]: () => json({ error: "unauthenticated" }, 401) });
    await user.click(dlgBtn("Add type"));
    setField("Name", "Spa");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(failureText("unauthenticated")));
    expect(aria("Save")).toBe(null);
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(TYPES_POST)).toBe(2));
    expect(bodyHas(NOIDENTITY_BANNER)).toBe(true);
    expect(aria("Save")).toBe(null);
  });

  it("item dialog: an expired session says to sign in again in another tab, keeps the input and a second Save sends a second request", async () => {
    const { view } = server();
    const { user } = await openWalk({ [VIEW]: view, [ITEM_PUT(1)]: () => new Response("<html></html>", { status: 401 }) });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    expect(aria("Save")).toBe(null);
    expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Walk 2");
    expect(bodyHas("reloading loses what you typed")).toBe(true);
    expect(focusName()).not.toBe("Reload");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(ITEM_PUT(1))).toBe(2));
  });

  it("types dialog: an expired session says to sign in again in another tab, keeps the name and a second Save sends a second request", async () => {
    const { view } = server();
    const { user } = await openTypes({ [VIEW]: view, [TYPES_POST]: () => new Response("<html></html>", { status: 401 }) });
    await user.click(dlgBtn("Add type"));
    setField("Name", "Spa");
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    expect(aria("Save")).toBe(null);
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Spa");
    expect(bodyHas("reloading loses what you typed")).toBe(true);
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(TYPES_POST)).toBe(2));
  });

  it("trip dialog on the page: an expired session keeps the dialog and the second Save sends a second request", async () => {
    const { view } = server();
    const { user } = await mountPage({ [VIEW]: view, [TRIP_PUT]: () => new Response("<html></html>", { status: 401 }) });
    await user.click(btn("Edit trip"));
    fillTrip({ name: "Lisbon 2" });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    expect(aria("Save")).toBe(null);
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(TRIP_PUT)).toBe(2));
  });

  it("a session failure on the role_denied refetch shows the sign-in text in the slot with Save enabled", async () => {
    const { view } = server();
    let n = 0;
    const { user } = await openWalk({
      [VIEW]: () => (++n === 1 ? view() : new Response("<html></html>", { status: 401 })),
      [ITEM_PUT(1)]: () => json({ error: "role_denied" }, 403),
    });
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(slot()).toBe(MSG_SIGN_IN_AGAIN));
    expect(aria("Save")).toBe(null);
  });
});

describe("the reason appears on request only", () => {
  it("nothing is shown and Save is enabled until Save is pressed, with no extra fetch", async () => {
    const { view } = server();
    const { user } = await openWalk({ [VIEW]: view, [ITEM_PUT(1)]: () => json({ error: "role_denied" }, 403) });
    expect(aria("Save")).toBe(null);
    expect(screen.getByRole("dialog").querySelector("p.reason")).toBe(null);
    expect(slot()).not.toBe(MSG_VIEW_ONLY_REASON);
    expect(count(VIEW)).toBe(1);
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(count(VIEW)).toBe(2));
  });
});
