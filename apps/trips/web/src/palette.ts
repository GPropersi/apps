import { COLOR_SCHEMES } from "./api";
import type { ColorScheme } from "./api";

const KEY = "trips:palette";

export function isScheme(v: unknown): v is ColorScheme {
  return COLOR_SCHEMES.some((c) => c === v);
}

// Confetti is the default look: it is the absence of the attribute.
export function applyPalette(scheme: ColorScheme): void {
  const root = document.documentElement;
  if (scheme === "confetti") {
    root.removeAttribute("data-palette");
  } else {
    root.setAttribute("data-palette", scheme);
  }
}

// The scheme last confirmed on this device, so the first paint matches before /api/me answers. Anything that is not a
// known scheme is ignored, and storage that throws (private window, blocked data) reads as nothing.
export function readCachedPalette(): ColorScheme | null {
  try {
    const v = window.localStorage.getItem(KEY);
    return isScheme(v) ? v : null;
  } catch {
    return null;
  }
}

export function cachePalette(scheme: ColorScheme): void {
  try {
    window.localStorage.setItem(KEY, scheme);
  } catch {
    // storage unavailable: the server value applies on the next load
  }
}
