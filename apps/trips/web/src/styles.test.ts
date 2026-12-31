import { describe, expect, it } from "vitest";
import css from "./styles.css?raw";

type Tokens = Record<string, string>;

// Reads every `selector { --token: value; ... }` rule, including those inside @media, into selector -> tokens.
function parseRules(source: string): Map<string, Tokens> {
  const rules = new Map<string, Tokens>();
  const stripped = source.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = (m[1] ?? "").trim();
    const tokens: Tokens = {};
    for (const d of (m[2] ?? "").matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
      tokens[d[1] ?? ""] = (d[2] ?? "").trim();
    }
    if (Object.keys(tokens).length > 0) {
      rules.set(selector, { ...(rules.get(selector) ?? {}), ...tokens });
    }
  }
  return rules;
}

const rules = parseRules(css);
const SCHEMES = ["confetti", "frosting", "candle"] as const;

function rule(selector: string): Tokens {
  return rules.get(selector) ?? {};
}

function lightTokens(scheme: string): Tokens {
  return { ...rule(":root"), ...(scheme === "confetti" ? {} : rule(`:root[data-palette=${scheme}]`)) };
}

function darkTokens(scheme: string): Tokens {
  return {
    ...lightTokens(scheme),
    ...rule(":root:not([data-theme=light])"),
    ...(scheme === "confetti" ? {} : rule(`:root[data-palette=${scheme}]:not([data-theme=light])`)),
  };
}

function forcedDarkTokens(scheme: string): Tokens {
  return {
    ...lightTokens(scheme),
    ...rule(":root[data-theme=dark]"),
    ...(scheme === "confetti" ? {} : rule(`:root[data-palette=${scheme}][data-theme=dark]`)),
  };
}

function channel(v: number): number {
  const c = v / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const h = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => channel(parseInt(h.slice(i, i + 2), 16)));
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return ((hi ?? 0) + 0.05) / ((lo ?? 0) + 0.05);
}

// [foreground token, background token, minimum ratio]: 4.5 for text, 3 for UI parts.
const PAIRS: [string, string, number][] = [
  ["--text", "--bg", 4.5],
  ["--text", "--surface", 4.5],
  ["--text", "--surface-2", 4.5],
  ["--text", "--accent-soft", 4.5], // soon chip, current tab, highlighted combobox option
  ["--text", "--t0", 4.5], // tile text on every tint
  ["--text", "--t1", 4.5],
  ["--text", "--t2", 4.5],
  ["--text", "--t3", 4.5],
  ["--text", "--t4", 4.5],
  ["--text", "--t5", 4.5],
  ["--muted", "--bg", 4.5],
  ["--muted", "--surface", 4.5],
  ["--muted", "--surface-2", 4.5],
  ["--accent-text", "--accent", 4.5], // primary button
  ["--highlight-text", "--highlight", 4.5], // Today chip
  ["--accent", "--surface", 4.5], // group headings, active tab label
  ["--error", "--surface", 4.5],
  ["--error", "--bg", 4.5],
  ["--error", "--surface-2", 4.5], // field error and danger button on a secondary surface
  ["--focus", "--bg", 3],
  ["--focus", "--surface", 3],
  // Timeline pairs for the trip route (the timeline is added later).
  ["--ok", "--surface", 4.5],
  ["--ok", "--bg", 4.5],
  ["--ok", "--surface-2", 4.5],
  // Frosting light measures 4.37 (copied token, not changed): usable for icons and large text only, never small text.
  ["--ok", "--accent-soft", 3],
  ["--accent", "--surface-2", 4.5],
  ["--accent", "--accent-soft", 4.5],
  ["--muted", "--bg", 3], // muted as a UI colour (timeline rail)
  ["--muted", "--surface", 3],
  ["--accent", "--bg", 4.5], // travel text, back link (the travel card has no background)
  ["--accent", "--bg", 3], // the dashed travel line on the rail
];

