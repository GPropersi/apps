import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Destination, Settings } from "./api";
import { promptFlagKey } from "./NtfyPrompt";
import { SettingsTab } from "./Settings";
import { fakeWebPush, webpushDest } from "./test-helpers";
import { useRouting } from "./useRouting";
import type { SettingsSaver } from "./useSettingsSaver";
import type { DeviceState, WebPush } from "./webpush";
import { WP_CHECKING } from "./webpushCopy";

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

const BASE: Settings = {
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
  destinations: 1,
  stale_destinations: 0,
};
const OWN = webpushDest({ id: 101, label: "This phone" });
const OTHER = webpushDest({ id: 102, label: "Work laptop", hint: "77ab" });
const OTHER_EXPIRED = webpushDest({ id: 102, label: "Work laptop", hint: "77ab", expired: true });
const OWN_EXPIRED = webpushDest({ id: 101, label: "This phone", expired: true });
const ON: DeviceState = { s: "on", rowId: 101 };
const EXPIRED: DeviceState = { s: "expired", rowId: 101 };
const NONE: DeviceState = { s: "none" };
const KIND = { id: 7, name: "Birthday", built_in: true, tint: 0, gift_ideas: false, notes: false, date_count: 0 };

const STOP_DONE = "Default reminders no longer go to ntfy.";
const WARN_LEAD = "Reminders that use the default route are not being delivered.";
const WARN_TAIL = 'Turn a device on, or turn ntfy back on under "Where each kind goes".';

type Handler = (init?: RequestInit) => Response | Promise<Response>;
let list: Destination[] = [];
let routes: Record<string, Handler> = {};
let calls: string[] = [];
let current: Settings = BASE;
type Ctl = { set: (f: (s: Settings) => Settings) => void; session: boolean };
let ctl: Ctl = { set: () => undefined, session: false };
const sessionSpy = vi.fn();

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
        return Promise.resolve(json({ email: "a@example.com", settings: current }));
      }
      if (key === "PATCH /api/settings") {
        current = { ...current, ...(JSON.parse(String(init?.body)) as Partial<Settings>) };
        return Promise.resolve(json(current));
      }
      if (key.endsWith("/test") || key.startsWith("DELETE ")) {
        return Promise.resolve(json({ settings: current }));
      }
      return Promise.resolve(json({ error: "generic" }, 500));
    }),
  );
}

function Harness({ webPush, tag = "tagA", withKind = false }: { webPush: WebPush | null; tag?: string | null; withKind?: boolean }) {
  const routingInfo = useRouting(true, () => false);
  const [settings, setSettings] = useState<Settings>(current);
  ctl.set = setSettings;
  const saver = useMemo(
    () => ({
      applyCounters: vi.fn(),
      save: vi.fn(),
      adopt: (p: Partial<Settings>) => setSettings((s) => ({ ...s, ...p })),
      latest: () => undefined,
      status: "",
      error: false,
    }),
    [],
  );
  return (
    <SettingsTab
      settings={settings}
      disabled={false}
      saver={saver as unknown as SettingsSaver}
      onSessionFailure={(r) => {
        sessionSpy(r);
        return ctl.session;
      }}
      addSecret={() => undefined}
      hasNtfySecret={false}
      kindsInfo={{ kinds: withKind ? [KIND] : [], status: "ok", refetch: () => Promise.resolve() }}
      upsertKind={() => undefined}
      kindBusy={{ ids: new Set(), has: () => false, begin: () => undefined, end: () => undefined }}
      tintScheme="confetti"
      onKindChanged={() => undefined}
      onKindDeleted={() => undefined}
      onNotice={() => undefined}
      routingInfo={routingInfo}
      webPush={webPush}
      userTag={tag}
    />
  );
}

