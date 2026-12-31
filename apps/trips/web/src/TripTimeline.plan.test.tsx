import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Idea, Item } from "./api";
import {
  addedToPlanText,
  failureText,
  itemChangedElsewhereRefreshFailedText,
  itemRefreshFailedText,
  MSG_IDEA_CHANGED,
  MSG_LOST_REASON,
  MSG_PLAN_ALREADY_REMOVED,
  MSG_SIGN_IN_AGAIN,
  MSG_VIEW_ONLY,
  MSG_VIEW_ONLY_REASON,
  restoredText,
  stillInPlanText,
  undoUnavailableText,
} from "./messages";
import {
  alertLine,
  bodyOf,
  btn,
  count,
  deferred,
  dialog,
  dlgBtn,
  focusName,
  html,
  ideaFx,
  itemBody,
  json,
  maybeBtn,
  mountTrips,
  notice,
  planItem,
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
const ADD = (id: number) => `POST /api/trips/1/ideas/${id}/add-to-plan`;
const UNDO = (id: number) => `POST /api/trips/1/items/${id}/undo-add-to-plan`;
const WALK = planItem({ id: 1, title: "Walk", start_date: "2027-06-05", version: 2 });
const ANYTIME = ideaFx({ id: 10, title: "Pastel de nata", note: "", day: null, version: 5, author_email: "alex@example.com" });
const ON_DAY = ideaFx({ id: 11, title: "Fado night", day: "2027-06-06", version: 2, author_email: "alex@example.com" });
const NEW_ITEM = planItem({ id: 50, title: "Fado night", start_date: "2027-06-06", version: 1 });
const PICKED_ITEM = planItem({ id: 51, title: "Pastel de nata", start_date: "2027-06-06", version: 1 });
const FIRST_DAY_ITEM = planItem({ id: 52, title: "Pastel de nata", start_date: "2027-06-05", version: 1 });

type Role = "owner" | "editor" | "viewer";

function server(ideas: Idea[], role: Role = "owner", items: Item[] = [WALK]) {
  const s = { ideas: [...ideas], items: [...items], role };
  const view = () => viewJson({ trip: { ...LISBON, role: s.role }, items: [...s.items], types: [], ideas: [...s.ideas] });
  return { s, view };
}

async function mountPlan(routes: Routes) {
  const m = mountTrips(routes, "#/trips/1");
  await screen.findByRole("heading", { level: 2, name: "Lisbon" });
  await screen.findByRole("button", { name: "Add idea to Anytime" });
  return m;
}

const flushAll = () => act(() => new Promise<void>((r) => setTimeout(r, 0)));
const region = () => Array.from(document.querySelectorAll(".notice p")).map((p) => p.textContent ?? "");
const planBtn = (title: string) => btn(`Add to plan: ${title}`);
const undoBtn = () => document.querySelector<HTMLElement>("section.notices button.primary");
const statusLine = () => document.querySelector('main [role="status"]:not([data-testid="app-notice"])')?.textContent ?? "MISSING";
const onScreenTitles = () => Array.from(document.querySelectorAll("li.idea .t")).map((e) => e.textContent ?? "");
const hasPlan = (title: string) => Array.from(document.querySelectorAll("li h4")).some((e) => (e.textContent ?? "").includes(title));

describe("who sees Add to plan", () => {
  it("a viewer never sees the button, an editor and an owner do", async () => {
    const v = server([ANYTIME], "viewer");
    mountTrips({ [VIEW]: v.view }, "#/trips/1");
    await screen.findByRole("heading", { level: 2, name: "Lisbon" });
    await screen.findByRole("button", { name: "Add idea to Anytime" });
    expect(maybeBtn("Add to plan: Pastel de nata") === null).toBe(true);
    cleanup();
    const e = server([ANYTIME], "editor");
    await mountPlan({ [VIEW]: e.view });
    expect(maybeBtn("Add to plan: Pastel de nata") !== null).toBe(true);
  });
});

describe("direct conversion of an idea on a day", () => {
  it("sends only the version, swaps idea for plan, posts the message once with Undo", async () => {
    const { s, view } = server([ON_DAY]);
    const { user } = await mountPlan({
      [VIEW]: view,
      [ADD(11)]: () => {
        s.ideas = [];
        s.items = [WALK, NEW_ITEM];
        return itemBody(NEW_ITEM, 201);
      },
    });
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Fado night", 2)));
    expect(JSON.stringify(bodyOf(ADD(11)))).toBe(JSON.stringify({ version: 2, start_date: null, slot: null }));
    expect(onScreenTitles().includes("Fado night")).toBe(false);
    expect(hasPlan("Fado night")).toBe(true);
    await flushAll();
    expect(region().filter((t) => t === addedToPlanText("Fado night", 2)).length).toBe(1);
    expect(undoBtn()?.textContent).toBe("Undo");
    expect(count(VIEW)).toBe(2);
  });

  it("a second tap while the first is in flight sends nothing", async () => {
    const { s, view } = server([ON_DAY]);
    const gate = deferred();
    const { user } = await mountPlan({
      [VIEW]: view,
      [ADD(11)]: async () => {
        await gate.promise;
        s.ideas = [];
        s.items = [WALK, NEW_ITEM];
        return itemBody(NEW_ITEM, 201);
      },
    });
    await user.click(planBtn("Fado night"));
    expect(planBtn("Fado night").getAttribute("aria-disabled")).toBe("true");
    await user.click(planBtn("Fado night"));
    expect(count(ADD(11))).toBe(1);
    expect(statusLine()).toBe("Adding…");
    gate.resolve(new Response(null));
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Fado night", 2)));
    expect(count(ADD(11))).toBe(1);
  });

  it("a failed conversion keeps the idea and the button usable", async () => {
    const { view } = server([ON_DAY]);
    const { user } = await mountPlan({ [VIEW]: view, [ADD(11)]: () => json({ error: "too_many_items" }, 409) });
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(notice()).toBe(failureText("too_many_items")));
    expect(onScreenTitles().includes("Fado night")).toBe(true);
    expect(planBtn("Fado night").getAttribute("aria-disabled")).toBe(null);
    expect(undoBtn() === null).toBe(true);
  });

  it("a stale idea says it changed and refetches", async () => {
    const { view } = server([ON_DAY]);
    const { user } = await mountPlan({ [VIEW]: view, [ADD(11)]: () => json({ error: "item_gone" }, 410) });
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(notice()).toBe(MSG_IDEA_CHANGED));
    await waitFor(() => expect(count(VIEW)).toBe(2));
  });

  it("sends nothing while the page is down", async () => {
    let down = false;
    const { view } = server([ON_DAY]);
    const { user } = await mountPlan({
      [VIEW]: () => (down ? html(401) : view()),
      "PUT /api/trips/1/ideas/11": () => json({ idea: { ...ON_DAY, title: "X", version: 3 } }),
    });
    await user.click(btn("Edit idea Fado night"));
    fireEvent.change(screen.getByLabelText("Idea"), { target: { value: "X" } });
    down = true;
    await user.click(dlgBtn("Save"));
    await waitFor(() => expect(btn("Add to plan: X").getAttribute("aria-disabled")).toBe("true"));
    await act(async () => {
      fireEvent.click(btn("Add to plan: X"));
    });
    expect(count(ADD(11))).toBe(0);
    expect(dialog() === null).toBe(true);
  });

  it("a failed refetch keeps the patched view, offers Try again and posts Added once", async () => {
    const { s, view } = server([ON_DAY]);
    let added = false;
    const { user } = await mountPlan({
      [VIEW]: () => (added ? json({ error: "generic" }, 500) : view()),
      [ADD(11)]: () => {
        added = true;
        s.ideas = [];
        s.items = [WALK, NEW_ITEM];
        return itemBody(NEW_ITEM, 201);
      },
    });
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(statusLine()).toBe(itemRefreshFailedText("Fado night")));
    expect(maybeBtn("Try again") !== null).toBe(true);
    expect(hasPlan("Fado night")).toBe(true);
    expect(region().filter((t) => t === addedToPlanText("Fado night", 2)).length).toBe(1);
  });

  it("role_denied: the reason is never in the page region, one announcement, view refetched", async () => {
    const s = { role: "owner" as Role };
    const { user } = await mountPlan({
      [VIEW]: () => viewJson({ trip: { ...LISBON, role: s.role }, items: [WALK], types: [], ideas: [ON_DAY] }),
      [ADD(11)]: () => {
        s.role = "viewer";
        return json({ error: "role_denied" }, 403);
      },
    });
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(count(VIEW) >= 2).toBe(true));
    await waitFor(() => expect(maybeBtn("Add to plan: Fado night") === null).toBe(true));
    expect(region().some((t) => t === MSG_VIEW_ONLY_REASON)).toBe(false);
    expect(region().filter((t) => t === MSG_VIEW_ONLY).length).toBe(1);
    expect(onScreenTitles().includes("Fado night")).toBe(true);
  });

  it("a pointer click on the button leaves focus on the day heading when the button went away, a keyboard click on Undo", async () => {
    const a = server([ON_DAY]);
    const { user } = await mountPlan({
      [VIEW]: a.view,
      [ADD(11)]: () => {
        a.s.ideas = [];
        a.s.items = [WALK, NEW_ITEM];
        return itemBody(NEW_ITEM, 201);
      },
    });
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Fado night", 2)));
    await waitFor(() => expect(document.activeElement?.tagName === "H3").toBe(true));
    cleanup();
    const b = server([ON_DAY]);
    mountTrips(
      {
        [VIEW]: b.view,
        [ADD(11)]: () => {
          b.s.ideas = [];
          b.s.items = [WALK, NEW_ITEM];
          return itemBody(NEW_ITEM, 201);
        },
      },
      "#/trips/1",
    );
    await screen.findByRole("button", { name: "Add idea to Anytime" });
    const target = planBtn("Fado night");
    target.focus();
    await act(async () => {
      fireEvent.click(target, { detail: 0 });
    });
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Fado night", 2)));
    await waitFor(() => expect(document.activeElement === undoBtn()).toBe(true));
  });
});

