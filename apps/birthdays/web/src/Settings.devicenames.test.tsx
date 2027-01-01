import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Destination, Settings } from "./api";
import { DEVICE_NAME_ERROR, goneDeviceText } from "./messages";
import { SettingsTab } from "./Settings";
import { fakeWebPush, webpushDest } from "./test-helpers";
import { useRouting } from "./useRouting";
import type { SettingsSaver } from "./useSettingsSaver";
import type { DeviceState, Row, WebPush } from "./webpush";
import { WP_CHECKING, WP_NAME_NOT_SAVED } from "./webpushCopy";

const JSON_CT = { "Content-Type": "application/json" };
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const SETTINGS: Settings = {
  auto_remind: false,
  default_offsets: [7, 1],
  start_tab: "auto",
  list_view: "upcoming",
  calendar_zoom: "month",
  color_scheme: "confetti",
  send_hour: 7,
  time_zone: "America/Los_Angeles",
  default_ntfy: "off",
  ntfy: false,
  destinations: 1,
  stale_destinations: 0,
};
const OWN = webpushDest({ id: 101, label: "This phone" });
const OTHER = webpushDest({ id: 102, label: "Work laptop", hint: "77ab" });
const ON: DeviceState = { s: "on", rowId: 101 };
const NONE: DeviceState = { s: "none" };
const patchKey = (id: number) => `PATCH /api/notify/destinations/${id}`;

type Handler = (init?: RequestInit) => Response | Promise<Response>;
let list: Destination[] = [];
let routes: Record<string, Handler> = {};
let calls: string[] = [];
let sessionFailures: string[] = [];
let patchBodies: unknown[] = [];

const patchCount = () => calls.filter((c) => c.startsWith("PATCH ")).length;
const getCount = () => calls.filter((c) => c === "GET /api/notify/destinations").length;

// A PATCH that renames like the server: updates the list and answers with the row.
function renameRoute(id: number): Handler {
  return (init) => {
    patchBodies.push(JSON.parse(String(init?.body)));
    const label = (JSON.parse(String(init?.body)) as { label: string }).label;
    list = list.map((d) => (d.id === id ? { ...d, label } : d));
    return json({ destination: list.find((d) => d.id === id) });
  };
}

function stubFetch() {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const custom = routes[key];
      if (custom !== undefined) {
        return Promise.resolve(custom(init));
      }
      if (key === "GET /api/notify/destinations") {
        return Promise.resolve(json({ destinations: list }));
      }
      if (key === "GET /api/routing") {
        return Promise.resolve(json({ kind_rules: [], date_rules: [], setup_url: null }));
      }
      if (key === "GET /api/me") {
        return Promise.resolve(json({ email: "a@example.com", settings: SETTINGS }));
      }
      if (key.endsWith("/test") || key.startsWith("DELETE ")) {
        return Promise.resolve(json({ settings: SETTINGS }));
      }
      return Promise.resolve(json({ error: "generic" }, 500));
    }),
  );
}

function Harness({ webPush, show = true }: { webPush: WebPush | null; show?: boolean }) {
  const routingInfo = useRouting(true, () => false);
  const saver = { applyCounters: vi.fn(), save: vi.fn(), adopt: vi.fn(), latest: () => undefined, status: "", error: false };
  if (!show) {
    return <p>away</p>;
  }
  return (
    <SettingsTab
      settings={SETTINGS}
      disabled={false}
      saver={saver as unknown as SettingsSaver}
      onSessionFailure={(f) => {
        const ended = f.kind === "session_expired" || f.kind === "unauthenticated";
        if (ended) {
          sessionFailures.push(f.kind);
        }
        return ended;
      }}
      addSecret={() => undefined}
      hasNtfySecret={false}
      kindsInfo={{ kinds: [], status: "ok", refetch: () => Promise.resolve() }}
      upsertKind={() => undefined}
      kindBusy={{ ids: new Set(), has: () => false, begin: () => undefined, end: () => undefined }}
      tintScheme="confetti"
      onKindChanged={() => undefined}
      onKindDeleted={() => undefined}
      onNotice={() => undefined}
      routingInfo={routingInfo}
      webPush={webPush}
      userTag={null}
    />
  );
}

function makeModule(state: { v: DeviceState }, over: Partial<WebPush> = {}) {
  const seen: number[][] = [];
  const wp = fakeWebPush({
    reconcile: vi.fn((rows: Row[]) => {
      seen.push(rows.map((r) => r.id));
      return Promise.resolve(state.v);
    }),
    ...over,
  });
  return { wp, seen };
}

// A module whose turnOn adds the own row to the server list, as a real registration does.
function turnOnModule(state: { v: DeviceState }) {
  return makeModule(state, {
    turnOn: vi.fn(() => {
      list = [OWN, ...list];
      state.v = ON;
      return Promise.resolve({ ok: true as const, rowId: 101 });
    }),
  });
}

