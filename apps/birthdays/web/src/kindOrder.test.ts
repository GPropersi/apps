import { describe, expect, it } from "vitest";
import type { KindWithCount } from "./api";
import { insertKind } from "./kindOrder";

function k(id: number, name: string): KindWithCount {
  return { id, name, built_in: id <= 2, tint: 0, gift_ideas: true, notes: true, date_count: 0 };
}
const order = (kinds: KindWithCount[]) => kinds.map((x) => x.name).join("|");

describe("insertKind", () => {
  const base = [k(1, "Birthday"), k(2, "Anniversary"), k(10, "apple"), k(11, "Mango")];

  it("puts built-ins first and lower-cases customs before comparing (Zoo lands after apple and Mango)", () => {
    expect(order(insertKind(base, k(12, "Zoo")))).toBe("Birthday|Anniversary|apple|Mango|Zoo");
    expect(order(insertKind(base, k(12, "Banana")))).toBe("Birthday|Anniversary|apple|Banana|Mango");
  });

  it("breaks name ties by id", () => {
    expect(order(insertKind([k(10, "Pets"), k(12, "Pets")], k(11, "pets"))).split("|").length).toBe(3);
    expect(insertKind([k(10, "Pets"), k(12, "Pets")], k(11, "pets")).map((x) => x.id).join(",")).toBe("10,11,12");
  });

  it("replaces a kind with the same id instead of duplicating it, re-sorting a rename", () => {
    expect(order(insertKind(base, { ...k(10, "Zed"), notes: false }))).toBe("Birthday|Anniversary|Mango|Zed");
  });
});
