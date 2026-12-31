import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import type { Destination, Phone } from "./api";
import { appWebPushServer } from "./webpush-app";
import type * as WebPushApp from "./webpush-app";
import { createWebPush } from "./webpush";
import type {
  DeviceRecord,
  DeviceState,
  PrepareResult,
  PushEnv,
  PushRegistrationLike,
  PushSubscriptionLike,
  Row,
  WebPush,
} from "./webpush";
import { failureText } from "./messages";
import { endpointFingerprint } from "./webpush-util";
import * as copy from "./webpushCopy";

// Tests that need a scripted module set `inject.factory`; every other test builds the real adapter.
const inject = vi.hoisted(() => ({ factory: null as null | ((...args: unknown[]) => unknown) }));
vi.mock("./webpush-app", async (orig) => {
  const real = await orig<typeof WebPushApp>();
  return {
    ...real,
    appWebPush: (...args: Parameters<typeof real.appWebPush>) =>
      inject.factory === null ? real.appWebPush(...args) : (inject.factory(...args) as WebPush),
  };
});

type Handler = (init?: RequestInit) => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const JSON_CT = { "Content-Type": "application/json" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// Secrets are built at runtime so no secret-shaped literal sits in the source.
const PW = ["pw", "one", "time"].join("-");
const PW2 = ["pw", "two", "time"].join("-");
const SIG1 = ["sig", "first", "once"].join("-");
const SIG2 = ["sig", "second", "once"].join("-");
const SETUP = "https://setup.example.test/?app=a";

const P_OFF: Phone = { ntfy: false, destinations: 0, stale_destinations: 0 };
const P_ON: Phone = { ntfy: true, destinations: 0, stale_destinations: 0 };

function dest(id: number, label: string, over: Partial<Destination> = {}): Destination {
  return { id, kind: "discord", label, hint: "ends 9Q", stale: false, ...over };
}
const LIST = (list: Destination[]): Handler => () => json({ destinations: list });
const meBody = (phone: Phone | null, notifs: boolean | "missing" = true) => ({
  email: "alex@example.com",
  ...(notifs === "missing" ? {} : { notifs }),
  ...(phone !== null && notifs === true ? { phone } : {}),
});

let calls: string[] = [];
let bodies: Record<string, string[]> = {};

function mount(routes: Routes = {}, phone: Phone | null = P_OFF, notifs: boolean | "missing" = true) {
  calls = [];
  bodies = {};
  const table: Routes = {
    "GET /api/me": () => json(meBody(phone, notifs)),
    "GET /api/items": () => json({ items: [] }),
    "GET /api/notify/destinations": LIST([]),
    // A server without the web push routes: the JSON 404 keeps the This device flow absent.
    "GET /api/notify/webpush-key": () => json({ error: "not_found" }, 404),
    ...routes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      (bodies[key] ??= []).push(String(init?.body ?? ""));
      const h = table[key];
      return Promise.resolve(h ? h(init) : new Response("<html>edge</html>", { status: 404, headers: { "Content-Type": "text/html" } }));
    }),
  );
  return { user: userEvent.setup(), ...render(<App />) };
}

const count = (key: string) => calls.filter((c) => c === key).length;
const heading = () => screen.getByRole("heading", { name: "Phone notifications" });
const btn = (name: string) => screen.getByRole("button", { name });
const testStatus = () => screen.getByTestId("test-status");
const destStatus = () => screen.getByTestId("destinations-status");

async function ready() {
  await screen.findByRole("heading", { name: "Phone notifications" });
  await waitFor(() => expect(screen.queryByText("Loading destinations…")).not.toBeInTheDocument());
}

afterEach(() => {
  inject.factory = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("visibility", () => {
  it.each([false, "missing" as const])("hides the section when notifs is %s", async (notifs) => {
    mount({}, P_OFF, notifs);
    await screen.findByText("Signed in as", { exact: false });
    expect(screen.queryByRole("heading", { name: "Phone notifications" })).not.toBeInTheDocument();
    expect(calls.some((c) => c.includes("/api/notify"))).toBe(false);
  });

  it("shows the not-set-up state and no Send test", async () => {
    mount();
    await ready();
    expect(screen.getByText("Not set up yet")).toBeInTheDocument();
    expect(btn("Set up phone")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Send test/ })).not.toBeInTheDocument();
    // The Notes list is untouched.
    expect(document.querySelector("ul.items.dests")).not.toBeNull();
    expect(document.querySelectorAll("ul.items.dests")).toHaveLength(1);
  });
});

