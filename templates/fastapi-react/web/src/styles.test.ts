import { describe, expect, it } from "vitest";
import css from "./styles.css?raw";

// Reads every `selector { declarations }` rule (including those inside @media) into a list.
type Rule = { selectors: string[]; body: string };

// Selectors compare without quotes or whitespace, so the test does not depend on how the stylesheet is serialised.
function norm(s: string): string {
  return s.replace(/["'\s]/g, "");
}

const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
const rules: Rule[] = [...stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selectors: (m[1] ?? "").split(",").map(norm),
  body: (m[2] ?? "").trim(),
}));

// The merged declaration body of every rule that lists exactly this selector.
function bodyOf(selector: string): string {
  return rules
    .filter((r) => r.selectors.includes(norm(selector)))
    .map((r) => r.body)
    .join("; ");
}

function decl(body: string, prop: string): string | undefined {
  const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`).exec(body);
  return m?.[1]?.trim();
}

const rootTokens = bodyOf(":root");

describe("This device row styles", () => {
  it("gives the row status a full line with no margin", () => {
    const body = bodyOf("ul.items.dests > li > .status");
    expect(decl(body, "flex")).toBe("1 1 100%");
    expect(decl(body, "margin")).toBe("0");
  });

  it("hides an empty row status visually while keeping it in the page", () => {
    const body = bodyOf("ul.items.dests > li > .status:empty");
    expect(decl(body, "position")).toBe("absolute");
    expect(decl(body, "clip-path")).toBe("inset(50%)");
    expect(decl(body, "display")).toBeUndefined();
  });

  it("styles the iOS step list without margin and with an indent", () => {
    const body = bodyOf(".ntfysetup ol.hint");
    expect(decl(body, "margin")).toBe("0");
    expect(decl(body, "padding-left")).toBe("1.25rem");
  });

  it("reserves the settled row's height on the checking row, desktop and narrow", () => {
    const body = bodyOf("ul.items.dests > li.devcheck");
    expect(decl(body, "min-height")).toBe("calc(4.25rem + 1px)");
    expect(decl(body, "box-sizing")).toBe("border-box");
    expect(css).toMatch(/@media \(max-width: 39\.99rem\)\s*\{\s*ul\.items\.dests > li\.devcheck \{ min-height: 5\.5rem; \}/);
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
    expect(decl(email, "min-height")).toBe("2.75rem");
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
    expect(decl(body, "background")).toBe("var(--btn2-bg)");
    expect(shadow).toMatch(/^inset\s+3px/);
    const token = /var\((--[\w-]+)\)/.exec(shadow)?.[1];
    expect(token).toBeDefined();
    expect(rootTokens).toContain(`${token}:`);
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