type Hold = { g: { promise: Promise<DeviceState>; resolve: (v: DeviceState) => void } | null };
// A module whose Turn on registers the own row (list becomes [OWN] plus `keep`) and whose reconcile answers from state.v.
function turnOnModule(keep: Destination[] = [], hold?: Hold) {
  list = keep;
  const state = { v: NONE as DeviceState };
  const wp = fakeWebPush({
    reconcile: vi.fn(() => (hold?.g != null ? hold.g.promise : Promise.resolve(state.v))),
    turnOn: vi.fn(() => {
      list = [OWN, ...keep];
      state.v = ON;
      return Promise.resolve({ ok: true as const, rowId: 101 });
    }),
    turnOff: vi.fn(() => {
      list = keep;
      state.v = NONE;
      return Promise.resolve({ ok: true as const });
    }),
  });
  return { wp, state };
}

const trigger = (name: string) => document.querySelector<HTMLElement>(`[data-trigger="${name}"]`);
const triggerName = () => (document.activeElement as HTMLElement | null)?.getAttribute("data-trigger") ?? "";
const prompt = () => screen.queryByTestId("ntfy-prompt");
const promptHeading = () => screen.getByRole("heading", { name: "Also stop sending to the ntfy app?" });
const destStatus = () => screen.getByTestId("destinations-status");
const defaultBox = () => document.querySelector<HTMLInputElement>(".defntfy input") as HTMLInputElement;
const patches = () => calls.filter((c) => c === "PATCH /api/settings").length;
const flag = (tag = "tagA") => window.localStorage.getItem(promptFlagKey(tag));
const warning = () => screen.queryByTestId("webpush-warning");
async function settled() {
  await waitFor(() => expect(screen.queryByText(WP_CHECKING)).toBeNull());
}
async function openPrompt(keep: Destination[] = []) {
  const { wp, state } = turnOnModule(keep);
  const user = userEvent.setup();
  render(<Harness webPush={wp} />);
  await settled();
  await user.click(trigger("webpush-turn-on") as HTMLElement);
  await screen.findByTestId("ntfy-prompt");
  return { wp, state, user };
}

beforeEach(() => {
  list = [];
  routes = {};
  current = BASE;
  ctl = { set: () => undefined, session: false };
  sessionSpy.mockReset();
  window.localStorage.clear();
  stubFetch();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ntfy prompt: when it shows", () => {
  it("shows after a Turn on success, focuses its heading, once per device", async () => {
    const { user } = await openPrompt();
    await waitFor(() => expect(promptHeading()).toHaveFocus());
    expect(flag()).toBeNull();
    await user.click(trigger("ntfy-prompt-keep") as HTMLElement);
    expect(flag()).toBe("1");
    expect(prompt()).toBeNull();
    expect(triggerName()).toBe("webpush-test");
    // Turn off clears the flag, so the next Turn on prompts again.
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toBeNull());
    expect(flag()).toBeNull();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    expect(await screen.findByTestId("ntfy-prompt")).toBeInTheDocument();
  });

  it("does not show a second time once the flag is set", async () => {
    window.localStorage.setItem(promptFlagKey("tagA"), "1");
    const { wp } = turnOnModule();
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(triggerName()).toBe("webpush-test"));
    expect(prompt()).toBeNull();
  });

  it.each([
    ["ntfy is not set up", { ntfy: false }],
    ["the default is already off", { default_ntfy: "off" as const }],
  ])("does not show when %s", async (_n, over) => {
    current = { ...BASE, ...over };
    const { wp } = turnOnModule();
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(triggerName()).toBe("webpush-test"));
    expect(prompt()).toBeNull();
  });

  it("shows no prompt when storage throws (counts as set)", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    const { wp } = turnOnModule();
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(triggerName()).toBe("webpush-test"));
    expect(prompt()).toBeNull();
  });

  it("keeps the flag per account: a flag for A does not suppress the prompt for B", async () => {
    expect(promptFlagKey("tagA")).not.toBe(promptFlagKey("tagB"));
    window.localStorage.setItem(promptFlagKey("tagA"), "1");
    const { wp } = turnOnModule();
    const user = userEvent.setup();
    render(<Harness webPush={wp} tag="tagB" />);
    await settled();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    expect(await screen.findByTestId("ntfy-prompt")).toBeInTheDocument();
  });

  it("opens beside a Remove confirm without moving focus out of it", async () => {
    const hold: Hold = { g: null };
    const { wp, state } = turnOnModule([OTHER], hold);
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    hold.g = deferred<DeviceState>();
    const before = (wp.reconcile as ReturnType<typeof vi.fn>).mock.calls.length;
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect((wp.reconcile as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(before));
    await user.click(await screen.findByRole("button", { name: "Remove destination Work laptop" }));
    const active = document.activeElement;
    state.v = ON;
    await act(async () => {
      hold.g?.resolve(ON);
    });
    await screen.findByTestId("ntfy-prompt");
    expect(screen.getByRole("button", { name: "Yes, remove" })).toBeInTheDocument();
    expect(document.activeElement === active).toBe(true);
    // The prompt renders before the confirm.
    const confirm = screen.getByRole("group", { name: "Remove destination Work laptop?" });
    expect((prompt() as HTMLElement).compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Escape inside the prompt closes only the prompt.
    (trigger("ntfy-prompt-keep") as HTMLElement).focus();
    await user.keyboard("{Escape}");
    expect(prompt()).toBeNull();
    expect(screen.getByRole("button", { name: "Yes, remove" })).toBeInTheDocument();
    expect(flag()).toBe("1");
  });
});

