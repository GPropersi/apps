import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Birthday, Settings } from "./api";
import { DateHour } from "./DateHour";
import { failureText } from "./messages";
import { withEmptyShares, withNotes } from "./test-helpers";

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const EMAIL = "alex@example.com";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(withNotes(body)), { status, headers: { "Content-Type": "application/json" } });
}
const gone = () => new Response(null, { status: 204 });

const SETTINGS: Settings = {
  auto_remind: false,
  default_offsets: [7, 1],
  start_tab: "auto",
  list_view: "upcoming",
  calendar_zoom: "month",
  color_scheme: "confetti",
  send_hour: 7,
  time_zone: "America/Los_Angeles",
  default_ntfy: "main",
  ntfy: true,
  destinations: 2,
  stale_destinations: 0,
};

const KIND = { id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true };
function bd(id: number, name: string, over: Partial<Birthday> = {}): Birthday {
  return {
    id,
    name,
    month: 12,
    day: 25,
    year: null,
    yearly: true,
    is_mine: true,
    owner_email: EMAIL,
    reminder_offsets: [7],
    kind: KIND,
    owner_kind_name: "",
    kind_source: "owner",
    send_hour: null,
    ...over,
  };
}

let calls: string[] = [];
let bodies: string[] = [];

function mount(over: Routes = {}, birthday: Birthday = bd(1, "Sam Rivera")) {
  calls = [];
  bodies = [];
  const table: Routes = {
    ...withEmptyShares({}),
    "GET /api/me": () => json({ email: EMAIL, settings: SETTINGS }),
    "GET /api/birthdays": () => json({ birthdays: [birthday] }),
    "GET /api/kinds": () => json({ kinds: [{ ...KIND, date_count: 1 }] }),
    "GET /api/routing": () => json({ kind_rules: [], date_rules: [], setup_url: null }),
    "GET /api/notify/destinations": () => json({ destinations: [] }),
    [`GET /api/birthdays/${birthday.id}`]: () =>
      json({ birthday, shares: birthday.is_mine ? [] : undefined, gifts: [] }),
    ...over,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      if (key.endsWith("/send-hour") && init?.method === "PUT") {
        bodies.push(String(init.body));
      }
      const h = table[key];
      return Promise.resolve(h ? h(init) : new Response("<html></html>", { status: 404 }));
    }),
  );
  window.history.replaceState(null, "", `#/b/${birthday.id}`);
  return { user: userEvent.setup(), ...render(<App />) };
}

function gate() {
  let release: (r: Response) => void = () => undefined;
  const p = new Promise<Response>((res) => {
    release = res;
  });
  return { p, release: (r: Response) => release(r) };
}

const count = (key: string) => calls.filter((c) => c === key).length;
const PUT = "PUT /api/birthdays/1/send-hour";
const DEL = "DELETE /api/birthdays/1/send-hour";
const select = () => screen.getByRole("combobox", { name: "Send hour for this date" });
const isOpen = () => (document.querySelector("details.advanced") as HTMLDetailsElement).open;
const advSummary = () => screen.findByText("Advanced options");
const advDetails = async () => (await advSummary()).closest("details") as HTMLDetailsElement;
// Opens Advanced options when it is collapsed, then returns the hour block.
const hourBlock = async () => {
  const d = await advDetails();
  if (!d.open) {
    await userEvent.click(await advSummary());
  }
  return screen.findByRole("group", { name: "Send hour for this date" });
};
const chip = (g: HTMLElement) => g.querySelector(".chip")?.textContent ?? "";
const resetBtn = () => screen.queryByRole("button", { name: "Reset to default" });
const live = () => screen.getByTestId("detail-live");

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 16, 12, 0, 0));
  window.sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "#/");
});

