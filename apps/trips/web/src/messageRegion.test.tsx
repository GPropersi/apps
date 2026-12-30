// App-level checks of the message store through the real screens. The store is captured by wrapping useMessages, so a
// test-only caller can say() (the trip callers move onto it in a later step).
import { act, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageStore } from "./messageStore";
import { alertLine, btn, dialog, html, listOf, mountTrips, notice, trip, viewOf } from "./tripsTestKit";

const held = vi.hoisted(() => ({ store: null as MessageStore | null }));

vi.mock("./messageStore", async (orig) => {
  const m = await orig<typeof import("./messageStore")>();
  return {
    ...m,
    useMessages: () => {
      const s = m.useMessages();
      held.store = s;
      return s;
    },
  };
});

const SKI = trip({ id: 2, name: "Ski week" });
const say = (t: string, from?: number) =>
  act(() => {
    held.store?.say(t, undefined, from);
  });
const region = () => Array.from(document.querySelectorAll(".notice p")).map((p) => p.textContent ?? "");

beforeEach(() => {
  held.store = null;
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("page message region", () => {
  it("renders on the trips list after the heading and goes away on a route change", async () => {
    mountTrips({ "GET /api/trips": listOf([SKI]) });
    await screen.findByText("Ski week");
    say("Kept the newer version of Ski week.");
    expect(region().join("|")).toBe("Kept the newer version of Ski week.");
    expect(notice()).toBe("Kept the newer version of Ski week.");
    act(() => {
      window.location.hash = "#/settings";
    });
    await waitFor(() => expect(region().length).toBe(0));
  });

  it("moves focus to the page heading when the last message is dismissed", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SKI]) });
    await screen.findByText("Ski week");
    say("Hello.");
    await user.click(btn("Dismiss: Hello."));
    expect(document.activeElement === screen.getByRole("heading", { name: "Your trips" })).toBe(true);
  });

  it("renders on the trip page after the trip head", async () => {
    mountTrips({ "GET /api/trips/2/view": viewOf(SKI) }, "#/trips/2");
    await screen.findByRole("heading", { name: "Ski week" });
    say("Saved.");
    expect(region().join("|")).toBe("Saved.");
    expect(document.querySelector(".triphead + .notices") !== null).toBe(true);
  });
});

describe("dialog slot through the app", () => {
  it("shows a say in the open dialog's slot only, then in the region after close, announced once", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SKI]) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    const key = held.store?.currentDialogKey() ?? -1;
    expect(key > 0).toBe(true);
    say("Saved Ski week.", key);
    expect(alertLine()).toBe("Saved Ski week.");
    expect(notice()).toBe("");
    expect(region().length).toBe(0);
    await user.click(btn("Cancel"));
    expect(dialog() === null).toBe(true);
    expect(region().join("|")).toBe("Saved Ski week.");
    expect(notice()).toBe("");
    say("Later.", key);
    expect(notice()).toBe("Later.");
    expect(region().join("|")).toBe("Saved Ski week.|Later.");
  });

  it("keeps TripDialog's single role=alert carrying the session-failure text", async () => {
    const { user } = mountTrips({ "GET /api/trips": listOf([SKI]), "PUT /api/trips/2": () => html(401) });
    await screen.findByText("Ski week");
    await user.click(btn("Edit Ski week"));
    await user.click(btn("Save"));
    await waitFor(() => expect(alertLine()).toBe("Your sign-in has expired. Sign in again in another tab, then try again."));
    expect(screen.getByRole("dialog").querySelectorAll('[role="alert"]').length).toBe(1);
  });
});
