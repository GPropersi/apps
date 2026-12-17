// The package is copied byte-for-byte into every app, so it stays framework-neutral and never names a template.
//
// Mirrors go-react layout_test.go and fastapi-react test_layout.py. Every needle below is assembled from parts so this
// file does not contain it either.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";

const PKG = resolve(import.meta.dirname, "..");
const APP_DIR = resolve(PKG, "..", "app");
const PLACEHOLDER_RE = new RegExp("tmpl" + ".?(go.?react|go.?htmx|fastapi.?react|flask|node.?hono)");
const DEV_NEEDLE = "ACCESS_" + "DEV_EMAIL";
const FRAMEWORK = "ho" + "no";

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile()) out.push(p);
  }
  return out.sort();
}

function tsFiles(): string[] {
  const files = walk(PKG).filter((p) => p.endsWith(".ts"));
  expect(files.length > 0).toBe(true);
  return files;
}

/** Blank out comments, leaving string and template literals intact (a "/*" inside a string is not a comment). */
function stripComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i] as string;
    const n = src[i + 1];
    if (c === "/" && n === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      out += " ";
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Every import, re-export, dynamic import and require specifier in `src` (parsed from the statements, not grepped). */
export function specifiers(src: string): string[] {
  const code = stripComments(src);
  const found: string[] = [];
  const patterns = [
    /\bimport\b(?:[^'"();]*?\bfrom)?\s*["']([^"']+)["']/g,
    /\bexport\b[^'";]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const m of code.matchAll(re)) found.push(m[1] as string);
  }
  return found;
}

/** The specifiers of `src` (a file living in `fromDir`) that are not allowed: the framework or anything under app/. */
export function forbiddenImports(src: string, fromDir: string): string[] {
  return specifiers(src).filter((spec) => {
    if (spec === FRAMEWORK || spec.startsWith(FRAMEWORK + "/") || spec.startsWith("@" + FRAMEWORK + "/")) return true;
    if (spec.startsWith(".")) {
      const target = resolve(fromDir, spec);
      return target === APP_DIR || target.startsWith(APP_DIR + sep);
    }
    return false;
  });
}

describe("layout", () => {
  it("noFrameworkOrAppImports", () => {
    for (const path of tsFiles()) {
      const bad = forbiddenImports(readFileSync(path, "utf8"), dirname(path));
      expect(bad.join(","), path).toBe("");
    }
  });

  it("importScanCatchesPlantedImports", () => {
    const here = join(PKG, "tests");
    const q = '"';
    expect(forbiddenImports("import { X } from " + q + FRAMEWORK + q + ";\n", here).join(",")).toBe(FRAMEWORK);
    expect(forbiddenImports("import type { X } from " + q + FRAMEWORK + "/cors" + q + ";\n", here).length).toBe(1);
    expect(forbiddenImports("import { serve } from " + q + "@" + FRAMEWORK + "/node-server" + q + ";\n", here).length).toBe(1);
    expect(forbiddenImports("import {\n  a,\n  b,\n} from " + q + FRAMEWORK + q + ";\n", here).length).toBe(1);
    expect(forbiddenImports("export * from " + q + FRAMEWORK + q + ";\n", here).length).toBe(1);
    expect(forbiddenImports("const m = await import(" + q + FRAMEWORK + q + ");\n", here).length).toBe(1);
    expect(forbiddenImports("import " + q + FRAMEWORK + q + ";\n", here).length).toBe(1);
    expect(forbiddenImports("import { a } from " + q + "../../app/main.js" + q + ";\n", here).length).toBe(1);
    expect(forbiddenImports("import { a } from " + q + "../../app" + q + ";\n", here).length).toBe(1);
    // No whitespace, and a "/*" inside a string must not hide a later real import.
    expect(forbiddenImports("import{a}from" + q + FRAMEWORK + q + ";\n", here).length).toBe(1);
    expect(forbiddenImports("export{a}from" + q + FRAMEWORK + q + ";\n", here).length).toBe(1);
    expect(forbiddenImports("const g = " + q + "a/*b" + q + ";\nimport x from " + q + FRAMEWORK + q + ";\n/* c */\n", here).length).toBe(1);
    // Allowed: siblings, node built-ins, runtime dependencies, and comments or strings that merely mention it.
    expect(forbiddenImports("import { a } from " + q + "../config.js" + q + ";\nimport fs from " + q + "node:fs" + q + ";\n", here).length).toBe(0);
    expect(forbiddenImports("import { parse } from " + q + "yaml" + q + ";\n", here).length).toBe(0);
    expect(forbiddenImports("// import x from " + q + FRAMEWORK + q + "\n/* import y from " + q + FRAMEWORK + q + " */\n", here).length).toBe(0);
  });

  it("neverReadsTheDevIdentity", () => {
    for (const path of tsFiles()) {
      expect(readFileSync(path, "utf8").includes(DEV_NEEDLE), path).toBe(false);
    }
  });

  it("neverNamesATemplatePlaceholder", () => {
    // Every file under the package, testdata and other non-TypeScript files too.
    for (const path of walk(PKG)) {
      expect(PLACEHOLDER_RE.test(readFileSync(path, "utf8")), path).toBe(false);
    }
  });

  it("placeholderScanCatchesAPlantedName", () => {
    expect(PLACEHOLDER_RE.test("tmpl" + "flask")).toBe(true);
    expect(PLACEHOLDER_RE.test("tmpl" + "_fastapi_react")).toBe(true);
    expect(PLACEHOLDER_RE.test("tmpl" + "nodehono")).toBe(true);
    expect(PLACEHOLDER_RE.test("tmpl" + "-node-hono")).toBe(true);
    expect(PLACEHOLDER_RE.test("template")).toBe(false);
  });
});
