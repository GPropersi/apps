import { afterEach, describe, expect, it, vi } from "vitest";
import { consoleLog, errorClass } from "../log.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("log", () => {
  it("consoleLogWritesOneTimestampedStderrLine", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    consoleLog("hello world");
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0]?.[0])).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z hello world$/);
  });

  it("errorClassNamesTheClassNotTheMessage", () => {
    class PgError extends Error {}
    expect(errorClass(new PgError("password=secret"))).toBe("PgError");
    expect(errorClass(new TypeError("x"))).toBe("TypeError");
  });

  it("errorClassFallsBackToTypeofForNonErrors", () => {
    expect(errorClass("boom")).toBe("string");
    expect(errorClass(42)).toBe("number");
  });

  it("errorClassCollapsesNonIdentifierNamesToError", () => {
    const odd = new (class extends Error {})("x");
    Object.defineProperty(odd.constructor, "name", { value: "bad name!" });
    expect(errorClass(odd)).toBe("Error");
    const long = new (class extends Error {})("x");
    Object.defineProperty(long.constructor, "name", { value: "A".repeat(65) });
    expect(errorClass(long)).toBe("Error");
  });
});