describe("ntfy prompt: explicit closes", () => {
  it("Escape sets the flag and focuses Send test", async () => {
    const { user } = await openPrompt();
    await user.keyboard("{Escape}");
    expect(prompt()).toBeNull();
    expect(flag()).toBe("1");
    expect(triggerName()).toBe("webpush-test");
  });

  it("Stop sending PATCHes default_ntfy off, sets the flag, closes, focuses Send test and announces", async () => {
    const { user } = await openPrompt();
    await user.click(trigger("ntfy-prompt-stop") as HTMLElement);
    await waitFor(() => expect(prompt()).toBeNull());
    expect(current.default_ntfy).toBe("off");
    expect(patches()).toBe(1);
    expect(flag()).toBe("1");
    expect(triggerName()).toBe("webpush-test");
    expect(destStatus()).toHaveTextContent(STOP_DONE);
  });

  it("with the PATCH pending Stop is busy, Keep both and Escape do nothing, and the kind cards and checkbox are inert", async () => {
    const gate = deferred<Response>();
    routes["PATCH /api/settings"] = () => gate.promise;
    list = [];
    const { wp } = turnOnModule();
    const user = userEvent.setup();
    render(<Harness webPush={wp} withKind />);
    await settled();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await screen.findByTestId("ntfy-prompt");
    await user.click(trigger("ntfy-prompt-stop") as HTMLElement);
    await waitFor(() => expect(trigger("ntfy-prompt-stop")).toHaveAttribute("aria-disabled", "true"));
    expect(trigger("ntfy-prompt-stop")).toHaveTextContent("Stopping…");
    fireEvent.click(trigger("ntfy-prompt-keep") as HTMLElement);
    fireEvent.click(trigger("ntfy-prompt-stop") as HTMLElement);
    fireEvent.keyDown(promptHeading(), { key: "Escape" });
    fireEvent.click(defaultBox());
    expect(prompt()).not.toBeNull();
    expect(flag()).toBeNull();
    expect(patches()).toBe(1);
    const radio = document.querySelector<HTMLInputElement>('input[name="ntfy-7"]') as HTMLInputElement;
    expect(radio).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(radio);
    expect(calls.some((c) => c.startsWith("PUT /api/kinds") || c.startsWith("DELETE /api/kinds"))).toBe(false);
    await act(async () => {
      gate.resolve(json({ ...current, default_ntfy: "off" }));
    });
    await waitFor(() => expect(prompt()).toBeNull());
    expect(flag()).toBe("1");
  });

  it("a session_expired Stop failure goes to onSessionFailure: no sentence, no flag, prompt untouched", async () => {
    ctl.session = true;
    routes["PATCH /api/settings"] = () => json({ error: "unauthenticated" }, 401);
    const { user } = await openPrompt();
    await user.click(trigger("ntfy-prompt-stop") as HTMLElement);
    await waitFor(() => expect(sessionSpy).toHaveBeenCalledWith({ kind: "unauthenticated" }));
    await waitFor(() => expect(trigger("ntfy-prompt-stop")).not.toHaveAttribute("aria-busy"));
    expect(screen.getByTestId("ntfy-prompt-err")).toBeEmptyDOMElement();
    expect(destStatus()).toBeEmptyDOMElement();
    expect(prompt()).not.toBeNull();
    expect(flag()).toBeNull();
  });

  it("a PATCH failure keeps the prompt open with the inline error, no flag, and announces each repeat", async () => {
    routes["PATCH /api/settings"] = () => json({ error: "generic" }, 500);
    const { user } = await openPrompt();
    const err = screen.getByTestId("ntfy-prompt-err");
    await user.click(trigger("ntfy-prompt-stop") as HTMLElement);
    await waitFor(() => expect(err).not.toBeEmptyDOMElement());
    const first = err.textContent;
    expect(prompt()).not.toBeNull();
    expect(flag()).toBeNull();
    // The second identical failure is cleared, then set again: the records show a text node removed, then one added.
    const removed: number[] = [];
    const added: number[] = [];
    let n = 0;
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        n += 1;
        if (r.removedNodes.length > 0) {
          removed.push(n);
        }
        if (r.addedNodes.length > 0) {
          added.push(n);
        }
      }
    });
    mo.observe(err, { childList: true });
    await user.click(trigger("ntfy-prompt-stop") as HTMLElement);
    await waitFor(() => expect(patches()).toBe(2));
    await waitFor(() => expect(added.length).toBeGreaterThan(0));
    mo.disconnect();
    expect(removed.length).toBeGreaterThan(0);
    expect(Math.max(...added)).toBeGreaterThan(Math.min(...removed));
    expect(err.textContent).toBe(first);
  });

  it("the checkbox and the prompt share one write: Stop during a checkbox write sends no second PATCH", async () => {
    const gate = deferred<Response>();
    routes["PATCH /api/settings"] = () => gate.promise;
    const { user } = await openPrompt();
    await user.click(defaultBox());
    await waitFor(() => expect(defaultBox()).toHaveAttribute("aria-busy", "true"));
    fireEvent.click(trigger("ntfy-prompt-stop") as HTMLElement);
    expect(patches()).toBe(1);
    await act(async () => {
      gate.resolve(json({ ...current, default_ntfy: "off" }));
    });
    await waitFor(() => expect(prompt()).toBeNull());
  });

  it("a derived close while Stop is pending closes without the flag and announces a failure in the status region", async () => {
    const gate = deferred<Response>();
    routes["PATCH /api/settings"] = () => gate.promise;
    const { user } = await openPrompt();
    await user.click(trigger("ntfy-prompt-stop") as HTMLElement);
    await waitFor(() => expect(trigger("ntfy-prompt-stop")).toHaveAttribute("aria-disabled", "true"));
    act(() => ctl.set((s) => ({ ...s, ntfy: false })));
    await waitFor(() => expect(prompt()).toBeNull());
    expect(flag()).toBeNull();
    await act(async () => {
      gate.resolve(json({ error: "generic" }, 500));
    });
    await waitFor(() => expect(destStatus()).toHaveTextContent("Something went wrong"));
    expect(screen.queryByTestId("ntfy-prompt")).toBeNull();
    expect(flag()).toBeNull();
  });

  it("a derived close while Stop is pending and then succeeds sets no flag and announces the sentence in the status region", async () => {
    const gate = deferred<Response>();
    routes["PATCH /api/settings"] = () => gate.promise;
    const { user } = await openPrompt();
    await user.click(trigger("ntfy-prompt-stop") as HTMLElement);
    await waitFor(() => expect(trigger("ntfy-prompt-stop")).toHaveAttribute("aria-disabled", "true"));
    act(() => ctl.set((s) => ({ ...s, ntfy: false })));
    await waitFor(() => expect(prompt()).toBeNull());
    await act(async () => {
      gate.resolve(json({ ...current, default_ntfy: "off" }));
    });
    await waitFor(() => expect(destStatus()).toHaveTextContent(STOP_DONE));
    expect(flag()).toBeNull();
  });

  it("a failed Stop whose show condition went false meanwhile (default turned off elsewhere) closes instead of staying open", async () => {
    const gate = deferred<Response>();
    routes["PATCH /api/settings"] = () => gate.promise;
    const { user } = await openPrompt();
    await user.click(trigger("ntfy-prompt-stop") as HTMLElement);
    await waitFor(() => expect(trigger("ntfy-prompt-stop")).toHaveAttribute("aria-disabled", "true"));
    act(() => ctl.set((s) => ({ ...s, default_ntfy: "off" })));
    await act(async () => {
      gate.resolve(json({ error: "generic" }, 500));
    });
    await waitFor(() => expect(prompt()).toBeNull());
    expect(flag()).toBeNull();
    expect(destStatus()).toHaveTextContent("Something went wrong");
  });

  it("an unwritable flag (setItem throws) still closes the prompt", async () => {
    const { user } = await openPrompt();
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    await user.click(trigger("ntfy-prompt-keep") as HTMLElement);
    expect(prompt()).toBeNull();
    expect(triggerName()).toBe("webpush-test");
  });
});