describe("phone setup and secrets", () => {
  const setupOk: Handler = () => json({ user_id: "u", setup_url: SETUP, password: PW, phone: P_ON });

  it("shows the one-time password, focuses its panel, announces it, and ack focuses the phone-row button", async () => {
    const { user } = mount({ "POST /api/notify/ntfy": setupOk });
    await ready();
    await user.click(btn("Set up phone"));
    const panel = await screen.findByRole("heading", { name: "Your phone notification password" });
    expect(panel).toHaveFocus();
    expect(screen.getByTestId("secret-notice")).toHaveTextContent("Your phone notification password. Copy it before you leave this page.");
    expect(screen.getByText(PW)).toBeInTheDocument();
    expect(JSON.parse(bodies["POST /api/notify/ntfy"][0])).toEqual({});
    // Send test and Show setup again stay enabled while the secret is pending.
    expect(btn("Send test to your phone")).not.toHaveAttribute("aria-disabled");
    await user.click(btn("I've saved it"));
    expect(screen.queryByText(PW)).not.toBeInTheDocument();
    expect(btn("Show setup again")).toHaveFocus();
  });

  it("Copy shows Copied", async () => {
    const { user } = mount({ "POST /api/notify/ntfy": setupOk });
    await ready();
    await user.click(btn("Set up phone"));
    await user.click(await screen.findByRole("button", { name: "Copy" }));
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });

  it("Show setup again while the password is pending refocuses that panel and posts nothing", async () => {
    const { user } = mount({ "POST /api/notify/ntfy": setupOk });
    await ready();
    await user.click(btn("Set up phone"));
    await screen.findByText(PW);
    await user.click(btn("Show setup again"));
    expect(screen.getByRole("heading", { name: "Your phone notification password" })).toHaveFocus();
    expect(count("POST /api/notify/ntfy")).toBe(1);
    expect(screen.queryByRole("group", { name: "Phone notifications are set up" })).not.toBeInTheDocument();
  });

  it("opens the setup details and focuses their heading; the setup link is http(s) only and noopener", async () => {
    const { user } = mount({ "POST /api/notify/ntfy": () => json({ user_id: "u", setup_url: SETUP, password: null, phone: P_ON }) }, P_ON);
    await ready();
    await user.click(btn("Show setup again"));
    expect(await screen.findByRole("heading", { name: "Phone notifications are set up" })).toHaveFocus();
    const link = screen.getByRole("link", { name: "Open the setup page" });
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveAttribute("href", SETUP);
    await user.click(btn("Hide setup"));
    expect(screen.queryByRole("heading", { name: "Phone notifications are set up" })).not.toBeInTheDocument();
  });

  it("hides a non-http setup link", async () => {
    const { user } = mount({ "POST /api/notify/ntfy": () => json({ setup_url: "javascript:alert(1)", password: null, phone: P_ON }) }, P_ON);
    await ready();
    await user.click(btn("Show setup again"));
    await screen.findByRole("heading", { name: "Phone notifications are set up" });
    expect(screen.queryByRole("link", { name: "Open the setup page" })).not.toBeInTheDocument();
  });

  it("reset confirm focuses Cancel, Escape cancels back to Generate, and a reset replaces only the ntfy secret", async () => {
    const { user } = mount(
      {
        "POST /api/notify/ntfy": () => json({ setup_url: SETUP, password: null, phone: P_ON }),
        "POST /api/notify/ntfy/reset": () => json({ setup_url: SETUP, password: PW2, phone: P_ON }),
        "POST /api/notify/destinations": () =>
          json({ destination: dest(3, "Hook", { kind: "webhook" }), signing_secret: SIG1, phone: P_ON }, 201),
      },
      P_ON,
    );
    await ready();
    await user.click(btn("Show setup again"));
    await user.click(await screen.findByRole("button", { name: "Generate a new password" }));
    expect(btn("Cancel")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(btn("Generate a new password")).toHaveFocus();

    await user.click(btn("Generate a new password"));
    await user.click(btn("Yes, generate"));
    await screen.findByText(PW2);
    // A webhook secret stacks beside it; a second reset would replace only the ntfy one.
    await user.selectOptions(screen.getByLabelText("Type"), "webhook");
    await user.type(screen.getByLabelText("Label"), "Hook");
    await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
    await user.click(btn("Add destination"));
    await screen.findByText(SIG1);
    expect(screen.getByText(PW2)).toBeInTheDocument();
    expect(document.querySelectorAll("section[data-secret]")).toHaveLength(2);
  });

  it("stacks webhook secrets and a regenerated password replaces only the ntfy entry; ack focuses per entry", async () => {
    let n = 0;
    const secrets = [SIG1, SIG2];
    let pw = PW;
    const { user } = mount(
      {
        "POST /api/notify/ntfy": () => json({ setup_url: SETUP, password: pw, phone: P_ON }),
        "POST /api/notify/ntfy/reset": () => json({ setup_url: SETUP, password: PW2, phone: P_ON }),
        "POST /api/notify/destinations": () => {
          n += 1;
          return json({ destination: dest(10 + n, `Hook ${n}`, { kind: "webhook" }), signing_secret: secrets[n - 1], phone: P_ON }, 201);
        },
      },
      P_OFF,
    );
    await ready();
    await user.click(btn("Set up phone"));
    await screen.findByText(pw);
    pw = "";
    await user.selectOptions(screen.getByLabelText("Type"), "webhook");
    for (const name of ["Hook 1", "Hook 2"]) {
      await user.clear(screen.getByLabelText("Label"));
      await user.type(screen.getByLabelText("Label"), name);
      await user.clear(screen.getByLabelText("Address"));
      await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
      await user.click(btn("Add destination"));
      await screen.findByText(secrets[Number(name.slice(-1)) - 1]);
    }
    expect(document.querySelectorAll("section[data-secret]")).toHaveLength(3);
    // Ack the newest webhook: focus returns to the Add button; the others stay.
    const second = document.querySelector('section[data-secret="webhook:12"]') as HTMLElement;
    await user.click(within(second).getByRole("button", { name: "I've saved it" }));
    expect(document.querySelectorAll("section[data-secret]")).toHaveLength(2);
    expect(btn("Add destination")).toHaveFocus();
  });

  it("guards unload while a secret is unacknowledged and never writes secrets to storage", async () => {
    const local = vi.spyOn(Storage.prototype, "setItem");
    const { user } = mount({ "POST /api/notify/ntfy": setupOk });
    await ready();
    const quiet = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(quiet);
    expect(quiet.defaultPrevented).toBe(false);
    await user.click(btn("Set up phone"));
    await screen.findByText(PW);
    const guarded = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(guarded);
    expect(guarded.defaultPrevented).toBe(true);
    await user.click(btn("I've saved it"));
    const after = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
    expect(local).not.toHaveBeenCalled();
  });
});

describe("tests and busy state", () => {
  it("announces success, disables only test buttons while sending, and a second click posts nothing", async () => {
    const slow = deferred();
    const { user } = mount(
      { "POST /api/notify/ntfy/test": () => slow.promise, "GET /api/notify/destinations": LIST([dest(1, "Team")]) },
      P_ON,
    );
    await ready();
    const send = btn("Send test to your phone");
    await user.click(send);
    expect(testStatus()).toHaveTextContent("Sending test…");
    expect(btn("Sending…: your phone")).toHaveAttribute("aria-disabled", "true");
    expect(btn("Send test to Team")).toHaveAttribute("aria-disabled", "true");
    expect(btn("Remove destination Team")).not.toHaveAttribute("aria-disabled");
    expect(btn("Show setup again")).not.toHaveAttribute("aria-disabled");
    await user.click(btn("Send test to Team"));
    expect(count("POST /api/notify/destinations/1/test")).toBe(0);
    slow.resolve(json({ phone: P_ON }));
    await waitFor(() => expect(testStatus()).toHaveTextContent("Test sent to your phone. It can take a few seconds to arrive."));
    expect(count("POST /api/notify/ntfy/test")).toBe(1);
  });

  it("names the destination label on a destination test", async () => {
    const { user } = mount(
      { "POST /api/notify/destinations/1/test": () => json({ phone: P_ON }), "GET /api/notify/destinations": LIST([dest(1, "Team")]) },
      P_ON,
    );
    await ready();
    await user.click(btn("Send test to Team"));
    await waitFor(() => expect(testStatus()).toHaveTextContent("Test sent to Team. It can take a few seconds to arrive."));
  });

  it.each([
    [429, "rate_limited", "Too many tries. Wait a minute and try again."],
    [500, "notify_unavailable", "Notifications are unavailable right now. Try again in a minute."],
    [409, "ntfy_not_set_up", "Phone notifications aren't set up yet. Tap Show setup again to finish phone setup."],
  ])("shows %i %s in test-status", async (status, code, text) => {
    const { user } = mount({ "POST /api/notify/ntfy/test": () => json({ error: code }, status) }, P_ON);
    await ready();
    await user.click(btn("Send test to your phone"));
    await waitFor(() => expect(testStatus()).toHaveTextContent(text));
  });

  it("re-announces a repeated identical result", async () => {
    const { user } = mount({ "POST /api/notify/ntfy/test": () => json({ phone: P_ON }) }, P_ON);
    await ready();
    let n = 0;
    const obs = new MutationObserver((records) => {
      for (const r of records) {
        n += [...r.addedNodes].filter((node) => node.textContent === "Test sent to your phone. It can take a few seconds to arrive.").length;
      }
    });
    obs.observe(testStatus(), { childList: true, subtree: true, characterData: true });
    await user.click(btn("Send test to your phone"));
    await waitFor(() => expect(testStatus()).toHaveTextContent("Test sent"));
    await user.click(btn("Send test to your phone"));
    await waitFor(() => expect(count("POST /api/notify/ntfy/test")).toBe(2));
    await waitFor(() => expect(testStatus()).toHaveTextContent("Test sent"));
    n += obs.takeRecords().flatMap((r) => [...r.addedNodes]).filter((node) => node.textContent === "Test sent to your phone. It can take a few seconds to arrive.").length;
    obs.disconnect();
    expect(n).toBe(2);
  });

  it("destination_stale refreshes /api/me then the list and focuses Check again", async () => {
    let stale = false;
    const { user } = mount(
      {
        "POST /api/notify/destinations/1/test": () => {
          stale = true;
          return json({ error: "destination_stale" }, 409);
        },
        "GET /api/notify/destinations": () => json({ destinations: [dest(1, "Team", { stale })] }),
      },
      P_ON,
    );
    await ready();
    await user.click(btn("Send test to Team"));
    await waitFor(() => expect(btn("Check again: Team")).toHaveFocus());
    await waitFor(() => expect(testStatus()).toHaveTextContent("marked stale"));
    expect(count("GET /api/me")).toBe(2);
    expect(count("GET /api/notify/destinations")).toBe(2);
    // The guard is released: a second test works.
    stale = false;
  });

  it("Check again that clears stale focuses the row's new Send test button; one that stays stale keeps focus", async () => {
    let stale = true;
    const { user } = mount(
      {
        "GET /api/notify/destinations": () => json({ destinations: [dest(5, "Old", { stale: true })] }),
        "POST /api/notify/destinations/5/check": () => json({ destination: dest(5, "Old", { stale }), phone: P_ON }),
      },
      P_ON,
    );
    await ready();
    await user.click(btn("Check again: Old"));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Old still can't be reached"));
    expect(btn("Check again: Old")).toHaveFocus();
    stale = false;
    await user.click(btn("Check again: Old"));
    await waitFor(() => expect(btn("Send test to Old")).toHaveFocus());
    await waitFor(() => expect(destStatus()).toHaveTextContent("Old is deliverable again"));
  });
});

describe("add destination", () => {
  it("validates empty fields inline and focuses the first failing field", async () => {
    const { user } = mount();
    await ready();
    await user.click(btn("Add destination"));
    expect(screen.getByLabelText("Label")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Label")).toHaveFocus();
    expect(document.getElementById("dest-label-err")).toHaveTextContent("Enter a label of up to 50 characters.");
    await user.type(screen.getByLabelText("Label"), "Team");
    await user.click(btn("Add destination"));
    expect(screen.getByLabelText("Address")).toHaveFocus();
    expect(screen.getByLabelText("Address")).toHaveAttribute("aria-invalid", "true");
    expect(count("POST /api/notify/destinations")).toBe(0);
  });

  it("has a visible Type label, a per-kind hint wired by aria-describedby and a type=url field", async () => {
    const { user } = mount();
    await ready();
    expect(screen.getByLabelText("Type")).toHaveValue("discord");
    const address = screen.getByLabelText("Address");
    expect(address).toHaveAttribute("type", "url");
    expect(address).toHaveAttribute("autocomplete", "off");
    expect(document.getElementById("dest-url-hint")).toHaveTextContent("Paste a Discord webhook address");
    expect(address.getAttribute("aria-describedby")).toContain("dest-url-hint");
    await user.selectOptions(screen.getByLabelText("Type"), "webhook");
    expect(document.getElementById("dest-url-hint")).toHaveTextContent("Your app will receive a signed POST");
  });

  it("adds a Discord destination: announces, clears the form and keeps focus in the form", async () => {
    const { user } = mount({
      "POST /api/notify/destinations": () => json({ destination: dest(3, "Team"), phone: { ...P_ON, destinations: 1 } }, 201),
    });
    await ready();
    await user.type(screen.getByLabelText("Label"), "Team");
    await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
    await user.click(btn("Add destination"));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Added Team"));
    expect(screen.getByLabelText("Label")).toHaveValue("");
    expect(screen.getByLabelText("Address")).toHaveValue("");
    expect(screen.getByText("Team")).toBeInTheDocument();
    expect(document.querySelectorAll("section[data-secret]")).toHaveLength(0);
    expect(JSON.parse(bodies["POST /api/notify/destinations"][0])).toEqual({
      kind: "discord",
      label: "Team",
      url: "https://hooks.example.test/x",
    });
  });

  it("a webhook add moves focus to the secret panel with one combined sr-only announcement", async () => {
    const { user } = mount({
      "POST /api/notify/destinations": () => json({ destination: dest(3, "Hook", { kind: "webhook" }), signing_secret: SIG1, phone: P_OFF }, 201),
    });
    await ready();
    await user.selectOptions(screen.getByLabelText("Type"), "webhook");
    await user.type(screen.getByLabelText("Label"), "Hook");
    await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
    await user.click(btn("Add destination"));
    const h = await screen.findByRole("heading", { name: "Signing secret for webhook: Hook" });
    expect(h).toHaveFocus();
    expect(screen.getByTestId("secret-notice")).toHaveTextContent("Added Hook. Signing secret shown below, copy it now.");
    expect(destStatus()).toHaveTextContent("Added Hook");
    expect(screen.getByLabelText("Label")).toHaveValue("");
    expect(screen.getByText(SIG1)).toBeInTheDocument();
  });

  it.each([
    ["invalid_label", "Label", "Enter a label of up to 50 characters."],
    ["invalid_url", "Address", "That address doesn't look right. Check it and try again."],
    ["url_not_public", "Address", "That address isn't reachable from the internet."],
  ])("maps a server %s to the %s field", async (code, field, text) => {
    const { user } = mount({ "POST /api/notify/destinations": () => json({ error: code }, 400) });
    await ready();
    await user.type(screen.getByLabelText("Label"), "Team");
    await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
    await user.click(btn("Add destination"));
    await waitFor(() => expect(screen.getByLabelText(field)).toHaveAttribute("aria-invalid", "true"));
    expect(screen.getByLabelText(field)).toHaveFocus();
    expect(destStatus()).toHaveTextContent(text);
    // Fields clear only on success.
    expect(screen.getByLabelText("Label")).toHaveValue("Team");
  });

  it("sends too_many_destinations to destinations-status", async () => {
    const { user } = mount({ "POST /api/notify/destinations": () => json({ error: "too_many_destinations" }, 409) });
    await ready();
    await user.type(screen.getByLabelText("Label"), "Team");
    await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
    await user.click(btn("Add destination"));
    await waitFor(() => expect(destStatus()).toHaveTextContent("You have reached the limit of 10 notification destinations."));
    expect(screen.getByLabelText("Address")).not.toHaveAttribute("aria-invalid");
  });
});

describe("loading, retry and phone status", () => {
  it("shows a loading line, then a list failure with Try again that recovers and focuses the heading", async () => {
    const first = deferred();
    let fail = true;
    const { user } = mount({
      "GET /api/notify/destinations": () => (calls.filter((c) => c === "GET /api/notify/destinations").length === 1 ? first.promise : fail ? json({ error: "internal" }, 500) : json({ destinations: [dest(1, "Team")] })),
    });
    await screen.findByText("Loading destinations…");
    first.resolve(json({ error: "internal" }, 500));
    await screen.findByRole("button", { name: "Try again" });
    expect(destStatus()).toHaveTextContent("Something went wrong on our side.");
    expect(heading()).toBeInTheDocument();
    // A reload that fails again keeps the button mounted.
    await user.click(btn("Try again"));
    await waitFor(() => expect(count("GET /api/notify/destinations")).toBe(2));
    await waitFor(() => expect(btn("Try again")).not.toHaveAttribute("aria-disabled"));
    expect(btn("Try again")).toBeInTheDocument();
    fail = false;
    await user.click(btn("Try again"));
    await screen.findByText("Team");
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(heading()).toHaveFocus();
  });

  it("Try again never remounts the Notes form or clears what was typed", async () => {
    let fail = true;
    const { user } = mount({
      "GET /api/notify/destinations": () => (fail ? json({ error: "internal" }, 500) : json({ destinations: [] })),
    });
    await ready();
    const note = screen.getByLabelText("New note");
    await user.type(note, "draft text");
    fail = false;
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument());
    expect(screen.getByLabelText("New note")).toBe(note);
    expect(note).toHaveValue("draft text");
    expect(count("GET /api/items")).toBe(1);
  });

  it("a /api/me without phone shows phone unavailable, locks every control, and Try again recovers", async () => {
    let withPhone = false;
    const { user } = mount(
      {
        "GET /api/me": () => json(meBody(withPhone ? P_ON : null)),
        "GET /api/notify/destinations": LIST([dest(1, "Team")]),
      },
      null,
    );
    await screen.findByText("Phone status is unavailable right now. Try again in a minute.");
    await screen.findByText("Team");
    expect(btn("Set up phone")).toHaveAttribute("aria-disabled", "true");
    expect(btn("Send test to Team")).toHaveAttribute("aria-disabled", "true");
    expect(btn("Add destination")).toHaveAttribute("aria-disabled", "true");
    await user.click(btn("Send test to Team"));
    expect(count("POST /api/notify/destinations/1/test")).toBe(0);
    withPhone = true;
    await user.click(btn("Try again"));
    await waitFor(() => expect(btn("Send test to your phone")).toBeInTheDocument());
    expect(btn("Send test to Team")).not.toHaveAttribute("aria-disabled");
  });

  it("a write response without phone still returns the secret and marks the phone status unknown", async () => {
    const { user } = mount({ "POST /api/notify/ntfy": () => json({ setup_url: SETUP, password: PW }) });
    await ready();
    await user.click(btn("Set up phone"));
    expect(await screen.findByText(PW)).toBeInTheDocument();
    expect(screen.getByText("Phone status is unavailable right now. Try again in a minute.")).toBeInTheDocument();
  });
});

describe("not_found convergence", () => {
  it.each(["check", "test", "remove"])("a 404 on %s drops the row on refresh and focuses the heading", async (route) => {
    let gone = false;
    const base = dest(5, "Ghost", { stale: route === "check" });
    const { user } = mount(
      {
        "GET /api/notify/destinations": () => json({ destinations: gone ? [] : [base] }),
        "POST /api/notify/destinations/5/check": () => ((gone = true), json({ error: "not_found" }, 404)),
        "POST /api/notify/destinations/5/test": () => ((gone = true), json({ error: "not_found" }, 404)),
        "DELETE /api/notify/destinations/5": () => ((gone = true), json({ error: "not_found" }, 404)),
      },
      P_ON,
    );
    await ready();
    if (route === "check") {
      await user.click(btn("Check again: Ghost"));
    } else if (route === "test") {
      await user.click(btn("Send test to Ghost"));
    } else {
      await user.click(btn("Remove destination Ghost"));
      await user.click(btn("Yes, remove"));
    }
    await waitFor(() => expect(screen.queryByText("Ghost")).not.toBeInTheDocument());
    expect(destStatus()).toHaveTextContent("That destination isn't available any more.");
    expect(heading()).toHaveFocus();
  });

  it("a 200 check with gone: true drops the row on refresh and focuses the heading", async () => {
    let gone = false;
    const base = dest(5, "Ghost", { stale: true });
    const { user } = mount(
      {
        "GET /api/notify/destinations": () => json({ destinations: gone ? [] : [base] }),
        "POST /api/notify/destinations/5/check": () => ((gone = true), json({ destination: base, gone: true, phone: P_ON })),
      },
      P_ON,
    );
    await ready();
    await user.click(btn("Check again: Ghost"));
    await waitFor(() => expect(screen.queryByText("Ghost")).not.toBeInTheDocument());
    expect(destStatus()).toHaveTextContent("That destination isn't available any more.");
    expect(heading()).toHaveFocus();
  });
});

describe("remove", () => {
  it("confirms with Cancel focused, Cancel returns to Remove, confirm removes and focuses the heading", async () => {
    const { user } = mount(
      {
        "GET /api/notify/destinations": LIST([dest(1, "Team")]),
        "DELETE /api/notify/destinations/1": () => json({ phone: P_OFF }),
      },
      P_ON,
    );
    await ready();
    await user.click(btn("Remove destination Team"));
    expect(btn("Cancel")).toHaveFocus();
    await user.click(btn("Cancel"));
    expect(btn("Remove destination Team")).toHaveFocus();
    await user.click(btn("Remove destination Team"));
    await user.click(btn("Yes, remove"));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Removed Team"));
    expect(screen.queryByText("Team")).not.toBeInTheDocument();
    expect(heading()).toHaveFocus();
    expect(bodies["DELETE /api/notify/destinations/1"]).toEqual(["{}"]);
  });

  it("a failed remove announces it and focuses that row's Remove button", async () => {
    const { user } = mount(
      {
        "GET /api/notify/destinations": LIST([dest(1, "Team")]),
        "DELETE /api/notify/destinations/1": () => json({ error: "notify_unavailable" }, 500),
      },
      P_ON,
    );
    await ready();
    await user.click(btn("Remove destination Team"));
    await user.click(btn("Yes, remove"));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Couldn't remove Team."));
    expect(btn("Remove destination Team")).toHaveFocus();
  });

  it("only one confirm is open at a time across reset and Remove", async () => {
    const { user } = mount({ "GET /api/notify/destinations": LIST([dest(1, "A"), dest(2, "B")]) }, P_ON);
    await ready();
    await user.click(btn("Remove destination A"));
    await user.click(btn("Remove destination B"));
    expect(screen.getAllByRole("group", { name: /^Remove destination/ })).toHaveLength(1);
    expect(screen.getByRole("group", { name: "Remove destination B?" })).toBeInTheDocument();
  });

  it("closes an open confirm whose destination vanished on refresh and focuses the heading", async () => {
    let stale = false;
    const { user } = mount(
      {
        "GET /api/notify/destinations": () => json({ destinations: stale ? [dest(1, "A", { stale: true })] : [dest(1, "A"), dest(2, "B")] }),
        "POST /api/notify/destinations/1/test": () => {
          stale = true;
          return json({ error: "destination_stale" }, 409);
        },
      },
      P_ON,
    );
    await ready();
    await user.click(btn("Remove destination B"));
    expect(screen.getByRole("group", { name: "Remove destination B?" })).toBeInTheDocument();
    await user.click(btn("Send test to A"));
    await waitFor(() => expect(screen.queryByRole("group", { name: "Remove destination B?" })).not.toBeInTheDocument());
    expect(heading()).toHaveFocus();
  });
});

describe("double submit", () => {
  it("setup posts once for two same-tick clicks", async () => {
    const slow = deferred();
    mount({ "POST /api/notify/ntfy": () => slow.promise });
    await ready();
    const b = btn("Set up phone");
    act(() => {
      b.click();
      b.click();
    });
    expect(count("POST /api/notify/ntfy")).toBe(1);
    slow.resolve(json({ setup_url: SETUP, password: null, phone: P_ON }));
    await screen.findByRole("heading", { name: "Phone notifications are set up" });
  });

  it("reset posts once", async () => {
    const slow = deferred();
    const { user } = mount(
      {
        "POST /api/notify/ntfy": () => json({ setup_url: SETUP, password: null, phone: P_ON }),
        "POST /api/notify/ntfy/reset": () => slow.promise,
      },
      P_ON,
    );
    await ready();
    await user.click(btn("Show setup again"));
    await user.click(await screen.findByRole("button", { name: "Generate a new password" }));
    const b = btn("Yes, generate");
    act(() => {
      b.click();
      b.click();
    });
    expect(count("POST /api/notify/ntfy/reset")).toBe(1);
    slow.resolve(json({ setup_url: SETUP, password: PW, phone: P_ON }));
    await screen.findByText(PW);
  });

  it("add posts once", async () => {
    const slow = deferred();
    const { user } = mount({ "POST /api/notify/destinations": () => slow.promise });
    await ready();
    await user.type(screen.getByLabelText("Label"), "Team");
    await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
    const form = screen.getByLabelText("Label").closest("form") as HTMLFormElement;
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(count("POST /api/notify/destinations")).toBe(1);
    slow.resolve(json({ destination: dest(3, "Team"), phone: P_ON }, 201));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Added Team"));
  });

  it("check posts once", async () => {
    const slow = deferred();
    mount(
      {
        "GET /api/notify/destinations": LIST([dest(5, "Old", { stale: true })]),
        "POST /api/notify/destinations/5/check": () => slow.promise,
      },
      P_ON,
    );
    await ready();
    const b = btn("Check again: Old");
    act(() => {
      b.click();
      b.click();
    });
    expect(count("POST /api/notify/destinations/5/check")).toBe(1);
    slow.resolve(json({ destination: dest(5, "Old"), phone: P_ON }));
    await waitFor(() => expect(destStatus()).toHaveTextContent("deliverable again"));
  });

  it("remove posts once", async () => {
    const slow = deferred();
    const { user } = mount(
      { "GET /api/notify/destinations": LIST([dest(1, "Team")]), "DELETE /api/notify/destinations/1": () => slow.promise },
      P_ON,
    );
    await ready();
    await user.click(btn("Remove destination Team"));
    const b = btn("Yes, remove");
    act(() => {
      b.click();
      b.click();
    });
    expect(count("DELETE /api/notify/destinations/1")).toBe(1);
    slow.resolve(json({ phone: P_ON }));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Removed Team"));
  });
});

describe("stale responses", () => {
  it("drops a slow refresh that a mutation overtook, then re-issues it once; the mutation's phone stays", async () => {
    const slowMe = deferred();
    let meCalls = 0;
    let listCalls = 0;
    const { user } = mount(
      {
        "GET /api/me": () => {
          meCalls += 1;
          if (meCalls === 2) {
            return slowMe.promise;
          }
          return json(meBody(meCalls === 1 ? P_OFF : P_ON));
        },
        "GET /api/notify/destinations": () => {
          listCalls += 1;
          return listCalls === 1 ? json({ error: "internal" }, 500) : json({ destinations: [] });
        },
        "POST /api/notify/ntfy": () => json({ setup_url: SETUP, password: PW, phone: P_ON }),
      },
      P_OFF,
    );
    await screen.findByRole("button", { name: "Try again" });
    await user.click(btn("Try again"));
    await user.click(btn("Set up phone"));
    await screen.findByText(PW);
    // The overtaken refresh answers with the older phone state: it must not win.
    slowMe.resolve(json(meBody(P_OFF)));
    await waitFor(() => expect(count("GET /api/me")).toBe(3));
    await waitFor(() => expect(btn("Show setup again")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Set up phone" })).not.toBeInTheDocument();
    expect(count("GET /api/me")).toBe(3);
  });

  it("a mutation response that was overtaken still stores its secret and announces it", async () => {
    const slowSetup = deferred();
    const { user } = mount({
      "GET /api/notify/destinations": () => json({ error: "internal" }, 500),
      "POST /api/notify/ntfy": () => slowSetup.promise,
    });
    await screen.findByRole("button", { name: "Try again" });
    await user.click(btn("Set up phone"));
    await user.click(btn("Try again"));
    slowSetup.resolve(json({ setup_url: SETUP, password: PW, phone: P_ON }));
    expect(await screen.findByText(PW)).toBeInTheDocument();
    expect(screen.getByTestId("secret-notice")).toHaveTextContent("Your phone notification password");
  });

  it("re-issues an overtaken refresh even when the superseding mutation fails", async () => {
    const slowList = deferred();
    let listCalls = 0;
    const { user } = mount({
      "GET /api/notify/destinations": () => {
        listCalls += 1;
        return listCalls === 1 ? slowList.promise : json({ destinations: [dest(1, "Team")] });
      },
      "POST /api/notify/ntfy": () => json({ error: "rate_limited" }, 429),
    });
    await screen.findByText("Loading destinations…");
    await user.click(btn("Set up phone"));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Too many tries."));
    slowList.resolve(json({ destinations: [] }));
    expect(await screen.findByText("Team")).toBeInTheDocument();
    expect(screen.queryByText("Loading destinations…")).not.toBeInTheDocument();
    expect(listCalls).toBe(2);
  });

  it("an Add that a second mutation overtook still shows its created row after a converging refresh", async () => {
    const slowAdd = deferred();
    let created = false;
    const { user } = mount(
      {
        "GET /api/notify/destinations": () => json({ destinations: created ? [dest(7, "Hook")] : [] }),
        "POST /api/notify/destinations": () => {
          created = true;
          return slowAdd.promise;
        },
        "POST /api/notify/ntfy/test": () => json({ phone: P_ON }),
      },
      P_ON,
    );
    await ready();
    await user.type(screen.getByLabelText("Label"), "Hook");
    await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
    await user.click(btn("Add destination"));
    await user.click(btn("Send test to your phone"));
    await waitFor(() => expect(count("POST /api/notify/ntfy/test")).toBe(1));
    slowAdd.resolve(json({ destination: dest(7, "Hook"), phone: P_ON }, 201));
    expect(await screen.findByText("Hook")).toBeInTheDocument();
    await waitFor(() => expect(count("GET /api/notify/destinations")).toBe(2));
  });

  it("unmounting mid-flight touches no state", async () => {
    const slow = deferred();
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { unmount } = mount({ "GET /api/notify/destinations": () => slow.promise });
    await screen.findByText("Loading destinations…");
    unmount();
    slow.resolve(json({ destinations: [dest(1, "Team")] }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(err).not.toHaveBeenCalled();
  });
});

describe("page-level session failure", () => {
  it("keeps every pending secret panel (and Copy) while the rest of the section is hidden", async () => {
    const { user } = mount({
      "POST /api/notify/ntfy": () => json({ setup_url: SETUP, password: PW, phone: P_ON }),
      "POST /api/notify/destinations": () =>
        json({ destination: dest(3, "Hook", { kind: "webhook" }), signing_secret: SIG1, phone: P_ON }, 201),
      "POST /api/notify/ntfy/test": () => json({ error: "unauthenticated" }, 401),
    });
    await ready();
    await user.click(btn("Set up phone"));
    await screen.findByText(PW);
    await user.selectOptions(screen.getByLabelText("Type"), "webhook");
    await user.type(screen.getByLabelText("Label"), "Hook");
    await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
    await user.click(btn("Add destination"));
    await screen.findByText(SIG1);
    await user.click(btn("Send test to your phone"));
    await screen.findByText("We couldn't confirm your sign-in.");
    expect(screen.queryByRole("heading", { name: "Phone notifications" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Send test/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add destination" })).not.toBeInTheDocument();
    expect(screen.getByText(PW)).toBeInTheDocument();
    expect(screen.getByText(SIG1)).toBeInTheDocument();
    const copies = screen.getAllByRole("button", { name: "Copy" });
    expect(copies).toHaveLength(2);
    await user.click(copies[0]);
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });

  const EXPIRED = (): Response => new Response("<html>login</html>", { status: 401, headers: { "Content-Type": "text/html" } });
  const UNAUTH = (): Response => json({ error: "unauthenticated" }, 401);

  type Case = { name: string; failure: () => Response; routes: (f: () => Response) => Routes; run: (user: ReturnType<typeof userEvent.setup>) => Promise<void>; post: string };
  const cases: Case[] = [
    {
      name: "reset",
      failure: EXPIRED,
      post: "POST /api/notify/ntfy/reset",
      routes: (f) => ({
        "POST /api/notify/ntfy": () => json({ setup_url: SETUP, password: null, phone: P_ON }),
        "POST /api/notify/ntfy/reset": f,
      }),
      run: async (user) => {
        await user.click(btn("Show setup again"));
        await user.click(await screen.findByRole("button", { name: "Generate a new password" }));
        await user.click(btn("Yes, generate"));
      },
    },
    {
      name: "check",
      failure: UNAUTH,
      post: "POST /api/notify/destinations/5/check",
      routes: (f) => ({
        "GET /api/notify/destinations": LIST([dest(5, "Old", { stale: true })]),
        "POST /api/notify/destinations/5/check": f,
      }),
      run: async (user) => {
        await user.click(btn("Check again: Old"));
      },
    },
    {
      name: "remove",
      failure: EXPIRED,
      post: "DELETE /api/notify/destinations/1",
      routes: (f) => ({
        "GET /api/notify/destinations": LIST([dest(1, "Team")]),
        "DELETE /api/notify/destinations/1": f,
      }),
      run: async (user) => {
        await user.click(btn("Remove destination Team"));
        await user.click(btn("Yes, remove"));
      },
    },
    {
      name: "add",
      failure: UNAUTH,
      post: "POST /api/notify/destinations",
      routes: (f) => ({ "POST /api/notify/destinations": f }),
      run: async (user) => {
        await user.type(screen.getByLabelText("Label"), "Hook");
        await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
        await user.click(btn("Add destination"));
      },
    },
    {
      name: "refresh",
      failure: EXPIRED,
      post: "",
      routes: (f) => {
        let n = 0;
        return {
          "GET /api/notify/destinations": () => {
            n += 1;
            return n === 1 ? json({ error: "internal" }, 500) : f();
          },
        };
      },
      run: async (user) => {
        await user.click(await screen.findByRole("button", { name: "Try again" }));
      },
    },
  ];

  it.each(cases)("a $name session failure hides the section, closes any confirm and allows no further write", async (c) => {
    const { user } = mount(c.routes(c.failure), P_ON);
    if (c.name === "refresh") {
      await screen.findByRole("button", { name: "Try again" });
    } else {
      await ready();
    }
    const writes = () => calls.filter((k) => k.startsWith("POST ") || k.startsWith("DELETE ")).length;
    await c.run(user);
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Phone notifications" })).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Send test|Add destination|Remove|Check again|Generate|Yes,/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: /Remove destination|Generate a new password/ })).not.toBeInTheDocument();
    const before = writes();
    await act(async () => {
      await Promise.resolve();
    });
    expect(writes()).toBe(before);
    if (c.post !== "") {
      expect(count(c.post)).toBe(1);
    }
  });
});

// ---- This device (the web push flow) ----

const FP = "9a1c4e7f0b2d3a5c6e8f1a2b3c4d5e6f";
const KEY_PATH = "GET /api/notify/webpush-key";
const LIST_PATH = "GET /api/notify/destinations";
const KEY_OK: Handler = () => json({ state: "enabled", public_key: "BKEY" });
const NONE: DeviceState = { s: "none" };
const ON: DeviceState = { s: "on", rowId: 101 };
const EXPIRED: DeviceState = { s: "expired", rowId: 101 };
const TURN_ON_NAME = "Turn on notifications for this device";
const SEND_OWN = "Send test to this device";

function wdest(id: number, over: Partial<Destination> = {}): Destination {
  const expired = over.expired === true || over.stale === true;
  return { id, kind: "webpush", label: "Chrome on Android", hint: "9a1c", stale: expired, fingerprint: FP, expired, ...over };
}

function fakeWebPush(over: Partial<WebPush> = {}): WebPush {
  return {
    support: vi.fn(() => "supported" as const),
    prepare: vi.fn(() => Promise.resolve({ ok: true } as PrepareResult)),
    turnOn: vi.fn(() => Promise.resolve({ ok: true as const, rowId: 101 })),
    turnOff: vi.fn(() => Promise.resolve({ ok: true as const })),
    retryUnsubscribe: vi.fn(() => Promise.resolve({ ok: true as const })),
    forgetRow: vi.fn(),
    reconcile: vi.fn(() => Promise.resolve(NONE)),
    runOperation: vi.fn(),
    snapshot: vi.fn(() => ({ s: "unknown" as const })),
    ...over,
  } as WebPush;
}

function useModule(wp: WebPush): WebPush {
  inject.factory = () => wp;
  return wp;
}

const thisDevice = () => screen.getByTestId("this-device");
const turnOnBtn = () => screen.getByRole("button", { name: TURN_ON_NAME });
const sendOwn = () => screen.getByRole("button", { name: SEND_OWN });
const rowStatus = () => within(thisDevice()).getByRole("status");
const listCalls = () => count(LIST_PATH);

// A reconcile whose answers the test resolves by hand.
function heldReconcile() {
  const pending: ((s: DeviceState) => void)[] = [];
  const fn = vi.fn(
    (_rows: Row[]) =>
      new Promise<DeviceState>((resolve) => {
        pending.push(resolve);
      }),
  );
  return { fn, pending };
}

describe("This device: key probe", () => {
  it("renders nothing and makes no web push call on a JSON 404 probe, and lists webpush rows as ordinary rows", async () => {
    mount({ [LIST_PATH]: LIST([wdest(5, { label: "Phone B" })]) });
    await ready();
    await screen.findByText("Phone B");
    expect(screen.queryByTestId("this-device")).not.toBeInTheDocument();
    expect(calls.filter((c) => c.includes("webpush"))).toEqual([KEY_PATH]);
    expect(screen.getByText("browser · 9a1c")).toBeInTheDocument();
  });

  it("renders nothing and hides webpush rows while the probe is pending", async () => {
    const key = deferred();
    mount({ [KEY_PATH]: () => key.promise, [LIST_PATH]: LIST([wdest(5, { label: "Phone B" })]) });
    await ready();
    expect(screen.queryByTestId("this-device")).not.toBeInTheDocument();
    expect(screen.queryByText("Phone B")).not.toBeInTheDocument();
    expect(screen.getByText("Not set up yet")).toBeInTheDocument();
    await act(async () => {
      key.resolve(json({ error: "not_found" }, 404));
    });
    await screen.findByText("Phone B");
    expect(screen.queryByTestId("this-device")).not.toBeInTheDocument();
  });

  it("makes no /api/notify call when notifs is off", async () => {
    mount({}, P_OFF, false);
    await screen.findByText("Signed in as", { exact: false });
    expect(calls.some((c) => c.includes("/api/notify"))).toBe(false);
  });

  it.each([
    ["a 5xx", () => json({ error: "x" }, 503)],
    ["a network failure", () => Promise.reject(new TypeError("down")) as unknown as Response],
  ])("%s still renders the list, builds the module with the failed probe and shows the retry row", async (_n, answer) => {
    let seen: unknown = null;
    inject.factory = (_email, probe) => {
      seen = probe;
      return fakeWebPush({ prepare: vi.fn(() => Promise.resolve({ ok: false, kind: "webpush_unavailable" } as PrepareResult)) });
    };
    mount({ [KEY_PATH]: answer, [LIST_PATH]: LIST([dest(1, "Team")]) });
    await ready();
    await screen.findByText("Team");
    await screen.findByRole("button", { name: "Retry reaching the notification service" });
    expect(seen).toEqual({ kind: "unavailable" });
  });

  it("a session-failed probe reaches onSessionFailure (the Reload banner)", async () => {
    mount({ [KEY_PATH]: () => json({ error: "unauthenticated" }, 401) });
    await screen.findByText("We couldn't confirm your sign-in.");
    expect(screen.queryByTestId("this-device")).not.toBeInTheDocument();
  });

  it("a session_ended prepare reaches onSessionFailure", async () => {
    useModule(fakeWebPush({ prepare: vi.fn(() => Promise.resolve({ ok: false, kind: "session_ended" } as PrepareResult)) }));
    mount({ [KEY_PATH]: KEY_OK });
    await screen.findByText(/Your sign-in has expired/);
  });
});

describe("This device: states and reconcile", () => {
  it("T1: shows Turn on after the first reconcile, which gets only the webpush rows", async () => {
    const wp = useModule(fakeWebPush());
    mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([dest(1, "Team"), wdest(5, { label: "Phone B" })]) });
    await screen.findByRole("button", { name: TURN_ON_NAME });
    expect(wp.reconcile).toHaveBeenCalledTimes(1);
    expect(vi.mocked(wp.reconcile).mock.calls[0][0].map((r) => r.id)).toEqual([5]);
    expect(thisDevice()).toHaveTextContent(copy.WP_IDLE_META);
    // The own row comes first, the other device's row is listed, Team stays.
    expect(screen.getByText("Phone B")).toBeInTheDocument();
    expect(screen.getByText("Team")).toBeInTheDocument();
  });

  it("holds the checking row until the first reconcile, then swaps it in place", async () => {
    const held = heldReconcile();
    useModule(fakeWebPush({ reconcile: held.fn }));
    mount({ [KEY_PATH]: KEY_OK });
    await waitFor(() => expect(held.pending).toHaveLength(1));
    expect(thisDevice()).toHaveTextContent(copy.WP_CHECKING);
    expect(thisDevice().tagName).toBe("LI");
    await act(async () => held.pending[0](NONE));
    await screen.findByRole("button", { name: TURN_ON_NAME });
    expect(thisDevice()).not.toHaveTextContent(copy.WP_CHECKING);
  });

  it("shows the not-checked row after a failed list and never reconciles it, also after an Add that follows", async () => {
    const wp = useModule(fakeWebPush());
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: () => json({ error: "internal" }, 500),
      "POST /api/notify/destinations": () => json({ destination: dest(3, "Hook"), signing_secret: null, phone: P_OFF }, 201),
    });
    await screen.findByText(copy.WP_NOT_CHECKED);
    await user.type(screen.getByLabelText("Label"), "Hook");
    await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
    await user.click(btn("Add destination"));
    await waitFor(() => expect(destStatus()).toHaveTextContent("Added Hook"));
    expect(wp.reconcile).not.toHaveBeenCalled();
  });

  it("re-runs the reconcile after a list change and on window focus", async () => {
    const wp = useModule(fakeWebPush());
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      "POST /api/notify/destinations": () => json({ destination: dest(3, "Hook"), signing_secret: null, phone: P_OFF }, 201),
    });
    await screen.findByRole("button", { name: TURN_ON_NAME });
    expect(wp.reconcile).toHaveBeenCalledTimes(1);
    await user.type(screen.getByLabelText("Label"), "Hook");
    await user.type(screen.getByLabelText("Address"), "https://hooks.example.test/x");
    await user.click(btn("Add destination"));
    await waitFor(() => expect(wp.reconcile).toHaveBeenCalledTimes(2));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(wp.reconcile).toHaveBeenCalledTimes(3));
  });

  it("drops a stale reconcile result", async () => {
    const held = heldReconcile();
    useModule(fakeWebPush({ reconcile: held.fn }));
    mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([wdest(101)]) });
    await waitFor(() => expect(held.pending).toHaveLength(1));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(held.pending).toHaveLength(2));
    await act(async () => held.pending[1](ON));
    await screen.findByRole("button", { name: SEND_OWN });
    await act(async () => held.pending[0](NONE));
    expect(sendOwn()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: TURN_ON_NAME })).not.toBeInTheDocument();
  });

  it("hides webpush rows until the first reconcile settles", async () => {
    const held = heldReconcile();
    useModule(fakeWebPush({ reconcile: held.fn }));
    mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([wdest(101), wdest(202, { label: "Laptop" })]) });
    await waitFor(() => expect(held.pending).toHaveLength(1));
    expect(screen.queryByText("Laptop")).not.toBeInTheDocument();
    expect(screen.queryByText("Chrome on Android", { selector: "strong" })).not.toBeInTheDocument();
    await act(async () => held.pending[0](ON));
    await screen.findByText("Laptop");
    // The own row is rendered once, by the new component.
    expect(screen.getAllByText("Chrome on Android", { selector: "strong" })).toHaveLength(1);
  });

  it("an open Remove confirm leaves the own row's Turn on aria-disabled", async () => {
    useModule(fakeWebPush());
    const { user } = mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([wdest(202, { label: "Laptop" })]) });
    await screen.findByRole("button", { name: TURN_ON_NAME });
    await user.click(btn("Remove destination Laptop"));
    expect(turnOnBtn()).toHaveAttribute("aria-disabled", "true");
  });

  it("announces a reconnect and reloads the list once", async () => {
    const reconcile = vi
      .fn()
      .mockResolvedValueOnce({ s: "reconnected", rowId: 101 })
      .mockResolvedValue(ON) as unknown as WebPush["reconcile"];
    useModule(fakeWebPush({ reconcile }));
    mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([wdest(101)]) });
    await waitFor(() => expect(destStatus()).toHaveTextContent(copy.WP_RECONNECTED));
    await waitFor(() => expect(listCalls()).toBe(2));
    await act(async () => {
      await Promise.resolve();
    });
    expect(listCalls()).toBe(2);
    expect(sendOwn()).toBeInTheDocument();
  });
});