const trigger = (name: string) => document.querySelector<HTMLElement>(`[data-trigger="${name}"]`);
const renameBtn = (id: number) => document.querySelector<HTMLElement>(`[data-rename="${id}"]`);
const nameField = () => screen.getByLabelText("Device name") as HTMLInputElement;
async function settled() {
  await waitFor(() => expect(screen.queryByText(WP_CHECKING)).toBeNull());
}
async function typeName(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.clear(nameField());
  await user.type(nameField(), text);
}

beforeEach(() => {
  list = [OWN];
  routes = {};
  sessionFailures = [];
  patchBodies = [];
  stubFetch();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Turn on name", () => {
  it("shows the field prefilled with the default name only when this device has no row", async () => {
    list = [];
    const { wp } = makeModule({ v: NONE });
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    expect(nameField().value).not.toBe("");
    cleanup();
    list = [OWN];
    const expired = makeModule({ v: { s: "expired", rowId: 101 } });
    list = [{ ...OWN, stale: true, expired: true }];
    render(<Harness webPush={expired.wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    expect(screen.queryByLabelText("Device name")).toBeNull();
  });

  it("an invalid name shows the error and starts nothing", async () => {
    list = [];
    const { wp } = makeModule({ v: NONE });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    await typeName(user, "x".repeat(33));
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    expect(screen.getByText(DEVICE_NAME_ERROR)).toBeInTheDocument();
    expect(wp.turnOn).not.toHaveBeenCalled();
    expect(patchCount()).toBe(0);
  });

  it("an unedited name calls turnOn in the click tick and sends no PATCH", async () => {
    list = [];
    const { wp } = turnOnModule({ v: NONE });
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    fireEvent.click(trigger("webpush-turn-on") as HTMLElement);
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(trigger("webpush-test")).not.toBeNull());
    expect(patchCount()).toBe(0);
  });

  it("an edited name calls turnOn in the click tick, saves with one PATCH, and the own row shows it", async () => {
    list = [];
    routes[patchKey(101)] = renameRoute(101);
    const { wp } = turnOnModule({ v: NONE });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    await typeName(user, "Kitchen phone");
    fireEvent.click(trigger("webpush-turn-on") as HTMLElement);
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(within(screen.getByTestId("this-device")).getByText("Kitchen phone")).toBeInTheDocument());
    expect(patchCount()).toBe(1);
    expect(patchBodies).toEqual([{ label: "Kitchen phone" }]);
  });

  it("a failed name save still reports notifications as on and offers Rename", async () => {
    list = [];
    routes[patchKey(101)] = () => json({ error: "generic" }, 500);
    const { wp } = turnOnModule({ v: NONE });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    await typeName(user, "Kitchen phone");
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(screen.getByText(WP_NAME_NOT_SAVED)).toBeInTheDocument());
    await waitFor(() => expect(renameBtn(101)).not.toBeNull());
  });

  it("a name save that never answers ends at the 20 s bound with the not-saved message", async () => {
    list = [];
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    routes[patchKey(101)] = (init) => new Promise<Response>((_res, rej) => {
        init?.signal?.addEventListener("abort", () => rej(new TypeError("aborted")));
        if (init?.signal?.aborted === true) {
          rej(new TypeError("aborted"));
        }
      }) as unknown as Response;
    const { wp } = turnOnModule({ v: NONE });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    await typeName(user, "Kitchen phone");
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(screen.getByText(WP_NAME_NOT_SAVED)).toBeInTheDocument());
    expect(timeout.mock.calls.some((c) => c[0] === 20_000)).toBe(true);
  });

  it("an expired sign-in answer to the name save calls the session handler and still reports on", async () => {
    list = [];
    routes[patchKey(101)] = () => json({ error: "unauthenticated" }, 401);
    const { wp } = turnOnModule({ v: NONE });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    await typeName(user, "Kitchen phone");
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(sessionFailures).toEqual(["unauthenticated"]));
    await waitFor(() => expect(screen.getByText(WP_NAME_NOT_SAVED)).toBeInTheDocument());
  });

  it("no second Turn on after a successful one while the reload has not applied (failed reload)", async () => {
    list = [];
    const { wp } = turnOnModule({ v: NONE });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    routes["GET /api/notify/destinations"] = () => json({ error: "generic" }, 500);
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(getCount()).toBeGreaterThan(1));
    await act(async () => {
      await Promise.resolve();
    });
    const again = trigger("webpush-turn-on");
    if (again !== null) {
      expect(again.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(again);
    }
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
  });

  it("leaving Settings while the name save is pending and returning keeps the record and lists the new row", async () => {
    list = [OTHER];
    const gate = deferred<Response>();
    routes[patchKey(101)] = () => gate.promise;
    const state = { v: NONE as DeviceState };
    const { wp, seen } = turnOnModule(state);
    const user = userEvent.setup();
    const view = render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    await typeName(user, "Kitchen phone");
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(patchCount()).toBe(1));
    const before = seen.length;
    const gets = getCount();
    view.rerender(<Harness webPush={wp} show={false} />);
    view.rerender(<Harness webPush={wp} show={true} />);
    // While the save is pending: cached rows only, This device reads as checking, and no mount reload ran.
    expect(screen.getByText(WP_CHECKING)).toBeInTheDocument();
    expect(screen.queryByText("Work laptop")).toBeNull();
    expect(getCount()).toBe(gets);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    renameRoute(101);
    await act(async () => {
      list = list.map((d) => (d.id === 101 ? { ...d, label: "Kitchen phone" } : d));
      gate.resolve(json({ destination: list.find((d) => d.id === 101) }));
    });
    await settled();
    await waitFor(() => expect(within(screen.getByTestId("this-device")).getByText("Kitchen phone")).toBeInTheDocument());
    expect(wp.forgetRow).not.toHaveBeenCalled();
    expect(seen.slice(before).every((ids) => ids.includes(101))).toBe(true);
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
  });

  it("leaving Settings during a default-name Turn on and returning ends with the new row listed", async () => {
    list = [OTHER];
    const gate = deferred<{ ok: true; rowId: number }>();
    const state = { v: NONE as DeviceState };
    const { wp, seen } = makeModule(state, {
      turnOn: vi.fn(() => gate.promise),
    });
    const user = userEvent.setup();
    const view = render(<Harness webPush={wp} />);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    view.rerender(<Harness webPush={wp} show={false} />);
    const before = seen.length;
    await act(async () => {
      list = [OWN, OTHER];
      state.v = ON;
      gate.resolve({ ok: true, rowId: 101 });
    });
    view.rerender(<Harness webPush={wp} show={true} />);
    await settled();
    await waitFor(() => expect(trigger("webpush-test")).not.toBeNull());
    expect(wp.forgetRow).not.toHaveBeenCalled();
    expect(seen.slice(before).every((ids) => ids.includes(101))).toBe(true);
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
  });
});

