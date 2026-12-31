import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach } from "vitest";
import { memoryCaches } from "./test-caches";

// jsdom has no CacheStorage: the tap trail cache reads an in-memory one.
beforeEach(() => {
  Object.defineProperty(globalThis, "caches", { value: memoryCaches().store, configurable: true, writable: true });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
});