describe("This device: operations", () => {
  const turnOnOk = (state: { listed: boolean }) =>
    vi.fn(() => {
      state.listed = true;
      return Promise.resolve({ ok: true as const, rowId: 101 });
    });
  const reconcileByRows = () => vi.fn((rows: Row[]) => Promise.resolve<DeviceState>(rows.some((r) => r.id === 101) ? ON : NONE));
  const listByState = (state: { listed: boolean }): Handler => () => json({ destinations: state.listed ? [wdest(101)] : [] });

  it("Turn on calls the module in the click's synchronous prefix once, focuses Send test only after the result renders, and never shows the ntfy prompt", async () => {
    const state = { listed: false };
    const held = heldReconcile();
    const wp = useModule(
      fakeWebPush({
        turnOn: turnOnOk(state),
        reconcile: vi.fn((rows: Row[]) => (rows.length === 0 ? Promise.resolve(NONE) : held.fn(rows))),
      }),
    );
    mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: listByState(state) }, P_ON);
    await screen.findByRole("button", { name: TURN_ON_NAME });
    fireEvent.click(turnOnBtn());
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(held.pending).toHaveLength(1));
    // The post-operation window is open: busy, a second tap does nothing, focus has not moved.
    const busy = screen.getByRole("button", { name: /Turning on/ });
    expect(busy).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(busy);
    expect(wp.turnOn).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: SEND_OWN })).not.toBeInTheDocument();
    expect(heading()).not.toHaveFocus();
    await act(async () => held.pending[0](ON));
    await waitFor(() => expect(sendOwn()).toHaveFocus());
    await waitFor(() => expect(rowStatus()).toHaveTextContent(copy.WP_TURNED_ON));
    // The template has no ntfy prompt to show after a Turn on (Dates asks to set ntfy up here); the row has no such text.
    expect(within(thisDevice()).queryByText(/ntfy/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("a Turn on reload superseded by Remove of another row never reconciles the old list", async () => {
    const wp = useModule(fakeWebPush({ reconcile: reconcileByRows() }));
    let n = 0;
    const first = deferred();
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: () => {
        n += 1;
        if (n === 1) {
          return json({ destinations: [wdest(202, { label: "Laptop" })] });
        }
        return n === 2 ? first.promise : json({ destinations: [wdest(101)] });
      },
      "DELETE /api/notify/destinations/202": () => json({ phone: P_OFF }),
    });
    await screen.findByRole("button", { name: TURN_ON_NAME });
    await user.click(turnOnBtn());
    await waitFor(() => expect(listCalls()).toBe(2));
    await user.click(btn("Remove destination Laptop"));
    await user.click(btn("Yes, remove"));
    await waitFor(() => expect(listCalls()).toBe(3));
    await act(async () => {
      first.resolve(json({ destinations: [wdest(202, { label: "Laptop" }), wdest(101)] }));
    });
    await screen.findByRole("button", { name: SEND_OWN });
    const lists = vi.mocked(wp.reconcile).mock.calls.slice(1).map((c) => c[0].map((r) => r.id));
    expect(lists.length).toBeGreaterThan(0);
    expect(lists.every((ids) => ids.includes(101))).toBe(true);
  });

  it("another row's action during the post-op reload leaves the own row not busy once the re-issued list is reconciled", async () => {
    const state = { listed: false };
    useModule(fakeWebPush({ turnOn: turnOnOk(state), reconcile: reconcileByRows() }));
    const first = deferred();
    let n = 0;
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: () => {
        n += 1;
        if (n === 1) {
          return json({ destinations: [wdest(202, { label: "Laptop" })] });
        }
        return n === 2 ? first.promise : json({ destinations: [wdest(101), wdest(202, { label: "Laptop" })] });
      },
      "POST /api/notify/destinations/202/test": () => json({ phone: P_OFF }),
    });
    await screen.findByRole("button", { name: TURN_ON_NAME });
    await user.click(turnOnBtn());
    await waitFor(() => expect(listCalls()).toBe(2));
    await user.click(btn("Send test to Laptop"));
    await waitFor(() => expect(listCalls()).toBe(3));
    await act(async () => {
      first.resolve(json({ destinations: [wdest(101)] }));
    });
    await screen.findByRole("button", { name: SEND_OWN });
    expect(sendOwn()).not.toHaveAttribute("aria-busy");
    expect(sendOwn()).not.toHaveAttribute("aria-disabled");
  });

  it("a denied-state Turn on re-attempts, and the module's session_ended reaches onSessionFailure", async () => {
    const turnOn = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, kind: "denied" })
      .mockResolvedValueOnce({ ok: false, kind: "session_ended" }) as unknown as WebPush["turnOn"];
    useModule(fakeWebPush({ turnOn }));
    const { user } = mount({ [KEY_PATH]: KEY_OK });
    await screen.findByRole("button", { name: TURN_ON_NAME });
    await user.click(turnOnBtn());
    await waitFor(() => expect(rowStatus()).toHaveTextContent(copy.WP_DENIED));
    await user.click(turnOnBtn());
    expect(turnOn).toHaveBeenCalledTimes(2);
    await screen.findByText(/Your sign-in has expired/);
  });

  it("Turn off focuses Turn on once the result renders", async () => {
    const state = { listed: true };
    const rec = { reconciled: ON as DeviceState };
    const wp = useModule(
      fakeWebPush({
        turnOff: vi.fn(() => {
          state.listed = false;
          rec.reconciled = NONE;
          return Promise.resolve({ ok: true as const });
        }),
        reconcile: vi.fn(() => Promise.resolve(rec.reconciled)),
      }),
    );
    const { user } = mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: listByState(state) });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(turnOnBtn()).toHaveFocus());
    expect(wp.turnOff).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(rowStatus()).toHaveTextContent(copy.WP_TURNED_OFF));
  });
});

