import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiContext } from "./apiContext";
import type { Api } from "./apiContext";
import { failureText, MSG_SIGN_IN_AGAIN, MSG_UNAVAILABLE } from "./messages";
import { MessageProvider } from "./messageStore";
import { TripDialog } from "./TripDialog";
import {
  alertLine,
  bodyOf,
  btn,
  count,
  deferred,
  dialog,
  dialogStatus,
  fillTrip,
  focusName,
  html,
  json,
  listOf,
  maybeBtn,
  mountTrips,
  trip,
} from "./tripsTestKit";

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

const SKI = trip({ id: 2, name: "Ski week", start_date: "2027-01-03", end_date: "2027-01-05" });
const errText = (id: string) => document.getElementById(id)?.textContent ?? "";
const invalid = (label: string) => screen.getByLabelText(label).getAttribute("aria-invalid");

async function openCreate(routes: Parameters<typeof mountTrips>[0] = {}) {
  const { user } = mountTrips({ "GET /api/trips": listOf([SKI]), ...routes });
  await screen.findByText("Ski week");
  await user.click(btn("New trip"));
  return user;
}

describe("fields", () => {
  it("create defaults the zone to the browser's and an edited trip's zone is always an option", async () => {
    const odd = trip({ id: 5, name: "Odd zone", time_zone: "Mars/Olympus_Mons" });
    const { user } = mountTrips({ "GET /api/trips": listOf([odd]) });
    await screen.findByText("Odd zone");
    await user.click(btn("Edit Odd zone"));
    expect((screen.getByLabelText("Time zone") as HTMLSelectElement).value).toBe("Mars/Olympus_Mons");
    expect(screen.getByText("Times on this trip are local to this zone.")).toBeInTheDocument();
    await user.click(btn("Cancel"));
    await user.click(btn("New trip"));
    expect((screen.getByLabelText("Time zone") as HTMLSelectElement).value).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  describe("zone options", () => {
    async function openZoned(zone: string) {
      const { user } = mountTrips({ "GET /api/trips": listOf([trip({ id: 6, name: "Zoned", time_zone: zone })]) });
      await screen.findByText("Zoned");
      await user.click(btn("Edit Zoned"));
      return { user, select: screen.getByLabelText("Time zone") as HTMLSelectElement };
    }
    const optionOf = (select: HTMLSelectElement, id: string) => Array.from(select.options).find((o) => o.value === id);

    it("groups the zones and names a common zone in full while submitting its id", async () => {
      const { user, select } = await openZoned("America/Los_Angeles");
      const groups = Array.from(select.querySelectorAll("optgroup")).map((g) => g.label);
      expect(groups.includes("Common time zones")).toBe(true);
      expect(optionOf(select, "America/Los_Angeles")?.textContent).toBe("Pacific Time (Los Angeles)");
      expect(select.value).toBe("America/Los_Angeles");
      await user.click(btn("Cancel"));
    });

    it("keeps a zone outside the common list selected and saves the same id", async () => {
      const odd = trip({ id: 6, name: "Zoned", time_zone: "Asia/Kathmandu" });
      const { user } = mountTrips({
        "GET /api/trips": listOf([odd]),
        "PUT /api/trips/6": () => json({ trip: { ...odd, name: "Zoned too", version: 2 } }),
      });
      await screen.findByText("Zoned");
      await user.click(btn("Edit Zoned"));
      const select = screen.getByLabelText("Time zone") as HTMLSelectElement;
      expect(select.value).toBe("Asia/Kathmandu");
      expect(select.selectedOptions.length).toBe(1);
      fillTrip({ name: "Zoned too" });
      await user.click(btn("Save"));
      await waitFor(() => expect(count("PUT /api/trips/6")).toBe(1));
      expect(bodyOf("PUT /api/trips/6").time_zone).toBe("Asia/Kathmandu");
    });

    it("the conflict view names both zones with the friendly names", async () => {
      const mine = trip({ id: 6, name: "Zoned", time_zone: "America/Los_Angeles" });
      const newer = { ...mine, time_zone: "Asia/Tokyo", version: 2 };
      const { user } = mountTrips({
        "GET /api/trips": listOf([mine]),
        "PUT /api/trips/6": () => json({ error: "version_conflict", current: newer }, 409),
      });
      await screen.findByText("Zoned");
      await user.click(btn("Edit Zoned"));
      fillTrip({ name: "Zoned too" });
      await user.click(btn("Save"));
      await waitFor(() => expect(count("PUT /api/trips/6")).toBe(1));
      const text = await waitFor(() => {
        const t = screen.getByRole("dialog").textContent ?? "";
        expect(t.includes("Tokyo")).toBe(true);
        return t;
      });
      expect(text.includes("Pacific Time (Los Angeles)")).toBe(true);
      expect(text.includes("Asia/Tokyo")).toBe(false);
    });

    it("a saved zone unknown to both lists is added once, labelled, at the top of the common group", async () => {
      const { select } = await openZoned("Mars/Olympus_Mons");
      const first = select.querySelector("optgroup")?.querySelector("option");
      expect(first?.value).toBe("Mars/Olympus_Mons");
      expect(first?.textContent).toBe("Mars/Olympus Mons");
      expect(Array.from(select.options).filter((o) => o.value === "Mars/Olympus_Mons").length).toBe(1);
    });
  });

  it("the name input is limited to 100 characters and the dialog is named by its heading", async () => {
    await openCreate();
    expect(screen.getByLabelText("Name").getAttribute("maxlength")).toBe("100");
    expect(screen.getByRole("dialog", { name: "New trip" })).toBeInTheDocument();
    expect(focusName()).toBe("trip-name");
  });
});

describe("client checks", () => {
  it("a blank name blocks the request, focuses Name and puts the message in the alert line", async () => {
    const user = await openCreate();
    fillTrip({ name: "   ", start: "2027-02-01", end: "2027-02-02" });
    await user.click(btn("Create trip"));
    expect(count("POST /api/trips")).toBe(0);
    expect(focusName()).toBe("trip-name");
    expect(alertLine()).toBe("Enter a name of 1 to 100 characters.");
    expect(errText("trip-name-err")).toBe("Enter a name of 1 to 100 characters.");
    expect(invalid("Name")).toBe("true");
  });

  it("a missing date focuses the first invalid field in form order", async () => {
    const user = await openCreate();
    fillTrip({ name: "X" });
    await user.click(btn("Create trip"));
    expect(focusName()).toBe("trip-start");
    expect(alertLine()).toBe("Choose a start date.");
    expect(errText("trip-end-err")).toBe("Choose an end date.");
    fillTrip({ start: "2027-02-01" });
    await user.click(btn("Create trip"));
    expect(focusName()).toBe("trip-end");
    expect(alertLine()).toBe("Choose an end date.");
    expect(count("POST /api/trips")).toBe(0);
  });

  it("an end before the start blocks the request and lands on End date", async () => {
    const user = await openCreate();
    fillTrip({ name: "X", start: "2027-02-05", end: "2027-02-01" });
    await user.click(btn("Create trip"));
    expect(count("POST /api/trips")).toBe(0);
    expect(focusName()).toBe("trip-end");
    expect(alertLine()).toBe("The end date can't be before the start date.");
  });

  it("editing a field clears its error", async () => {
    const user = await openCreate();
    await user.click(btn("Create trip"));
    expect(invalid("Name")).toBe("true");
    fillTrip({ name: "Y" });
    expect(invalid("Name")).toBe(null);
    expect(errText("trip-name-err")).toBe("");
  });
});

describe("server field errors", () => {
  async function submitWith(code: string, input: { start: string; end: string }) {
    const user = await openCreate({ "POST /api/trips": () => json({ error: code }, 400) });
    fillTrip({ name: "X", start: input.start, end: input.end, zone: "Europe/Paris" });
    await user.click(btn("Create trip"));
    await waitFor(() => expect(alertLine()).not.toBe(""));
    return user;
  }

  it("invalid_dates lands under End date with focus there", async () => {
    await submitWith("invalid_dates", { start: "2027-02-01", end: "2027-02-02" });
    expect(errText("trip-end-err")).toBe(
      "The end date can't be before the start date, and a trip can be at most a year long.",
    );
    expect(invalid("End date")).toBe("true");
    expect(focusName()).toBe("trip-end");
  });

  it("invalid_name lands on Name", async () => {
    await submitWith("invalid_name", { start: "2027-02-01", end: "2027-02-02" });
    expect(errText("trip-name-err")).toBe("Enter a name of 1 to 100 characters.");
    expect(focusName()).toBe("trip-name");
  });

  it("invalid_zone lands on Time zone", async () => {
    await submitWith("invalid_zone", { start: "2027-02-01", end: "2027-02-02" });
    expect(errText("trip-zone-err")).toBe("Choose a time zone from the list.");
    expect(invalid("Time zone")).toBe("true");
    expect(focusName()).toBe("trip-zone");
  });

  it("invalid_date lands on the date it applies to, Start first", async () => {
    await submitWith("invalid_date", { start: "1800-01-01", end: "2027-02-02" });
    expect(errText("trip-start-err")).toBe("Dates must be between the years 1900 and 2200.");
    expect(focusName()).toBe("trip-start");
  });

  it.each([
    ["too_many_trips", "You've reached the limit of 200 trips. Delete an old one to make room."],
    ["dates_strand_items", "Some plans on this trip fall outside the new dates. Move or delete them first, or keep the old dates."],
  ])("%s shows in the alert line, keeps the dialog open and focus on the clicked button", async (code, text) => {
    const user = await openCreate({ "POST /api/trips": () => json({ error: code }, 409) });
    fillTrip({ name: "X", start: "2027-02-01", end: "2027-02-02" });
    await user.click(btn("Create trip"));
    await waitFor(() => expect(alertLine()).toBe(text));
    expect(dialog() !== null).toBe(true);
    expect(focusName()).toBe("Create trip");
    expect(dialogStatus()).toBe("");
    expect(btn("Create trip").getAttribute("aria-disabled")).toBe(null);
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("X");
  });

  it("unavailable keeps the dialog and typed input with MSG_UNAVAILABLE", async () => {
    const user = await openCreate({ "POST /api/trips": () => html(503) });
    fillTrip({ name: "Keep me", start: "2027-02-01", end: "2027-02-02" });
    await user.click(btn("Create trip"));
    await waitFor(() => expect(alertLine()).toBe(MSG_UNAVAILABLE));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Keep me");
    expect(maybeBtn("Reload") === null).toBe(true);
    expect(count("GET /api/trips")).toBe(1);
  });

  it("unavailable on an edit and on a delete keeps the dialog open too", async () => {
    const { user } = mountTrips({
      "GET /api/trips": listOf([SKI]),
      "PUT /api/trips/2": () => html(503),
      "DELETE /api/trips/2": () => html(503),
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(alertLine()).toBe(MSG_UNAVAILABLE));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await waitFor(() => expect(alertLine()).toBe(MSG_UNAVAILABLE));
    expect(screen.getByRole("dialog", { name: "Delete Ski week?" })).toBeInTheDocument();
    expect(count("GET /api/trips")).toBe(1);
  });
});

describe("in flight", () => {
  it("a double click sends one POST; Escape and Cancel do nothing while it is in flight", async () => {
    const gate = deferred();
    const user = await openCreate({ "POST /api/trips": () => gate.promise });
    fillTrip({ name: "X", start: "2027-02-01", end: "2027-02-02" });
    await user.dblClick(btn("Create trip"));
    expect(count("POST /api/trips")).toBe(1);
    expect(dialogStatus()).toBe("Saving…");
    expect(btn("Cancel").getAttribute("aria-disabled")).toBe("true");
    await user.click(btn("Cancel"));
    await user.keyboard("{Escape}");
    expect(dialog() !== null).toBe(true);
    gate.resolve(json({ trip: trip({ id: 70, name: "X" }) }, 201));
    await waitFor(() => expect(dialog() === null).toBe(true));
    expect(count("POST /api/trips")).toBe(1);
  });

  it("a delete in flight shows Deleting… and ignores Escape and Cancel", async () => {
    const gate = deferred();
    const { user } = mountTrips({ "GET /api/trips": listOf([SKI]), "DELETE /api/trips/2": () => gate.promise });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    expect(dialogStatus()).toBe("Deleting…");
    await user.keyboard("{Escape}");
    await user.click(btn("Cancel"));
    expect(screen.getByRole("dialog", { name: "Delete Ski week?" })).toBeInTheDocument();
    gate.resolve(new Response(null, { status: 204 }));
    await waitFor(() => expect(dialog() === null).toBe(true));
  });
});

describe("keyboard and views", () => {
  it("Escape on create closes the dialog and returns focus to the opener", async () => {
    const user = await openCreate();
    await user.keyboard("{Escape}");
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("New trip");
  });

  it("Escape on the delete confirm returns to the edit view without closing", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SKI]) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Delete trip…"));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Edit trip" })).toBeInTheDocument();
    expect(focusName()).toBe("Delete trip…");
    await user.keyboard("{Escape}");
    expect(dialog() === null).toBe(true);
    expect(focusName()).toBe("Edit Ski week");
  });
});

