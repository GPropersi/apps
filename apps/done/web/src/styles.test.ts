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
const MODES = ["light", "auto-dark", "forced-dark"] as const;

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

// [foreground token, background token, minimum ratio]: 4.5 for text, 3 for large text and UI parts.
// A "{N}" in a token name expands for the six item colours N = 0..5.
const BASE_PAIRS: [string, string, number][] = [
  ["--text", "--bg", 4.5],
  ["--text", "--surface", 4.5],
  ["--text", "--surface-2", 4.5],
  ["--text", "--accent-soft", 4.5], // hero eyebrow and meta, soon chip, banner, current tab
  ["--text", "--t0", 4.5], // avatar initials on every tint
  ["--text", "--t1", 4.5],
  ["--text", "--t2", 4.5],
  ["--text", "--t3", 4.5],
  ["--text", "--t4", 4.5],
  ["--text", "--t5", 4.5],
  ["--muted", "--bg", 4.5],
  ["--muted", "--surface", 4.5],
  ["--muted", "--surface-2", 4.5],
  ["--accent-text", "--accent", 4.5], // primary button, chosen month
  ["--highlight-text", "--highlight", 4.5], // Today chip, today's circle
  ["--accent", "--surface", 4.5], // group headings, active tab label
  ["--accent", "--bg", 4.5],
  ["--accent", "--accent-soft", 4.5], // active tab label on its pill
  ["--error", "--surface", 4.5],
  ["--error", "--bg", 4.5],
  ["--error", "--surface-2", 4.5],
  ["--ok", "--surface", 4.5],
  ["--focus", "--bg", 3],
  ["--focus", "--surface", 3],
  ["--accent", "--surface-2", 3], // focus ring on an input
  ["--muted", "--accent-soft", 4.5], // meta line of a selected row
  ["--accent", "--surface", 3], // the dashed border of a "+ New" pill
  ["--muted", "--surface", 4.5], // counters
  ["--text", "--accent-soft", 4.5], // notes
  ["--focus", "--accent-soft", 3], // the focus ring over the offline banner
];

const ITEM_PAIRS: [string, string, number][] = [
  ["--text", "--t{N}", 4.5], // tint-look tile text
  ["--bg", "--s{N}", 4.5], // strong-look tile text, done-day number, celebration text
  ["--s{N}", "--surface", 3], // ring on an undone tile
  ["--s{N}", "--surface-2", 3], // heat top level
  ["--s{N}", "--t{N}", 3], // ring and check disc on a tint-look done tile, partial vs done fill
  ["--focus", "--t{N}", 3], // the base focus ring over a tint-look done tile
];

function expand(pairs: [string, string, number][]): [string, string, number][] {
  return pairs.flatMap(([fg, bg, min]) =>
    fg.includes("{N}") || bg.includes("{N}")
      ? [0, 1, 2, 3, 4, 5].map((n): [string, string, number] => [fg.replace("{N}", String(n)), bg.replace("{N}", String(n)), min])
      : [[fg, bg, min] as [string, string, number]],
  );
}

const PAIRS = [...expand(BASE_PAIRS), ...expand(ITEM_PAIRS)];

function tokensFor(scheme: string, mode: string): Tokens {
  if (mode === "light") return lightTokens(scheme);
  return mode === "auto-dark" ? darkTokens(scheme) : forcedDarkTokens(scheme);
}