describe("ntfy prompt: derived close", () => {
  it("closes without the flag when the default is turned off, focus moving to the checkbox only from inside the prompt", async () => {
    await openPrompt();
    await waitFor(() => expect(promptHeading()).toHaveFocus());
    act(() => ctl.set((s) => ({ ...s, default_ntfy: "off" })));
    await waitFor(() => expect(prompt()).toBeNull());
    expect(flag()).toBeNull();
    expect(defaultBox()).toHaveFocus();
  });

  it("leaves focus alone when it is on another element (a field being typed in)", async () => {
    await openPrompt();
    const field = document.querySelector<HTMLInputElement>("#dest-label") as HTMLInputElement;
    field.focus();
    act(() => ctl.set((s) => ({ ...s, ntfy: false })));
    await waitFor(() => expect(prompt()).toBeNull());
    expect(field).toHaveFocus();
    expect(flag()).toBeNull();
  });

  it("closes when the device goes off (a reconcile with no causing control) and falls back to Turn on", async () => {
    const { state } = await openPrompt();
    state.v = NONE;
    list = [];
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(prompt()).toBeNull());
    expect(flag()).toBeNull();
    expect(triggerName()).toBe("webpush-turn-on");
  });

  it("moves focus from body to the checkbox when the default is turned off", async () => {
    await openPrompt();
    (document.activeElement as HTMLElement).blur();
    expect(document.body).toHaveFocus();
    act(() => ctl.set((s) => ({ ...s, default_ntfy: "off" })));
    await waitFor(() => expect(prompt()).toBeNull());
    expect(defaultBox()).toHaveFocus();
  });

  it("the checkbox as the causing control: unchecking it closes the prompt with focus on the checkbox and no flag", async () => {
    const { user } = await openPrompt();
    await waitFor(() => expect(defaultBox()).not.toBeDisabled());
    await user.click(defaultBox());
    await waitFor(() => expect(prompt()).toBeNull());
    expect(defaultBox()).toHaveFocus();
    expect(flag()).toBeNull();
  });

  it("Turn off closes the prompt without the flag (cleared) and lands on Turn on", async () => {
    const { user } = await openPrompt();
    await user.click(trigger("webpush-turn-off") as HTMLElement);
    await waitFor(() => expect(prompt()).toBeNull());
    await waitFor(() => expect(triggerName()).toBe("webpush-turn-on"));
    expect(flag()).toBeNull();
  });

  it("ntfy lost with the focus inside the prompt falls back to Turn on, else the heading (device on: no Turn on)", async () => {
    await openPrompt();
    await waitFor(() => expect(promptHeading()).toHaveFocus());
    act(() => ctl.set((s) => ({ ...s, ntfy: false })));
    await waitFor(() => expect(prompt()).toBeNull());
    expect(screen.getByRole("heading", { name: "Where reminders go" })).toHaveFocus();
    expect(flag()).toBeNull();
  });

  it("does not run before the prompt has opened: with the reconcile pending after Turn on nothing opens or closes", async () => {
    const hold: Hold = { g: null };
    const { wp } = turnOnModule([], hold);
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    hold.g = deferred<DeviceState>();
    const reconciles = () => (wp.reconcile as ReturnType<typeof vi.fn>).mock.calls.length;
    const before = reconciles();
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(reconciles()).toBeGreaterThan(before));
    expect(prompt()).toBeNull();
    expect(flag()).toBeNull();
    await act(async () => {
      hold.g?.resolve(ON);
    });
    expect(await screen.findByTestId("ntfy-prompt")).toBeInTheDocument();
  });

  it("a first result that is not the target (needs attention) opens no prompt, and a later on result opens none either", async () => {
    const { wp, state } = turnOnModule();
    const attention: DeviceState = { s: "needs_attention", rowId: 101, reason: "subscription_gone" };
    (wp.turnOn as ReturnType<typeof vi.fn>).mockImplementation(() => {
      list = [OWN];
      state.v = attention;
      return Promise.resolve({ ok: true as const, rowId: 101 });
    });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    await settled();
    const before = (wp.reconcile as ReturnType<typeof vi.fn>).mock.calls.length;
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(wp.turnOn).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((wp.reconcile as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(before));
    await waitFor(() => expect(trigger("webpush-turn-on")).not.toHaveAttribute("aria-busy"));
    expect(prompt()).toBeNull();
    state.v = ON;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(trigger("webpush-test")).not.toBeNull());
    expect(prompt()).toBeNull();
  });
});

