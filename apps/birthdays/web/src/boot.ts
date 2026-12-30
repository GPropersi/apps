import { createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { recordOpened } from "./recordOpened";
import type { OpenedEnv } from "./recordOpened";
import { safeCaches } from "./taptrail";

// The entry body of main.tsx, exported so a test calls the same code. The tap trail's boot write starts before the
// first render and is never awaited: a hanging, throwing or rejecting write cannot delay or break boot.
export function boot(root: HTMLElement, env: OpenedEnv): void {
  try {
    recordOpened(env).catch(() => {});
  } catch {
    // the trail never affects boot
  }
  createRoot(root).render(createElement(StrictMode, null, createElement(App)));
}

export function realEnv(): OpenedEnv {
  return {
    caches: safeCaches(),
    location: window.location,
    matchMedia: typeof window.matchMedia === "function" ? (q) => window.matchMedia(q) : undefined,
    now: () => new Date(),
  };
}
