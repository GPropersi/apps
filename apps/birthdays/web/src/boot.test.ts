import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];
const recordOpened = vi.fn();
const render = vi.fn();

vi.mock("./recordOpened", () => ({ recordOpened: (env: unknown) => recordOpened(env) }));
vi.mock("react-dom/client", () => ({
  createRoot: () => ({
    render: () => {
      order.push("render");
      render();
    },
  }),
}));
vi.mock("./App", () => ({ App: () => null }));

import { boot, realEnv } from "./boot";
import type { OpenedEnv } from "./recordOpened";

const ENV: OpenedEnv = {
  caches: undefined,
  location: { pathname: "/", hash: "" },
  matchMedia: undefined,
  now: () => new Date(0),
};

function root(): HTMLElement {
  return document.createElement("div");
}

beforeEach(() => {
  order.length = 0;
  render.mockClear();
  recordOpened.mockReset();
});

describe("boot", () => {
  it("calls recordOpened before the first render, with the env", () => {
    recordOpened.mockImplementation((e: unknown) => {
      order.push(e === ENV ? "recordOpened" : "other-env");
      return Promise.resolve();
    });
    boot(root(), ENV);
    expect(order.join("|")).toBe("recordOpened|render");
  });

  it("renders once and does not throw when recordOpened never resolves", () => {
    recordOpened.mockImplementation(() => new Promise(() => undefined));
    boot(root(), ENV);
    expect(render.mock.calls.length).toBe(1);
  });

  it("renders once and does not throw when recordOpened throws synchronously", () => {
    recordOpened.mockImplementation(() => {
      throw new Error("sync");
    });
    boot(root(), ENV);
    expect(render.mock.calls.length).toBe(1);
  });

  it("renders once and leaves no unhandled rejection when recordOpened rejects", async () => {
    // A real rejected promise: vitest fails the run on an unhandled rejection, so reaching the end proves boot caught it.
    recordOpened.mockImplementation(() => Promise.reject(new Error("rejected")));
    boot(root(), ENV);
    expect(render.mock.calls.length).toBe(1);
    await new Promise((r) => setTimeout(r, 20));
  });
});

describe("realEnv", () => {
  afterEach(() => {
    Reflect.deleteProperty(window, "matchMedia");
  });

  it("does not throw when reading caches throws, and offers no storage", () => {
    Object.defineProperty(globalThis, "caches", {
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
      configurable: true,
    });
    const env = realEnv();
    expect(env.caches === undefined).toBe(true);
  });

  it("boot still renders with the env built from a throwing caches getter", () => {
    Object.defineProperty(globalThis, "caches", {
      get() {
        throw new DOMException("blocked", "SecurityError");
      },
      configurable: true,
    });
    recordOpened.mockImplementation(() => Promise.resolve());
    boot(root(), realEnv());
    expect(render.mock.calls.length).toBe(1);
  });

  it("calls matchMedia on window, not detached", () => {
    let receiver: unknown = null;
    Object.defineProperty(window, "matchMedia", {
      value(this: unknown, q: string) {
        receiver = this;
        return { matches: q === "yes" };
      },
      configurable: true,
      writable: true,
    });
    const mm = realEnv().matchMedia;
    expect(mm !== undefined).toBe(true);
    expect(mm?.("yes").matches).toBe(true);
    expect(receiver === window).toBe(true);
  });
});
