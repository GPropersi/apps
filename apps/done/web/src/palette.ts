import { COLOR_SCHEMES } from "./api";
import type { ColorScheme, Settings } from "./api";

const KEY = "done.look";

export type TileLook = Settings["tile_look"];
export type Look = { scheme: ColorScheme; tile_look: TileLook };

export function isScheme(v: unknown): v is ColorScheme {
  return COLOR_SCHEMES.some((c) => c === v);
}

function isTileLook(v: unknown): v is TileLook {
  return v === "tint" || v === "strong";
}

// Confetti and the soft tint are the defaults: each is the absence of its attribute. data-theme is never touched (the
// device decides light or dark).
export function applyLook(scheme: ColorScheme, tileLook: TileLook): void {
  const root = document.documentElement;
  if (scheme === "confetti") {
    root.removeAttribute("data-palette");
  } else {
    root.setAttribute("data-palette", scheme);
  }
  if (tileLook === "strong") {
    root.setAttribute("data-look", "strong");
  } else {
    root.removeAttribute("data-look");
  }
}

// The look last confirmed on this device, so the first paint matches before the settings answer. Anything that is not a
// known look is ignored, and storage that throws (private window, blocked data) reads as nothing.
export function readCachedLook(): Look | null {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw === null) {
      return null;
    }
    const v: unknown = JSON.parse(raw);
    if (typeof v !== "object" || v === null) {
      return null;
    }
    const r = v as Record<string, unknown>;
    return isScheme(r.scheme) && isTileLook(r.tile_look) ? { scheme: r.scheme, tile_look: r.tile_look } : null;
  } catch {
    return null;
  }
}

export function cacheLook(scheme: ColorScheme, tileLook: TileLook): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify({ scheme, tile_look: tileLook }));
  } catch {
    // storage unavailable: the server value applies on the next load
  }
}
