import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";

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

const meBody = (name = "") => ({
  email: "alex@example.com",
  notifs: false,
  settings: { color_scheme: "confetti", display_name: name, send_hour: 7, time_zone: "America/Los_Angeles" },
});

let calls: string[] = [];
let bodies: Record<string, string[]> = {};

function mount(routes: Routes = {}, hash = "#/settings") {
  calls = [];
  bodies = {};
  window.location.hash = hash;
  const table: Routes = { "GET /api/me": () => json(meBody()), "GET /api/trips": () => json({ trips: [] }), ...routes };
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

const patches = () => calls.filter((c) => c === "PATCH /api/settings").length;
const field = () => screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement;
const save = () => screen.getByRole("button", { name: "Save" });
const nameStatus = () => screen.getByTestId("name-status").textContent;
const colorStatus = () => screen.getByTestId("settings-status").textContent;

async function ready() {
  await screen.findByRole("heading", { level: 2, name: "Your name" });
}

async function typeName(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.clear(field());
  if (text !== "") {
    await user.type(field(), text);
  }
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-palette");
});

describe("Settings: Your name", () => {
  it("has its own section with the hint and its own status line", async () => {
    mount();
    await ready();
    expect(screen.getByText("Shown next to the ideas you add, to people on your trips.")).toBeInTheDocument();
    expect(screen.getByTestId("name-status").getAttribute("role")).toBe("status");
    expect(screen.getByRole("group", { name: "Color scheme" }).contains(field())).toBe(false);
  });

  it("shows the name /api/me returned", async () => {
    mount({ "GET /api/me": () => json(meBody("Ann Lee")) });
    await ready();
    await waitFor(() => expect(field().value).toBe("Ann Lee"));
  });

  it("sets the name, shows the trimmed value the server returned and says Saved.", async () => {
    const { user } = mount({ "PATCH /api/settings": () => json({ color_scheme: "confetti", display_name: "Ann", send_hour: 7, time_zone: "America/Los_Angeles" }) });
    await ready();
    await typeName(user, "  Ann ");
    await user.click(save());
    await waitFor(() => expect(nameStatus()).toBe("Saved."));
    expect(bodies["PATCH /api/settings"]).toEqual(['{"display_name":"  Ann "}']);
    expect(field().value).toBe("Ann");
    expect(colorStatus()).toBe("");
  });

  it("clears the name with an empty field", async () => {
    const { user } = mount({
      "GET /api/me": () => json(meBody("Ann")),
      "PATCH /api/settings": () => json({ color_scheme: "confetti", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" }),
    });
    await ready();
    await waitFor(() => expect(field().value).toBe("Ann"));
    await typeName(user, "");
    await user.click(save());
    await waitFor(() => expect(nameStatus()).toBe("Saved."));
    expect(bodies["PATCH /api/settings"]).toEqual(['{"display_name":""}']);
    expect(field().value).toBe("");
  });

  it("an invalid name keeps the typed text and marks the field", async () => {
    const { user } = mount({ "PATCH /api/settings": () => json({ error: "invalid_display_name" }, 400) });
    await ready();
    await typeName(user, "Bad");
    await user.click(save());
    await waitFor(() => expect(field().getAttribute("aria-invalid")).toBe("true"));
    expect(field().value).toBe("Bad");
    const described = (field().getAttribute("aria-describedby") ?? "").split(" ");
    const errText = described.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    expect(errText).toContain("up to 40 characters");
    expect(nameStatus()).toBe("");
  });

  it("a 500 shows the failure in the status line and keeps the text", async () => {
    const { user } = mount({ "PATCH /api/settings": () => json({ error: "internal" }, 500) });
    await ready();
    await typeName(user, "Ann");
    await user.click(save());
    await waitFor(() => expect(nameStatus()).toBe("Something went wrong on our side. Try again in a minute."));
    expect(field().value).toBe("Ann");
    expect(field().getAttribute("aria-invalid")).toBe(null);
  });

  it("Save on an untouched field sends nothing", async () => {
    const { user } = mount();
    await ready();
    await user.click(save());
    expect(patches()).toBe(0);
    expect(nameStatus()).toBe("");
  });

  it("Save while the page is down sends nothing", async () => {
    const expired = () => new Response("<html>edge</html>", { status: 401, headers: { "Content-Type": "text/html" } });
    const { user } = mount({ "PATCH /api/settings": expired });
    await ready();
    await typeName(user, "Ann");
    await user.click(save());
    await waitFor(() => expect(patches()).toBe(1));
    await waitFor(() => expect(save().getAttribute("aria-disabled")).toBe("true"));
    expect(nameStatus()).toBe("");
    await user.click(save());
    expect(patches()).toBe(1);
  });

  it("a second Save press while one is in flight sends nothing", async () => {
    const d = deferred();
    const { user } = mount({ "PATCH /api/settings": () => d.promise });
    await ready();
    await typeName(user, "Ann");
    await user.click(save());
    await waitFor(() => expect(save().getAttribute("aria-disabled")).toBe("true"));
    await user.click(save());
    expect(patches()).toBe(1);
    await act(async () => {
      d.resolve(json({ color_scheme: "confetti", display_name: "Ann", send_hour: 7, time_zone: "America/Los_Angeles" }));
    });
    await waitFor(() => expect(nameStatus()).toBe("Saved."));
    expect(save().getAttribute("aria-disabled")).toBe(null);
    expect(patches()).toBe(1);
  });

  it("typing more while a save is in flight keeps the newer draft and a later Save sends it", async () => {
    const held: ReturnType<typeof deferred>[] = [];
    const { user } = mount({
      "PATCH /api/settings": () => {
        const d = deferred();
        held.push(d);
        return d.promise;
      },
    });
    await ready();
    await typeName(user, "Ann");
    await user.click(save());
    await waitFor(() => expect(held.length).toBe(1));
    await user.type(field(), " Lee");
    expect(field().value).toBe("Ann Lee");
    await act(async () => {
      held[0]!.resolve(json({ color_scheme: "confetti", display_name: "Ann", send_hour: 7, time_zone: "America/Los_Angeles" }));
    });
    await waitFor(() => expect(nameStatus()).toBe("Saved."));
    expect(field().value).toBe("Ann Lee");
    await user.click(save());
    await waitFor(() => expect(held.length).toBe(2));
    expect(bodies["PATCH /api/settings"]).toEqual(['{"display_name":"Ann"}', '{"display_name":"Ann Lee"}']);
    await act(async () => {
      held[1]!.resolve(json({ color_scheme: "confetti", display_name: "Ann Lee", send_hour: 7, time_zone: "America/Los_Angeles" }));
    });
    await waitFor(() => expect(field().value).toBe("Ann Lee"));
  });

  it("Save sends nothing when /api/me failed open with an empty name", async () => {
    const { user } = mount({ "GET /api/me": () => json({ email: "alex@example.com", notifs: false, settings: { color_scheme: "confetti", display_name: "" } }) });
    await ready();
    await user.click(save());
    expect(patches()).toBe(0);
  });

  it("overlapping colour and name saves keep both values", async () => {
    const held: ReturnType<typeof deferred>[] = [];
    const { user } = mount({
      "PATCH /api/settings": () => {
        const d = deferred();
        held.push(d);
        return d.promise;
      },
    });
    await ready();
    await typeName(user, "Ann");
    await user.click(save());
    await user.click(screen.getByRole("radio", { name: "Candlelight" }));
    await waitFor(() => expect(held.length).toBe(2));
    // The colour save answers first with the name the server had before the name save landed, then the name save.
    await act(async () => {
      held[1]!.resolve(json({ color_scheme: "candle", display_name: "", send_hour: 7, time_zone: "America/Los_Angeles" }));
    });
    await act(async () => {
      held[0]!.resolve(json({ color_scheme: "confetti", display_name: "Ann", send_hour: 7, time_zone: "America/Los_Angeles" }));
    });
    await waitFor(() => expect(nameStatus()).toBe("Saved."));
    expect(field().value).toBe("Ann");
    expect((screen.getByRole("radio", { name: "Candlelight" }) as HTMLInputElement).checked).toBe(true);
    expect(document.documentElement.getAttribute("data-palette")).toBe("candle");
  });

  it("leaving Settings during a name save and returning shows the saved name", async () => {
    const d = deferred();
    const { user } = mount({ "PATCH /api/settings": () => d.promise });
    await ready();
    await typeName(user, "Ann");
    await user.click(save());
    await waitFor(() => expect(patches()).toBe(1));
    act(() => {
      window.location.hash = "#/trips";
    });
    await screen.findByRole("heading", { level: 2, name: "Your trips" });
    await act(async () => {
      d.resolve(json({ color_scheme: "confetti", display_name: "Ann", send_hour: 7, time_zone: "America/Los_Angeles" }));
    });
    act(() => {
      window.location.hash = "#/settings";
    });
    await ready();
    await waitFor(() => expect(field().value).toBe("Ann"));
  });
});