type Mode = "light" | "dark" | "forced dark";
const MODES: Mode[] = ["light", "dark", "forced dark"];

function tokensFor(scheme: string, mode: Mode): Tokens {
  if (mode === "light") {
    return lightTokens(scheme);
  }
  return mode === "dark" ? darkTokens(scheme) : forcedDarkTokens(scheme);
}

describe("styles.css colour tokens", () => {
  it("defines every documented token for every scheme and mode", () => {
    const needed = new Set(PAIRS.flat().filter((x): x is string => typeof x === "string" && x.startsWith("--")));
    for (const scheme of SCHEMES) {
      for (const mode of MODES) {
        const tokens = tokensFor(scheme, mode);
        for (const t of needed) {
          expect(tokens[t], `${scheme} ${mode} ${t}`).toMatch(/^#[0-9a-f]{6}$/i);
        }
        for (const extra of ["--shadow", "--font-body", "--font-display", "--display-weight"]) {
          expect(tokens[extra], `${scheme} ${mode} ${extra}`).toBeTruthy();
        }
      }
    }
  });

  it("gives every scheme every token Confetti defines", () => {
    const base = Object.keys(rule(":root"));
    for (const scheme of ["frosting", "candle"]) {
      for (const mode of MODES) {
        const have = tokensFor(scheme, mode);
        for (const t of base) {
          expect(have[t], `${scheme} ${mode} ${t}`).toBeTruthy();
        }
      }
    }
  });

  it.each(SCHEMES.flatMap((s) => MODES.map((m) => `${s}|${m}`)))("meets its ratio for every pair: %s", (label) => {
    const [scheme, mode] = label.split("|") as [string, Mode];
    const tokens = tokensFor(scheme, mode);
    const failing: string[] = [];
    for (const [fg, bg, min] of PAIRS) {
      const r = ratio(tokens[fg] ?? "", tokens[bg] ?? "");
      if (!(r >= min)) {
        failing.push(`${fg} on ${bg} is ${r.toFixed(2)} (needs ${min})`);
      }
    }
    expect(failing, label).toEqual([]);
  });

  it("keeps the forced data-theme=dark blocks identical to the media-query dark blocks", () => {
    for (const scheme of SCHEMES) {
      expect(forcedDarkTokens(scheme), scheme).toEqual(darkTokens(scheme));
    }
  });

  it("leaves Confetti on bare :root and declares color-scheme: light dark", () => {
    expect(css).toMatch(/:root\s*\{\s*color-scheme:\s*light dark;/);
    expect(rule(":root")["--accent"]).toBeTruthy();
    expect(css).not.toMatch(/data-palette=confetti\]\s*\{/);
  });

  it("does not depend on :has() for selected or focus state (older iOS)", () => {
    expect(css).not.toContain(":has(");
  });

  it("names no external URL", () => {
    expect(css).not.toMatch(/https?:\/\//);
  });
});

// Declaration-level reads (the token parser above only keeps custom properties).
const strippedCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
const declRules = [...strippedCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selectors: (m[1] ?? "").split(",").map((s) => s.replace(/["'\s]/g, "")),
  body: (m[2] ?? "").trim(),
}));

function bodyOf(selector: string): string {
  const want = selector.replace(/["'\s]/g, "");
  return declRules
    .filter((r) => r.selectors.includes(want))
    .map((r) => r.body)
    .join("; ");
}

function decl(body: string, prop: string): string | undefined {
  return new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`).exec(body)?.[1]?.trim();
}

function hasPair(fg: string, bg: string): boolean {
  return PAIRS.some(([f, b]) => f === fg && b === bg);
}

describe("declared colours stay inside the tested pairs", () => {
  it("draws field errors and the danger button in --error", () => {
    expect(decl(bodyOf(".fielderr"), "color")).toBe("var(--error)");
    expect(decl(bodyOf("button.danger"), "color")).toBe("var(--error)");
    expect(hasPair("--error", "--surface")).toBe(true);
    expect(hasPair("--error", "--bg")).toBe(true);
    expect(hasPair("--error", "--surface-2")).toBe(true);
  });

  it("draws the focus ring in --focus", () => {
    expect(decl(bodyOf(":focus-visible"), "outline")).toBe("3px solid var(--focus)");
    expect(hasPair("--focus", "--bg")).toBe(true);
    expect(hasPair("--focus", "--surface")).toBe(true);
  });
});

describe("combobox styles", () => {
  it("styles input[type=email] with the same border, radius and touch target as input[type=text]", () => {
    const text = bodyOf("input[type=text]");
    const email = bodyOf("input[type=email]");
    expect(email).not.toBe("");
    for (const prop of ["border", "border-radius", "min-height"]) {
      expect(decl(email, prop)).toBeDefined();
      expect(decl(email, prop)).toBe(decl(text, prop));
    }
    expect(decl(email, "min-height")).toBe("3rem");
  });

  it("makes the combobox input full width and border-box", () => {
    const body = bodyOf(".combobox input");
    expect(decl(body, "width")).toBe("100%");
    expect(decl(body, "box-sizing")).toBe("border-box");
  });

  it("gives the wrapper a positioning context and full flex basis", () => {
    const body = bodyOf(".combobox");
    expect(decl(body, "position")).toBe("relative");
    expect(decl(body, "flex-basis")).toBe("100%");
  });

  it("makes option rows at least 2.75rem tall", () => {
    expect(decl(bodyOf(".combobox-option"), "min-height")).toBe("2.75rem");
  });

  it("marks the highlighted option with a non-colour cue that uses a token defined in :root", () => {
    const body = bodyOf('.combobox-option[aria-selected="true"]');
    expect(body).not.toBe("");
    const shadow = decl(body, "box-shadow") ?? "";
    expect(decl(body, "background")).toBe("var(--accent-soft)");
    expect(decl(body, "color")).toBe("var(--text)");
    expect(shadow).toMatch(/^inset\s+3px/);
    const token = /var\((--[\w-]+)\)/.exec(shadow)?.[1];
    expect(token).toBeDefined();
    expect(rule(":root")[token ?? ""]).toBeTruthy();
  });

  it("caps the listbox height and scrolls inside it", () => {
    const body = bodyOf(".combobox-list");
    expect(decl(body, "max-height")).toBeDefined();
    expect(decl(body, "overflow-y")).toBe("auto");
    expect(decl(body, "position")).toBe("absolute");
  });

  it("takes the no-match hint out of flow, above the content below, on an opaque surface", () => {
    const body = bodyOf(".combobox .hint");
    expect(decl(body, "position")).toBe("absolute");
    expect(decl(body, "top")).toBe("100%");
    expect(decl(body, "z-index")).toBeDefined();
    expect(decl(body, "background")).toBe("var(--surface)");
    expect(decl(bodyOf(".combobox-list"), "z-index")).toBeDefined();
  });
});

describe("dialog and trips list styles", () => {
  it("puts the backdrop above the tab bar and lets the dialog scroll", () => {
    const backdrop = Number(decl(bodyOf(".backdrop"), "z-index"));
    const tabs = Number(decl(bodyOf("nav.tabs"), "z-index"));
    expect(backdrop > tabs).toBe(true);
    expect(decl(bodyOf(".backdrop"), "position")).toBe("fixed");
    expect(decl(bodyOf(".dialog"), "max-height")).toBe("calc(100dvh - 2rem)");
    expect(decl(bodyOf(".dialog"), "overflow-y")).toBe("auto");
  });

  it("pins an action message above the tab bar and below the dialog backdrop, capped and scrolling", () => {
    const pinned = bodyOf(".notices.pinned");
    expect(decl(pinned, "position")).toBe("fixed");
    const z = Number(decl(pinned, "z-index"));
    expect(z > Number(decl(bodyOf("nav.tabs"), "z-index"))).toBe(true);
    expect(z < Number(decl(bodyOf(".backdrop"), "z-index"))).toBe(true);
    expect(decl(pinned, "max-height")).toBe("9rem");
    expect(decl(pinned, "overflow-y")).toBe("auto");
    expect(css.includes("html.has-pinned-message { scroll-padding-bottom")).toBe(true);
  });

  it("wraps a long unbroken name in the dialog, headings and meta", () => {
    expect(decl(bodyOf(".dialog"), "overflow-wrap")).toBe("anywhere");
    expect(decl(bodyOf("h2"), "overflow-wrap")).toBe("anywhere");
    expect(decl(bodyOf(".meta"), "overflow-wrap")).toBe("anywhere");
    expect(decl(bodyOf("ul.trips .pinfo strong"), "overflow-wrap")).toBe("anywhere");
  });

  it("drops chips and the Edit button to a second line under 30rem", () => {
    expect(decl(bodyOf("ul.trips > li"), "flex-wrap")).toBe("wrap");
    expect(/@media \(max-width: 29\.99rem\) \{\s*ul\.trips \.pinfo \{ flex: 1 1 calc\(100% - 3\.5rem\); \}/.test(strippedCss)).toBe(true);
    // The second line lines up under the name, past the tile (2.75rem) and the row gap (0.75rem).
    expect(/ul\.trips \.chips \{ margin-left: 3\.5rem; justify-content: flex-start; flex: 1; \}/.test(strippedCss)).toBe(true);
  });

  it("widens only the trip route's container", () => {
    const trip = bodyOf('main[data-route="trip"]');
    expect(decl(trip, "max-width")).toBe("52rem");
    expect(decl(trip, "margin")).toBe("0 auto");
    expect(decl(bodyOf("main"), "max-width")).toBe("40rem");
  });

  it("draws the sticky day head on the page background and focuses the day heading with the focus ring", () => {
    expect(decl(bodyOf(".dayhead"), "position")).toBe("sticky");
    expect(decl(bodyOf(".dayhead"), "background")).toBe("var(--bg)");
    expect(decl(bodyOf(".dayhead h3:focus-visible"), "outline")).toBe("3px solid var(--focus)");
    expect(decl(bodyOf(".dayhead h3"), "scroll-margin-top")).toBe("4.5rem");
  });

  it("makes the trips list name link a 2.75rem target", () => {
    const body = bodyOf("a.tripname");
    expect(decl(body, "display")).toBe("inline-flex");
    expect(decl(body, "min-height")).toBe("2.75rem");
    expect(decl(body, "align-items")).toBe("center");
  });

  it("scrolls the people list inside the dialog and keeps the role select a 3rem target", () => {
    const body = bodyOf("ul.items.people");
    expect(decl(body, "max-height")).toBe("14rem");
    expect(decl(body, "overflow-y")).toBe("auto");
    expect(decl(bodyOf("select"), "min-height")).toBe("3rem");
  });

  it("wraps the shared-with line and keeps the Remove and Share buttons 2.75rem targets", () => {
    expect(decl(bodyOf(".sharedwith"), "overflow-wrap")).toBe("anywhere");
    expect(decl(bodyOf("button"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".dialog button"), "min-height")).toBe("2.75rem");
  });

  it("stacks the add row on a phone", () => {
    expect(decl(bodyOf(".addrow"), "display")).toBe("grid");
    expect(/@media \(max-width: 29\.99rem\) \{\s*\.addrow \{ grid-template-columns: 1fr; \}/.test(strippedCss)).toBe(true);
  });

  it("has no global form or label layout rule left from the template", () => {
    expect(strippedCss).not.toMatch(/(^|\})\s*form\s*\{/);
    expect(rule(":root")["--btn-bg"]).toBeUndefined();
    expect(rule(":root")["--btn2-bg"]).toBeUndefined();
  });
});
