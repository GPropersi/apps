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
  ["--text", "--accent-soft", 4.5], // hero eyebrow and meta, soon chip, banner, current tab, notes
  ["--text", "--t0", 4.5], // avatar initials on every tint
  ["--text", "--t1", 4.5],
  ["--text", "--t2", 4.5],
  ["--text", "--t3", 4.5],
  ["--text", "--t4", 4.5],
  ["--text", "--t5", 4.5],
  ["--muted", "--bg", 4.5],
  ["--muted", "--surface", 4.5], // counters
  ["--muted", "--surface-2", 4.5],
  ["--accent-text", "--accent", 4.5], // primary button, chosen month, emoji grid check badge
  ["--highlight-text", "--highlight", 4.5], // Today chip, today's circle
  ["--accent", "--surface", 4.5], // group headings, active tab label, dashed border of a "+ New" pill
  ["--accent", "--bg", 4.5],
  ["--accent", "--accent-soft", 4.5], // active tab label on its pill
  ["--error", "--surface", 4.5], // needs-attention marker, .fielderr (item form field error)
  ["--error", "--bg", 4.5],
  ["--error", "--surface-2", 4.5],
  ["--ok", "--surface", 4.5],
  ["--ok", "--bg", 4.5], // .status on the page and in the sign-in prompt
  ["--focus", "--bg", 3],
  ["--focus", "--surface", 3],
  ["--accent", "--surface-2", 3], // focus ring on an input, .emoji-grid .on border against the unselected cell
  ["--muted", "--surface-2", 4.5], // .locked reason text
  ["--text", "--surface-2", 4.5], // .locked text
  ["--muted", "--accent-soft", 4.5], // meta line of a selected row
  ["--focus", "--accent-soft", 3], // the focus ring over the offline banner
  ["--bg", "--text", 3], // inset focus ring on the toast
];

