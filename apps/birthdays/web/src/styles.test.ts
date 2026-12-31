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

// [foreground token, background token, minimum ratio]: 4.5 for text, 3 for large text and UI parts.
const PAIRS: [string, string, number][] = [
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
  ["--accent", "--surface", 3], // the dashed border of the "+ New kind" pill (its text pair is the 4.5 entry above)
  ["--muted", "--surface", 4.5], // .counter on the Notes section
  ["--text", "--accent-soft", 4.5], // .offnote
];

describe("styles.css colour tokens", () => {
  it("defines every documented token for every scheme and mode", () => {
    const needed = new Set(PAIRS.flat().filter((x): x is string => typeof x === "string" && x.startsWith("--")));
    for (const scheme of SCHEMES) {
      for (const tokens of [lightTokens(scheme), darkTokens(scheme)]) {
        for (const t of needed) {
          expect(tokens[t], `${scheme} ${t}`).toMatch(/^#[0-9a-f]{6}$/i);
        }
        for (const extra of ["--shadow", "--font-body", "--font-display", "--display-weight"]) {
          expect(tokens[extra], `${scheme} ${extra}`).toBeTruthy();
        }
      }
    }
  });

  it.each(SCHEMES.flatMap((s) => [`${s} light`, `${s} dark`]))("meets WCAG AA for every pair: %s", (label) => {
    const [scheme, mode] = label.split(" ") as [string, string];
    const tokens = mode === "dark" ? darkTokens(scheme) : lightTokens(scheme);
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

  it("names no external font URL", () => {
    expect(css).not.toMatch(/https?:\/\//);
  });
});

// Declaration-level reads for the combobox rules (the token parser above only keeps custom properties).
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

describe("kind badge, filter and Past styles", () => {
  it("puts the 320px chip rule inside the existing max-width: 22.49rem block", () => {
    const blocks = [...strippedCss.matchAll(/@media \(max-width: 22\.49rem\) \{([\s\S]*?)\n\}/g)].map((m) => m[1] ?? "");
    expect(blocks.some((b) => /\.chip\.kind\s*\{/.test(b))).toBe(true);
  });

  it("keeps the filterbox and Past summaries at least 2.75rem tall", () => {
    expect(decl(bodyOf("details.filterbox > summary"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf("details.past > summary"), "min-height")).toBe("2.75rem");
  });

  it("keeps the More kinds summary 2.75rem tall and the routing card heading wrapping", () => {
    expect(decl(bodyOf("details.morekinds summary"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".rhead h3"), "overflow-wrap")).toBe("anywhere");
    expect(decl(bodyOf(".rhead h3"), "min-width")).toBe("0");
  });

  it("sets the badge, pressed filter and Past colours from tokens", () => {
    expect(decl(bodyOf(".chip.kind"), "color")).toBe("var(--text)");
    expect(decl(bodyOf(".filters button[aria-pressed=true]"), "background")).toBe("var(--accent-soft)");
    expect(decl(bodyOf(".filters button[aria-pressed=true]"), "border-color")).toBe("var(--accent)");
    expect(decl(bodyOf("details.past > summary"), "color")).toBe("var(--muted)");
    expect(decl(bodyOf("details.past a.link"), "color")).toBe("var(--muted)");
  });

  it("makes Sent, waiting look like Past and wraps long recipient emails", () => {
    expect(decl(bodyOf("details.sent > summary"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf("details.sent > summary"), "color")).toBe("var(--muted)");
    expect(decl(bodyOf("details.sent li .name"), "overflow-wrap")).toBe("anywhere");
    expect(decl(bodyOf("details.sent ul.items > li"), "flex-wrap")).toBe("wrap");
    expect(decl(bodyOf("details.sent li > .alert.confirm"), "flex")).toBe("1 1 100%");
  });

  it("never fades Past with opacity", () => {
    for (const sel of ["details.past", "details.past > summary", "details.past a.link"]) {
      expect(decl(bodyOf(sel), "opacity"), sel).toBeUndefined();
    }
  });

  it("covers the text pairs the badge, filter and Past rely on", () => {
    for (const pair of [
      ["--text", "--surface"],
      ["--text", "--accent-soft"],
      ["--muted", "--surface"],
      ["--text", "--t0"],
      ["--text", "--t5"],
    ]) {
      expect(PAIRS.some(([fg, bg]) => fg === pair[0] && bg === pair[1]), pair.join(" on ")).toBe(true);
    }
  });
});

describe("select mode styles", () => {
  it("keeps the bar sticky (never fixed) at one fixed height, above the tab bar and then 1rem from the bottom", () => {
    expect(decl(bodyOf(".selbar"), "position")).toBe("sticky");
    expect(strippedCss).not.toMatch(/\.selbar[^{}]*\{[^{}]*position:\s*fixed/);
    expect(decl(bodyOf(".selbar"), "height")).toBe("var(--selbar-h)");
    expect(rule(":root")["--selbar-h"]).toBe("calc(10.5rem + 2px)");
    expect(decl(bodyOf(".selbar"), "grid-template-rows")).toBe("2.75rem 2.75rem 2.75rem");
    expect(decl(bodyOf(".selbar .sendrow > button"), "width")).toBe("100%");
    expect(decl(bodyOf(".selbar"), "bottom")).toBe("calc(4.5rem + env(safe-area-inset-bottom))");
    expect(/@media\s*\(min-width:\s*40rem\)\s*\{\s*\.selbar\s*\{\s*bottom:\s*1rem;\s*\}\s*\}/.test(strippedCss)).toBe(true);
    expect(/@media\s*\(max-width:\s*22\.49rem\)\s*\{[^{}]*\.rowcheck\s*\{[^{}]*width:\s*2\.25rem/.test(strippedCss)).toBe(true);
  });

  it("lays the bar lines out as flex rows and never splits a meta phrase", () => {
    expect(decl(bodyOf(".selbar .selline"), "display")).toBe("flex");
    expect(decl(bodyOf(".meta .nw"), "white-space")).toBe("nowrap");
    expect(decl(bodyOf(".eyebrow .nw"), "white-space")).toBe("nowrap");
  });

  it("keeps the detail send result line clear of the button above it", () => {
    expect(decl(bodyOf(".status.sentcopy"), "margin-top")).toBe("0.75rem");
  });

  it("keeps a focused selectable row clear of the bar", () => {
    expect(decl(bodyOf("ul.items > li.selectable"), "scroll-margin-bottom")).toContain("var(--selbar-h)");
  });

  it("covers the text pairs a selected row relies on", () => {
    for (const pair of [
      ["--text", "--accent-soft"],
      ["--muted", "--accent-soft"],
    ]) {
      expect(PAIRS.some(([fg, bg]) => fg === pair[0] && bg === pair[1]), pair.join(" on ")).toBe(true);
    }
  });
});

describe("incoming review styles", () => {
  const NEW = [
    ".incoming",
    ".incoming .cardline",
    "button.incoming-summary",
    ".review",
    ".review .reviewhead h3",
    ".review .checkline",
    ".reviewlist",
    ".reviewbar",
    ".reviewbar .btnline",
    ".reviewbar .btnline button",
  ];

  it("scrolls the list inside a bounded box and pins the action row under it", () => {
    expect(decl(bodyOf(".reviewlist"), "max-height")).toBe("min(55vh, 26rem)");
    expect(decl(bodyOf(".reviewlist"), "overflow-y")).toBe("auto");
    expect(decl(bodyOf(".reviewbar"), "position")).toBe("sticky");
    expect(decl(bodyOf(".reviewbar"), "bottom")).toContain("safe-area-inset-bottom");
  });

  it("lays the two button rows out with equal-flex 2.75rem buttons that wrap their label under 24rem", () => {
    expect(decl(bodyOf(".reviewbar .btnline button"), "flex")).toBe("1");
    expect(decl(bodyOf(".reviewbar .btnline button"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".reviewbar .btnline"), "align-items")).toBe("stretch");
    expect(
      /@media\s*\(max-width:\s*24rem\)\s*\{\s*\.reviewbar \.btnline button\s*\{[^{}]*white-space:\s*normal;[^{}]*padding:\s*0 0\.5rem/.test(strippedCss),
    ).toBe(true);
  });

  it("wraps long names and sender emails", () => {
    for (const sel of [".selrow .name", ".incoming .cardline", ".review .reviewhead h3"]) {
      expect(decl(bodyOf(sel), "overflow-wrap"), sel).toBe("anywhere");
    }
  });

  it("puts each card, summary and sent-row title and meta on its own line", () => {
    for (const sel of [".incoming .pinfo > .name", "button.incoming-summary .pinfo > .name", "details.sent .pinfo > .name"]) {
      expect(strippedCss, sel).toContain(sel);
    }
    expect(decl(bodyOf(".incoming .pinfo > .name"), "display")).toBe("block");
    expect(decl(bodyOf(".incoming .pinfo > .meta"), "display")).toBe("block");
  });

  it("keeps the review's action bar flush with the tab bar (mobile) or the screen edge (desktop), so no row shows below it", () => {
    expect(decl(bodyOf(".reviewbar"), "bottom")).toBe("calc(4.5rem + env(safe-area-inset-bottom))");
    expect(/@media\s*\(min-width:\s*40rem\)\s*\{\s*\.reviewbar\s*\{\s*bottom:\s*0;\s*\}\s*\}/.test(strippedCss)).toBe(true);
    expect(decl(bodyOf(".review"), "scroll-margin-top")).toBe("0.75rem");
  });

  it("keeps Check all and Uncheck all in one non-wrapping group", () => {
    expect(decl(bodyOf(".review .checkbtns"), "display")).toBe("flex");
    expect(decl(bodyOf(".review .checkbtns"), "flex")).toBe("none");
    expect(decl(bodyOf(".review .checkbtns button"), "white-space")).toBe("nowrap");
  });

  it("draws the focus ring on the focused Sent, waiting button, not around the whole row", () => {
    expect(decl(bodyOf("details.sent ul.items > li:focus-within"), "outline")).toBe("none");
  });

  it("keeps the summary button 2.75rem tall with its focus ring", () => {
    expect(decl(bodyOf("button.incoming-summary"), "min-height")).toBe("2.75rem");
    expect(strippedCss).not.toMatch(/button\.incoming-summary[^{}]*\{[^{}]*outline:\s*(none|0)\b/);
  });

  it("takes every colour from a token", () => {
    for (const sel of NEW) {
      expect(bodyOf(sel), sel).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/);
    }
  });
});

describe("list banner styles", () => {
  it("keeps the banner in normal flow, never fixed or sticky", () => {
    expect(decl(bodyOf(".banner"), "position")).toBeUndefined();
  });

  it("wraps long kind names, and keeps the banner link 2.75rem tall", () => {
    expect(decl(bodyOf(".banner li"), "overflow-wrap")).toBe("anywhere");
    expect(decl(bodyOf(".banner a"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".banner a"), "display")).toBe("inline-flex");
  });

  it("uses text on the soft accent, a pair that is already checked", () => {
    expect(PAIRS.some(([fg, bg]) => fg === "--text" && bg === "--accent-soft")).toBe(true);
  });
});

describe("combobox styles", () => {
  it("gives the wrapper a positioning context and the input full width", () => {
    expect(decl(bodyOf(".combobox"), "position")).toBe("relative");
    expect(decl(bodyOf(".combobox input"), "width")).toBe("100%");
    expect(decl(bodyOf(".combobox input"), "box-sizing")).toBe("border-box");
  });

  it("makes option rows at least 2.75rem tall", () => {
    expect(decl(bodyOf(".combobox-option"), "min-height")).toBe("2.75rem");
  });

  it("marks the highlighted option with a non-colour cue using tokens defined in :root", () => {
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

describe("Add kind pills", () => {
  it("makes every pill a 2.75rem touch target that wraps long names", () => {
    const body = bodyOf(".kinds label");
    expect(decl(body, "min-height")).toBe("2.75rem");
    expect(decl(body, "overflow-wrap")).toBe("anywhere");
    expect(decl(bodyOf(".chip.kind"), "overflow-wrap")).toBe("anywhere");
  });

  it("colours the selected pill with the accent pair and the others with text on surface", () => {
    const on = bodyOf(".kinds label.on");
    expect(decl(on, "background")).toBe("var(--accent)");
    expect(decl(on, "color")).toBe("var(--accent-text)");
    expect(decl(bodyOf(".kinds label"), "background")).toBe("var(--surface)");
    expect(decl(bodyOf(".kinds label"), "color")).toBe("var(--text)");
    for (const pair of [
      ["--accent-text", "--accent"],
      ["--text", "--surface"],
    ]) {
      expect(PAIRS.some(([fg, bg]) => fg === pair[0] && bg === pair[1]), pair.join(" on ")).toBe(true);
    }
  });

  it("wraps the row, shrinks a long name and dims a disabled pill", () => {
    expect(decl(bodyOf(".kinds"), "flex-wrap")).toBe("wrap");
    expect(decl(bodyOf(".kinds label"), "min-width")).toBe("0");
    expect(decl(bodyOf(".kinds label span"), "min-width")).toBe("0");
    expect(decl(bodyOf(".kinds input:disabled + span"), "opacity")).toBe("0.7");
  });

  it("draws the + New kind pill dashed in the accent colour, a pair that passes in every scheme and mode", () => {
    const body = bodyOf(".kinds label.newkind");
    expect(decl(body, "border-style")).toBe("dashed");
    expect(decl(body, "color")).toBe("var(--accent)");
    expect(PAIRS.some(([fg, bg, min]) => fg === "--accent" && bg === "--surface" && min >= 4.5)).toBe(true);
    // The selected state still wins: it is declared after the dashed rule.
    expect(css.indexOf(".kinds label.newkind")).toBeLessThan(css.indexOf(".kinds label.on"));
  });

  it("extends the focus ring to the pill radios", () => {
    expect(decl(bodyOf(".kinds input:focus-visible + span"), "outline")).toBe("3px solid var(--focus)");
  });
});

describe("Settings kind cards", () => {
  it("keeps a minmax(0, 1fr) middle column so a long name cannot push the control off the card", () => {
    const body = bodyOf(".khead");
    expect(decl(body, "display")).toBe("grid");
    expect(decl(body, "grid-template-columns")).toBe("auto minmax(0, 1fr) auto");
    expect(decl(bodyOf(".kname"), "min-width")).toBe("0");
    expect(decl(bodyOf(".kname strong"), "overflow-wrap")).toBe("anywhere");
  });

  it("lays the toggles out in two equal columns under a divider, with 2.75rem targets", () => {
    const body = bodyOf(".opts");
    expect(decl(body, "display")).toBe("grid");
    expect(decl(body, "grid-template-columns")).toBe("1fr 1fr");
    expect(decl(body, "border-top")).toBe("1px solid var(--border)");
    expect(decl(bodyOf(".opts .check"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".khead button.secondary"), "min-height")).toBe("2.75rem");
  });

  it("draws the Built in chip and the count line in token pairs that pass in every scheme", () => {
    expect(decl(bodyOf(".chip.builtin"), "color")).toBe("var(--muted)");
    expect(decl(bodyOf(".chip.builtin"), "background")).toBe("var(--surface)");
    expect(PAIRS.some(([fg, bg]) => fg === "--muted" && bg === "--surface")).toBe(true);
    expect(decl(bodyOf(".kindcard"), "background")).toBe("var(--surface-2)");
    expect(PAIRS.some(([fg, bg]) => fg === "--muted" && bg === "--surface-2")).toBe(true);
    expect(PAIRS.some(([fg, bg]) => fg === "--text" && bg === "--surface-2")).toBe(true);
  });

  it("keeps the kind form's buttons and the add button at least 2.75rem, with no inline-style or :has() reliance", () => {
    expect(decl(bodyOf(".kindform .kfbtns button"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf("button.kadd"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".khead button.secondary"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".kindform .kfbtns"), "flex-wrap")).toBe("wrap");
  });

  it("gives an invalid select the same --error border as an invalid input", () => {
    expect(decl(bodyOf('select[aria-invalid="true"]'), "border-color")).toBe("var(--error)");
    expect(decl(bodyOf('input[aria-invalid="true"]'), "border-color")).toBe("var(--error)");
  });

  it("draws the field error in --error, a pair that passes on --surface and on --surface-2 (inside .kindform)", () => {
    expect(decl(bodyOf(".fielderr"), "color")).toBe("var(--error)");
    expect(PAIRS.some(([fg, bg]) => fg === "--error" && bg === "--surface")).toBe(true);
    expect(PAIRS.some(([fg, bg]) => fg === "--error" && bg === "--surface-2")).toBe(true);
  });

  it("keeps the delete block's button and the dialog's buttons at least 2.75rem, in token pairs that pass", () => {
    expect(decl(bodyOf(".kdanger button.danger"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".dialog button"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf("button.danger"), "color")).toBe("var(--error)");
    expect(decl(bodyOf("button.danger"), "background")).toBe("var(--surface-2)");
    expect(decl(bodyOf(".kdanger .hint"), "color")).toBe("var(--muted)");
    expect(PAIRS.some(([fg, bg]) => fg === "--error" && bg === "--surface-2")).toBe(true);
    expect(PAIRS.some(([fg, bg]) => fg === "--muted" && bg === "--surface-2")).toBe(true);
  });
});

describe("notes styles", () => {
  it("shares the input rule's font size with the textarea and gives it a focus-visible rule and vertical resize", () => {
    expect(decl(bodyOf("textarea"), "font-size")).toBe(decl(bodyOf("input[type=text]"), "font-size"));
    expect(decl(bodyOf("textarea"), "font-size")).toBe("1.0625rem");
    expect(decl(bodyOf("textarea:focus-visible"), "outline")).toBe("3px solid var(--accent)");
    expect(decl(bodyOf("textarea"), "resize")).toBe("vertical");
  });

  it("wraps the note controls and keeps their buttons at least 2.75rem", () => {
    expect(decl(bodyOf(".notebar"), "display")).toBe("flex");
    expect(decl(bodyOf(".notebar"), "flex-wrap")).toBe("wrap");
    expect(decl(bodyOf(".notebar button"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".notetext"), "white-space")).toBe("pre-wrap");
  });

  it("colours the counter and the off-note in token pairs that pass in every scheme", () => {
    expect(decl(bodyOf(".counter"), "color")).toBe("var(--muted)");
    expect(decl(bodyOf(".offnote"), "color")).toBe("var(--text)");
    expect(decl(bodyOf(".offnote"), "background")).toBe("var(--accent-soft)");
    expect(PAIRS.some(([fg, bg]) => fg === "--muted" && bg === "--surface")).toBe(true);
    expect(PAIRS.some(([fg, bg]) => fg === "--text" && bg === "--accent-soft")).toBe(true);
  });
});

describe("detail override block styles", () => {
  it("lays .override out as a padded --surface-2 grid that can shrink", () => {
    const body = bodyOf(".override");
    expect(decl(body, "display")).toBe("grid");
    expect(decl(body, "gap")).toBe("0.5rem");
    expect(decl(body, "background")).toBe("var(--surface-2)");
    expect(decl(body, "border-radius")).toBe("0.75rem");
    expect(decl(body, "padding")).toBe("0.75rem");
    expect(decl(body, "min-width")).toBe("0");
  });

  it("draws the select and the chip on --surface inside it, and wraps the places line", () => {
    expect(decl(bodyOf(".override select"), "background")).toBe("var(--surface)");
    expect(decl(bodyOf(".override .rhead .chip"), "background")).toBe("var(--surface)");
    expect(decl(bodyOf(".kindgoes"), "overflow-wrap")).toBe("anywhere");
    expect(/:has\(/.test(strippedCss)).toBe(false);
    expect(PAIRS.some(([fg, bg]) => fg === "--text" && bg === "--surface-2")).toBe(true);
    expect(PAIRS.some(([fg, bg]) => fg === "--text" && bg === "--surface")).toBe(true);
  });

  it("keeps the override and re-file buttons 2.75rem tall and the chip row wrapping at 390px", () => {
    expect(decl(bodyOf("button"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf("button"), "min-width")).toBe("2.75rem");
    expect(decl(bodyOf(".rhead"), "flex-wrap")).toBe("wrap");
    expect(decl(bodyOf(".override .rhead strong"), "flex")).toBe("1 1 8rem");
    expect(/\.refile\s*[{,]/.test(strippedCss)).toBe(false);
  });

  it("keeps a place's checkbox and label on one row, wrapping the label text instead", () => {
    expect(decl(bodyOf(".route .rdests .check"), "flex-wrap")).toBeUndefined();
    const label = bodyOf(".route .rdests .check > span");
    expect(decl(label, "flex")).toBe("1");
    expect(decl(label, "min-width")).toBe("0");
    expect(decl(label, "overflow-wrap")).toBe("anywhere");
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

  it("keeps swatch targets at least 2.75rem tall", () => {
    expect(decl(bodyOf(".swatches label"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".swatches label > span"), "min-height")).toBe("2.75rem");
    expect(decl(bodyOf(".swatches input:focus-visible + span"), "outline")).toBe("3px solid var(--focus)");
  });

  it("draws the selected swatch check in --text on the tint, a pair that passes in every scheme", () => {
    expect(decl(bodyOf(".swatches .sw"), "color")).toBe("var(--text)");
    for (const t of ["--t0", "--t1", "--t2", "--t3", "--t4", "--t5"]) {
      expect(PAIRS.some(([fg, bg]) => fg === "--text" && bg === t), t).toBe(true);
    }
  });
});

describe("ntfy prompt and no-delivery warning styles", () => {
  it("keeps the empty warning visually hidden but in the accessibility tree", () => {
    const empty = bodyOf(".devwarn:empty");
    expect(decl(empty, "position")).toBe("absolute");
    expect(decl(empty, "width")).toBe("1px");
    expect(decl(empty, "height")).toBe("1px");
    expect(decl(empty, "clip-path")).toBe("inset(50%)");
    expect(decl(empty, "display")).not.toBe("none");
    expect(decl(bodyOf(".devwarn"), "display")).not.toBe("none");
  });

  it("overrides the danger border of .alert with the neutral accent on the prompt", () => {
    expect(decl(bodyOf(".alert"), "border")).toContain("var(--error)");
    expect(decl(bodyOf(".alert.ntfyprompt"), "border-color")).toBe("var(--accent)");
  });
});

describe("linked with styles", () => {
  it("keeps the switch a 2.75rem target that does not shrink", () => {
    const body = bodyOf("button.switch");
    expect(decl(body, "min-height")).toBe("2.75rem");
    expect(decl(body, "min-width")).toBe("2.75rem");
    expect(decl(body, "flex")).toBe("none");
  });

  it("gives the switch its own focus ring from the focus token", () => {
    expect(decl(bodyOf("button.switch:focus-visible"), "outline")).toContain("var(--focus)");
  });

  it("wraps long addresses and lets rows wrap", () => {
    expect(decl(bodyOf("ul.items.linked .email"), "overflow-wrap")).toBe("anywhere");
    expect(decl(bodyOf("ul.items.linked > li"), "flex-wrap")).toBe("wrap");
    expect(decl(bodyOf("ul.items.linked > li:focus-within"), "outline")).toBe("none");
  });

  it("uses only scheme tokens for colours", () => {
    const bodies = declRules
      .filter((r) => r.selectors.some((s) => s.includes("button.switch") || s.includes("ul.items.linked")))
      .map((r) => r.body);
    expect(bodies.length > 0).toBe(true);
    for (const b of bodies) {
      expect(/#[0-9a-fA-F]{3,8}\b|rgb\(|hsl\(/.test(b)).toBe(false);
    }
    for (const sel of ["button.switch .track", 'button.switch[aria-checked="true"] .track', "button.switch .knob"]) {
      expect(bodyOf(sel)).toContain("var(--");
    }
  });
});

describe("cutover notice styles", () => {
  it("uses token colours only and a 2.75rem Got it button", () => {
    const body = bodyOf("section.cutover");
    expect(decl(body, "background")).toBe("var(--accent-soft)");
    expect(decl(body, "border")).toBe("1px solid var(--border)");
    expect(decl(body, "color")).toBe("var(--text)");
    expect(decl(body, "border-radius")).toBe("0.875rem");
    expect(decl(body, "padding")).toBe("0.875rem");
    expect(decl(body, "margin")).toBe("0.75rem 0 0");
    expect(decl(body, "gap")).toBe("0.5rem");
    expect(/#[0-9a-fA-F]{3,8}\b|rgb\(|hsl\(|box-shadow/.test(body)).toBe(false);
    expect(decl(bodyOf("section.cutover p"), "font-size")).toBe("0.9375rem");
    expect(decl(bodyOf("section.cutover p"), "color")).toBe("var(--text)");
    expect(decl(bodyOf("section.cutover .actions button"), "min-height")).toBe("2.75rem");
    expect(PAIRS.some(([fg, bg]) => fg === "--text" && bg === "--accent-soft")).toBe(true);
  });
});