describe("the per-date send hour", () => {
  it("Default shows the Follow Settings placeholder, the Default chip, no Reset", async () => {
    mount();
    const g = await hourBlock();
    expect(chip(g)).toBe("Default");
    expect((select() as HTMLSelectElement).value).toBe("");
    expect(select()).toHaveDisplayValue("Follow Settings (7 AM)");
    expect(resetBtn()).toBeNull();
    expect(document.getElementById("dt-hour-hint")).toHaveTextContent(
      "Default follows your send hour in Settings (7 AM).",
    );
  });

  it("a date loaded with send_hour 21 renders Custom at 9 PM", async () => {
    mount({}, bd(1, "Sam Rivera", { send_hour: 21 }));
    const g = await hourBlock();
    expect(chip(g)).toBe("Custom");
    expect((select() as HTMLSelectElement).value).toBe("21");
    expect(document.getElementById("rm-hint")).toHaveTextContent("Only you get these. Sent at 9pm Pacific.");
  });

  it("choosing 9 AM sends the PUT, shows Custom, Reset, the hint and announces", async () => {
    const { user } = mount({ [PUT]: () => json({ send_hour: 9 }) });
    const g = await hourBlock();
    await user.selectOptions(select(), "9");
    await waitFor(() => expect(chip(g)).toBe("Custom"));
    expect(bodies).toEqual(['{"send_hour":9}']);
    expect(resetBtn()).not.toBeNull();
    expect(document.getElementById("dt-hour-hint")).toHaveTextContent(
      "Only this date. Your send hour in Settings is 7 AM.",
    );
    expect(document.getElementById("rm-hint")).toHaveTextContent("Only you get these. Sent at 9am Pacific.");
    await waitFor(() => expect(live()).toHaveTextContent("Send hour for this date saved."));
    expect(screen.getByTestId("hour-status")).toHaveTextContent("");
  });

  it("picking the Settings hour still stores a Custom override", async () => {
    const { user } = mount({ [PUT]: (init) => json(JSON.parse(String(init?.body))) });
    const g = await hourBlock();
    await user.selectOptions(select(), "9");
    await waitFor(() => expect(chip(g)).toBe("Custom"));
    await user.selectOptions(select(), "7");
    await waitFor(() => expect(count(PUT)).toBe(2));
    expect(bodies[1]).toBe('{"send_hour":7}');
    await waitFor(() => expect((select() as HTMLSelectElement).value).toBe("7"));
    expect(chip(g)).toBe("Custom");
  });

  it("Reset sends DELETE, shows Default and focuses the select", async () => {
    const { user } = mount({ [DEL]: gone }, bd(1, "Sam Rivera", { send_hour: 9 }));
    const g = await hourBlock();
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await waitFor(() => expect(chip(g)).toBe("Default"));
    expect(count(DEL)).toBe(1);
    expect((select() as HTMLSelectElement).value).toBe("");
    expect(select()).toHaveFocus();
    expect(document.querySelector("details.advanced")).toHaveAttribute("open");
    await waitFor(() => expect(live()).toHaveTextContent("Send hour for this date is back to default."));
  });

  it("two quick changes leave the last one on the server and on screen", async () => {
    const first = gate();
    let n = 0;
    const { user } = mount({
      [PUT]: (init) => (++n === 1 ? first.p : json(JSON.parse(String(init?.body)))),
    });
    const g = await hourBlock();
    await user.selectOptions(select(), "9");
    await user.selectOptions(select(), "11");
    expect(select()).not.toHaveAttribute("aria-disabled");
    expect(screen.getByTestId("hour-status")).toHaveTextContent("Saving…");
    expect(screen.getByTestId("reminders-status")).toHaveTextContent("");
    first.release(json({ send_hour: 9 }));
    await waitFor(() => expect(count(PUT)).toBe(2));
    expect(bodies).toEqual(['{"send_hour":9}', '{"send_hour":11}']);
    await waitFor(() => expect(screen.getByTestId("hour-status")).toHaveTextContent(""));
    expect((select() as HTMLSelectElement).value).toBe("11");
    expect(chip(g)).toBe("Custom");
  });

  it("invalid_hour shows its text with aria-invalid and reverts", async () => {
    const { user } = mount({ [PUT]: () => json({ error: "invalid_hour" }, 400) });
    await hourBlock();
    await user.selectOptions(select(), "9");
    await waitFor(() => expect(select()).toHaveAttribute("aria-invalid", "true"));
    expect(screen.getByText("Pick an hour from the list.")).toBeInTheDocument();
    expect((select() as HTMLSelectElement).value).toBe("");
    expect(select()).toHaveAttribute("aria-describedby", "dt-hour-hint dt-hour-err");
    expect(select()).toHaveAccessibleDescription(/Pick an hour from the list\./);
  });

  it("other failures show the plain failure text, with no prefix", async () => {
    const { user } = mount({ [PUT]: () => json({}, 500) });
    await hourBlock();
    await user.selectOptions(select(), "9");
    await waitFor(() => expect(select()).toHaveAttribute("aria-invalid", "true"));
    expect(document.getElementById("dt-hour-err")?.textContent).toBe(failureText("generic"));
  });

  it("describes the select by the hint alone while no error shows", async () => {
    mount();
    await hourBlock();
    expect(select()).toHaveAttribute("aria-describedby", "dt-hour-hint");
  });

  it("an hour save settling after an offsets save keeps both on the detail", async () => {
    const first = gate();
    const { user } = mount({
      [PUT]: () => first.p,
      "PUT /api/birthdays/1/reminders": () => json({ offsets: [7, 0] }),
    });
    const g = await hourBlock();
    await user.selectOptions(select(), "9");
    await user.click(screen.getByRole("checkbox", { name: "On the day" }));
    await waitFor(() => expect(count("PUT /api/birthdays/1/reminders")).toBe(1));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: "On the day" })).toBeChecked());
    first.release(json({ send_hour: 9 }));
    await waitFor(() => expect(chip(g)).toBe("Custom"));
    expect(screen.getByRole("checkbox", { name: "On the day" })).toBeChecked();
    expect(document.getElementById("rm-hint")).toHaveTextContent("Sent at 9am Pacific.");
  });

  it("a change then a quick Reset ends Default on screen and on the server", async () => {
    const first = gate();
    const { user } = mount({ [PUT]: () => first.p, [DEL]: gone });
    const g = await hourBlock();
    await user.selectOptions(select(), "9");
    expect(resetBtn()).not.toBeNull();
    expect(resetBtn()).not.toHaveAttribute("aria-disabled");
    await user.click(resetBtn() as HTMLElement);
    first.release(json({ send_hour: 9 }));
    await waitFor(() => expect(count(DEL)).toBe(1));
    await waitFor(() => expect(chip(g)).toBe("Default"));
    expect(live()).toHaveTextContent("Send hour for this date is back to default.");
    expect(live().textContent).not.toContain("saved");
    expect((select() as HTMLSelectElement).value).toBe("");
  });

  it("a Reset then a change ends Custom", async () => {
    const first = gate();
    const { user } = mount({ [DEL]: () => first.p, [PUT]: () => json({ send_hour: 13 }) }, bd(1, "Sam Rivera", { send_hour: 9 }));
    const g = await hourBlock();
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await user.selectOptions(select(), "13");
    first.release(gone());
    await waitFor(() => expect(count(PUT)).toBe(1));
    await waitFor(() => expect(select()).toHaveValue("13"));
    expect(chip(g)).toBe("Custom");
  });

  it("a failed PUT drops the Reset queued behind it and reverts with the error", async () => {
    const first = gate();
    const { user } = mount({ [PUT]: () => first.p, [DEL]: gone }, bd(1, "Sam Rivera", { send_hour: 9 }));
    const g = await hourBlock();
    await user.selectOptions(select(), "13");
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    first.release(json({ error: "invalid_hour" }, 400));
    await waitFor(() => expect(select()).toHaveAttribute("aria-invalid", "true"));
    expect(count(DEL)).toBe(0);
    expect((select() as HTMLSelectElement).value).toBe("9");
    expect(chip(g)).toBe("Custom");
  });

  it("PUT 9 succeeds while PUT 11 is queued, then PUT 11 fails: the select shows 9, Custom", async () => {
    const first = gate();
    let n = 0;
    const { user } = mount({
      [PUT]: () => (++n === 1 ? first.p : json({ error: "invalid_hour" }, 400)),
    });
    const g = await hourBlock();
    await user.selectOptions(select(), "9");
    await user.selectOptions(select(), "11");
    first.release(json({ send_hour: 9 }));
    await waitFor(() => expect(select()).toHaveAttribute("aria-invalid", "true"));
    expect((select() as HTMLSelectElement).value).toBe("9");
    expect(chip(g)).toBe("Custom");
  });

  it("not_found on the PUT shows the not-found panel", async () => {
    const { user } = mount({ [PUT]: () => json({ error: "not_found" }, 404) });
    await hourBlock();
    await user.selectOptions(select(), "9");
    expect(await screen.findByText("That date isn't here.")).toBeInTheDocument();
  });

  it("not_found on the DELETE shows the not-found panel", async () => {
    const { user } = mount({ [DEL]: () => json({ error: "not_found" }, 404) }, bd(1, "Sam Rivera", { send_hour: 9 }));
    await hourBlock();
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(await screen.findByText("That date isn't here.")).toBeInTheDocument();
  });

  it("a recipient's hint gains the Sent at sentence", async () => {
    mount({}, bd(1, "Sam Rivera", { is_mine: false, owner_email: "pat@example.com", kind_source: "default" }));
    await hourBlock();
    expect(document.getElementById("rm-hint")).toHaveTextContent("Only you get these. Sent at 7am Pacific.");
  });
});

