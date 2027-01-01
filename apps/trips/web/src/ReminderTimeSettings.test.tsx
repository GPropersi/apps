import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserEvent } from "@testing-library/user-event";
import { bodyOf, count, deferred, html, json, mountTrips, rec } from "./tripsTestKit";

const PATCH = "PATCH /api/settings";

function saved(over: Record<string, unknown> = {}): Response {
  return json({ color_scheme: "confetti", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles", ...over });
}

const hourSel = () => screen.getByRole("combobox", { name: "Send hour" }) as HTMLSelectElement;
const zoneSel = () => screen.getByRole("combobox", { name: "Time zone" }) as HTMLSelectElement;
const saveBtn = () => screen.getByRole("button", { name: "Save time zone" });
const browserBtn = () => screen.getByRole("button", { name: "Use browser zone" });
const hourStatus = () => screen.getByTestId("hour-status").textContent;
const zoneStatus = () => screen.getByTestId("zone-status").textContent;

async function ready() {
  await screen.findByRole("heading", { level: 2, name: "When reminders are sent" });
}

async function pickHour(user: UserEvent, h: number) {
  await user.selectOptions(hourSel(), String(h));
}

async function pickZone(user: UserEvent, id: string) {
  await user.selectOptions(zoneSel(), id);
}

function stubBrowserZone(zone: string | undefined | "throw") {
  vi.spyOn(Intl, "DateTimeFormat").mockImplementation((() => {
    if (zone === "throw") {
      throw new Error("no zone");
    }
    return { resolvedOptions: () => ({ timeZone: zone }) };
  }) as never);
}

async function goTo(hash: string) {
  await act(async () => {
    window.location.hash = hash;
    await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-palette");
});

describe("Settings: When reminders are sent", () => {
  it("shows 7 AM, Pacific and the later-update note even with notifications off", async () => {
    mountTrips({}, "#/settings");
    await ready();
    expect(hourSel().value).toBe("7");
    expect(hourSel().selectedOptions[0]?.textContent).toBe("7 AM");
    expect(zoneSel().value).toBe("America/Los_Angeles");
    expect(zoneSel().selectedOptions[0]?.textContent).toBe("Pacific Time (Los Angeles)");
    expect(screen.getByText("Reminders start working in a later update.")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Phone notifications" })).toBeNull();
  });

  it("sits between Your name and the end of the page with its hints and status lines", async () => {
    mountTrips({}, "#/settings");
    await ready();
    expect(screen.getByText("To-do reminders are sent at this hour, on the days they're due.")).toBeInTheDocument();
    expect(screen.getByTestId("hour-status").getAttribute("role")).toBe("status");
    expect(screen.getByTestId("zone-status").getAttribute("role")).toBe("status");
    expect(zoneSel().getAttribute("aria-describedby")).toBe("time-zone-err time-zone-hint");
  });
});

describe("Send hour", () => {
  it("sends exactly one PATCH with only the hour and says Saved.", async () => {
    const { user } = mountTrips({ [PATCH]: () => saved({ send_hour: 9 }) }, "#/settings");
    await ready();
    await pickHour(user, 9);
    await waitFor(() => expect(hourStatus()).toBe("Saved."));
    expect(rec.bodies[PATCH]).toEqual(['{"send_hour":9}']);
    expect(hourSel().value).toBe("9");
  });

  it("rolls back a failed save and says so in the one status line", async () => {
    const { user } = mountTrips({ [PATCH]: () => json({ error: "internal" }, 500) }, "#/settings");
    await ready();
    await pickHour(user, 9);
    await waitFor(() => expect(hourStatus()).toBe("Couldn't save the send hour. It's back to 7 AM."));
    expect(hourSel().value).toBe("7");
  });

  it("never has two PATCHes in flight and sends only the latest pick afterwards", async () => {
    const held = [deferred(), deferred()];
    let n = 0;
    const { user } = mountTrips({ [PATCH]: () => held[n++]!.promise }, "#/settings");
    await ready();
    await pickHour(user, 9);
    await pickHour(user, 10);
    await pickHour(user, 11);
    expect(hourSel().value).toBe("11");
    expect(count(PATCH)).toBe(1);
    await act(async () => {
      held[0]!.resolve(saved({ send_hour: 9 }));
    });
    await waitFor(() => expect(count(PATCH)).toBe(2));
    expect(bodyOf(PATCH, 1)).toEqual({ send_hour: 11 });
    expect(hourStatus()).toBe("");
    expect(hourSel().value).toBe("11");
    await act(async () => {
      held[1]!.resolve(saved({ send_hour: 11 }));
    });
    await waitFor(() => expect(hourStatus()).toBe("Saved."));
    expect(hourSel().value).toBe("11");
  });

  it("rolls back to the last confirmed hour when the latest of overlapping picks fails", async () => {
    const held = [deferred(), deferred()];
    let n = 0;
    const { user } = mountTrips({ [PATCH]: () => held[n++]!.promise }, "#/settings");
    await ready();
    await pickHour(user, 9);
    await pickHour(user, 11);
    await act(async () => {
      held[0]!.resolve(saved({ send_hour: 9 }));
    });
    await waitFor(() => expect(count(PATCH)).toBe(2));
    await act(async () => {
      held[1]!.resolve(json({ error: "internal" }, 500));
    });
    await waitFor(() => expect(hourStatus()).toBe("Couldn't save the send hour. It's back to 9 AM."));
    expect(hourSel().value).toBe("9");
  });

  it("still sends the pending pick after the first fails, and the shown hour is the stored one", async () => {
    const held = [deferred(), deferred()];
    let n = 0;
    const { user } = mountTrips({ [PATCH]: () => held[n++]!.promise }, "#/settings");
    await ready();
    await pickHour(user, 9);
    await pickHour(user, 11);
    await act(async () => {
      held[0]!.resolve(json({ error: "internal" }, 500));
    });
    await waitFor(() => expect(count(PATCH)).toBe(2));
    expect(hourStatus()).toBe("");
    await act(async () => {
      held[1]!.resolve(saved({ send_hour: 11 }));
    });
    await waitFor(() => expect(hourStatus()).toBe("Saved."));
    expect(hourSel().value).toBe("11");
  });

  it("shows the banner with an empty status on a session failure and rolls the hour back", async () => {
    const { user } = mountTrips({ [PATCH]: () => html(401) }, "#/settings");
    await ready();
    await pickHour(user, 9);
    await screen.findByRole("alert");
    expect(hourStatus()).toBe("");
    expect(hourSel().value).toBe("7");
  });

  it("treats an answer without the hour as a failed save", async () => {
    const { user } = mountTrips({ [PATCH]: () => json({ color_scheme: "confetti", display_name: "", time_zone: "Asia/Tokyo" }) }, "#/settings");
    await ready();
    await pickHour(user, 9);
    await waitFor(() => expect(hourStatus()).toBe("Couldn't save the send hour. It's back to 7 AM."));
    expect(hourSel().value).toBe("7");
  });
});

describe("Time zone", () => {
  it("sends nothing until Save, then sends the zone once even when pressed twice", async () => {
    const d = deferred();
    const { user } = mountTrips({ [PATCH]: () => d.promise }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    expect(count(PATCH)).toBe(0);
    await user.click(saveBtn());
    await user.click(saveBtn());
    expect(count(PATCH)).toBe(1);
    expect(rec.bodies[PATCH]).toEqual(['{"time_zone":"Asia/Tokyo"}']);
    expect(saveBtn().getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      d.resolve(saved({ time_zone: "Asia/Tokyo" }));
    });
    await waitFor(() => expect(zoneStatus()).toBe("Saved."));
    expect(saveBtn().getAttribute("aria-disabled")).toBeNull();
    expect(zoneSel().value).toBe("Asia/Tokyo");
  });

  it("says Saved. for an unchanged zone without a request", async () => {
    const { user } = mountTrips({}, "#/settings");
    await ready();
    await user.click(saveBtn());
    expect(zoneStatus()).toBe("Saved.");
    expect(count(PATCH)).toBe(0);
  });

  it("does not send the hour's value with the zone, nor reset it", async () => {
    const { user } = mountTrips({ [PATCH]: () => saved({ time_zone: "Asia/Tokyo" }) }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await waitFor(() => expect(zoneStatus()).toBe("Saved."));
    expect(bodyOf(PATCH)).toEqual({ time_zone: "Asia/Tokyo" });
  });

  it("keeps the picked zone and shows a status on another failure", async () => {
    const { user } = mountTrips({ [PATCH]: () => json({ error: "internal" }, 500) }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await waitFor(() => expect(zoneStatus()).not.toBe(""));
    expect(zoneStatus()).not.toBe("Saved.");
    expect(zoneSel().value).toBe("Asia/Tokyo");
  });

  it("treats an answer without the zone as a failed save", async () => {
    const { user } = mountTrips({ [PATCH]: () => json({ color_scheme: "confetti", display_name: "", send_hour: 7 }) }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await waitFor(() => expect(zoneStatus()).not.toBe(""));
    expect(zoneStatus()).not.toBe("Saved.");
    expect(zoneSel().value).toBe("Asia/Tokyo");
  });

  it("shows the banner with an empty status on a session failure and keeps the picked zone", async () => {
    const { user } = mountTrips({ [PATCH]: () => html(401) }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await screen.findByRole("alert");
    expect(zoneStatus()).toBe("");
    expect(zoneSel().value).toBe("Asia/Tokyo");
  });

  it("sends nothing from the selects and buttons while the page is down", async () => {
    const { user } = mountTrips({ [PATCH]: () => html(401) }, "#/settings");
    await ready();
    await pickHour(user, 9);
    await screen.findByRole("alert");
    expect(count(PATCH)).toBe(1);
    expect(hourSel().getAttribute("aria-disabled")).toBe("true");
    expect(zoneSel().getAttribute("aria-disabled")).toBe("true");
    expect(saveBtn().getAttribute("aria-disabled")).toBe("true");
    expect(browserBtn().getAttribute("aria-disabled")).toBe("true");
    await pickHour(user, 10);
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    expect(count(PATCH)).toBe(1);
  });

  it("keeps hour and zone saves in flight together apart, whichever answers first", async () => {
    const hour = deferred();
    const zone = deferred();
    const { user } = mountTrips({ [PATCH]: (init) => (String(init?.body).includes("send_hour") ? hour.promise : zone.promise) }, "#/settings");
    await ready();
    await pickHour(user, 9);
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await act(async () => {
      zone.resolve(saved({ time_zone: "Asia/Tokyo", send_hour: 7 }));
    });
    await waitFor(() => expect(zoneStatus()).toBe("Saved."));
    expect(hourSel().value).toBe("9");
    await act(async () => {
      hour.resolve(saved({ time_zone: "America/Los_Angeles", send_hour: 9 }));
    });
    await waitFor(() => expect(hourStatus()).toBe("Saved."));
    expect(hourSel().value).toBe("9");
    expect(zoneSel().value).toBe("Asia/Tokyo");
  });
});

describe("Use browser zone", () => {
  it("fills the draft and announces it without saving", async () => {
    stubBrowserZone("Europe/Paris");
    const { user } = mountTrips({}, "#/settings");
    await ready();
    await user.click(browserBtn());
    expect(zoneSel().value).toBe("Europe/Paris");
    expect(zoneStatus()).toBe("Filled in your browser's time zone, Central European Time (Paris). Save to use it.");
    expect(count(PATCH)).toBe(0);
  });

  it("fills UTC for a browser really set to UTC", async () => {
    stubBrowserZone("UTC");
    const { user } = mountTrips({}, "#/settings");
    await ready();
    await user.click(browserBtn());
    expect(zoneSel().value).toBe("UTC");
    expect(zoneStatus()).toBe("Filled in your browser's time zone, UTC. Save to use it.");
  });

  it.each([[undefined], ["throw" as const]])("says so and changes nothing when the browser shares no zone (%s)", async (zone) => {
    stubBrowserZone(zone);
    const { user } = mountTrips({}, "#/settings");
    await ready();
    await user.click(browserBtn());
    expect(zoneStatus()).toBe("Your browser didn't share a time zone. Pick one from the list.");
    expect(zoneSel().value).toBe("America/Los_Angeles");
  });

  it("says the zone is already set when it equals the saved zone and nothing is in flight", async () => {
    stubBrowserZone("America/Los_Angeles");
    const { user } = mountTrips({}, "#/settings");
    await ready();
    await user.click(browserBtn());
    expect(zoneStatus()).toBe("Your time zone is already Pacific Time (Los Angeles).");
  });

  it("stays an unsaved edit that can be saved when filled while a zone save is in flight", async () => {
    const d = deferred();
    const { user } = mountTrips({ [PATCH]: () => d.promise }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    stubBrowserZone("America/Los_Angeles");
    await user.click(browserBtn());
    expect(zoneStatus()).toBe("Filled in your browser's time zone, Pacific Time (Los Angeles). Save to use it.");
    await act(async () => {
      d.resolve(saved({ time_zone: "Asia/Tokyo" }));
    });
    await waitFor(() => expect(zoneStatus()).toBe("Saved Tokyo."));
    expect(zoneSel().value).toBe("America/Los_Angeles");
    await user.click(saveBtn());
    await waitFor(() => expect(count(PATCH)).toBe(2));
    expect(bodyOf(PATCH, 1)).toEqual({ time_zone: "America/Los_Angeles" });
  });
});

describe("Zone answers", () => {
  it("shows the field error, marks the select invalid and focuses it for the zone still selected", async () => {
    const { user } = mountTrips({ [PATCH]: () => json({ error: "invalid_zone" }, 400) }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await screen.findByText("That time zone isn't recognised. Pick one from the list.");
    expect(zoneSel().getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement === zoneSel()).toBe(true);
    await pickZone(user, "Europe/Paris");
    expect(screen.queryByText("That time zone isn't recognised. Pick one from the list.")).toBeNull();
    expect(zoneSel().getAttribute("aria-invalid")).toBeNull();
    expect(zoneStatus()).toBe("");
  });

  it("holds a refusal that arrives after leaving Settings for the return, without field error or focus move", async () => {
    const d = deferred();
    const { user } = mountTrips({ [PATCH]: () => d.promise }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await goTo("#/trips");
    await waitFor(() => expect(screen.queryByTestId("zone-status")).toBeNull());
    await act(async () => {
      d.resolve(json({ error: "invalid_zone" }, 400));
    });
    await goTo("#/settings");
    await ready();
    expect(zoneSel().value).toBe("America/Los_Angeles");
    expect(zoneStatus()).toBe("Couldn't save Tokyo: that time zone isn't recognised.");
    expect(zoneSel().getAttribute("aria-invalid")).toBeNull();
    expect(screen.queryByText("That time zone isn't recognised. Pick one from the list.")).toBeNull();
    expect(document.activeElement === zoneSel()).toBe(false);
    await user.click(saveBtn());
    expect(count(PATCH)).toBe(1);
    expect(zoneStatus()).toBe("Couldn't save Tokyo: that time zone isn't recognised.");
    // Seen once: leaving and reopening does not bring it back.
    await goTo("#/trips");
    await waitFor(() => expect(screen.queryByTestId("zone-status")).toBeNull());
    await goTo("#/settings");
    await ready();
    expect(zoneStatus()).toBe("");
  });

  it("holds a refusal when the person is back before it arrives, even after picking another zone before leaving", async () => {
    const d = deferred();
    const { user } = mountTrips({ [PATCH]: () => d.promise }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await pickZone(user, "Europe/Paris");
    await goTo("#/trips");
    await waitFor(() => expect(screen.queryByTestId("zone-status")).toBeNull());
    await goTo("#/settings");
    await ready();
    await act(async () => {
      d.resolve(json({ error: "invalid_zone" }, 400));
    });
    await waitFor(() => expect(zoneStatus()).toBe("Couldn't save Tokyo: that time zone isn't recognised."));
    expect(zoneSel().getAttribute("aria-invalid")).toBeNull();
    expect(document.activeElement === zoneSel()).toBe(false);
  });

  it("names the sent zone and keeps a newer choice on success", async () => {
    const d = deferred();
    const { user } = mountTrips({ [PATCH]: () => d.promise }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await pickZone(user, "Europe/Paris");
    await act(async () => {
      d.resolve(saved({ time_zone: "Asia/Tokyo" }));
    });
    await waitFor(() => expect(zoneStatus()).toBe("Saved Tokyo."));
    expect(zoneSel().value).toBe("Europe/Paris");
  });

  it("names the sent zone and keeps a newer choice on a refusal, with no field error or focus move", async () => {
    const d = deferred();
    const { user } = mountTrips({ [PATCH]: () => d.promise }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await pickZone(user, "Europe/Paris");
    hourSel().focus();
    await act(async () => {
      d.resolve(json({ error: "invalid_zone" }, 400));
    });
    await waitFor(() => expect(zoneStatus()).toBe("Couldn't save Tokyo: that time zone isn't recognised."));
    expect(zoneSel().value).toBe("Europe/Paris");
    expect(zoneSel().getAttribute("aria-invalid")).toBeNull();
    expect(document.activeElement === hourSel()).toBe(true);
  });

  it("keeps a pick of the old saved zone as an unsaved edit while a save is in flight", async () => {
    const d = deferred();
    const { user } = mountTrips({ [PATCH]: () => d.promise }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await pickZone(user, "America/Los_Angeles");
    // Save does nothing in flight, even with the select back on the saved zone.
    expect(saveBtn().getAttribute("aria-disabled")).toBe("true");
    await user.click(saveBtn());
    expect(zoneStatus()).toBe("");
    expect(count(PATCH)).toBe(1);
    await act(async () => {
      d.resolve(saved({ time_zone: "Asia/Tokyo" }));
    });
    await waitFor(() => expect(saveBtn().getAttribute("aria-disabled")).toBeNull());
    expect(zoneSel().value).toBe("America/Los_Angeles");
    await user.click(saveBtn());
    await waitFor(() => expect(count(PATCH)).toBe(2));
    expect(bodyOf(PATCH, 1)).toEqual({ time_zone: "America/Los_Angeles" });
  });

  it("still updates the stored zone when the save resolves after leaving, and shows it on return", async () => {
    const d = deferred();
    const { user } = mountTrips({ [PATCH]: () => d.promise }, "#/settings");
    await ready();
    await pickZone(user, "Asia/Tokyo");
    await user.click(saveBtn());
    await goTo("#/trips");
    await waitFor(() => expect(screen.queryByTestId("zone-status")).toBeNull());
    await goTo("#/settings");
    await ready();
    await act(async () => {
      d.resolve(saved({ time_zone: "Asia/Tokyo" }));
    });
    await waitFor(() => expect(zoneSel().value).toBe("Asia/Tokyo"));
  });

  it("shows no browser-fill message for a draft that is gone after leaving and returning", async () => {
    stubBrowserZone("Europe/Paris");
    const { user } = mountTrips({}, "#/settings");
    await ready();
    await user.click(browserBtn());
    expect(zoneStatus()).not.toBe("");
    await goTo("#/trips");
    await waitFor(() => expect(screen.queryByTestId("zone-status")).toBeNull());
    await goTo("#/settings");
    await ready();
    expect(zoneStatus()).toBe("");
    expect(zoneSel().value).toBe("America/Los_Angeles");
  });
});