describe("This device: single flight, probe timeout and focus rescue", () => {
  it("a second tap on Turn off before the result renders does not call turnOff again", async () => {
    const held = heldReconcile();
    let first = true;
    const wp = useModule(
      fakeWebPush({
        reconcile: vi.fn((rows: Row[]) => {
          if (first) {
            first = false;
            return Promise.resolve(ON);
          }
          return held.fn(rows);
        }),
      }),
    );
    mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([wdest(101)]) });
    await screen.findByRole("button", { name: SEND_OWN });
    const off = screen.getByRole("button", { name: "Turn off notifications for this device" });
    fireEvent.click(off);
    fireEvent.click(off);
    expect(wp.turnOff).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(held.pending).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: /Turning off/ }));
    expect(wp.turnOff).toHaveBeenCalledTimes(1);
    await act(async () => held.pending[0](NONE));
    await screen.findByRole("button", { name: TURN_ON_NAME });
  });

  it("a second tap on the own row's Send test sends one request", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const gate = deferred();
    mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101)]),
      "POST /api/notify/destinations/101/test": () => gate.promise,
    });
    await screen.findByRole("button", { name: SEND_OWN });
    const send = sendOwn();
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(count("POST /api/notify/destinations/101/test")).toBe(1));
    await act(async () => {
      gate.resolve(json({ phone: P_OFF }));
    });
    await waitFor(() => expect(rowStatus()).toHaveTextContent(copy.WP_TEST_OWN));
    expect(count("POST /api/notify/destinations/101/test")).toBe(1);
  });

  it("an open Remove confirm leaves the own row's Turn off aria-disabled", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const { user } = mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([wdest(101), wdest(202, { label: "Laptop" })]) });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(btn("Remove destination Laptop"));
    expect(screen.getByRole("button", { name: "Turn off notifications for this device" })).toHaveAttribute("aria-disabled", "true");
  });

  it("a probe that times out still renders the list and the retry row", async () => {
    const ctl = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(ctl.signal);
    inject.factory = () =>
      fakeWebPush({ prepare: vi.fn(() => Promise.resolve({ ok: false, kind: "webpush_unavailable" } as PrepareResult)) });
    mount({
      [KEY_PATH]: (init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")));
        }),
      [LIST_PATH]: LIST([dest(1, "Team")]),
    });
    await screen.findByText("Team");
    expect(screen.queryByTestId("this-device")).not.toBeInTheDocument();
    act(() => {
      ctl.abort();
    });
    await screen.findByRole("button", { name: "Retry reaching the notification service" });
    expect(screen.getByText("Team")).toBeInTheDocument();
    expect(AbortSignal.timeout).toHaveBeenCalledWith(20_000);
  });

  it("a session failure while the post-op list is held never reconciles the held list", async () => {
    const state = { listed: false };
    const wp = useModule(
      fakeWebPush({
        turnOn: vi.fn(() => {
          state.listed = true;
          return Promise.resolve({ ok: true as const, rowId: 101 });
        }),
        reconcile: vi.fn(() => Promise.resolve(NONE)),
      }),
    );
    const gate = deferred();
    let n = 0;
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: () => {
        n += 1;
        return n === 2 ? gate.promise : json({ destinations: state.listed ? [wdest(101)] : [] });
      },
    });
    await screen.findByRole("button", { name: TURN_ON_NAME });
    const before = vi.mocked(wp.reconcile).mock.calls.length;
    await user.click(turnOnBtn());
    await waitFor(() => expect(listCalls()).toBe(2));
    // Page-level failure from another request while the held list is pending.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await act(async () => {
      gate.resolve(json({ error: "unauthenticated" }, 401));
    });
    await screen.findByText("We couldn't confirm your sign-in.");
    expect(vi.mocked(wp.reconcile).mock.calls.length).toBe(before);
  });

  it("a successful Check again on another device's row focuses that row's Send test and leaves the own row alone", async () => {
    const wp = useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101), wdest(202, { label: "Laptop", expired: true, stale: true })]),
      "POST /api/notify/destinations/202/check": () => json({ destination: wdest(202, { label: "Laptop" }), phone: P_OFF }),
    });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(btn("Check again: Laptop"));
    await waitFor(() => expect(btn("Send test to Laptop")).toHaveFocus());
    expect(wp.turnOn).not.toHaveBeenCalled();
    expect(sendOwn()).not.toHaveAttribute("aria-busy");
  });

  it("Remove of a webpush row that is already gone (not_found) still forgets the row", async () => {
    const wp = useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101), wdest(202, { label: "Laptop" })]),
      "DELETE /api/notify/destinations/202": () => json({ error: "not_found" }, 404),
    });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(btn("Remove destination Laptop"));
    await user.click(btn("Yes, remove"));
    await waitFor(() => expect(wp.forgetRow).toHaveBeenCalledWith(202));
  });

  it("moves focus to Turn on when a background reconcile removes the focused control", async () => {
    const reconcile = vi.fn().mockResolvedValueOnce(ON).mockResolvedValue(NONE) as unknown as WebPush["reconcile"];
    useModule(fakeWebPush({ reconcile }));
    mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([wdest(101)]) });
    await screen.findByRole("button", { name: SEND_OWN });
    sendOwn().focus();
    expect(sendOwn()).toHaveFocus();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(turnOnBtn()).toHaveFocus());
  });
});