describe("the picker for an Anytime idea", () => {
  it("opens with Day 1 and Any time, converts to the chosen day and part of day, posts with Undo", async () => {
    const { s, view } = server([ANYTIME]);
    const { user } = await mountPlan({
      [VIEW]: view,
      [ADD(10)]: () => {
        s.ideas = [];
        s.items = [WALK, PICKED_ITEM];
        return itemBody(PICKED_ITEM, 201);
      },
    });
    await user.click(planBtn("Pastel de nata"));
    expect(screen.getByRole("heading", { name: "Add “Pastel de nata” to the plan" }) !== null).toBe(true);
    const day = screen.getByLabelText("Day") as HTMLSelectElement;
    expect(day.value).toBe("2027-06-05");
    expect((within(dialog() as HTMLElement).getByRole("radio", { name: "Any time" }) as HTMLInputElement).checked).toBe(true);
    await user.selectOptions(day, "2027-06-06");
    await user.click(within(dialog() as HTMLElement).getByRole("radio", { name: "Morning" }));
    await user.click(dlgBtn("Add to plan"));
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Pastel de nata", 2)));
    expect(JSON.stringify(bodyOf(ADD(10)))).toBe(JSON.stringify({ version: 5, start_date: "2027-06-06", slot: "morning" }));
    expect(dialog() === null).toBe(true);
    expect(undoBtn()?.textContent).toBe("Undo");
    await flushAll();
    expect(region().filter((t) => t === addedToPlanText("Pastel de nata", 2)).length).toBe(1);
  });

  // The trip dates change under an open picker: the next GET /view and the failing add both see the new range.
  async function mountShifting(newRange: [string, string]) {
    let range: [string, string] = ["2027-06-05", "2027-06-07"];
    const { user } = await mountPlan({
      [VIEW]: () => viewJson({ trip: { ...LISBON, start_date: range[0], end_date: range[1] }, items: [], types: [], ideas: [ANYTIME] }),
      [ADD(10)]: () => {
        range = newRange;
        return json({ error: "outside_trip_dates" }, 400);
      },
      "GET /api/trips": () => json({ trips: [] }),
    });
    await user.click(planBtn("Pastel de nata"));
    return user;
  }
  const dayValues = () => Array.from((screen.getByLabelText("Day") as HTMLSelectElement).options).map((o) => o.value);

  it("outside_trip_dates: Day lists the new days, keeps the chosen day if it is still a trip day, keeps Part of day", async () => {
    const user = await mountShifting(["2027-06-06", "2027-06-08"]);
    await user.selectOptions(screen.getByLabelText("Day"), "2027-06-07");
    await user.click(within(dialog() as HTMLElement).getByRole("radio", { name: "Evening" }));
    await user.click(dlgBtn("Add to plan"));
    await waitFor(() => expect(alertLine()).toBe(failureText("outside_trip_dates")));
    await waitFor(() => expect(dayValues().join(",")).toBe("2027-06-06,2027-06-07,2027-06-08"));
    expect((screen.getByLabelText("Day") as HTMLSelectElement).value).toBe("2027-06-07");
    expect((within(dialog() as HTMLElement).getByRole("radio", { name: "Evening" }) as HTMLInputElement).checked).toBe(true);
  });

  it("outside_trip_dates: a chosen day that is gone falls back to the first day", async () => {
    const user = await mountShifting(["2027-06-05", "2027-06-06"]);
    await user.selectOptions(screen.getByLabelText("Day"), "2027-06-07");
    await user.click(dlgBtn("Add to plan"));
    await waitFor(() => expect(dayValues().join(",")).toBe("2027-06-05,2027-06-06"));
    expect((screen.getByLabelText("Day") as HTMLSelectElement).value).toBe("2027-06-05");
    expect(dialog() !== null).toBe(true);
  });

  it("outside_trip_dates: untouched choices still close without a discard prompt after the dates changed", async () => {
    const user = await mountShifting(["2027-06-06", "2027-06-08"]);
    await user.click(dlgBtn("Add to plan"));
    await waitFor(() => expect(dayValues().join(",")).toBe("2027-06-06,2027-06-07,2027-06-08"));
    await user.click(dlgBtn("Cancel"));
    expect(maybeBtn("Discard") === null).toBe(true);
    expect(dialog() === null).toBe(true);
  });

  it("a double tap on the submit button sends one request", async () => {
    const { s, view } = server([ANYTIME]);
    const gate = deferred();
    await mountPlan({
      [VIEW]: view,
      [ADD(10)]: async () => {
        await gate.promise;
        s.ideas = [];
        s.items = [WALK, FIRST_DAY_ITEM];
        return itemBody(FIRST_DAY_ITEM, 201);
      },
    });
    await act(async () => {
      fireEvent.click(planBtn("Pastel de nata"), { detail: 1 });
    });
    await act(async () => {
      fireEvent.click(dlgBtn("Add to plan"), { detail: 1 });
      fireEvent.click(dlgBtn("Add to plan"), { detail: 1 });
    });
    expect(count(ADD(10))).toBe(1);
    gate.resolve(new Response(null));
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Pastel de nata", 1)));
    expect(count(ADD(10))).toBe(1);
  });

  it("role_denied shows the reason in the alert slot and refetches the view", async () => {
    const s = { role: "owner" as Role };
    const { user } = await mountPlan({
      [VIEW]: () => viewJson({ trip: { ...LISBON, role: s.role }, items: [], types: [], ideas: [ANYTIME] }),
      [ADD(10)]: () => {
        s.role = "viewer";
        return json({ error: "role_denied" }, 403);
      },
    });
    await user.click(planBtn("Pastel de nata"));
    await user.click(dlgBtn("Add to plan"));
    await waitFor(() => expect(alertLine()).toBe(MSG_VIEW_ONLY_REASON));
    await waitFor(() => expect(count(VIEW) >= 3).toBe(true));
    expect(dialog() !== null).toBe(true);
    expect(region().some((t) => t === MSG_VIEW_ONLY_REASON)).toBe(false);
  });

  it("trip_not_found records the trip lost in the dialog; closing goes to the trips list", async () => {
    const { view } = server([ANYTIME]);
    const { user } = await mountPlan({
      [VIEW]: view,
      [ADD(10)]: () => json({ error: "trip_not_found" }, 404),
      "GET /api/trips": () => json({ trips: [] }),
    });
    await user.click(planBtn("Pastel de nata"));
    await user.click(dlgBtn("Add to plan"));
    await waitFor(() => expect(alertLine()).toBe(MSG_LOST_REASON));
    expect(dlgBtn("Add to plan").getAttribute("aria-disabled")).toBe("true");
    await user.click(dlgBtn("Close"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
  });

  it("an expired session keeps the dialog with the sign-in text and a retry sends again", async () => {
    const { s, view } = server([ANYTIME]);
    let n = 0;
    const { user } = await mountPlan({
      [VIEW]: view,
      [ADD(10)]: () => {
        if (++n === 1) {
          return html(401);
        }
        s.ideas = [];
        s.items = [WALK, FIRST_DAY_ITEM];
        return itemBody(FIRST_DAY_ITEM, 201);
      },
    });
    await user.click(planBtn("Pastel de nata"));
    await user.click(dlgBtn("Add to plan"));
    await waitFor(() => expect(alertLine()).toBe(MSG_SIGN_IN_AGAIN));
    expect(dialog() !== null).toBe(true);
    await user.click(dlgBtn("Add to plan"));
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Pastel de nata", 1)));
    expect(count(ADD(10))).toBe(2);
  });

  it("a stale idea closes the picker and says so", async () => {
    const { view } = server([ANYTIME]);
    const { user } = await mountPlan({ [VIEW]: view, [ADD(10)]: () => json({ error: "version_conflict", current: ANYTIME }, 409) });
    await user.click(planBtn("Pastel de nata"));
    await user.click(dlgBtn("Add to plan"));
    await waitFor(() => expect(notice()).toBe(MSG_IDEA_CHANGED));
    expect(dialog() === null).toBe(true);
  });

  it("Cancel with a changed choice asks before discarding; with none it just closes", async () => {
    const { view } = server([ANYTIME]);
    const { user } = await mountPlan({ [VIEW]: view });
    await user.click(planBtn("Pastel de nata"));
    await user.click(dlgBtn("Cancel"));
    expect(dialog() === null).toBe(true);
    await user.click(planBtn("Pastel de nata"));
    await user.click(within(dialog() as HTMLElement).getByRole("radio", { name: "Morning" }));
    await user.keyboard("{Escape}");
    expect(maybeBtn("Discard") !== null).toBe(true);
    await user.click(btn("Discard"));
    expect(dialog() === null).toBe(true);
    expect(count(ADD(10))).toBe(0);
  });

  it("pointer: focus returns to the Anytime heading; keyboard: focus goes to Undo", async () => {
    const a = server([ANYTIME]);
    const routes = (x: ReturnType<typeof server>): Routes => ({
      [VIEW]: x.view,
      [ADD(10)]: () => {
        x.s.ideas = [];
        x.s.items = [WALK, FIRST_DAY_ITEM];
        return itemBody(FIRST_DAY_ITEM, 201);
      },
    });
    const { user } = await mountPlan(routes(a));
    await user.click(planBtn("Pastel de nata"));
    await user.click(dlgBtn("Add to plan"));
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Pastel de nata", 1)));
    await waitFor(() => expect(focusName().startsWith("Anytime")).toBe(true));
    cleanup();
    const b = server([ANYTIME]);
    mountTrips(routes(b), "#/trips/1");
    await screen.findByRole("button", { name: "Add idea to Anytime" });
    await act(async () => {
      fireEvent.click(planBtn("Pastel de nata"), { detail: 0 });
    });
    await act(async () => {
      fireEvent.click(dlgBtn("Add to plan"), { detail: 0 });
    });
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Pastel de nata", 1)));
    await waitFor(() => expect(document.activeElement === undoBtn()).toBe(true));
  });
});

describe("Undo", () => {
  function converted() {
    const sv = server([ON_DAY]);
    // What GET /view answers once the conversion (or the Undo) has happened; null keeps the server's own view.
    const flags = { added: false, undone: false, afterAdd: null as null | (() => Response), afterUndo: null as null | (() => Response) };
    const routes: Routes = {
      [VIEW]: () => {
        if (flags.undone && flags.afterUndo !== null) {
          return flags.afterUndo();
        }
        return flags.added && flags.afterAdd !== null ? flags.afterAdd() : sv.view();
      },
      [ADD(11)]: () => {
        flags.added = true;
        sv.s.ideas = [];
        sv.s.items = [WALK, NEW_ITEM];
        return itemBody(NEW_ITEM, 201);
      },
    };
    return { sv, routes, flags };
  }
  const addFado = async (user: { click: (e: Element) => Promise<void> }) => {
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Fado night", 2)));
    await flushAll();
  };

  it("restores the idea, removes the plan, posts Restored and moves focus to the idea's day", async () => {
    const { sv, routes } = converted();
    routes[UNDO(50)] = () => {
      sv.s.ideas = [ON_DAY];
      sv.s.items = [WALK];
      return json({ idea: ON_DAY });
    };
    const { user } = await mountPlan(routes);
    await addFado(user);
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(notice()).toBe(restoredText("Fado night")));
    expect(hasPlan("Fado night")).toBe(false);
    expect(onScreenTitles().includes("Fado night")).toBe(true);
    await waitFor(() => expect(document.activeElement?.tagName === "H3").toBe(true));
  });

  it("works while another message is showing", async () => {
    const { sv, routes } = converted();
    routes[UNDO(50)] = () => {
      sv.s.ideas = [ON_DAY];
      sv.s.items = [WALK];
      return json({ idea: ON_DAY });
    };
    const { user } = await mountPlan(routes);
    await addFado(user);
    await user.click(btn("Add idea to Anytime"));
    await user.click(dlgBtn("Cancel"));
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(region().includes(restoredText("Fado night"))).toBe(true));
  });

  it("undo_unavailable says the plan stays, with no new Undo", async () => {
    const { routes } = converted();
    routes[UNDO(50)] = () => json({ error: "undo_unavailable" }, 409);
    const { user } = await mountPlan(routes);
    await addFado(user);
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(notice()).toBe(undoUnavailableText("Fado night")));
    expect(undoBtn() === null).toBe(true);
  });

  it("an already removed plan says so", async () => {
    const { routes } = converted();
    routes[UNDO(50)] = () => json({ error: "item_gone" }, 410);
    const { user } = await mountPlan(routes);
    await addFado(user);
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(notice()).toBe(MSG_PLAN_ALREADY_REMOVED));
  });

  it("a retryable failure posts one message with Undo again, focuses it, and a retry works", async () => {
    const { sv, routes } = converted();
    let n = 0;
    routes[UNDO(50)] = () => {
      if (++n === 1) {
        return json({ error: "unavailable" }, 503);
      }
      sv.s.ideas = [ON_DAY];
      sv.s.items = [WALK];
      return json({ idea: ON_DAY });
    };
    const { user } = await mountPlan(routes);
    await addFado(user);
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(notice()).toBe(stillInPlanText(failureText("unavailable"), "Fado night")));
    await flushAll();
    expect(region().filter((t) => t === stillInPlanText(failureText("unavailable"), "Fado night")).length).toBe(1);
    expect(undoBtn()?.textContent).toBe("Undo");
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(notice()).toBe(restoredText("Fado night")));
    expect(count(UNDO(50))).toBe(2);
  });

  it("with the sign-in expired Undo is still sent and a success clears the banner", async () => {
    const { sv, routes, flags } = converted();
    flags.afterAdd = () => html(401);
    routes[UNDO(50)] = () => {
      flags.afterAdd = null;
      sv.s.ideas = [ON_DAY];
      sv.s.items = [WALK];
      return json({ idea: ON_DAY });
    };
    const { user } = await mountPlan(routes);
    await addFado(user);
    await waitFor(() => expect(document.body.textContent?.includes("Your sign-in has expired.")).toBe(true));
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(count(UNDO(50))).toBe(1));
    await waitFor(() => expect(region().includes(restoredText("Fado night"))).toBe(true));
    expect(document.body.textContent?.includes("Your sign-in has expired.")).toBe(false);
  });

  it("with the identity unconfirmed Undo sends nothing and posts the state with Undo again", async () => {
    const { routes, flags } = converted();
    flags.afterAdd = () => json({ error: "unauthenticated" }, 401);
    const { user } = await mountPlan(routes);
    await addFado(user);
    await waitFor(() => expect(count(VIEW)).toBe(2));
    await waitFor(() => expect(document.body.textContent?.includes("We couldn't confirm your sign-in.")).toBe(true));
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(region().includes(stillInPlanText("", "Fado night"))).toBe(true));
    expect(count(UNDO(50))).toBe(0);
    expect(undoBtn()?.textContent).toBe("Undo");
  });

  it("an Undo with a dialog open at the time of the answer still posts to the page region", async () => {
    const { sv, routes } = converted();
    const gate = deferred();
    routes[UNDO(50)] = async () => {
      await gate.promise;
      sv.s.ideas = [ON_DAY];
      sv.s.items = [WALK];
      return json({ idea: ON_DAY });
    };
    const { user } = await mountPlan(routes);
    await addFado(user);
    await user.click(undoBtn() as HTMLElement);
    await user.click(btn("Add idea to Anytime"));
    gate.resolve(new Response(null));
    await waitFor(() => expect(region().includes(restoredText("Fado night"))).toBe(true));
    expect(dialog() !== null).toBe(true);
    expect(alertLine()).not.toBe(restoredText("Fado night"));
  });

  it("trip_not_found with a dialog open records the trip lost; closing goes to the trips list", async () => {
    const { routes } = converted();
    const gate = deferred();
    routes["GET /api/trips"] = () => json({ trips: [] });
    routes[UNDO(50)] = async () => {
      await gate.promise;
      return json({ error: "trip_not_found" }, 404);
    };
    const { user } = await mountPlan(routes);
    await addFado(user);
    await user.click(undoBtn() as HTMLElement);
    await user.click(btn("Add idea to Anytime"));
    gate.resolve(new Response(null));
    await waitFor(() => expect(alertLine()).toBe(MSG_LOST_REASON));
    expect(document.querySelector(".emptystate") === null).toBe(true);
    await user.click(dlgBtn("Close"));
    await waitFor(() => expect(window.location.hash).toBe("#/trips"));
  });

  it("role_denied: the reason is never in the page region, one announcement, the view is refetched", async () => {
    const { sv, routes } = converted();
    routes[UNDO(50)] = () => {
      sv.s.role = "viewer";
      return json({ error: "role_denied" }, 403);
    };
    const { user } = await mountPlan(routes);
    await addFado(user);
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(count(VIEW) >= 3).toBe(true));
    await waitFor(() => expect(maybeBtn("Edit idea Fado night") === null).toBe(true));
    expect(region().some((t) => t === MSG_VIEW_ONLY_REASON)).toBe(false);
    expect(region().filter((t) => t === MSG_VIEW_ONLY).length).toBe(1);
  });

  it("a stale-plan answer whose refetch fails keeps the view and offers Try again", async () => {
    const { routes, flags } = converted();
    flags.afterUndo = () => json({ error: "generic" }, 500);
    routes[UNDO(50)] = () => {
      flags.undone = true;
      return json({ error: "item_gone" }, 410);
    };
    const { user } = await mountPlan(routes);
    await addFado(user);
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(statusLine()).toBe(itemChangedElsewhereRefreshFailedText("Fado night")));
    expect(maybeBtn("Try again") !== null).toBe(true);
    expect(region().includes(MSG_PLAN_ALREADY_REMOVED)).toBe(true);
  });

  it("trip_not_found shows the gone block", async () => {
    const { routes } = converted();
    routes[UNDO(50)] = () => json({ error: "trip_not_found" }, 404);
    const { user } = await mountPlan(routes);
    await addFado(user);
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(document.querySelector(".emptystate") !== null).toBe(true));
  });

  it("a failed refetch after Undo keeps the patched view and shows Try again", async () => {
    const { sv, routes, flags } = converted();
    flags.afterUndo = () => json({ error: "generic" }, 500);
    routes[UNDO(50)] = () => {
      flags.undone = true;
      sv.s.ideas = [ON_DAY];
      sv.s.items = [WALK];
      return json({ idea: ON_DAY });
    };
    const { user } = await mountPlan(routes);
    await addFado(user);
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(statusLine()).toBe(itemRefreshFailedText("Fado night")));
    expect(onScreenTitles().includes("Fado night")).toBe(true);
    expect(region().filter((t) => t === restoredText("Fado night")).length).toBe(1);
  });
});

