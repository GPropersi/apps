import { describe, expect, it } from "vitest";
import { next } from "../ulid.js";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

describe("ulid", () => {
  it("is26CrockfordCharacters", () => {
    const id = next();
    expect(id.length).toBe(26);
    expect([...id].every((ch) => ALPHABET.includes(ch))).toBe(true);
  });

  it("encodesTheTimestampInTheFirstTenCharacters", () => {
    expect(next(0).slice(0, 10)).toBe("0000000000");
    expect(next(1).slice(0, 10)).toBe("0000000001");
    expect(next(2 ** 48 - 1).slice(0, 10)).toBe("7ZZZZZZZZZ");
  });

  it("sortsByTimestamp", () => {
    expect(next(1000) < next(1001)).toBe(true);
  });

  it("randomPartDiffersBetweenCalls", () => {
    expect(next(5) === next(5)).toBe(false);
  });

  it("rejectsOutOfRangeTimestamps", () => {
    expect(() => next(-1)).toThrow(RangeError);
    expect(() => next(2 ** 48)).toThrow(RangeError);
    expect(() => next(1.5)).toThrow(RangeError);
    expect(() => next(Number.NaN)).toThrow(RangeError);
  });
});