const ITEM_PAIRS: [string, string, number][] = [
  ["--text", "--t{N}", 4.5], // tint-look tile text
  ["--bg", "--s{N}", 4.5], // strong-look tile text, done-day number, celebration text, inset focus ring on a strong tile
  ["--s{N}", "--surface", 3], // ring on an undone tile
  ["--s{N}", "--surface-2", 3], // heat top level
  ["--s{N}", "--t{N}", 3], // ring and check disc on a tint-look done tile, partial vs done fill
  ["--focus", "--t{N}", 3], // the base focus ring over a tint-look done tile
  ["--error", "--t{N}", 3], // needs-attention marker on a tint-look done tile
  ["--surface", "--s{N}", 3], // needs-attention marker on a strong-look tile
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

  it("lets the emoji grid fill the card width, with no max-width cap", () => {
    const body = bodyOf(".emoji-grid");
    expect(decl(body, "max-width")).toBeUndefined();
    expect(decl(body, "grid-template-columns")).toBe("repeat(auto-fill, minmax(2.75rem, 1fr))");
  });

  it("leaves room above a scrolled-to alert, field and focused control", () => {
    expect(decl(bodyOf(".alert"), "scroll-margin-top")).toBeDefined();
    expect(decl(bodyOf(".field"), "scroll-margin-top")).toBeDefined();
    expect(decl(bodyOf(".field input"), "scroll-margin-top")).toBeDefined();
  });

  it("keeps the zinc tokens out", () => {
    expect(css).not.toContain("--btn");
  });

  it("gives button, button.primary and button.link a 1px border, never 0", () => {
    for (const sel of ["button", "button.primary", "button.link"]) {
      expect(decl(bodyOf(sel), "border"), sel).toMatch(/^1px solid /);
    }
  });

  it("keeps a rule for every class and element App.tsx and Combobox.tsx use", () => {
    const all = declRules.flatMap((r) => r.selectors);
    const used = [".app", ".bar", ".who", ".signout", ".alert", ".hint", ".combobox", ".combobox-list", ".combobox-option", "button.primary", "section", "h1", "h2", "nav.tabs", "a.back", "a.button", "a.button.secondary", ".skeleton", ".skeleton.w1", ".skeleton.w2", ".skeleton.w3", ".actions", ".status", ".status.err", "h3", "fieldset", "legend", ".field", ".opts", ".check-row", ".offer", ".stack", ".setting", ".banner", ".seg", ".emoji-grid", ".fielderr", ".locked", "input[type=number]", ".grid", ".tile", ".log", ".emo", ".name", ".sub", ".count", ".ring", ".check", ".more", ".menubtn", ".menu", ".msg", ".holdfill", ".holdbar", ".particle", ".tileskel"];
    for (const sel of used) {
      const before = sel.startsWith(".") ? "" : "(^|[^\\w-])";
      const re = new RegExp(`${before}${sel.replace(/[\\.[\]]/g, "\\$&")}($|[^\\w-])`);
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

const OPACITY_ALLOWED = [".seg input", ".swatches input", ".emoji-grid input"];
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
    const bad = `${css}\nbutton[aria-disabled=true] { opacity: .6; }\n@keyframes wobble { 50% { opacity: .4; } }\n.months input, .seg input { opacity: 0; }\n@media (min-width: 1px) { .x { opacity: .5; } }`;
    expect(opacityOffenders(bad)).toEqual(["button[aria-disabled=true]", "@keyframes wobble", ".months input", ".x"]);
  });

  it("allows the skeleton pulse only under prefers-reduced-motion: no-preference", () => {
    const ok = `${css}\n@media (prefers-reduced-motion: no-preference) { .skeleton { animation: pulse 1.4s infinite; } }\n@keyframes pulse { 50% { opacity: .4; } }`;
    expect(opacityOffenders(ok)).toEqual([]);
    // The shipped skeleton animates only under the reduced-motion query, and its keyframe is the only keyframe with opacity.
    const blocks = scanBlocks(strippedCss);
    const animated = blocks.filter((b) => b.selector === ".skeleton" && decl(b.body, "animation") !== undefined);
    expect(animated.length).toBe(1);
    expect(animated[0]?.ctx).toEqual([REDUCED]);
    const base = blocks.filter((b) => b.selector === ".skeleton" && b.ctx.length === 0);
    expect(base.some((b) => decl(b.body, "animation") !== undefined)).toBe(false);
    const keyframes = blocks.filter((b) => b.ctx.some((c) => c.startsWith("@keyframes")) && decl(b.body, "opacity") !== undefined);
    expect(keyframes.map((b) => b.ctx[0])).toEqual(["@keyframespulse"]);
  });

  it("hides the tab bar for the open keyboard only inside the max-width: 39.99rem block", () => {
    const hits = scanBlocks(strippedCss).filter((b) => b.selector.split(",").some((s) => norm(s) === "nav.tabs[data-kbd=open]"));
    expect(hits.length).toBe(1);
    expect(hits[0]?.ctx).toEqual([norm("@media (max-width: 39.99rem)")]);
    expect(decl(hits[0]?.body ?? "", "display")).toBe("none");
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

// ---------- derived colours (mixes, inherit) read from the shipped declarations ----------
// Quotes stripped, whitespace collapsed to one space (kept: ".a .b" is not ".a.b"), none around + > ~, [disabled] as :disabled.
const nrm = (s: string): string =>
  s
    .replace(/["']/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/ ?([+>~]) ?/g, "$1")
    .replace(/\[disabled\]/g, ":disabled");
const orderedRules = [...strippedCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  start: m.index ?? 0,
  selectors: (m[1] ?? "").split(",").map(nrm),
  body: (m[2] ?? "").trim(),
}));

// The last declaration of `prop` among the rules that list `selector` (file order wins ties).
function declOf(selector: string, prop: string): string | undefined {
  const want = nrm(selector);
  let found: string | undefined;
  for (const r of orderedRules) {
    if (!r.selectors.includes(want)) continue;
    const v = decl(r.body, prop);
    if (v !== undefined) found = v;
  }
  return found;
}

function mix(a: string, pct: number, b: string): string {
  const out = [1, 3, 5].map((i) => {
    const x = parseInt(a.slice(i, i + 2), 16);
    const y = parseInt(b.slice(i, i + 2), 16);
    return Math.round((x * pct) / 100 + (y * (100 - pct)) / 100)
      .toString(16)
      .padStart(2, "0");
  });
  return `#${out.join("")}`;
}

// Resolves var(--x) (--it/--is through the cN class for N), color-mix(in srgb, A p%, B) and nothing else, to a hex value.
function resolve(value: string, tokens: Tokens, n: number, what: string): string {
  const v = value
    .trim()
    .replace(/var\((--[\w-]+)\)/g, (_all, name: string) => {
      const key = name === "--it" ? `--t${n}` : name === "--is" ? `--s${n}` : name;
      return tokens[key] ?? `?${name}`;
    })
    .replace(/color-mix\(in srgb,\s*(#[0-9a-f]{6})\s+(\d+)%,\s*(#[0-9a-f]{6})\)/g, (_all, a: string, p: string, b: string) => mix(a, Number(p), b));
  if (!/^#[0-9a-f]{6}$/.test(v)) throw new Error(`${what}: cannot resolve "${value}"`);
  return v;
}

const STRONG = ":root[data-look=strong] .tile.done";
// label -> [selector, property, ancestor for `inherit`]
const DERIVED: Record<string, [string, string, string?]> = {
  "tile.bg": [".tile", "background"],
  "tile.text": [".tile", "color"],
  "tile.ring": [".tile .ring-fg", "stroke"],
  "tile.btn": [".tile button", "color", ".tile"],
  "tile.btn.dis": [".tile button[aria-disabled=true]", "color", ".tile"],
  "tint.bg": [".tile.done", "background"],
  "tint.text": [".tile.done", "color"],
  "tint.ring": [".tile.done .ring-fg", "stroke"],
  "tint.check.bg": [".tile.done .check", "background"],
  "tint.check.fg": [".tile.done .check", "color"],
  "tint.btn": [".tile button", "color", ".tile.done"],
  "tint.btn.dis": [".tile button:disabled", "color", ".tile.done"],
  "tint.btn.inert": [".tile.done [inert] button", "color", ".tile.done"],
  "strong.bg": [STRONG, "background"],
  "strong.text": [STRONG, "color"],
  "strong.ring": [`${STRONG} .ring-fg`, "stroke"],
  "strong.check.bg": [`${STRONG} .check`, "background"],
  "strong.check.fg": [`${STRONG} .check`, "color"],
  "strong.btn": [".tile button", "color", STRONG],
  "strong.btn.dis": [".tile button:disabled", "color", STRONG],
  "strong.btn.inert": [".tile.done [inert] button", "color", STRONG],
  "hold.out": [".tile.holding", "outline-color"],
  "hold.out.strong": [`${STRONG}.holding`, "outline-color"],
  "hold.bar": [".tile .holdbar", "background"],
  "hold.bar.strong": [`${STRONG} .holdbar`, "background"],
  "particle": [".tile .particle", "background"],
  "particle.strong": [`${STRONG} .particle`, "background"],
  "msg.plain": [".tile .msg", "color", ".tile"],
  "msg.tint": [".tile .msg", "color", ".tile.done"],
  "msg.strong": [".tile .msg", "color", STRONG],
  "menu.text": [".grid > li > .menu", "color"],
  "day.bg": [".cal .day", "background"],
  "day.text": [".cal .day", "color"],
  "part.bg": [".day.part", "background"],
  "part.text": [".day.part", "color"],
  "has.bg": [".day.has", "background"],
  "has.text": [".day.has", "color"],
  "l0": [".heat .l0", "background"],
  "l1": [".heat .l1", "background"],
  "l2": [".heat .l2", "background"],
  "l3": [".heat .l3", "background"],
  "l4": [".heat .l4", "background"],
  "cel.bg": [".celebrate", "background"],
  "cel.text": [".celebrate", "color"],
  "k0": [".celebrate .k0", "background"],
  "k1": [".celebrate .k1", "background"],
  "k2": [".celebrate .k2", "background"],
  "k3": [".celebrate .k3", "background"],
  "toast.bg": [".toast", "background"],
  "toast.text": [".toast", "color"],
  "undo.bg": [".toast .undo", "background"],
  "undo.text": [".toast .undo", "color"],
  "bar2": [".toast .bar2", "background"],
  "pill.bg": [".pill", "background"],
  "pill.text": [".pill", "color"],
  "pill.dot": [".pill.wait::before", "background"],
  "pill.sync": [".pill.sync", "color"],
  "signin.bg": [".pill.signin", "background"],
  "signin.text": [".pill.signin", "color"],
  "banner.bg": [".banner", "background"],
  "banner.text": [".banner", "color"],
  "stale": [".banner .stale", "color"],
  "mark.bg": [".mark", "background"],
  "mark.fg": [".mark", "color"],
  "focus.toast": [".toast :focus-visible", "outline-color"],
  "focus.undo": [".toast .undo:focus-visible", "outline-color"],
  "focus.strong": [`${STRONG} :focus-visible`, "outline-color"],
  "focus.cel": [".celebrate :focus-visible", "outline-color"],
  "dis.primary.bg": ["button.primary[aria-disabled=true]", "background"],
  "dis.primary.fg": ["button.primary:disabled", "color"],
  "dis.signin.bg": [".pill.signin:disabled", "background"],
  "dis.signin.fg": [".pill.signin[aria-disabled=true]", "color"],
  "dis.btn": ["button:disabled", "color"],
};

function ref(r: string, tokens: Tokens, n: number): string {
  if (r.startsWith("--")) {
    return tokens[r.replace("{N}", String(n))] ?? "";
  }
  const entry = DERIVED[r];
  if (entry === undefined) throw new Error(`unknown DERIVED label ${r}`);
  const [selector, prop, ancestor] = entry;
  let value = declOf(selector, prop);
  if (value === undefined) throw new Error(`${r}: no ${prop} declared on ${selector}`);
  if (value === "inherit") {
    if (ancestor === undefined) throw new Error(`${r}: inherit with no ancestor named`);
    value = declOf(ancestor, prop);
    if (value === undefined || value === "inherit") throw new Error(`${r}: ancestor ${ancestor} declares no ${prop}`);
  }
  return resolve(value, tokens, n, `${r} (${selector})`);
}

// [foreground, background, minimum]: a "--token" (with {N}) or a DERIVED label.
const DERIVED_PAIRS: [string, string, number][] = [
  ["tile.text", "tile.bg", 4.5],
  ["tile.btn", "tile.bg", 4.5],
  ["tile.btn.dis", "tile.bg", 4.5],
  ["tile.ring", "tile.bg", 3],
  ["tint.text", "tint.bg", 4.5],
  ["tint.btn", "tint.bg", 4.5],
  ["tint.btn.dis", "tint.bg", 4.5],
  ["tint.btn.inert", "tint.bg", 4.5],
  ["tint.ring", "tint.bg", 3],
  ["tint.check.bg", "tint.bg", 3],
  ["tint.check.fg", "tint.check.bg", 4.5],
  ["strong.text", "strong.bg", 4.5],
  ["strong.btn", "strong.bg", 4.5],
  ["strong.btn.dis", "strong.bg", 4.5],
  ["strong.btn.inert", "strong.bg", 4.5],
  ["strong.ring", "strong.bg", 3],
  ["strong.check.bg", "strong.bg", 3],
  ["strong.check.fg", "strong.check.bg", 4.5],
  ["hold.out", "tile.bg", 3],
  ["hold.out", "tint.bg", 3],
  ["hold.out.strong", "strong.bg", 3],
  ["hold.bar", "tile.bg", 3],
  ["hold.bar", "tint.bg", 3],
  ["hold.bar.strong", "strong.bg", 3],
  ["particle", "tile.bg", 3],
  ["particle", "tint.bg", 3],
  ["particle.strong", "strong.bg", 3],
  ["msg.plain", "--surface", 4.5],
  ["msg.tint", "tint.bg", 4.5],
  ["msg.strong", "strong.bg", 4.5],
  ["menu.text", "--surface", 4.5],
  ["day.text", "day.bg", 4.5],
  ["part.text", "part.bg", 4.5],
  ["has.text", "has.bg", 4.5],
  ["has.bg", "part.bg", 3],
  ["has.bg", "day.bg", 3],
  ["l1", "l0", 1.3],
  ["l2", "l1", 1.3],
  ["l3", "l2", 1.3],
  ["l4", "l3", 1.3],
  ["l4", "l0", 3],
  ["cel.text", "cel.bg", 4.5],
  ["k0", "cel.bg", 3],
  ["k1", "cel.bg", 3],
  ["k2", "cel.bg", 3],
  ["k3", "cel.bg", 3],
  ["toast.text", "toast.bg", 4.5],
  ["undo.text", "undo.bg", 4.5],
  ["bar2", "toast.bg", 3],
  ["pill.text", "pill.bg", 4.5],
  ["pill.dot", "pill.bg", 3],
  ["pill.sync", "pill.bg", 4.5],
  ["signin.text", "signin.bg", 4.5],
  ["banner.text", "banner.bg", 4.5],
  ["stale", "banner.bg", 4.5],
  ["stale", "--surface", 4.5],
  ["stale", "--bg", 4.5],
  ["mark.fg", "mark.bg", 4.5],
  ["focus.toast", "toast.bg", 3],
  ["focus.undo", "undo.bg", 3],
  ["focus.strong", "strong.bg", 3],
  ["focus.cel", "cel.bg", 3],
  ["dis.primary.fg", "dis.primary.bg", 4.5],
  ["dis.signin.fg", "dis.signin.bg", 4.5],
  ["dis.btn", "--surface-2", 4.5],
  ["dis.btn", "--surface", 4.5],
  ["dis.btn", "--bg", 4.5],
];

describe("styles.css derived colours", () => {
  it("resolves a mix to the per-channel blend and fails loudly on a value it cannot read", () => {
    expect(mix("#000000", 50, "#ffffff")).toBe("#808080");
    expect(resolve("color-mix(in srgb, var(--a) 30%, var(--b))", { "--a": "#ffffff", "--b": "#000000" }, 0, "x")).toBe("#4d4d4d");
    expect(() => resolve("red", {}, 0, "rule")).toThrow(/rule/);
    expect(() => resolve("var(--missing)", {}, 0, "rule")).toThrow(/rule/);
  });

  it.each(SCHEMES.flatMap((s) => MODES.map((m) => `${s} ${m}`)))("meets its ratio for every derived pair, N = 0..5: %s", (label) => {
    const [scheme, mode] = label.split(" ") as [string, string];
    const tokens = tokensFor(scheme, mode);
    const failing: string[] = [];
    for (const [fg, bg, min] of DERIVED_PAIRS) {
      for (let n = 0; n < 6; n++) {
        try {
          const r = ratio(ref(fg, tokens, n), ref(bg, tokens, n));
          if (!(r >= min)) failing.push(`${fg} on ${bg} (N=${n}) is ${r.toFixed(2)} (needs ${min})`);
        } catch (e) {
          failing.push(String(e));
          break;
        }
      }
    }
    expect(failing, label).toEqual([]);
  });
});

describe("tile, disabled and inert declarations", () => {
  it("makes the tile text colour a declaration on .tile.done itself, never --muted", () => {
    expect(declOf(".tile.done", "color")).toBe("var(--text)");
    expect(declOf(STRONG, "color")).toBe("var(--bg)");
    for (const r of orderedRules) {
      if (r.selectors.some((s) => s.startsWith(".tile.done") && !s.includes("[inert]"))) {
        expect(decl(r.body, "color"), r.selectors.join(",")).not.toBe("var(--muted)");
      }
    }
  });

  it("scopes [inert] rules under .tile.done and lets them set only color: inherit", () => {
    for (const r of orderedRules) {
      const inert = r.selectors.filter((s) => s.includes("[inert]"));
      if (inert.length === 0) continue;
      for (const s of inert) expect(s.startsWith(".tile.done"), s).toBe(true);
      const color = decl(r.body, "color");
      if (color !== undefined) expect(color, inert.join(",")).toBe("inherit");
    }
    for (const r of orderedRules) {
      for (const s of r.selectors) expect(s.startsWith("[inert]"), `bare ${s}`).toBe(false);
    }
  });

  it("gives every disabled rule that sets color var(--muted), or inherit under .tile", () => {
    for (const r of orderedRules) {
      if (!r.selectors.some((s) => /aria-disabled=true|:disabled/.test(s))) continue;
      const color = decl(r.body, "color");
      if (color === undefined) continue;
      const underTile = r.selectors.every((s) => s.startsWith(".tile"));
      expect(underTile ? ["inherit"] : ["var(--muted)"], r.selectors.join(",")).toContain(color);
    }
  });

  it("never sets color on a bare [aria-disabled=true] or :disabled selector", () => {
    for (const r of orderedRules) {
      if (decl(r.body, "color") === undefined) continue;
      for (const s of r.selectors) expect(/^(\[aria-disabled=true\]|:disabled)/.test(s), s).toBe(false);
    }
  });

  it("covers [aria-disabled=true] and :disabled together on every button disabled rule", () => {
    const exempt = ["input:disabled", "select:disabled", "textarea:disabled", ".seg input:disabled+span", ".swatches input:disabled+span"];
    for (const r of orderedRules) {
      for (const s of r.selectors) {
        if (exempt.includes(s)) continue;
        const a = /^(.*)\[aria-disabled=true\]$/.exec(s);
        if (a !== null) expect(r.selectors, s).toContain(`${a[1]}:disabled`);
        if (s.endsWith(":disabled")) expect(r.selectors, s).toContain(`${s.slice(0, -":disabled".length)}[aria-disabled=true]`);
      }
    }
  });

  it("gives disabled buttons, inputs and radio spans a dashed border and a not-allowed cursor", () => {
    for (const sel of ["button[aria-disabled=true]", "button:disabled"]) {
      expect(declOf(sel, "border"), sel).toBe("1px dashed currentColor");
      expect(declOf(sel, "cursor"), sel).toBe("not-allowed");
    }
    expect(declOf("input:disabled", "border-style")).toBe("dashed");
    expect(declOf("input:disabled", "cursor")).toBe("not-allowed");
    expect(declOf(".seg input:disabled + span", "border")).toBe("1px dashed currentColor");
    expect(declOf(".seg input:disabled + span", "cursor")).toBe("not-allowed");
    expect(declOf(".swatches input:disabled + span", "border")).toBe("1px dashed currentColor");
    expect(declOf(".swatches input:disabled + span", "cursor")).toBe("not-allowed");
    for (const sel of ["input:disabled", "select:disabled", "textarea:disabled", ".seg input:disabled + span"]) {
      expect(declOf(sel, "color"), sel).toBe("var(--muted)");
    }
  });

  it("mutes disabled primary buttons and the sign-in pill on --surface-2", () => {
    for (const sel of ["button.primary[aria-disabled=true]", "button.primary:disabled", ".pill.signin[aria-disabled=true]", ".pill.signin:disabled"]) {
      expect(declOf(sel, "background"), sel).toBe("var(--surface-2)");
      expect(declOf(sel, "color"), sel).toBe("var(--muted)");
    }
  });

  it("keeps tile buttons unfilled and carries a transparent 1px border on every control that gets a dashed one", () => {
    expect(declOf(".tile button", "background")).toBe("transparent");
    expect(declOf(".tile button", "color")).toBe("inherit");
    for (const sel of ["button", "button.primary", "button.link", ".toast .undo", ".seg label span", ".swatches label > span"]) {
      expect(declOf(sel, "border"), sel).toBe("1px solid transparent");
    }
  });

  it("orders the cascade: variants, then .tile button, then the whole disabled block last", () => {
    const start = (entry: string): number => orderedRules.find((r) => r.selectors.includes(entry))?.start ?? -1;
    const tile = start(".tile button");
    const disabled = start("button[aria-disabled=true]");
    expect(tile, ".tile button").toBeGreaterThan(-1);
    expect(disabled, "button[aria-disabled=true]").toBeGreaterThan(-1);
    for (const v of ["button.primary", "button.secondary", "button.danger", "button.link"]) {
      const starts = orderedRules.filter((r) => r.selectors.includes(v)).map((r) => r.start);
      if (starts.length === 0) continue; // a variant not shipped yet has nothing to order against
      const lastVariant = Math.max(...starts);
      expect(tile, `.tile button must follow ${v}`).toBeGreaterThan(lastVariant);
    }
    expect(disabled, "disabled block must follow .tile button").toBeGreaterThan(tile);
    // Everything that mentions a disabled state or [inert] sits at or after the block's first rule.
    for (const r of orderedRules) {
      if (r.selectors.some((s) => /aria-disabled=true|:disabled|\[inert\]/.test(s))) {
        expect(r.start, r.selectors.join(",")).toBeGreaterThanOrEqual(disabled);
      }
    }
  });
});

describe("dialog and tint picker styles", () => {
  it("puts the backdrop above the tab bar and lets the dialog scroll", () => {
    const backdrop = Number(decl(bodyOf(".backdrop"), "z-index"));
    const tabs = Number(decl(bodyOf("nav.tabs"), "z-index"));
    expect(backdrop > tabs).toBe(true);
    expect(decl(bodyOf(".backdrop"), "position")).toBe("fixed");
    expect(decl(bodyOf(".dialog"), "max-height")).toBe("calc(100dvh - 2rem)");
    expect(decl(bodyOf(".dialog"), "overflow-y")).toBe("auto");
  });

  it("keeps swatch targets at least 2.75rem tall with a visible focus ring", () => {
    expect(decl(bodyOf(".swatches label"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".swatches label > span"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".swatches input:focus-visible + span"), "outline")).toBe("3px solid var(--focus)");
  });

  it("fills the swatch from --it and draws --text on it, a pair proven on every --tN", () => {
    expect(decl(bodyOf(".swatches .sw"), "background")).toBe("var(--it)");
    expect(decl(bodyOf(".swatches .sw"), "border")).toBe("1px solid var(--border)");
    expect(decl(bodyOf(".swatches .sw"), "color")).toBe("var(--text)");
    for (const t of ["--t0", "--t1", "--t2", "--t3", "--t4", "--t5"]) {
      expect(PAIRS.some(([fg, bg]) => fg === "--text" && bg === t), t).toBe(true);
    }
  });
});

describe("focus, forced colours, marker and patterns", () => {
  it("draws the focus ring in --bg on the toast, strong tile and celebration, inset on the first two", () => {
    expect(declOf(".toast :focus-visible", "outline-color")).toBe("var(--bg)");
    expect(declOf(`${STRONG} :focus-visible`, "outline-color")).toBe("var(--bg)");
    expect(declOf(".celebrate :focus-visible", "outline-color")).toBe("var(--bg)");
    expect(declOf(".toast :focus-visible", "outline-offset")).toBe("-3px");
    expect(declOf(`${STRONG} :focus-visible`, "outline-offset")).toBe("-3px");
    expect(declOf(".toast .undo:focus-visible", "outline-color")).toBe("var(--text)");
    const padding = declOf(".toast button.link", "padding") ?? "";
    expect(padding).toMatch(/^\d+(\.\d+)?px$/);
    expect(parseFloat(padding)).toBeGreaterThanOrEqual(3);
    expect(declOf(`${STRONG} button.link`, "padding")).toBe(padding);
  });

  it("gives forced-colors users borders on the fills that collapse", () => {
    const blocks = scanBlocks(strippedCss).filter((b) => b.ctx.includes(norm("@media (forced-colors: active)")));
    const border = (sel: string): string | undefined => {
      for (const b of blocks) {
        if (b.selector.split(",").map((s) => s.trim().replace(/\s+/g, " ")).includes(sel)) return decl(b.body, "border");
      }
      return undefined;
    };
    for (const sel of [".tile.done", ".day.has", ".heat .l1", ".heat .l2", ".heat .l3", ".heat .l4", ".toast", ".toast .bar2", ".banner", ".pill", ".celebrate"]) {
      expect(border(sel), sel).toBe("1px solid CanvasText");
    }
    expect(border(".heat .l0")).toBe("1px solid GrayText");
    expect(border(".day.part")).toBe("1px dashed CanvasText");
  });

  it("keeps the needs-attention marker at least 1.25rem with a glyph of at least .75rem", () => {
    const body = bodyOf(".mark");
    for (const prop of ["width", "height"]) {
      const v = decl(body, prop) ?? "";
      expect(v, `.mark ${prop}`).toMatch(/rem$/);
      expect(parseFloat(v), `.mark ${prop}`).toBeGreaterThanOrEqual(1.25);
    }
    const glyph = decl(body, "font-size") ?? "";
    expect(glyph, ".mark font-size").toMatch(/rem$/);
    expect(parseFloat(glyph), ".mark font-size").toBeGreaterThanOrEqual(0.75);
    expect(decl(body, "border")).toBe("2px solid var(--error)");
    expect(decl(body, "background")).toBe("var(--surface)");
  });

  it("keeps nav.tabs above content and its touch targets and the segmented labels at least 2.75rem", () => {
    expect(decl(bodyOf("nav.tabs"), "z-index")).toMatch(/^\d+$/);
    const heights: string[] = [];
    for (const r of orderedRules) {
      if (!r.selectors.includes("nav.tabs a")) continue;
      const h = decl(r.body, "min-height");
      if (h !== undefined) heights.push(h);
    }
    expect(heights.length, "nav.tabs a min-height rules").toBeGreaterThan(0);
    for (const h of heights) {
      expect(h, "nav.tabs a min-height").toMatch(/rem$/);
      expect(parseFloat(h), "nav.tabs a min-height").toBeGreaterThanOrEqual(2.75);
    }
    const seg = decl(bodyOf(".seg label span"), "min-height") ?? "";
    expect(seg).toMatch(/rem$/);
    expect(parseFloat(seg)).toBeGreaterThanOrEqual(2.75);
  });

  it("gives forced-colors users a border on the check and the hold bar", () => {
    const blocks = scanBlocks(strippedCss).filter((b) => b.ctx.includes(norm("@media (forced-colors: active)")));
    const hit = blocks.find((b) => b.selector.split(",").map((s) => s.trim()).includes(".tile .check") && b.selector.includes(".tile .holdbar"));
    expect(hit, ".tile .check, .tile .holdbar").toBeDefined();
    expect(decl(hit?.body ?? "", "border")).toBe("1px solid CanvasText");
  });

  it("copies the card from the mock", () => {
    const body = bodyOf(".card");
    expect(decl(body, "background")).toBe("var(--surface)");
    expect(decl(body, "border")).toBe("1px solid var(--border)");
    expect(decl(body, "border-radius")).toBe("1rem");
    expect(decl(body, "padding")).toBe("1.125rem");
    expect(decl(body, "box-shadow")).toBe("var(--shadow)");
    expect(decl(body, "gap")).toBe("0.75rem");
  });
});

describe("home grid tile motion and hold styles", () => {
  const blocks = scanBlocks(strippedCss);
  const NO_PREF = REDUCED;
  const REDUCE = norm("@media (prefers-reduced-motion: reduce)");
  const forSelector = (selector: string) => blocks.filter((b) => b.selector.split(",").map(norm).includes(norm(selector)));
  const nth = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => `.tile.burst .particle:nth-child(${i})`);

  it("declares each motion rule (the placement checks alone pass when a rule is absent)", () => {
    const motion: [string, string][] = [
      [".tile.pop .check", "animation"],
      [".tile.pop .emo", "animation"],
      ...nth.map((s): [string, string] => [s, "animation"]),
      [".tile.shake", "animation"],
      [".tile .ring-fg", "transition"],
      [".tile.holding .holdfill circle", "animation"],
      [".tile .log:active", "transform"],
    ];
    for (const [sel, prop] of motion) {
      const hits = forSelector(sel).filter((b) => decl(b.body, prop) !== undefined);
      expect(hits.length, `${sel} ${prop}`).toBe(1);
      expect(hits[0]?.ctx, sel).toEqual([NO_PREF]);
      const anim = hits[0] === undefined ? "" : norm(decl(hits[0].body, "animation") ?? "");
      const want = sel.includes("holdfill") ? "holdfill" : sel.includes(".pop") ? (sel.endsWith(".check") ? "pop" : "bounce") : sel.includes(".burst") ? "burst" : sel.includes(".shake") ? "shake" : "";
      if (prop === "animation") expect(anim.startsWith(want), `${sel} names @keyframes ${want}`).toBe(true);
    }
  });

  it("keeps every animation and transition inside the no-preference block, except the stepped hold bar under reduce", () => {
    for (const b of blocks) {
      if (b.ctx.some((c) => c.startsWith("@keyframes"))) continue;
      if (decl(b.body, "animation") === undefined && decl(b.body, "transition") === undefined) continue;
      if (norm(b.selector) === norm(".tile.holding .holdbar")) {
        expect(b.ctx, b.selector).toEqual([REDUCE]);
      } else {
        expect(b.ctx, b.selector).toEqual([NO_PREF]);
      }
    }
  });

  it("animates only transform and visibility in the new keyframes (the ring's transition is the one other property)", () => {
    const names = ["pop", "bounce", "burst", "shake", "holdfill", "holdbar"];
    for (const name of names) {
      const frames = blocks.filter((b) => b.ctx.includes(`@keyframes${name}`));
      expect(frames.length, name).toBeGreaterThan(0);
      for (const f of frames) {
        for (const d of f.body.split(";").map((x) => x.trim()).filter((x) => x !== "")) {
          expect(["transform", "visibility"], `${name}: ${d}`).toContain(d.split(":")[0]?.trim());
        }
      }
    }
    expect(decl(forSelector(".tile .ring-fg").find((b) => b.ctx.length > 0)?.body ?? "", "transition")).toMatch(/^stroke-dashoffset /);
  });

  it("shows the stepped hold bar under reduce, hides the fill, and gives a done tile no fill", () => {
    const bar = forSelector(".tile.holding .holdbar").find((b) => b.ctx.includes(REDUCE));
    expect(decl(bar?.body ?? "", "visibility")).toBe("visible");
    expect(norm(decl(bar?.body ?? "", "animation") ?? "")).toMatch(/^holdbar0\.65ssteps\(4,end\)$/);
    const fill = forSelector(".tile .holdfill").find((b) => b.ctx.includes(REDUCE));
    expect(decl(fill?.body ?? "", "display")).toBe("none");
    expect(declOf(".tile.done .holdfill", "display")).toBe("none");
    expect(declOf(".tile .holdbar", "visibility")).toBe("hidden");
  });

  it("gives a held tile an outline, and a held done tile the tested colour, in both looks", () => {
    expect(declOf(".tile.holding", "outline-width")).toBe("2px");
    expect(declOf(".tile.holding", "outline-style")).toBe("solid");
    expect(declOf(".tile.holding", "outline-color")).toBe("var(--is)");
    expect(declOf(":root[data-look=strong] .tile.done.holding", "outline-color")).toBe("var(--bg)");
    expect(declOf(":root[data-look=strong] .tile.done .holdbar", "background")).toBe("var(--bg)");
    expect(declOf(":root[data-look=strong] .tile.done .particle", "background")).toBe("var(--bg)");
  });

  it("declares the tile's touch, selection and callout behaviour", () => {
    expect(declOf(".tile", "touch-action")).toBe("pan-y pinch-zoom");
    expect(declOf(".tile", "user-select")).toBe("none");
    expect(declOf(".tile", "-webkit-touch-callout")).toBe("none");
    expect(declOf(".tile", "overflow")).toBe("hidden");
    expect(declOf(".tile :focus-visible", "outline-offset")).toBe("-3px");
  });

  it("lays the log button out as a column, clamps the name to two lines and keeps text clear of the details button", () => {
    expect(declOf(".tile .log", "display")).toBe("flex");
    expect(declOf(".tile .log", "flex-direction")).toBe("column");
    expect(declOf(".tile .name", "-webkit-line-clamp")).toBe("2");
    expect(declOf(".tile .name", "overflow-wrap")).toBe("anywhere");
    expect(declOf(".tile .sub", "overflow-wrap")).toBe("anywhere");
    expect(parseFloat(declOf(".tile .sub", "padding-right") ?? "0")).toBeGreaterThanOrEqual(2.25);
    expect(declOf(".tile .sub", "white-space")).toBe("nowrap");
    expect(declOf(".tile .sub", "overflow")).toBe("hidden");
    expect(declOf(".tile .sub", "text-overflow")).toBe("ellipsis");
    expect(declOf(".tile .sub", "line-height")).toBe("1.25");
    // Below 23rem (360px phones) the sub drops to 0.75rem so "N of M this week" fits whole; the ellipsis stays as the fallback.
    expect(css).toContain("@media (max-width: 23rem) { .tile .sub { font-size: 0.75rem; } }");
    expect(parseFloat(declOf(".tile .msg", "padding")?.split(" ")[1] ?? "0")).toBeGreaterThanOrEqual(3);
    expect(declOf(".tile .more", "width")).toBe("2.75rem");
    expect(declOf(".tile .more", "height")).toBe("2.75rem");
    expect(declOf(".skeleton.tileskel", "margin")).toBe("0");
  });

  it("centres the check inside the ring by offsets, never by transform (the pop animates it)", () => {
    expect(declOf(".tile .ring ~ .check", "top")).toBe("1.25rem");
    expect(declOf(".tile .ring ~ .check", "right")).toBe("1.25rem");
    expect(declOf(".tile .ring ~ .check", "transform")).toBeUndefined();
    expect(declOf(".tile .check", "visibility")).toBe("hidden");
    expect(declOf(".tile.done .check", "visibility")).toBe("visible");
  });

  it("paints the messages in the tile colour and keeps the inline confirm gone", () => {
    expect(declOf(".tile .msg", "color")).toBe("inherit");
    expect(css.includes(".confirm")).toBe(false);
  });

  it("gives desktop tiles room for the menu label", () => {
    expect(css).toContain("@media (min-width: 40rem) { .grid { grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr)); } }");
  });

  it("keeps the more button a 44px target in the free slot between the ring and the details button, clear of the name", () => {
    expect(declOf(".tile .menubtn", "width")).toBe("2.75rem");
    expect(declOf(".tile .menubtn", "height")).toBe("2.75rem");
    expect(declOf(".tile .menubtn", "position")).toBe("absolute");
    expect(parseFloat(declOf(".tile .menubtn", "top") ?? "0")).toBeGreaterThanOrEqual(3.5);
    expect(parseFloat(declOf(".tile .menubtn", "top") ?? "0") + 2.75).toBeLessThanOrEqual(6.5);
    expect(parseFloat(declOf(".tile.hasmenu .name", "padding-right") ?? "0")).toBeGreaterThanOrEqual(2.25);
  });

  it("floats the menu out of flow over the grid, above the tiles and below the tab bar, and flips it upward on request", () => {
    const sel = ".grid > li > .menu";
    expect(declOf(".grid > li", "position")).toBe("relative");
    expect(declOf(sel, "position")).toBe("absolute");
    expect(Number(declOf(sel, "z-index"))).toBeGreaterThan(2);
    expect(Number(declOf(sel, "z-index"))).toBeLessThan(10);
    expect(declOf(sel, "right")).toBe("0.25rem");
    expect(declOf(`${sel}.up`, "top")).toBe("auto");
    expect(declOf(`${sel}.up`, "bottom")).toBe("calc(100% - 3.5rem)");
    expect(declOf(".menu button[role=menuitem]", "min-height")).toBe("2.75rem");
    expect(declOf(".menu button[role=menuitem]", "white-space")).toBe("nowrap");
  });

  it("gives the menu no animation and a system-colour border in forced colours", () => {
    expect(css.includes("animation: menu")).toBe(false);
    expect(declOf(".grid > li > .menu", "animation")).toBeUndefined();
    expect(css).toContain(".tile .check, .tile .holdbar, .grid > li > .menu { border: 1px solid CanvasText; }");
  });

  it("dashes a disabled log, details or more button, which their own border rules would otherwise outrank", () => {
    for (const sel of [".tile .log[aria-disabled=true]", ".tile .log:disabled", ".tile .more[aria-disabled=true]", ".tile .more:disabled", ".tile .menubtn[aria-disabled=true]", ".tile .menubtn:disabled"]) {
      expect(declOf(sel, "border"), sel).toBe("1px dashed currentColor");
      expect(declOf(sel, "cursor"), sel).toBe("not-allowed");
    }
    expect(declOf(".tile .log", "border")).toBe("0");
  });
});
