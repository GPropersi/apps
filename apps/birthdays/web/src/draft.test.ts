import { describe, expect, it } from "vitest";
import { EMPTY_DRAFT, draftTag, isEmptyDraft, loadDraft, loadEditDraft, saveDraft, saveEditDraft, sha256Hex } from "./draft";

const DRAFT = { ...EMPTY_DRAFT, name: "Kept", month: 4, day: "9" };
const EDIT = { name: "Sammy", month: 11, day: "16", year: "1990", kindId: 3, yearly: true };
const OWN = { kindId: 2, yearly: false };

describe("sha256Hex", () => {
  it.each([
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
    ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
    [
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    ],
  ])("matches the standard vector for %j", (input, want) => {
    expect(sha256Hex(input)).toBe(want);
  });

  it("hashes non-ASCII text to 64 lowercase hex characters", () => {
    expect(sha256Hex("Élodie@example.com")).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("draftTag", () => {
  it("is the same for one address in any case and differs between addresses", () => {
    expect(draftTag("Alex@Example.com")).toBe(draftTag("alex@example.com"));
    expect(draftTag("a@example.com")).not.toBe(draftTag("b@example.com"));
  });

  it("does not contain the address", () => {
    expect(draftTag("alex@example.com")).not.toContain("alex");
  });
});

describe("draft storage", () => {
  it("stores the person's tag, never the email, and restores for the same person in any case", () => {
    saveDraft(draftTag("Alex@Example.com"), DRAFT);
    const stored = window.sessionStorage.getItem("birthdays:add-draft") ?? "";
    expect(stored).toContain(`"who":"${draftTag("alex@example.com")}"`);
    expect(stored.toLowerCase()).not.toContain("alex");
    expect(stored).not.toContain("example.com");
    expect(loadDraft(draftTag("ALEX@example.com"))).toEqual(DRAFT);
  });

  it("keeps an untouched remind as null", () => {
    saveDraft(draftTag("a@example.com"), DRAFT);
    expect(loadDraft(draftTag("a@example.com"))?.remind).toBeNull();
  });

  it("restores a draft stored before offsets existed, with offsets null", () => {
    const tag = draftTag("a@example.com");
    window.sessionStorage.setItem(
      "birthdays:add-draft",
      JSON.stringify({ name: "Old", month: 4, day: "9", year: "", remind: true, who: tag }),
    );
    expect(loadDraft(tag)).toEqual({
      name: "Old",
      month: 4,
      day: "9",
      year: "",
      remind: true,
      offsets: null,
      kindId: 1,
      yearly: true,
      sendHour: null,
    });
  });

  it("round-trips a send hour and counts it as non-empty", () => {
    const tag = draftTag("a@example.com");
    saveDraft(tag, { ...DRAFT, sendHour: 21 });
    expect(loadDraft(tag)?.sendHour).toBe(21);
    expect(isEmptyDraft({ ...EMPTY_DRAFT, sendHour: 0 })).toBe(false);
    expect(isEmptyDraft({ ...EMPTY_DRAFT, sendHour: null })).toBe(true);
  });

  it.each([["x"], [24], [-1], [1.5], [null]])("maps a stored sendHour of %j to null and keeps the draft", (sendHour) => {
    const tag = draftTag("a@example.com");
    window.sessionStorage.setItem("birthdays:add-draft", JSON.stringify({ ...DRAFT, sendHour, who: tag }));
    expect(loadDraft(tag)?.sendHour).toBeNull();
    expect(loadDraft(tag)?.name).toBe("Kept");
  });

  it("restores a draft stored before kinds existed with Birthday and Repeats on", () => {
    const tag = draftTag("a@example.com");
    window.sessionStorage.setItem(
      "birthdays:add-draft",
      JSON.stringify({ name: "Old", month: 4, day: "9", year: "", remind: false, offsets: null, who: tag }),
    );
    const d = loadDraft(tag);
    expect(d?.kindId).toBe(1);
    expect(d?.yearly).toBe(true);
  });

  it("round-trips a kind and a one-off", () => {
    const tag = draftTag("a@example.com");
    saveDraft(tag, { ...DRAFT, kindId: 9, yearly: false });
    const d = loadDraft(tag);
    expect(d?.kindId).toBe(9);
    expect(d?.yearly).toBe(false);
  });

  it.each([["x"], [0], [1.5], [null], [-2]])("falls back to Birthday for a stored kindId of %j and keeps the draft", (kindId) => {
    const tag = draftTag("a@example.com");
    window.sessionStorage.setItem("birthdays:add-draft", JSON.stringify({ ...DRAFT, kindId, who: tag }));
    expect(loadDraft(tag)?.kindId).toBe(1);
    expect(loadDraft(tag)?.name).toBe("Kept");
  });

  it.each([["no"], [0], [null]])("falls back to yearly for a stored yearly of %j and keeps the draft", (yearly) => {
    const tag = draftTag("a@example.com");
    window.sessionStorage.setItem("birthdays:add-draft", JSON.stringify({ ...DRAFT, yearly, who: tag }));
    expect(loadDraft(tag)?.yearly).toBe(true);
    expect(loadDraft(tag)?.name).toBe("Kept");
  });

  it("counts a draft that differs only by kindId as empty, but not one with yearly false", () => {
    expect(isEmptyDraft({ ...EMPTY_DRAFT, kindId: 7 })).toBe(true);
    expect(isEmptyDraft({ ...EMPTY_DRAFT, yearly: false })).toBe(false);
    const tag = draftTag("a@example.com");
    saveDraft(tag, { ...EMPTY_DRAFT, kindId: 7 });
    expect(window.sessionStorage.getItem("birthdays:add-draft")).toBeNull();
    saveDraft(tag, { ...EMPTY_DRAFT, yearly: false });
    expect(window.sessionStorage.getItem("birthdays:add-draft")).not.toBeNull();
  });

  it.each([["x"], [[2]], [[400]], [[1, 14]], [[7, 7]], [[1.5]], [["7"]]])(
    "clears a draft whose offsets are %j",
    (offsets) => {
      const tag = draftTag("a@example.com");
      window.sessionStorage.setItem(
        "birthdays:add-draft",
        JSON.stringify({ ...DRAFT, offsets, who: tag }),
      );
      expect(loadDraft(tag)).toBeNull();
      expect(window.sessionStorage.getItem("birthdays:add-draft")).toBeNull();
    },
  );

  it("keeps an explicit null offsets as null", () => {
    const tag = draftTag("a@example.com");
    saveDraft(tag, { ...DRAFT, remind: true, offsets: null });
    expect(loadDraft(tag)?.offsets).toBeNull();
  });

  it.each([[[14]], [[14, 1]], [[]]])("round-trips touched offsets %j", (offsets) => {
    const tag = draftTag("a@example.com");
    saveDraft(tag, { ...DRAFT, remind: true, offsets });
    expect(loadDraft(tag)?.offsets).toEqual(offsets);
  });

  it("stores a draft whose only touched field is offsets, and not an all-null one", () => {
    const tag = draftTag("a@example.com");
    saveDraft(tag, { ...EMPTY_DRAFT, offsets: [14] });
    expect(window.sessionStorage.getItem("birthdays:add-draft")).not.toBeNull();
    expect(loadDraft(tag)?.offsets).toEqual([14]);
    saveDraft(tag, EMPTY_DRAFT);
    expect(window.sessionStorage.getItem("birthdays:add-draft")).toBeNull();
  });

  it("discards another person's draft", () => {
    saveDraft(draftTag("a@example.com"), DRAFT);
    expect(loadDraft(draftTag("b@example.com"))).toBeNull();
    expect(window.sessionStorage.getItem("birthdays:add-draft")).toBeNull();
  });

  it("discards a draft stored in the old shape, with a raw email and no tag", () => {
    window.sessionStorage.setItem(
      "birthdays:add-draft",
      JSON.stringify({ ...DRAFT, email: "a@example.com" }),
    );
    expect(loadDraft(draftTag("a@example.com"))).toBeNull();
    expect(window.sessionStorage.getItem("birthdays:add-draft")).toBeNull();
  });
});

describe("edit draft storage", () => {
  it("stores the tag, never the email, and restores only for the same person", () => {
    saveEditDraft(draftTag("alex@example.com"), 7, EDIT);
    const stored = window.sessionStorage.getItem("birthdays:edit-draft:7") ?? "";
    expect(stored).not.toContain("example.com");
    expect(loadEditDraft(draftTag("Alex@Example.com"), 7, OWN)).toEqual(EDIT);
    expect(loadEditDraft(draftTag("b@example.com"), 7, OWN)).toBeNull();
    expect(window.sessionStorage.getItem("birthdays:edit-draft:7")).toBeNull();
  });

  it("falls back to the date's own kind and repeat setting for an old draft or bad values", () => {
    const tag = draftTag("alex@example.com");
    window.sessionStorage.setItem(
      "birthdays:edit-draft:8",
      JSON.stringify({ name: "Old", month: 1, day: "2", year: "", who: tag }),
    );
    expect(loadEditDraft(tag, 8, OWN)).toEqual({ name: "Old", month: 1, day: "2", year: "", kindId: 2, yearly: false });
    window.sessionStorage.setItem(
      "birthdays:edit-draft:8",
      JSON.stringify({ name: "Bad", month: 1, day: "2", year: "", kindId: "x", yearly: 1, who: tag }),
    );
    expect(loadEditDraft(tag, 8, OWN)?.kindId).toBe(2);
    expect(loadEditDraft(tag, 8, OWN)?.yearly).toBe(false);
  });
});