describe("onSubmit rejection", () => {
  it("shows the generic message and keeps the dialog open when onSubmit rejects", async () => {
    const user = userEvent.setup();
    const api: Api = { run: (call) => call(), pageDown: false, signInExpired: false, setNotice: () => undefined, email: null };
    render(
      <ApiContext.Provider value={api}>
        <MessageProvider setNotice={() => undefined} routeKey="r">
          <TripDialog onSubmit={() => Promise.reject(new Error("boom"))} onClose={() => undefined} />
        </MessageProvider>
      </ApiContext.Provider>,
    );
    fillTrip({ name: "X", start: "2027-02-01", end: "2027-02-02" });
    await user.click(btn("Create trip"));
    await waitFor(() => expect(alertLine()).toBe(failureText("generic")));
    expect(dialog() !== null).toBe(true);
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("X");
    expect(btn("Create trip").getAttribute("aria-disabled")).toBe(null);
  });
});

describe("session failures in the dialog", () => {
  it("session_expired on a submitted create keeps the typed input and Create trip enabled, with the sign-in text in the slot", async () => {
    const user = await openCreate({ "POST /api/trips": () => html(401) });
    fillTrip({ name: "Typed", start: "2027-02-01", end: "2027-02-02" });
    await user.click(btn("Create trip"));
    await waitFor(() => expect(alertLine()).toBe(MSG_SIGN_IN_AGAIN));
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    expect(screen.getByRole("dialog").contains(maybeBtn("Reload"))).toBe(false);
    expect(btn("Create trip").getAttribute("aria-disabled")).toBe(null);
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Typed");
    expect(btn("Cancel").getAttribute("aria-disabled")).toBe(null);
    await user.click(btn("Create trip"));
    await waitFor(() => expect(count("POST /api/trips")).toBe(2));
  });

  it("unauthenticated shows its own text in the slot and Save stays enabled", async () => {
    const { user } = mountTrips({
      "GET /api/trips": listOf([SKI]),
      "PUT /api/trips/2": () => json({ error: "unauthenticated" }, 401),
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(alertLine()).toBe("We couldn't confirm your sign-in. Reload the page to try again."));
    expect(btn("Save").getAttribute("aria-disabled")).toBe(null);
    expect(screen.getByRole("dialog").contains(maybeBtn("Reload"))).toBe(false);
  });

  it("session_expired on a submitted delete keeps the confirm view with Delete trip enabled and a second press sending a second request", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SKI]), "DELETE /api/trips/2": () => html(401) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await waitFor(() => expect(alertLine()).toBe(MSG_SIGN_IN_AGAIN));
    expect(screen.getByRole("dialog", { name: "Delete Ski week?" })).toBeInTheDocument();
    expect(btn("Delete trip").getAttribute("aria-disabled")).toBe(null);
    expect(btn("Cancel").getAttribute("aria-disabled")).toBe(null);
    await user.click(btn("Delete trip"));
    await waitFor(() => expect(count("DELETE /api/trips/2")).toBe(2));
  });

  it("after a session failure Delete trip… still opens the confirm view", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SKI]), "PUT /api/trips/2": () => html(401) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(alertLine()).toBe(MSG_SIGN_IN_AGAIN));
    expect(btn("Delete trip…").getAttribute("aria-disabled")).toBe(null);
    await user.click(btn("Delete trip…"));
    expect(screen.getByRole("dialog", { name: "Delete Ski week?" })).toBeInTheDocument();
  });
});