describe("styles.css colour tokens", () => {
  it("defines every documented token for every scheme and mode", () => {
    const needed = new Set(PAIRS.flatMap(([fg, bg]) => [fg, bg]));
    for (let n = 0; n < 6; n++) {
      needed.add(`--s${n}`);
      needed.add(`--t${n}`);
    }
    for (const scheme of SCHEMES) {
      for (const mode of MODES) {
        const tokens = tokensFor(scheme, mode);
        for (const t of needed) {
          expect(tokens[t], `${scheme} ${mode} ${t}`).toMatch(/^#[0-9a-f]{6}$/);
        }
        for (const extra of ["--shadow", "--font-body", "--font-display", "--display-weight"]) {
          expect(tokens[extra], `${scheme} ${mode} ${extra}`).toBeTruthy();
        }
      }
    }
  });

  it.each(SCHEMES.flatMap((s) => MODES.map((m) => `${s} ${m}`)))("meets WCAG AA for every pair: %s", (label) => {
    const [scheme, mode] = label.split(" ") as [string, string];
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

  it("has all nine token blocks under their exact selectors, and every dark block differs from its light one", () => {
    const selectors = [
      ":root",
      ":root[data-palette=frosting]",
      ":root[data-palette=candle]",
      ":root:not([data-theme=light])",
      ":root[data-palette=frosting]:not([data-theme=light])",
      ":root[data-palette=candle]:not([data-theme=light])",
      ":root[data-theme=dark]",
      ":root[data-palette=frosting][data-theme=dark]",
      ":root[data-palette=candle][data-theme=dark]",
    ];
    for (const s of selectors) {
      expect(rules.has(s), s).toBe(true);
    }
    for (const scheme of SCHEMES) {
      expect(darkTokens(scheme)["--bg"], scheme).not.toBe(lightTokens(scheme)["--bg"]);
      expect(forcedDarkTokens(scheme)["--bg"], scheme).not.toBe(lightTokens(scheme)["--bg"]);
    }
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

  it("names no external font URL", () => {
    expect(css).not.toMatch(/https?:\/\//);
  });

  it("ends every declaration in a semicolon", () => {
    for (const m of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/\{([^{}]*)\}/g)) {
      const body = (m[1] ?? "").trim();
      if (body !== "") expect(body.endsWith(";"), body).toBe(true);
    }
  });
});

// Declaration-level reads (the token parser above only keeps custom properties).
const strippedCss = css.replace(/\/\*[\s\S]*?\*\//g, "");
const norm = (s: string): string => s.replace(/["'\s]/g, "");
const declRules = [...strippedCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selectors: (m[1] ?? "").split(",").map(norm),
  body: (m[2] ?? "").trim(),
}));

function bodyOf(selector: string): string {
  const want = norm(selector);
  return declRules
    .filter((r) => r.selectors.includes(want))
    .map((r) => r.body)
    .join("; ");
}

function decl(body: string, prop: string): string | undefined {
  return new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`).exec(body)?.[1]?.trim();
}

describe("base rules", () => {
  it("gives every colour class cN its --it and --is", () => {
    for (let n = 0; n < 6; n++) {
      const body = bodyOf(`.c${n}`);
      expect(decl(body, "--it"), `.c${n}`).toBe(`var(--t${n})`);
      expect(decl(body, "--is"), `.c${n}`).toBe(`var(--s${n})`);
    }
    expect(css).not.toMatch(/\.tint\d/);
  });

  it("keeps the zinc tokens out", () => {
    expect(css).not.toContain("--btn");
  });

  it("gives button, button.primary and button.link a 1px border, never 0", () => {
    for (const sel of ["button", "button.primary", "button.link"]) {
      expect(decl(bodyOf(sel), "border"), sel).toMatch(/^1px solid /);
    }
  });

  it("ships no disabled styling yet (Step 2)", () => {
    expect(css).not.toMatch(/aria-disabled|:disabled|\[disabled\]/);
  });

  it("keeps a rule for every class and element App.tsx and Combobox.tsx use", () => {
    const all = declRules.flatMap((r) => r.selectors);
    const used = [".app", ".bar", ".who", ".signout", ".alert", ".hint", ".combobox", ".combobox-list", ".combobox-option", "button.primary", "section", "h1", "h2"];
    for (const sel of used) {
      const before = sel.startsWith(".") ? "" : "(^|[^\\w-])";
      const re = new RegExp(`${before}${sel.replace(/[.[\]]/g, "\\$&")}($|[^\\w-])`);
      expect(
        all.some((s) => re.test(s)),
        sel,
      ).toBe(true);
    }
  });

  it("hides the empty status and keeps hint and combobox at full flex basis", () => {
    expect(decl(bodyOf('.who [role="status"]:empty'), "display")).toBe("none");
    expect(decl(bodyOf(".hint"), "flex-basis")).toBe("100%");
    expect(decl(bodyOf(".combobox"), "flex-basis")).toBe("100%");
  });
});

// Opacity: scan with brace matching so each declaration knows its enclosing at-rules.
type Block = { ctx: string[]; selector: string; body: string };

function scanBlocks(src: string, ctx: string[] = []): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < src.length) {
    const open = src.indexOf("{", i);
    if (open < 0) break;
    let depth = 1;
    let j = open + 1;
    while (j < src.length && depth > 0) {
      if (src[j] === "{") depth++;
      else if (src[j] === "}") depth--;
      j++;
    }
    const prelude = src.slice(i, open).trim();
    const inner = src.slice(open + 1, j - 1);
    if (prelude.startsWith("@")) out.push(...scanBlocks(inner, [...ctx, norm(prelude)]));
    else out.push({ ctx, selector: prelude, body: inner });
    i = j;
  }
  return out;
}

const OPACITY_ALLOWED = [".seg input", ".swatches input"];
const REDUCED = norm("@media (prefers-reduced-motion: no-preference)");

function opacityOffenders(source: string): string[] {
  const blocks = scanBlocks(source.replace(/\/\*[\s\S]*?\*\//g, ""));
  const offenders: string[] = [];
  for (const b of blocks) {
    if (decl(b.body, "opacity") === undefined) continue;
    const kf = b.ctx.find((c) => c.startsWith("@keyframes"));
    if (kf !== undefined) {
      const name = kf.replace("@keyframes", "");
      const used = blocks.some(
        (o) =>
          norm(o.selector) === ".skeleton" &&
          o.ctx.includes(REDUCED) &&
          new RegExp(`animation[^;]*\\b${name}\\b`).test(o.body),
      );
      if (!used) offenders.push(`@keyframes ${name}`);
      continue;
    }
    for (const sel of b.selector.split(",").map((s) => s.trim().replace(/\s+/g, " "))) {
      if (!OPACITY_ALLOWED.includes(sel)) offenders.push(sel);
    }
  }
  return offenders;
}

describe("no opacity", () => {
  it("declares opacity only on the hidden radio inputs (1px) and the reduced-motion skeleton keyframes", () => {
    expect(opacityOffenders(css)).toEqual([]);
    for (const b of scanBlocks(strippedCss)) {
      if (decl(b.body, "opacity") === undefined) continue;
      if (b.ctx.some((c) => c.startsWith("@keyframes"))) continue;
      expect(decl(b.body, "width"), b.selector).toBe("1px");
      expect(decl(b.body, "height"), b.selector).toBe("1px");
    }
  });

  it("names an offender (mutation check on the detector itself)", () => {
    const bad = `${css}\nbutton[aria-disabled=true] { opacity: .6; }\n@keyframes pulse { 50% { opacity: .4; } }\n.months input, .seg input { opacity: 0; }\n@media (min-width: 1px) { .x { opacity: .5; } }`;
    expect(opacityOffenders(bad)).toEqual(["button[aria-disabled=true]", "@keyframes pulse", ".months input", ".x"]);
  });

  it("allows the skeleton pulse only under prefers-reduced-motion: no-preference", () => {
    const ok = `${css}\n@media (prefers-reduced-motion: no-preference) { .skeleton { animation: pulse 1.4s infinite; } }\n@keyframes pulse { 50% { opacity: .4; } }`;
    expect(opacityOffenders(ok)).toEqual([]);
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
    const minHeight = decl(email, "min-height") ?? "";
    expect(minHeight).toMatch(/rem$/);
    expect(parseFloat(minHeight)).toBeGreaterThanOrEqual(2.75);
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
    expect(bodyOf(":root")).toContain(`${token}:`);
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