describe("Rename", () => {
  async function ready(over: Partial<WebPush> = {}, rows: Destination[] = [OWN, OTHER]) {
    list = rows;
    const m = makeModule({ v: ON }, over);
    render(<Harness webPush={m.wp} />);
    await settled();
    await waitFor(() => expect(renameBtn(101)).not.toBeNull());
    return m;
  }

  it("names the buttons: this device on the own row, the clash-aware name on a listed row", async () => {
    await ready();
    expect(renameBtn(101)?.getAttribute("aria-label")).toBe("Rename this device");
    expect(renameBtn(102)?.getAttribute("aria-label")).toBe("Rename Work laptop");
    cleanup();
    await ready({}, [OWN, { ...OTHER, label: "This phone", hint: "77ab" }]);
    expect(renameBtn(102)?.getAttribute("aria-label")).toBe("Rename This phone (77ab)");
  });

  it("opens with the text selected, saves with Enter, then shows the name everywhere and returns focus", async () => {
    routes[patchKey(102)] = renameRoute(102);
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    expect(document.activeElement).toBe(nameField());
    expect(nameField().selectionStart).toBe(0);
    expect(nameField().selectionEnd).toBe("Work laptop".length);
    await typeName(user, "Den laptop");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByText("Name saved.")).toBeInTheDocument());
    expect(screen.queryByLabelText("Device name")).toBeNull();
    expect(renameBtn(102)?.getAttribute("aria-label")).toBe("Rename Den laptop");
    expect(document.activeElement).toBe(renameBtn(102));
    expect(patchCount()).toBe(1);
  });

  it("an invalid name sends nothing", async () => {
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    await typeName(user, "   ");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByText(DEVICE_NAME_ERROR)).toBeInTheDocument();
    expect(patchCount()).toBe(0);
  });

  it("the server's invalid_label shows in the field and keeps the form open", async () => {
    routes[patchKey(102)] = () => json({ error: "invalid_label" }, 400);
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    await typeName(user, "Den laptop");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByText(DEVICE_NAME_ERROR)).toBeInTheDocument());
    expect(nameField().value).toBe("Den laptop");
  });

  it("another failure shows an alert and keeps the typed text", async () => {
    routes[patchKey(102)] = () => json({ error: "generic" }, 500);
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    await typeName(user, "Den laptop");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getAllByRole("alert").some((a) => (a.textContent ?? "") !== "")).toBe(true));
    expect(nameField().value).toBe("Den laptop");
  });

  it("Escape and Cancel close the form and return focus to that row's Rename button", async () => {
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    await user.keyboard("{Escape}");
    expect(screen.queryByLabelText("Device name")).toBeNull();
    expect(document.activeElement).toBe(renameBtn(102));
    await user.click(renameBtn(101) as HTMLElement);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(renameBtn(101));
  });

  it("only one rename is open at a time", async () => {
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    expect(renameBtn(101)?.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(renameBtn(101) as HTMLElement);
    expect(screen.getAllByLabelText("Device name").length).toBe(1);
  });

  it("a second Enter while saving sends no second PATCH", async () => {
    const gate = deferred<Response>();
    routes[patchKey(102)] = () => gate.promise;
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    await typeName(user, "Den laptop");
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: "Saving…" }));
    expect(patchCount()).toBe(1);
    expect(screen.getByRole("button", { name: "Saving…" }).getAttribute("aria-disabled")).toBe("true");
    list = list.map((d) => (d.id === 102 ? { ...d, label: "Den laptop" } : d));
    await act(async () => {
      gate.resolve(json({ destination: list.find((d) => d.id === 102) }));
    });
    await waitFor(() => expect(screen.getByText("Name saved.")).toBeInTheDocument());
  });

  it("Cancel during a save closes the form, the save still announces, and focus does not move again", async () => {
    const gate = deferred<Response>();
    routes[patchKey(102)] = () => gate.promise;
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    await typeName(user, "Den laptop");
    await user.keyboard("{Enter}");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(renameBtn(102));
    // No new rename starts for that row until the save settles.
    fireEvent.click(renameBtn(102) as HTMLElement);
    expect(screen.queryByLabelText("Device name")).toBeNull();
    (document.activeElement as HTMLElement).blur();
    list = list.map((d) => (d.id === 102 ? { ...d, label: "Den laptop" } : d));
    await act(async () => {
      gate.resolve(json({ destination: list.find((d) => d.id === 102) }));
    });
    await waitFor(() => expect(screen.getByText("Name saved.")).toBeInTheDocument());
    expect(document.activeElement).not.toBe(renameBtn(102));
  });

  it("a rename save that never answers ends with the failure message and can be retried", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    routes[patchKey(102)] = (init) =>
      new Promise<Response>((_res, rej) => {
        if (init?.signal?.aborted === true) {
          rej(new TypeError("aborted"));
        }
      }) as unknown as Response;
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    await typeName(user, "Den laptop");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getAllByRole("alert").some((a) => (a.textContent ?? "") !== "")).toBe(true));
    expect(timeout.mock.calls.some((c) => c[0] === 20_000)).toBe(true);
    expect(screen.getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBeNull();
  });

  it("an expired sign-in answer calls the session handler", async () => {
    routes[patchKey(102)] = () => json({ error: "unauthenticated" }, 401);
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    await typeName(user, "Den laptop");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sessionFailures).toEqual(["unauthenticated"]));
  });

  it("not_found removes the row, announces it, focuses the heading and keeps Rename on the others", async () => {
    routes[patchKey(102)] = () => json({ error: "not_found" }, 404);
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    await typeName(user, "Den laptop");
    list = [OWN];
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.getByText(goneDeviceText("Work laptop"))).toBeInTheDocument());
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Where reminders go" }));
    expect(renameBtn(102)).toBeNull();
    expect(renameBtn(101)?.getAttribute("aria-disabled")).toBeNull();
  });

  it("a reload that drops the row during a rename ends it with the same announcement", async () => {
    await ready();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    await typeName(user, "Den laptop");
    list = [OWN];
    // A successful test send on the own row reloads the list, which no longer has the row being renamed.
    fireEvent.click(trigger("webpush-test") as HTMLElement);
    await waitFor(() => expect(screen.getByText(goneDeviceText("Work laptop"))).toBeInTheDocument());
    expect(screen.queryByLabelText("Device name")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Where reminders go" }));
  });

  it("a rename that succeeds after Settings was left still updates the row name", async () => {
    const gate = deferred<Response>();
    routes[patchKey(102)] = () => gate.promise;
    list = [OWN, OTHER];
    const m = makeModule({ v: ON });
    const view = render(<Harness webPush={m.wp} />);
    await settled();
    const user = userEvent.setup();
    await user.click(renameBtn(102) as HTMLElement);
    await typeName(user, "Den laptop");
    await user.keyboard("{Enter}");
    view.rerender(<Harness webPush={m.wp} show={false} />);
    list = list.map((d) => (d.id === 102 ? { ...d, label: "Den laptop" } : d));
    await act(async () => {
      gate.resolve(json({ destination: list.find((d) => d.id === 102) }));
    });
    view.rerender(<Harness webPush={m.wp} show={true} />);
    await waitFor(() => expect(renameBtn(102)?.getAttribute("aria-label")).toBe("Rename Den laptop"));
  });
});
