import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiContext } from "./apiContext";
import type { Api } from "./apiContext";
import { failureText, MSG_UNAVAILABLE } from "./messages";
import { MessageProvider } from "./messageStore";
import { TripDialog } from "./TripDialog";
import {
  alertLine,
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
  rec,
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
    const intl = Intl as unknown as { supportedValuesOf?: unknown };
    const original = intl.supportedValuesOf;
    afterEach(() => {
      Object.defineProperty(Intl, "supportedValuesOf", { value: original, configurable: true, writable: true });
    });
    function stubSupported(value: unknown) {
      Object.defineProperty(Intl, "supportedValuesOf", { value, configurable: true, writable: true });
    }
    async function zoneValues(zone: string): Promise<string[]> {
      const { user } = mountTrips({ "GET /api/trips": listOf([trip({ id: 6, name: "Zoned", time_zone: zone })]) });
      await screen.findByText("Zoned");
      await user.click(btn("Edit Zoned"));
      const select = screen.getByLabelText("Time zone") as HTMLSelectElement;
      return Array.from(select.options).map((o) => o.value);
    }

    it("still offers a usable list when Intl.supportedValuesOf is absent", async () => {
      stubSupported(undefined);
      const values = await zoneValues("Mars/Olympus_Mons");
      expect(values[0]).toBe("Mars/Olympus_Mons");
      expect(values.includes("America/Denver")).toBe(true);
      expect(values.includes("UTC")).toBe(true);
    });

    it("still offers a usable list when Intl.supportedValuesOf throws", async () => {
      stubSupported(() => {
        throw new RangeError("unsupported");
      });
      const values = await zoneValues("Mars/Olympus_Mons");
      expect(values[0]).toBe("Mars/Olympus_Mons");
      expect(values.includes("Asia/Tokyo")).toBe(true);
    });

    it("lists a zone once when it is both required and common, required first", async () => {
      stubSupported(() => ["Europe/Paris", "Africa/Abidjan"]);
      const values = await zoneValues("Europe/Paris");
      expect(values[0]).toBe("Europe/Paris");
      expect(values.filter((v) => v === "Europe/Paris").length).toBe(1);
      expect(values.includes("Africa/Abidjan")).toBe(true);
      expect(new Set(values).size).toBe(values.length);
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
    ["dates_strand_items", "Some plans on this trip fall outside the new dates. Keep the old dates, or delete/move these plans once editing is available."],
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
    const api: Api = { run: (call) => call(), pageDown: false, pageFailure: null, setNotice: () => undefined };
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
  it("session_expired on a submitted create keeps the typed input, disables Create trip and focuses Reload", async () => {
    const user = await openCreate({ "POST /api/trips": () => html(401) });
    fillTrip({ name: "Typed", start: "2027-02-01", end: "2027-02-02" });
    await user.click(btn("Create trip"));
    await waitFor(() => expect(focusName()).toBe("Reload"));
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    expect(alertLine()).toBe("Your sign-in has expired. Reload the page to sign in again.");
    expect(btn("Create trip").getAttribute("aria-disabled")).toBe("true");
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Typed");
    const before = count("POST /api/trips");
    await user.click(btn("Create trip"));
    expect(count("POST /api/trips")).toBe(before);
    expect(btn("Cancel").getAttribute("aria-disabled")).toBe(null);
  });

  it("unauthenticated shows its own text with Reload and a disabled Save", async () => {
    const { user } = mountTrips({
      "GET /api/trips": listOf([SKI]),
      "PUT /api/trips/2": () => json({ error: "unauthenticated" }, 401),
    });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(alertLine()).toBe("We couldn't confirm your sign-in. Reload the page to try again."));
    expect(btn("Save").getAttribute("aria-disabled")).toBe("true");
    expect(focusName()).toBe("Reload");
  });

  it("session_expired on a submitted delete keeps the confirm view with Delete trip disabled and Reload focused", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SKI]), "DELETE /api/trips/2": () => html(401) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Delete trip…"));
    await user.click(btn("Delete trip"));
    await waitFor(() => expect(focusName()).toBe("Reload"));
    expect(screen.getByRole("dialog", { name: "Delete Ski week?" })).toBeInTheDocument();
    expect(btn("Delete trip").getAttribute("aria-disabled")).toBe("true");
    expect(alertLine()).toBe("Your sign-in has expired. Reload the page to sign in again.");
    expect(btn("Cancel").getAttribute("aria-disabled")).toBe(null);
    const before = rec.calls.length;
    await user.click(btn("Delete trip"));
    expect(rec.calls.length).toBe(before);
  });

  it("with the page down Delete trip… is aria-disabled and does not open the confirm view", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SKI]), "PUT /api/trips/2": () => html(401) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(focusName()).toBe("Reload"));
    expect(btn("Delete trip…").getAttribute("aria-disabled")).toBe("true");
    await user.click(btn("Delete trip…"));
    expect(screen.getByRole("dialog", { name: "Edit trip" })).toBeInTheDocument();
  });
});
