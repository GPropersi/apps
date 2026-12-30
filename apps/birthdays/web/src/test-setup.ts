import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import { memoryCaches } from "./test-caches";

// jsdom has no layout: scrolling is a no-op the tests can spy on.
window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;

// jsdom has no CacheStorage: the tap trail reads an in-memory one, so no test silently exercises only the swallow path.
beforeEach(() => {
  Object.defineProperty(globalThis, "caches", { value: memoryCaches().store, configurable: true, writable: true });
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-palette");
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
});