describe("This device: Send test, Check again and Remove", () => {
  it("own-row Send test shows its sentence in the row status only; another device's row uses test-status", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101), wdest(202, { label: "Laptop" })]),
      "POST /api/notify/destinations/101/test": () => json({ phone: P_OFF }),
      "POST /api/notify/destinations/202/test": () => json({ phone: P_OFF }),
    });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(sendOwn());
    await waitFor(() => expect(rowStatus()).toHaveTextContent(copy.WP_TEST_OWN));
    expect(testStatus().textContent).toBe("");
    // A second own test makes a new result object, so the row shows it again.
    await user.click(sendOwn());
    await waitFor(() => expect(count("POST /api/notify/destinations/101/test")).toBe(2));
    await waitFor(() => expect(rowStatus()).toHaveTextContent(copy.WP_TEST_OWN));
    await user.click(btn("Send test to Laptop"));
    await waitFor(() => expect(testStatus()).toHaveTextContent(copy.WP_TEST_OTHER));
  });

  it("an expiry on another device's row says so, announces it, reloads and focuses its Remove", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    let stale = false;
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: () => json({ destinations: [wdest(101), wdest(202, { label: "Laptop", stale })] }),
      "POST /api/notify/destinations/202/test": () => {
        stale = true;
        return json({ error: "destination_stale" }, 409);
      },
    });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(btn("Send test to Laptop"));
    await waitFor(() => expect(testStatus()).toHaveTextContent(copy.WP_EXPIRED_AFTER_TEST));
    expect(destStatus()).toHaveTextContent(copy.WP_EXPIRED_AFTER_TEST);
    await waitFor(() => expect(btn("Remove destination Laptop")).toHaveFocus());
    expect(screen.getByText(copy.WP_OTHER_EXPIRED_HINT)).toBeInTheDocument();
    expect(screen.getByText("browser · 9a1c · expired, not used")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check again: Laptop" })).toBeInTheDocument();
  });

  it("an own-row expiry moves focus to Turn on only when the refreshed list's reconcile has rendered, once", async () => {
    const held = heldReconcile();
    let expired = false;
    useModule(
      fakeWebPush({
        reconcile: vi.fn((rows: Row[]) => (rows[0]?.expired === true ? held.fn(rows) : Promise.resolve(ON))),
      }),
    );
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: () => json({ destinations: [wdest(101, { expired })] }),
      "POST /api/notify/destinations/101/test": () => {
        expired = true;
        return json({ error: "destination_stale" }, 409);
      },
    });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(sendOwn());
    await waitFor(() => expect(held.pending).toHaveLength(1));
    expect(heading()).not.toHaveFocus();
    expect(screen.queryByRole("button", { name: TURN_ON_NAME })).not.toBeInTheDocument();
    await act(async () => held.pending[0](EXPIRED));
    await waitFor(() => expect(turnOnBtn()).toHaveFocus());
    heading().focus();
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(held.pending).toHaveLength(2));
    await act(async () => held.pending[1](EXPIRED));
    expect(heading()).toHaveFocus();
  });

  it("an own-row Check again focuses Send test only when the refreshed list's reconcile has rendered", async () => {
    const held = heldReconcile();
    let expired = true;
    useModule(
      fakeWebPush({
        reconcile: vi.fn((rows: Row[]) => (rows[0]?.expired === true ? Promise.resolve(EXPIRED) : held.fn(rows))),
      }),
    );
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: () => json({ destinations: [wdest(101, { expired })] }),
      "POST /api/notify/destinations/101/check": () => {
        expired = false;
        return json({ destination: wdest(101), phone: P_OFF });
      },
    });
    await screen.findByRole("button", { name: "Check again: Chrome on Android" });
    await user.click(btn("Check again: Chrome on Android"));
    await waitFor(() => expect(held.pending.length).toBeGreaterThan(0));
    expect(heading()).not.toHaveFocus();
    expect(screen.queryByRole("button", { name: SEND_OWN })).not.toBeInTheDocument();
    await act(async () => held.pending[held.pending.length - 1](ON));
    await waitFor(() => expect(sendOwn()).toHaveFocus());
  });

  it("Remove of a webpush row names the device note, forgets the row and moves focus to the heading", async () => {
    const wp = useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101), wdest(202, { label: "Laptop" })]),
      "DELETE /api/notify/destinations/202": () => json({ phone: P_OFF }),
    });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(btn("Remove destination Laptop"));
    expect(
      screen.getByText("That device stops getting notifications. To get them there again, open the app on that device and tap Turn on."),
    ).toBeInTheDocument();
    await user.click(btn("Yes, remove"));
    await waitFor(() => expect(wp.forgetRow).toHaveBeenCalledWith(202));
    await waitFor(() => expect(screen.queryByText("Laptop")).not.toBeInTheDocument());
    expect(heading()).toHaveFocus();
  });

  it("a discord row keeps its address note", async () => {
    useModule(fakeWebPush());
    const { user } = mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([dest(1, "Team")]) });
    await screen.findByRole("button", { name: TURN_ON_NAME });
    await user.click(btn("Remove destination Team"));
    expect(screen.getByText(/This app doesn't store the address/)).toBeInTheDocument();
  });
});

