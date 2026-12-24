import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

type Handler = () => Response | Promise<Response>;
type Routes = Record<string, Handler>;

const JSON_CT = { "Content-Type": "application/json" };
const HTML_CT = { "Content-Type": "text/html" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_CT });
}
function html(status: number): Response {
  return new Response("<html>edge</html>", { status, headers: HTML_CT });
}
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const PHONE = { ntfy: false, destinations: 0, stale_destinations: 0 };
const ME: Handler = () => json({ email: "alex@example.com", notifs: true, phone: PHONE });
const EMPTY = "Nothing here yet";
const PHONE_HEADING = "Phone notifications";

let calls: string[] = [];

function mount(routes: Routes) {
  calls = [];
  const table: Routes = { "GET /api/me": ME, "GET /api/notify/destinations": () => json({ destinations: [] }), ...routes };
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${path}`;
      calls.push(key);
      const h = table[key];
      return Promise.resolve(h ? h() : html(404));
    }),
  );
  return { user: userEvent.setup(), ...render(<App />) };
}

const who = () => document.querySelector(".who") as HTMLElement;
const placeholder = () => screen.queryByRole("heading", { level: 2, name: EMPTY });
const phoneSection = () => screen.queryByRole("heading", { level: 2, name: PHONE_HEADING });

async function loaded() {
  await screen.findByText("Signed in as", { exact: false });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("shell states", () => {
  it("shows the placeholder, hides the phone section and keeps .who as a status region while loading", async () => {
    const me = deferred();
    mount({ "GET /api/me": () => me.promise });
    expect(screen.getByText("Checking sign-in…")).toBeInTheDocument();
    expect(placeholder() !== null).toBe(true);
    expect(phoneSection() === null).toBe(true);
    expect(who().getAttribute("role")).toBe("status");
    expect(who().textContent).toBe("Checking sign-in…");
    me.resolve(json({ email: "alex@example.com", notifs: true, phone: PHONE }));
    await loaded();
  });

  it("shows the app name as the single h1", async () => {
    mount({});
    await loaded();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("trips");
  });

  it("signed in: header email, Sign out, placeholder, then the phone section after it", async () => {
    vi.stubEnv("DEV", false);
    mount({});
    await loaded();
    expect(who().getAttribute("role")).toBe("status");
    expect(who().textContent?.includes("alex@example.com")).toBe(true);
    expect(screen.getByRole("link", { name: "Sign out" }).getAttribute("href")).toBe("/cdn-cgi/access/logout");
    expect(screen.getByText("Signs you out of all family apps")).toBeInTheDocument();
    expect(screen.queryByText("(dev)", { exact: false })).not.toBeInTheDocument();
    expect(placeholder() !== null).toBe(true);
    await screen.findByRole("heading", { level: 2, name: PHONE_HEADING });
    const heads = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(heads.indexOf(EMPTY)).toBeLessThan(heads.indexOf(PHONE_HEADING));
  });

  it("hides Sign out and appends (dev) when DEV is true", async () => {
    vi.stubEnv("DEV", true);
    mount({});
    await loaded();
    expect(screen.queryByRole("link", { name: "Sign out" })).not.toBeInTheDocument();
    expect(screen.queryByText("Signs you out of all family apps")).not.toBeInTheDocument();
    expect(screen.getByText("(dev)", { exact: false })).toBeInTheDocument();
  });

  it("with notifs false: placeholder shows and the phone section does not", async () => {
    mount({ "GET /api/me": () => json({ email: "alex@example.com", notifs: false }) });
    await loaded();
    expect(placeholder() !== null).toBe(true);
    expect(phoneSection() === null).toBe(true);
  });

  it("a 503 on /api/me shows the status text in .who, keeps the placeholder, hides the phone section and never retries", async () => {
    mount({ "GET /api/me": () => html(503) });
    await screen.findByText("Sign-in status unavailable");
    expect(who().getAttribute("role")).toBe("status");
    expect(who().textContent).toBe("Sign-in status unavailable");
    expect(screen.queryByText("Checking sign-in…")).not.toBeInTheDocument();
    expect(placeholder() !== null).toBe(true);
    expect(phoneSection() === null).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(calls.filter((c) => c === "GET /api/me")).toHaveLength(1);
  });

  it("makes no request to /api/items or /api/tasks", async () => {
    mount({});
    await loaded();
    await screen.findByRole("heading", { level: 2, name: PHONE_HEADING });
    expect(calls.filter((c) => c.includes("/api/items") || c.includes("/api/tasks"))).toHaveLength(0);
  });
});

describe("expired and unconfirmed sign-in", () => {
  it("non-JSON 401: expired banner, Reload focused, placeholder hidden, .who still a status region", async () => {
    mount({ "GET /api/me": () => html(401) });
    const reload = await screen.findByRole("button", { name: "Reload" });
    expect(screen.getByText("Your sign-in has expired.")).toBeInTheDocument();
    expect(screen.queryByText("We couldn't confirm your sign-in.")).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement === reload).toBe(true));
    expect(placeholder() === null).toBe(true);
    expect(phoneSection() === null).toBe(true);
    expect(who().getAttribute("role")).toBe("status");
    expect(screen.queryByText("Checking sign-in…")).not.toBeInTheDocument();
  });

  it("JSON 401: couldn't-confirm banner, Reload focused, placeholder hidden", async () => {
    mount({ "GET /api/me": () => json({ error: "unauthenticated" }, 401) });
    const reload = await screen.findByRole("button", { name: "Reload" });
    expect(screen.getByText("We couldn't confirm your sign-in.")).toBeInTheDocument();
    expect(screen.queryByText("Your sign-in has expired.")).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement === reload).toBe(true));
    expect(placeholder() === null).toBe(true);
    expect(who().getAttribute("role")).toBe("status");
  });

  it("a session failure from a phone action shows the banner and hides the placeholder", async () => {
    const PW = ["pw", "one", "time"].join("-");
    const { user } = mount({
      "POST /api/notify/ntfy": () => json({ user_id: "u", setup_url: "https://setup.example.test/", password: PW, phone: { ...PHONE, ntfy: true } }),
      "POST /api/notify/ntfy/test": () => json({ error: "unauthenticated" }, 401),
    });
    await loaded();
    await screen.findByRole("heading", { level: 2, name: PHONE_HEADING });
    await user.click(screen.getByRole("button", { name: "Set up phone" }));
    await screen.findByText(PW);
    await user.click(screen.getByRole("button", { name: "Send test to your phone" }));
    expect(await screen.findByText("We couldn't confirm your sign-in.")).toBeInTheDocument();
    // The one-time password stays visible until acknowledged.
    expect(screen.queryByText(PW) !== null).toBe(true);
    expect(placeholder() === null).toBe(true);
    await waitFor(() => expect(document.activeElement === screen.getByRole("button", { name: "Reload" })).toBe(true));
  });
});
