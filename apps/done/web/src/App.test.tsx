import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("done");
    expect(screen.getByText("alex@example.com").textContent).toBe("alex@example.com");
    expect(screen.getByRole("link", { name: "Sign out" }).getAttribute("href")).toBe("/cdn-cgi/access/logout");
    expect(screen.getByText("Signs you out of all family apps").textContent).toBe("Signs you out of all family apps");
    expect(screen.getByRole("heading", { name: "Nothing here yet" }).textContent).toBe("Nothing here yet");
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
    expect(screen.getByText("(dev)", { exact: false }).textContent).toContain("(dev)");
  });

  it("shows Checking sign-in and the placeholder while /api/me loads", async () => {
    const me = deferred();
    mount(() => me.promise);
    expect(screen.getByText("Checking sign-in…").textContent).toBe("Checking sign-in…");
    expect(screen.getByRole("heading", { name: "Nothing here yet" }).textContent).toBe("Nothing here yet");
    me.resolve(json({ email: "alex@example.com" }));
    await loaded();
  });
});

describe("persistent status region", () => {
  it("is the same empty element while loading, then holds the unavailable text", async () => {
    const me = deferred();
    mount(() => me.promise);
    const before = screen.getByRole("status");
    expect(before.textContent).toBe("");
    me.resolve(html(503));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Sign-in status unavailable"));
    const after = screen.getByRole("status");
    expect(before === after).toBe(true);
    expect(screen.queryByText("Checking sign-in…")).toBeNull();
    expect(screen.getByRole("heading", { name: "Nothing here yet" }).textContent).toBe("Nothing here yet");
  });

  it("has exactly one status element, empty, when signed in", async () => {
    vi.stubEnv("DEV", false);
    mount();
    await loaded();
    expect(statuses()).toHaveLength(1);
    expect(statuses()[0].textContent).toBe("");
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
    expect(screen.getByRole("heading", { name: "Nothing here yet" }).textContent).toBe("Nothing here yet");
  });
});

describe("expired and unconfirmed sign-in", () => {
  it("shows the Reload banner for a non-JSON 401, hides the placeholder and focuses Reload", async () => {
    mount(() => html(401));
    const reload = await screen.findByRole("button", { name: "Reload" });
    expect(screen.getByText("Your sign-in has expired.").textContent).toBe("Your sign-in has expired.");
    expect(screen.getByRole("alert").textContent).toContain("Your sign-in has expired.");
    expect(screen.queryByText("We couldn't confirm your sign-in.")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Nothing here yet" })).toBeNull();
    await waitFor(() => expect(document.activeElement === reload).toBe(true));
    expect(screen.queryByText("Checking sign-in…")).toBeNull();
    expect(statuses()).toHaveLength(1);
    expect(statuses()[0].textContent).toBe("");
  });

  it("shows the couldn't-confirm banner for a JSON 401 unauthenticated and focuses Reload", async () => {
    mount(() => json({ error: "unauthenticated" }, 401));
    const reload = await screen.findByRole("button", { name: "Reload" });
    expect(screen.getByText("We couldn't confirm your sign-in.").textContent).toBe("We couldn't confirm your sign-in.");
    expect(screen.getByRole("alert").textContent).toContain("We couldn't confirm your sign-in.");
    expect(screen.queryByText("Checking sign-in…")).toBeNull();
    expect(statuses()).toHaveLength(1);
    expect(screen.queryByText("Your sign-in has expired.")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Nothing here yet" })).toBeNull();
    await waitFor(() => expect(document.activeElement === reload).toBe(true));
  });

  it("reloads the page once when Reload is clicked", async () => {
    const reloadStub = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload: reloadStub });
    mount(() => html(401));
    const reload = await screen.findByRole("button", { name: "Reload" });
    fireEvent.click(reload);
    expect(reloadStub).toHaveBeenCalledTimes(1);
  });
});