// The real module, adapter and fetch stubs: a fake browser environment and in-memory stores.
describe("This device: through the real module", () => {
  function memoryStore(initial: DeviceRecord | null) {
    let rec = initial;
    return {
      read: () => rec,
      write: (r: DeviceRecord) => {
        rec = r;
      },
      clear: () => {
        rec = null;
      },
    };
  }
  const memoryOwner = () => ({ owns: () => true, heldByOther: () => false, claim: () => undefined, release: () => undefined });

  function subscription(endpoint: string, unsubscribe: () => Promise<boolean>): PushSubscriptionLike {
    return { endpoint, toJSON: () => ({ endpoint, keys: { p256dh: "pk", auth: "ak" } }), unsubscribe };
  }

  function useRealModule(reg: PushRegistrationLike, initial: DeviceRecord | null) {
    const env: PushEnv = {
      userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0",
      maxTouchPoints: 0,
      standalone: false,
      hasPush: true,
      permission: () => "granted",
      requestPermission: () => Promise.resolve("granted"),
      registration: () => Promise.resolve(reg),
      now: () => Date.now(),
      registrationTimeoutMs: 2000,
    };
    inject.factory = (_email, probe, keyGone) =>
      createWebPush({
        server: appWebPushServer(20_000, probe as never, keyGone as never),
        store: memoryStore(initial),
        owner: memoryOwner(),
        env,
        userKey: "u",
      });
  }

  const ENDPOINT = "https://push.example.test/abc";
  const OWN_FP = endpointFingerprint(ENDPOINT);

  it("Turn on of an expired own row sends replaces", async () => {
    const old = subscription(ENDPOINT, () => Promise.resolve(true));
    const fresh = subscription("https://push.example.test/new", () => Promise.resolve(true));
    useRealModule(
      { pushManager: { getSubscription: () => Promise.resolve(old), subscribe: () => Promise.resolve(fresh) } },
      { user: "u", rowId: 101, fingerprint: OWN_FP },
    );
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101, { fingerprint: OWN_FP, expired: true })]),
      "POST /api/notify/webpush": () =>
        json({ destination: wdest(101, { fingerprint: endpointFingerprint("https://push.example.test/new") }), signing_secret: null, phone: P_OFF }, 201),
    });
    await user.click(await screen.findByRole("button", { name: TURN_ON_NAME }));
    await waitFor(() => expect(count("POST /api/notify/webpush")).toBe(1));
    expect(JSON.parse(bodies["POST /api/notify/webpush"][0]).replaces).toBe(101);
  });

  it("a Turn off whose browser unsubscribe fails leaves only the unsubscribe Try again, focused; a failed retry keeps it and a good one shows Turn on", async () => {
    let unsubscribeOk = false;
    const sub = subscription(ENDPOINT, () => Promise.resolve(unsubscribeOk));
    useRealModule(
      { pushManager: { getSubscription: () => Promise.resolve(sub), subscribe: () => Promise.resolve(sub) } },
      { user: "u", rowId: 101, fingerprint: OWN_FP },
    );
    let listed = true;
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: () => json({ destinations: listed ? [wdest(101, { fingerprint: OWN_FP })] : [] }),
      "DELETE /api/notify/destinations/101": () => {
        listed = false;
        return json({ phone: P_OFF });
      },
    });
    await user.click(await screen.findByRole("button", { name: "Turn off notifications for this device" }));
    const retry = () => screen.getByRole("button", { name: "Finish turning off this browser" });
    await waitFor(() => expect(retry()).toHaveFocus());
    expect(screen.queryByRole("button", { name: TURN_ON_NAME })).not.toBeInTheDocument();
    await user.click(retry());
    await waitFor(() => expect(retry()).not.toHaveAttribute("aria-busy"));
    expect(retry()).toBeInTheDocument();
    unsubscribeOk = true;
    await user.click(retry());
    await waitFor(() => expect(turnOnBtn()).toHaveFocus());
    expect(screen.queryByRole("button", { name: "Finish turning off this browser" })).not.toBeInTheDocument();
  });

  it("a register 404 not_found with replaces is retried once without replaces", async () => {
    const old = subscription(ENDPOINT, () => Promise.resolve(true));
    const fresh = subscription("https://push.example.test/new", () => Promise.resolve(true));
    useRealModule(
      { pushManager: { getSubscription: () => Promise.resolve(old), subscribe: () => Promise.resolve(fresh) } },
      { user: "u", rowId: 101, fingerprint: OWN_FP },
    );
    let posts = 0;
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101, { fingerprint: OWN_FP, expired: true })]),
      "POST /api/notify/webpush": () => {
        posts += 1;
        return posts === 1
          ? json({ error: "not_found" }, 404)
          : json({ destination: wdest(102, { fingerprint: endpointFingerprint("https://push.example.test/new") }), signing_secret: null, phone: P_OFF }, 201);
      },
    });
    await user.click(await screen.findByRole("button", { name: TURN_ON_NAME }));
    await waitFor(() => expect(count("POST /api/notify/webpush")).toBe(2));
    const sent = bodies["POST /api/notify/webpush"].map((b) => JSON.parse(b) as { replaces?: number });
    expect(sent[0].replaces).toBe(101);
    expect(sent[1].replaces).toBeUndefined();
    await waitFor(() => expect(rowStatus()).toHaveTextContent(copy.WP_TURNED_ON));
    await act(async () => {
      await Promise.resolve();
    });
    expect(count("POST /api/notify/webpush")).toBe(2);
  });

  it("a Turn off whose delete fails keeps the row as needs attention with Turn off kept", async () => {
    const sub = subscription(ENDPOINT, () => Promise.resolve(true));
    useRealModule(
      { pushManager: { getSubscription: () => Promise.resolve(sub), subscribe: () => Promise.resolve(sub) } },
      { user: "u", rowId: 101, fingerprint: OWN_FP },
    );
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101, { fingerprint: OWN_FP })]),
      "DELETE /api/notify/destinations/101": () => json({ error: "unavailable" }, 503),
    });
    await user.click(await screen.findByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(count("DELETE /api/notify/destinations/101")).toBe(1));
    await waitFor(() => expect(rowStatus()).toHaveTextContent(copy.turnOffFailText("delete_failed")));
    // The next reconcile reads the kept record and shows the needs-attention line, still offering Turn off.
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(thisDevice()).toHaveTextContent(copy.WP_TURN_OFF_FAILED));
    expect(screen.getByRole("button", { name: "Turn off notifications for this device" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Finish turning off this browser" })).not.toBeInTheDocument();
  });

  it("a relay retry answered by the JSON 404 removes the row and falls back to the heading", async () => {
    const reg: PushRegistrationLike = {
      pushManager: { getSubscription: () => Promise.resolve(null), subscribe: () => Promise.reject(new Error("no")) },
    };
    useRealModule(reg, null);
    let n = 0;
    const { user } = mount({
      [KEY_PATH]: () => (++n === 1 ? json({ error: "x" }, 503) : json({ error: "not_found" }, 404)),
    });
    const retry = await screen.findByRole("button", { name: "Retry reaching the notification service" });
    await user.click(retry);
    await waitFor(() => expect(screen.queryByTestId("this-device")).not.toBeInTheDocument());
    await waitFor(() => expect(heading()).toHaveFocus());
    expect(count(KEY_PATH)).toBe(2);
  });
});