describe("Advanced options on the date page", () => {
  it("is collapsed when there is no custom hour", async () => {
    mount();
    const d = await advDetails();
    expect(d.open).toBe(false);
    expect(select()).not.toBeVisible();
  });

  it("is open on load when the date has a custom hour", async () => {
    mount({}, bd(1, "Sam Rivera", { send_hour: 21 }));
    const d = await advDetails();
    expect(d.open).toBe(true);
    expect(select()).toBeVisible();
  });

  it("stays open after Reset to default", async () => {
    const { user } = mount({ [DEL]: gone }, bd(1, "Sam Rivera", { send_hour: 9 }));
    await hourBlock();
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    await waitFor(() => expect(count(DEL)).toBe(1));
    expect((await advDetails()).open).toBe(true);
  });

  it("with no override picking the Settings hour sends a PUT and becomes Custom", async () => {
    const { user } = mount({ [PUT]: (init) => json(JSON.parse(String(init?.body))) });
    const g = await hourBlock();
    expect((select() as HTMLSelectElement).value).toBe("");
    await user.selectOptions(select(), "7");
    await waitFor(() => expect(chip(g)).toBe("Custom"));
    expect(bodies).toEqual(['{"send_hour":7}']);
  });

  it("choosing the placeholder sends DELETE like Reset, with the same announcement and focus", async () => {
    const { user } = mount({ [DEL]: gone }, bd(1, "Sam Rivera", { send_hour: 9 }));
    const g = await hourBlock();
    await user.selectOptions(select(), "");
    await waitFor(() => expect(chip(g)).toBe("Default"));
    expect(count(DEL)).toBe(1);
    expect((select() as HTMLSelectElement).value).toBe("");
    expect(select()).toHaveFocus();
    await waitFor(() => expect(live()).toHaveTextContent("Send hour for this date is back to default."));
  });

  it("a failure while collapsed re-opens it and moves focus to the select, on every failure", async () => {
    const first = gate();
    const second = gate();
    let n = 0;
    const { user } = mount({ [PUT]: () => (++n === 1 ? first.p : second.p) });
    await hourBlock();
    await user.selectOptions(select(), "9");
    const summary = await advSummary();
    await user.click(summary);
    expect((await advDetails()).open).toBe(false);
    summary.focus();
    await act(async () => {
      first.release(json({ error: "invalid_hour" }, 400));
    });
    await waitFor(() => expect(isOpen()).toBe(true));
    expect((await advDetails()).hasAttribute("open")).toBe(true);
    expect(screen.getByText("Pick an hour from the list.")).toBeVisible();
    expect(document.activeElement?.id).toBe("dt-hour");
    // second failure after re-collapse
    await user.selectOptions(select(), "11");
    await user.click(summary);
    expect((await advDetails()).open).toBe(false);
    await act(async () => {
      second.release(json({ error: "invalid_hour" }, 400));
    });
    await waitFor(() => expect(isOpen()).toBe(true));
  });

  it("a failure while already open does not move focus", async () => {
    const first = gate();
    const { user } = mount({ [PUT]: () => first.p });
    await hourBlock();
    await user.selectOptions(select(), "9");
    const summary = await advSummary();
    summary.focus();
    await act(async () => {
      first.release(json({ error: "invalid_hour" }, 400));
    });
    await waitFor(() => expect(select()).toHaveAttribute("aria-invalid", "true"));
    expect(document.activeElement?.id).not.toBe("dt-hour");
    expect(document.activeElement).toBe(summary);
  });

  it("a forced open does not steal focus the user moved outside the disclosure", async () => {
    const first = gate();
    const { user } = mount({ [PUT]: () => first.p });
    await hourBlock();
    await user.selectOptions(select(), "9");
    await user.click(await advSummary());
    const outside = screen.getAllByRole("checkbox")[0];
    outside.focus();
    await act(async () => {
      first.release(json({ error: "invalid_hour" }, 400));
    });
    await waitFor(() => expect(isOpen()).toBe(true));
    expect(document.activeElement).toBe(outside);
  });

  it("navigating from a custom hour to none shows the second collapsed", async () => {
    mount({
      "GET /api/birthdays": () => json({ birthdays: [bd(1, "Sam Rivera", { send_hour: 21 }), bd(2, "Pat Lee")] }),
      "GET /api/birthdays/2": () => json({ birthday: bd(2, "Pat Lee"), shares: [], gifts: [] }),
    }, bd(1, "Sam Rivera", { send_hour: 21 }));
    expect((await advDetails()).open).toBe(true);
    act(() => {
      window.location.hash = "#/b/2";
    });
    await waitFor(() => expect(screen.getByDisplayValue("Pat Lee")).toBeInTheDocument());
    expect((await advDetails()).open).toBe(false);
  });

  it("a passed date has no Advanced options", async () => {
    mount({}, bd(1, "Sam Rivera", { yearly: false, year: 2020 }));
    await screen.findByText("passed");
    expect(screen.queryByText("Advanced options")).toBeNull();
  });

  it("a recipient sees it collapsed, or open with a custom hour", async () => {
    const r = { is_mine: false, owner_email: "pat@example.com", kind_source: "default" as const };
    const { unmount } = mount({}, bd(1, "Sam Rivera", r));
    expect((await advDetails()).open).toBe(false);
    unmount();
    mount({}, bd(1, "Sam Rivera", { ...r, send_hour: 9 }));
    expect((await advDetails()).open).toBe(true);
  });
});