describe("no-delivery warning", () => {
  it("is empty with a deliverable route", async () => {
    list = [OWN];
    const wp = fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) });
    render(<Harness webPush={wp} />);
    const w = await screen.findByTestId("webpush-warning");
    expect(w).toBeEmptyDOMElement();
    expect(w).toHaveAttribute("role", "status");
  });

  it("has no dismiss control when filled", async () => {
    current = { ...BASE, ntfy: false };
    list = [];
    const wp = fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(NONE)) });
    render(<Harness webPush={wp} />);
    const w = await screen.findByTestId("webpush-warning");
    expect(w.textContent).toContain(WARN_LEAD);
    expect(w.querySelector("button")).toBeNull();
    expect(w).toHaveAttribute("role", "status");
  });

  it("says one sentence plus the own-device lead-in when this device expired and nothing else is set up", async () => {
    current = { ...BASE, ntfy: false, default_ntfy: "off" };
    list = [OWN_EXPIRED];
    const wp = fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(EXPIRED)) });
    render(<Harness webPush={wp} />);
    const w = await screen.findByTestId("webpush-warning");
    await waitFor(() =>
      expect(w.textContent).toBe(`${WARN_LEAD} This device expired. Nothing else is set up for the default route. ${WARN_TAIL}`),
    );
  });

  it("uses the other-device lead-in when another browser device expired", async () => {
    current = { ...BASE, ntfy: false, default_ntfy: "off" };
    list = [OTHER_EXPIRED];
    const wp = fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(NONE)) });
    render(<Harness webPush={wp} />);
    const w = await screen.findByTestId("webpush-warning");
    await waitFor(() =>
      expect(w.textContent).toBe(`${WARN_LEAD} A browser device expired. Nothing else is set up for the default route. ${WARN_TAIL}`),
    );
  });

  it("fills with no expired row when no device and no ntfy topic is set up", async () => {
    current = { ...BASE, ntfy: false };
    list = [];
    const wp = fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(NONE)) });
    render(<Harness webPush={wp} />);
    const w = await screen.findByTestId("webpush-warning");
    expect(w.textContent).toBe(`${WARN_LEAD} No device or ntfy topic is set up for the default route. ${WARN_TAIL}`);
  });

  it("mounts with its text already in it (the first fill is static)", async () => {
    current = { ...BASE, ntfy: false };
    list = [];
    // The warning arrives inside one added subtree that already holds its text; no later mutation touches it.
    let atInsert: string | null = null;
    let laterTouches = 0;
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        const el = document.querySelector('[data-testid="webpush-warning"]');
        const added = [...r.addedNodes].some((nd) => nd instanceof Element && (nd.matches('[data-testid="webpush-warning"]') || nd.querySelector('[data-testid="webpush-warning"]') !== null));
        if (atInsert === null && added && el !== null) {
          atInsert = el.textContent ?? "";
        } else if (atInsert !== null && el !== null && (r.target === el || el.contains(r.target))) {
          laterTouches += 1;
        }
      }
    });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
    const wp = fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(NONE)) });
    render(<Harness webPush={wp} />);
    await screen.findByTestId("webpush-warning");
    await settled();
    await waitFor(() => expect(screen.queryByText("Loading destinations…")).toBeNull());
    mo.disconnect();
    expect(atInsert).toContain(WARN_LEAD);
    expect(laterTouches).toBe(0);
  });

  it("changes live inside the mounted container: unchecking and re-checking the default checkbox", async () => {
    current = { ...BASE };
    list = [];
    const wp = fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(NONE)) });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    const w = await screen.findByTestId("webpush-warning");
    await waitFor(() => expect(defaultBox()).not.toBeDisabled());
    expect(w).toBeEmptyDOMElement();
    await user.click(defaultBox());
    await waitFor(() => expect(w.textContent).toContain(WARN_LEAD));
    expect(screen.getByTestId("webpush-warning")).toBe(w);
    await user.click(defaultBox());
    await waitFor(() => expect(w).toBeEmptyDOMElement());
  });

  it("fills when the last live device is removed", async () => {
    current = { ...BASE, ntfy: false };
    list = [OTHER];
    const wp = fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(NONE)) });
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    const w = await screen.findByTestId("webpush-warning");
    await settled();
    expect(w).toBeEmptyDOMElement();
    await user.click(screen.getByRole("button", { name: "Remove destination Work laptop" }));
    await user.click(screen.getByRole("button", { name: "Yes, remove" }));
    await waitFor(() => expect(w.textContent).toContain(WARN_LEAD));
  });

  it("empties when a device turns on", async () => {
    current = { ...BASE, ntfy: false };
    const { wp } = turnOnModule();
    const user = userEvent.setup();
    render(<Harness webPush={wp} />);
    const w = await screen.findByTestId("webpush-warning");
    await settled();
    expect(w.textContent).toContain(WARN_LEAD);
    await user.click(trigger("webpush-turn-on") as HTMLElement);
    await waitFor(() => expect(w).toBeEmptyDOMElement());
  });

  it("is not mounted while the destinations are loading", async () => {
    current = { ...BASE, ntfy: false };
    const gate = deferred<Response>();
    routes["GET /api/notify/destinations"] = () => gate.promise;
    const wp = fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(NONE)) });
    render(<Harness webPush={wp} />);
    await screen.findByText("Loading destinations…");
    expect(warning()).toBeNull();
    await act(async () => {
      gate.resolve(json({ destinations: [] }));
    });
    expect(await screen.findByTestId("webpush-warning")).toBeInTheDocument();
  });

  it("is not mounted after a failed destinations load, even though the default would be undeliverable", async () => {
    current = { ...BASE, ntfy: false };
    routes["GET /api/notify/destinations"] = () => json({ error: "generic" }, 500);
    const wp = fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(NONE)) });
    render(<Harness webPush={wp} />);
    expect((await screen.findAllByRole("button", { name: "Try again" })).length).toBeGreaterThan(0);
    expect(warning()).toBeNull();
  });
});