describe("more direct conversion failures", () => {
  it("a stale idea whose refetch fails keeps the view and offers Try again", async () => {
    const { view } = server([ON_DAY]);
    let failing = false;
    const { user } = await mountPlan({
      [VIEW]: () => (failing ? json({ error: "generic" }, 500) : view()),
      [ADD(11)]: () => {
        failing = true;
        return json({ error: "item_gone" }, 410);
      },
    });
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(statusLine()).toBe(itemChangedElsewhereRefreshFailedText("Fado night")));
    expect(maybeBtn("Try again") !== null).toBe(true);
    expect(onScreenTitles().includes("Fado night")).toBe(true);
  });

  it("role_denied whose refetch fails keeps the view and offers Try again", async () => {
    const { view } = server([ON_DAY]);
    let failing = false;
    const { user } = await mountPlan({
      [VIEW]: () => (failing ? json({ error: "generic" }, 500) : view()),
      [ADD(11)]: () => {
        failing = true;
        return json({ error: "role_denied" }, 403);
      },
    });
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(statusLine()).toBe(itemChangedElsewhereRefreshFailedText("Fado night")));
    expect(maybeBtn("Try again") !== null).toBe(true);
    expect(region().some((t) => t === MSG_VIEW_ONLY_REASON)).toBe(false);
  });

  it("a session failure shows the banner only and leaves the button disabled", async () => {
    const { view } = server([ON_DAY]);
    const { user } = await mountPlan({ [VIEW]: view, [ADD(11)]: () => html(401) });
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(document.body.textContent?.includes("Your sign-in has expired.")).toBe(true));
    await waitFor(() => expect(planBtn("Fado night").getAttribute("aria-disabled")).toBe("true"));
    expect(document.querySelectorAll(".notice").length).toBe(0);
    expect(count(ADD(11))).toBe(1);
  });

  it("a keyboard conversion does not take focus when the person has moved it elsewhere", async () => {
    const { s, view } = server([ON_DAY]);
    const gate = deferred();
    await mountPlan({
      [VIEW]: view,
      [ADD(11)]: async () => {
        await gate.promise;
        s.ideas = [];
        s.items = [WALK, NEW_ITEM];
        return itemBody(NEW_ITEM, 201);
      },
    });
    await act(async () => {
      fireEvent.click(planBtn("Fado night"), { detail: 0 });
    });
    const elsewhere = btn("Add idea to Anytime");
    elsewhere.focus();
    gate.resolve(new Response(null));
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Fado night", 2)));
    await waitFor(() => expect(count(VIEW)).toBe(2));
    await flushAll();
    expect(document.activeElement === elsewhere).toBe(true);
    expect(document.activeElement === undoBtn()).toBe(false);
  });
});

