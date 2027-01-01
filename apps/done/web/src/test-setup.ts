import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";

// jsdom has no layout: scrolling is a no-op the tests can spy on (re-stubbed before each test so calls never leak).
beforeEach(() => {
  window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;
  if (typeof Element.prototype.scrollIntoView !== "function") {
    Element.prototype.scrollIntoView = vi.fn();
  }
});

afterEach(() => {
  cleanup();
  const root = document.documentElement;
  for (const attr of ["data-palette", "data-theme", "data-look"]) {
    root.removeAttribute(attr);
  }
  document.title = "";
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});