// Unit harness: the writer in isolation, so the passed ref, settings and pageDown can be driven directly.
function Harness({
  settings,
  disabled = false,
  passedRef,
  start = null,
  sayFn,
  failFn = (f: { kind: string }) => failureText(f.kind as never),
}: {
  settings: Settings | null;
  disabled?: boolean;
  passedRef: { current: boolean };
  start?: number | null;
  sayFn: (m: string) => void;
  failFn?: (f: { kind: string }) => string | null;
}) {
  const [hour, setHour] = useState<number | null>(start);
  return (
    <>
      <button type="button" onClick={() => setHour(15)}>
        server moves
      </button>
      <DateHour
        id={1}
        sendHour={hour}
        settings={settings}
        disabled={disabled}
        passedRef={passedRef}
        track={(send) => send()}
        say={sayFn}
        fail={failFn as never}
        onSaved={setHour}
      />
    </>
  );
}

describe("DateHour in isolation", () => {
  it("while settings is null the hint omits the Settings hour", () => {
    vi.stubGlobal("fetch", vi.fn());
    render(<Harness settings={null} passedRef={{ current: false }} sayFn={() => undefined} />);
    expect(document.getElementById("dt-hour-hint")).toHaveTextContent(/^Default follows your send hour in Settings\.$/);
  });

  it("a Custom hour with null settings reads only 'Only this date.'", () => {
    vi.stubGlobal("fetch", vi.fn());
    render(<Harness settings={null} start={9} passedRef={{ current: false }} sayFn={() => undefined} />);
    expect(document.getElementById("dt-hour-hint")).toHaveTextContent(/^Only this date\.$/);
  });

  it("while idle the select follows the saved prop; a later failure reverts to it, not the mount value", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ error: "invalid_hour" }, 400))));
    const user = userEvent.setup();
    render(<Harness settings={SETTINGS} start={9} passedRef={{ current: false }} sayFn={() => undefined} />);
    await user.click(screen.getByRole("button", { name: "server moves" }));
    expect((select() as HTMLSelectElement).value).toBe("15");
    await user.selectOptions(select(), "3");
    await waitFor(() => expect(select()).toHaveAttribute("aria-invalid", "true"));
    expect((select() as HTMLSelectElement).value).toBe("15");
  });

  it("a write that settles after the date turned past announces nothing; a failure is silent", async () => {
    const first = gate();
    const second = gate();
    let n = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++n === 1 ? first.p : second.p)));
    const said: string[] = [];
    const passedRef = { current: false };
    const user = userEvent.setup();
    render(<Harness settings={SETTINGS} passedRef={passedRef} sayFn={(m) => said.push(m)} />);
    await user.selectOptions(select(), "9");
    passedRef.current = true;
    await act(async () => {
      first.release(json({ send_hour: 9 }));
    });
    expect(said.length).toBe(0);
    passedRef.current = false;
    await user.selectOptions(select(), "11");
    passedRef.current = true;
    await act(async () => {
      second.release(json({ error: "invalid_hour" }, 400));
    });
    expect(said.length).toBe(0);
    expect(screen.queryByText("Pick an hour from the list.")).toBeNull();
  });

  it("a queued op still runs when pageDown turns true", async () => {
    const first = gate();
    const fetchMock = vi.fn((_path: string, init?: RequestInit) => {
      if (fetchMock.mock.calls.length === 1) {
        return first.p;
      }
      return Promise.resolve(json(JSON.parse(String(init?.body))));
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const props = { settings: SETTINGS, passedRef: { current: false }, sayFn: () => undefined };
    const { rerender } = render(<Harness {...props} />);
    await user.selectOptions(select(), "9");
    await user.selectOptions(select(), "11");
    rerender(<Harness {...props} disabled />);
    expect(select()).toBeDisabled();
    await act(async () => {
      first.release(json({ send_hour: 9 }));
    });
    await waitFor(() => expect(fetchMock.mock.calls.length).toBe(2));
  });

  it("a queued op that fails after pageDown reverts with the normal error", async () => {
    const first = gate();
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => (++n === 1 ? first.p : Promise.resolve(json({ error: "invalid_hour" }, 400)))),
    );
    const user = userEvent.setup();
    const props = { settings: SETTINGS, passedRef: { current: false }, sayFn: () => undefined };
    const { rerender } = render(<Harness {...props} />);
    await user.selectOptions(select(), "9");
    await user.selectOptions(select(), "11");
    rerender(<Harness {...props} disabled />);
    await act(async () => {
      first.release(json({ send_hour: 9 }));
    });
    await waitFor(() => expect(screen.getByText("Pick an hour from the list.")).toBeInTheDocument());
    expect((select() as HTMLSelectElement).value).toBe("9");
  });
});