describe("leaving the page mid-request", () => {
  it("an Undo answering after unmount posts and refetches nothing", async () => {
    const sv = server([ON_DAY]);
    const gate = deferred();
    const { user } = await mountPlan({
      [VIEW]: sv.view,
      [ADD(11)]: () => {
        sv.s.ideas = [];
        sv.s.items = [WALK, NEW_ITEM];
        return itemBody(NEW_ITEM, 201);
      },
      [UNDO(50)]: async () => {
        await gate.promise;
        return json({ error: "role_denied" }, 403);
      },
    });
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(notice()).toBe(addedToPlanText("Fado night", 2)));
    await waitFor(() => expect(count(VIEW)).toBe(2));
    await flushAll();
    await user.click(undoBtn() as HTMLElement);
    await waitFor(() => expect(count(UNDO(50))).toBe(1));
    cleanup();
    gate.resolve(new Response(null));
    await flushAll();
    expect(count(VIEW)).toBe(2);
    expect(document.querySelectorAll(".notice").length).toBe(0);
  });

  it("a conversion answering after unmount posts and refetches nothing", async () => {
    const { view } = server([ON_DAY]);
    const gate = deferred();
    const { user } = await mountPlan({
      [VIEW]: view,
      [ADD(11)]: async () => {
        await gate.promise;
        return itemBody(NEW_ITEM, 201);
      },
    });
    await user.click(planBtn("Fado night"));
    await waitFor(() => expect(count(ADD(11))).toBe(1));
    cleanup();
    gate.resolve(new Response(null));
    await flushAll();
    expect(count(VIEW)).toBe(1);
    expect(document.querySelectorAll(".notice").length).toBe(0);
  });
});
