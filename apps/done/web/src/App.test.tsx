import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

type Handler = () => Response | Promise<Response>;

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

const ME: Handler = () => json({ email: "alex@example.com", notifs: true });

function mount(me: Handler = ME) {
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string) => Promise.resolve(path === "/api/me" ? me() : html(404))),
  );
  return render(<App />);
}

async function loaded() {
  await screen.findByText("Signed in as", { exact: false });
}

const statuses = () => screen.getAllByRole("status");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("shell", () => {
  it("shows the single h1, the email, Sign out and the placeholder when signed in", async () => {
    vi.stubEnv("DEV", false);
    mount();
    await loaded();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 }).textContent === "done").toBe(true);
    expect(screen.getByText("alex@example.com").textContent === "alex@example.com").toBe(true);
    expect(screen.getByRole("link", { name: "Sign out" }).getAttribute("href") === "/cdn-cgi/access/logout").toBe(true);
    expect(screen.getByText("Signs you out of all family apps").textContent === "Signs you out of all family apps").toBe(true);
    expect(screen.getByRole("heading", { name: "Nothing here yet" }).textContent === "Nothing here yet").toBe(true);
    expect(screen.queryByText("Notes")).toBeNull();
    expect(screen.queryByText("Background task")).toBeNull();
    expect(screen.queryByText("Phone notifications", { exact: false })).toBeNull();
  });

  it("hides Sign out and appends (dev) when DEV is true", async () => {
    vi.stubEnv("DEV", true);
    mount();
    await loaded();
    expect(screen.queryByRole("link", { name: "Sign out" })).toBeNull();
    expect(screen.queryByText("Signs you out of all family apps")).toBeNull();
    expect(screen.getByText("(dev)", { exact: false }).textContent?.includes("(dev)")).toBe(true);
  });

  it("shows Checking sign-in and the placeholder while /api/me loads", async () => {
    const me = deferred();
    mount(() => me.promise);
    expect(screen.getByText("Checking sign-in…").textContent === "Checking sign-in…").toBe(true);
    expect(screen.getByRole("heading", { name: "Nothing here yet" }).textContent === "Nothing here yet").toBe(true);
    me.resolve(json({ email: "alex@example.com" }));
    await loaded();
  });
});

describe("persistent status region", () => {
  it("is the same empty element while loading, then holds the unavailable text", async () => {
    const me = deferred();
    mount(() => me.promise);
    const before = screen.getByRole("status");
    expect(before.textContent === "").toBe(true);
    me.resolve(html(503));
    await waitFor(() => expect(screen.getByRole("status").textContent === "Sign-in status unavailable").toBe(true));
    const after = screen.getByRole("status");
    expect(before === after).toBe(true);
    expect(screen.queryByText("Checking sign-in…")).toBeNull();
    expect(screen.getByRole("heading", { name: "Nothing here yet" }).textContent === "Nothing here yet").toBe(true);
  });

  it("has exactly one status element, empty, when signed in", async () => {
    vi.stubEnv("DEV", false);
    mount();
    await loaded();
    expect(statuses()).toHaveLength(1);
    expect(statuses()[0].textContent === "").toBe(true);
  });

  it("has exactly one status element in the unavailable state", async () => {
    mount(() => html(503));
    await screen.findByText("Sign-in status unavailable");
    expect(statuses()).toHaveLength(1);
  });

  it.each([
    ["a 404 page", () => html(404)],
    ["a JSON 500", () => json({ error: "internal" }, 500)],
    ["a wrong-shape body", () => json({ email: 5 })],
    ["a network failure", () => Promise.reject(new Error("boom")) as unknown as Response],
  ])("shows unavailable and keeps the placeholder for %s", async (_name, handler) => {
    mount(handler);
    await screen.findByText("Sign-in status unavailable");
    expect(screen.queryByText("Signed in as", { exact: false })).toBeNull();
    expect(screen.queryByRole("link", { name: "Sign out" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("heading", { name: "Nothing here yet" }).textContent === "Nothing here yet").toBe(true);
  });
});

describe("expired and unconfirmed sign-in", () => {
  it("shows the Reload banner for a non-JSON 401, hides the placeholder and focuses Reload", async () => {
    mount(() => html(401));
    const reload = await screen.findByRole("button", { name: "Reload" });
    expect(screen.getByText("Your sign-in has expired.").textContent === "Your sign-in has expired.").toBe(true);
    expect(screen.getByRole("alert").textContent?.includes("Your sign-in has expired.")).toBe(true);
    expect(screen.queryByText("We couldn't confirm your sign-in.")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Nothing here yet" })).toBeNull();
    await waitFor(() => expect(document.activeElement === reload).toBe(true));
    expect(screen.queryByText("Checking sign-in…")).toBeNull();
    expect(statuses()).toHaveLength(1);
    expect(statuses()[0].textContent === "").toBe(true);
  });

  it("shows the couldn't-confirm banner for a JSON 401 unauthenticated and focuses Reload", async () => {
    mount(() => json({ error: "unauthenticated" }, 401));
    const reload = await screen.findByRole("button", { name: "Reload" });
    expect(screen.getByText("We couldn't confirm your sign-in.").textContent === "We couldn't confirm your sign-in.").toBe(true);
    expect(screen.getByRole("alert").textContent?.includes("We couldn't confirm your sign-in.")).toBe(true);
    expect(screen.queryByText("Checking sign-in…")).toBeNull();
    expect(statuses()).toHaveLength(1);
    expect(screen.queryByText("Your sign-in has expired.")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Nothing here yet" })).toBeNull();
    await waitFor(() => expect(document.activeElement === reload).toBe(true));
  });
});