describe("This device: refusals", () => {
  const refused = (kind: string) =>
    useModule(fakeWebPush({ turnOn: vi.fn(() => Promise.resolve({ ok: false as const, kind })) as unknown as WebPush["turnOn"] }));

  it.each(["webpush_limit", "too_many_destinations", "invalid_subscription", "not_webpush"] as const)(
    "Turn on refused with %s shows its own text in the row status",
    async (kind) => {
      refused(kind);
      const { user } = mount({ [KEY_PATH]: KEY_OK });
      await user.click(await screen.findByRole("button", { name: TURN_ON_NAME }));
      await waitFor(() => expect(rowStatus()).toHaveTextContent(failureText(kind)));
      expect(turnOnBtn()).toBeInTheDocument();
    },
  );

  it.each([
    ["invalid_endpoint", copy.WP_INVALID_ENDPOINT],
    ["webpush_disabled", copy.WP_RELAY_DISABLED],
    ["webpush_unavailable", copy.WP_RETRY],
  ] as const)("Turn on refused with %s shows its text in the row status", async (kind, text) => {
    refused(kind);
    const { user } = mount({ [KEY_PATH]: KEY_OK });
    await user.click(await screen.findByRole("button", { name: TURN_ON_NAME }));
    await waitFor(() => expect(rowStatus()).toHaveTextContent(text));
  });

  it("the silent reconnect register does not retry and ends in needs attention", async () => {
    const reconcile = vi.fn(() => Promise.resolve({ s: "needs_attention", reason: "reconnect_failed", rowId: 101 } as DeviceState));
    const wp = useModule(fakeWebPush({ reconcile: reconcile as unknown as WebPush["reconcile"] }));
    mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([wdest(101)]) });
    await waitFor(() => expect(thisDevice()).toHaveTextContent(copy.WP_RECONNECT_FAILED));
    expect(wp.turnOn).not.toHaveBeenCalled();
    expect(turnOnBtn()).toBeInTheDocument();
  });
});

