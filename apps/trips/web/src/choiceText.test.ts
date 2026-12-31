import { describe, expect, it } from "vitest";

import { forkLabel, whoLine } from "./choiceText";

const you = { name: "gio@example.com", mine: true };
const ana = { name: "Ana", mine: false };
const leo = { name: "Leo", mine: false };
const sam = { name: "Sam", mine: false };
const kim = { name: "Kim", mine: false };

describe("whoLine", () => {
  it("says nobody yet", () => {
    expect(whoLine([])).toBe("Nobody yet");
  });

  it("names one other person", () => {
    expect(whoLine([ana])).toBe("Ana is in");
  });

  it("says you alone", () => {
    expect(whoLine([you])).toBe("You're in");
  });

  it("lists two people with You first, wherever you sit in the list", () => {
    expect(whoLine([you, ana])).toBe("You and Ana are in");
    expect(whoLine([ana, you])).toBe("You and Ana are in");
    expect(whoLine([ana, leo])).toBe("Ana and Leo are in");
  });

  it("names all of up to three people", () => {
    expect(whoLine([ana, you, leo])).toBe("You, Ana and Leo are in");
    expect(whoLine([ana, leo, sam])).toBe("Ana, Leo and Sam are in");
  });

  it("from four people names two and counts the rest", () => {
    expect(whoLine([ana, leo, sam, you])).toBe("You, Ana and 2 others are in");
    expect(whoLine([ana, leo, sam, kim])).toBe("Ana, Leo and 2 others are in");
    expect(whoLine([ana, leo, sam, kim, you])).toBe("You, Ana and 3 others are in");
  });
});

describe("forkLabel", () => {
  it("names each part of day", () => {
    expect(forkLabel("morning")).toBe("Morning · pick one or split up");
    expect(forkLabel("afternoon")).toBe("Afternoon · pick one or split up");
    expect(forkLabel("evening")).toBe("Evening · pick one or split up");
    expect(forkLabel("any")).toBe("Any time · pick one or split up");
  });
});