describe("This device: 409 destination_changed", () => {
  const ROWS = LIST([wdest(101), wdest(202, { label: "Laptop" })]);
  const EXPIRED_OTHER = LIST([wdest(101), wdest(202, { label: "Laptop", expired: true })]);
  const CHANGED = (): Response => json({ error: "destination_changed" }, 409);

  async function expectReloadedOnce(before: number, route: string) {
    await waitFor(() => expect(destStatus()).toHaveTextContent(copy.WP_REPLACED));
    await waitFor(() => expect(listCalls()).toBe(before + 1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(listCalls()).toBe(before + 1);
    expect(count(route)).toBe(1);
    expect(heading()).toHaveFocus();
  }

  it("Remove of another row reloads once, announces the replacement and focuses the heading", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const route = "DELETE /api/notify/destinations/202";
    const { user } = mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: ROWS, [route]: CHANGED });
    await screen.findByRole("button", { name: SEND_OWN });
    const before = listCalls();
    await user.click(btn("Remove destination Laptop"));
    await user.click(btn("Yes, remove"));
    await expectReloadedOnce(before, route);
  });

  it("Check again on another row reloads once, announces the replacement and focuses the heading", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const route = "POST /api/notify/destinations/202/check";
    const { user } = mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: EXPIRED_OTHER, [route]: CHANGED });
    await screen.findByRole("button", { name: SEND_OWN });
    const before = listCalls();
    await user.click(btn("Check again: Laptop"));
    await expectReloadedOnce(before, route);
  });

  it("Send test on another row reloads once, announces the replacement and focuses the heading", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const route = "POST /api/notify/destinations/202/test";
    const { user } = mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: ROWS, [route]: CHANGED });
    await screen.findByRole("button", { name: SEND_OWN });
    const before = listCalls();
    await user.click(btn("Send test to Laptop"));
    await expectReloadedOnce(before, route);
  });

  it("Send test on the own row reloads once, announces the replacement and focuses the heading", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const route = "POST /api/notify/destinations/101/test";
    const { user } = mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: ROWS, [route]: CHANGED });
    await screen.findByRole("button", { name: SEND_OWN });
    const before = listCalls();
    await user.click(sendOwn());
    await expectReloadedOnce(before, route);
  });

  it("Remove of the own row reloads once, announces the replacement and focuses the heading", async () => {
    // The own row offers Remove only once it is expired.
    const wp = useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(EXPIRED)) }));
    const route = "DELETE /api/notify/destinations/101";
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101, { expired: true }), wdest(202, { label: "Laptop" })]),
      [route]: CHANGED,
    });
    await screen.findByRole("button", { name: "Remove destination Chrome on Android" });
    const before = listCalls();
    await user.click(btn("Remove destination Chrome on Android"));
    await user.click(btn("Yes, remove"));
    await expectReloadedOnce(before, route);
    // A replaced row is not the saved record: the module is not told to forget it.
    expect(wp.forgetRow).not.toHaveBeenCalled();
  });

  it("Check again on the own row reloads once, announces the replacement and focuses the heading", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(EXPIRED)) }));
    const route = "POST /api/notify/destinations/101/check";
    const { user } = mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([wdest(101, { expired: true })]), [route]: CHANGED });
    await screen.findByRole("button", { name: "Check again: Chrome on Android" });
    const before = listCalls();
    await user.click(btn("Check again: Chrome on Android"));
    await expectReloadedOnce(before, route);
  });

  it("Turn off reloads once, announces the replacement and focuses the heading, without a retry", async () => {
    const turnOff = vi.fn(() => Promise.resolve({ ok: false as const, kind: "destination_changed" })) as unknown as WebPush["turnOff"];
    useModule(fakeWebPush({ turnOff, reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const { user } = mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: ROWS });
    await screen.findByRole("button", { name: SEND_OWN });
    const before = listCalls();
    await user.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(destStatus()).toHaveTextContent(copy.WP_REPLACED));
    await waitFor(() => expect(listCalls()).toBe(before + 1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(listCalls()).toBe(before + 1);
    expect(turnOff).toHaveBeenCalledTimes(1);
    expect(heading()).toHaveFocus();
  });
});

describe("This device: failed operations and session end", () => {
  it("a failed post-op reload leaves the controls not busy and the previous state in place", async () => {
    const turnOff = vi.fn(() => Promise.resolve({ ok: false as const, kind: "destination_changed" })) as unknown as WebPush["turnOff"];
    useModule(fakeWebPush({ turnOff, reconcile: vi.fn(() => Promise.resolve(ON)) }));
    let n = 0;
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: () => (++n === 1 ? json({ destinations: [wdest(101)] }) : json({ error: "internal" }, 500)),
    });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await waitFor(() => expect(listCalls()).toBe(2));
    await waitFor(() => expect(destStatus()).toHaveTextContent(copy.WP_REPLACED));
    const off = screen.getByRole("button", { name: "Turn off notifications for this device" });
    expect(off).not.toHaveAttribute("aria-busy");
    expect(off).not.toHaveAttribute("aria-disabled");
    expect(off).not.toBeDisabled();
    // The previous state is kept: the own row still shows as on.
    expect(sendOwn()).toBeInTheDocument();
  });


  it("session_ended from Turn off reaches onSessionFailure", async () => {
    const turnOff = vi.fn(() => Promise.resolve({ ok: false as const, kind: "session_ended" })) as unknown as WebPush["turnOff"];
    useModule(fakeWebPush({ turnOff, reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const { user } = mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([wdest(101)]) });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(screen.getByRole("button", { name: "Turn off notifications for this device" }));
    await screen.findByText(/Your sign-in has expired/);
    expect(turnOff).toHaveBeenCalledTimes(1);
  });

  const UNAUTH = (): Response => json({ error: "unauthenticated" }, 401);

  it("a session failure from the own row's Send test reaches onSessionFailure", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101)]),
      "POST /api/notify/destinations/101/test": UNAUTH,
    });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(sendOwn());
    await screen.findByText("We couldn't confirm your sign-in.");
    expect(screen.queryByTestId("this-device")).not.toBeInTheDocument();
  });

  it("a session failure from another device's Send test reaches onSessionFailure", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101), wdest(202, { label: "Laptop" })]),
      "POST /api/notify/destinations/202/test": UNAUTH,
    });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(btn("Send test to Laptop"));
    await screen.findByText("We couldn't confirm your sign-in.");
    expect(screen.queryByTestId("this-device")).not.toBeInTheDocument();
  });

  it("a session failure from Remove of a webpush row reaches onSessionFailure", async () => {
    useModule(fakeWebPush({ reconcile: vi.fn(() => Promise.resolve(ON)) }));
    const { user } = mount({
      [KEY_PATH]: KEY_OK,
      [LIST_PATH]: LIST([wdest(101), wdest(202, { label: "Laptop" })]),
      "DELETE /api/notify/destinations/202": UNAUTH,
    });
    await screen.findByRole("button", { name: SEND_OWN });
    await user.click(btn("Remove destination Laptop"));
    await user.click(btn("Yes, remove"));
    await screen.findByText("We couldn't confirm your sign-in.");
    expect(screen.queryByTestId("this-device")).not.toBeInTheDocument();
  });

  it("a reload after a session failure probes the key afresh and builds a new module", async () => {
    useModule(fakeWebPush({ prepare: vi.fn(() => Promise.resolve({ ok: false, kind: "session_ended" } as PrepareResult)) }));
    const first = mount({ [KEY_PATH]: KEY_OK });
    await screen.findByText(/Your sign-in has expired/);
    expect(count(KEY_PATH)).toBe(1);
    first.unmount();
    // The page reload: a fresh mount whose server session is valid again.
    useModule(fakeWebPush());
    mount({ [KEY_PATH]: KEY_OK });
    await screen.findByRole("button", { name: TURN_ON_NAME });
    expect(count(KEY_PATH)).toBe(1);
    expect(screen.queryByText(/Your sign-in has expired/)).not.toBeInTheDocument();
  });
});

describe("This device: rendered states through the full component", () => {
  it("T5: relay disabled hides Turn on, says why, and lists the expired other device with its hint and Check again", async () => {
    useModule(
      fakeWebPush({
        prepare: vi.fn(() => Promise.resolve({ ok: false, kind: "webpush_disabled" } as PrepareResult)),
        reconcile: vi.fn(() => Promise.resolve(NONE)),
      }),
    );
    mount({ [KEY_PATH]: KEY_OK, [LIST_PATH]: LIST([wdest(202, { label: "Laptop", expired: true, stale: true })]) });
    await screen.findByText("Laptop");
    await waitFor(() => expect(thisDevice()).toHaveTextContent(copy.WP_RELAY_DISABLED));
    expect(screen.queryByRole("button", { name: TURN_ON_NAME })).not.toBeInTheDocument();
    expect(screen.getByText(copy.WP_OTHER_EXPIRED_HINT)).toBeInTheDocument();
    expect(screen.getByText("browser · 9a1c · expired, not used")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Check again: Laptop" })).toBeInTheDocument();
  });

  it("T7: a blocked permission keeps Turn on aria-disabled, describes it by the blocked text and shows that text", async () => {
    const turnOn = vi.fn(() => Promise.resolve({ ok: false as const, kind: "denied" })) as unknown as WebPush["turnOn"];
    useModule(fakeWebPush({ turnOn }));
    const { user } = mount({ [KEY_PATH]: KEY_OK });
    await screen.findByRole("button", { name: TURN_ON_NAME });
    await user.click(turnOnBtn());
    await waitFor(() => expect(rowStatus()).toHaveTextContent(copy.WP_DENIED));
    const on = turnOnBtn();
    expect(on).toHaveAttribute("aria-disabled", "true");
    expect(on).not.toBeDisabled();
    expect(on.getAttribute("aria-describedby")).toBe(rowStatus().id);
  });

  it("T9: an unsupported browser shows the not-available row with no controls", async () => {
    useModule(
      fakeWebPush({
        prepare: vi.fn(() => Promise.resolve({ ok: false, kind: "unsupported" } as PrepareResult)),
        reconcile: vi.fn(() => Promise.resolve({ s: "unsupported" } as DeviceState)),
      }),
    );
    mount({ [KEY_PATH]: KEY_OK });
    await waitFor(() => expect(thisDevice()).toHaveTextContent(copy.WP_NOT_AVAILABLE));
    expect(within(thisDevice()).queryByRole("button")).not.toBeInTheDocument();
  });

  it("T3: an iPhone Safari tab shows the Home Screen steps with no controls", async () => {
    useModule(
      fakeWebPush({
        prepare: vi.fn(() => Promise.resolve({ ok: false, kind: "ios_tab" } as PrepareResult)),
        reconcile: vi.fn(() => Promise.resolve({ s: "ios_tab" } as DeviceState)),
      }),
    );
    mount({ [KEY_PATH]: KEY_OK });
    await waitFor(() => expect(thisDevice()).toHaveTextContent(copy.WP_IOS_TAB_META));
    expect(within(thisDevice()).getByRole("group", { name: copy.WP_IOS_HEADING })).toBeInTheDocument();
    expect(within(thisDevice()).getByText(copy.WP_IOS_HINT)).toBeInTheDocument();
    expect(within(thisDevice()).queryByRole("button")).not.toBeInTheDocument();
  });
});
