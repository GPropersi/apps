import { act, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Announcer, announce } from "./announcer";

// Counts every time non-empty text is inserted into the region.
function watch(region: Element): { inserted: () => number; stop: () => void } {
  let n = 0;
  const count = (records: MutationRecord[]): number =>
    records.filter((r) => Array.from(r.addedNodes).some((node) => (node.textContent ?? "") !== "")).length;
  const observer = new MutationObserver((records) => {
    n += count(records);
  });
  observer.observe(region, { childList: true });
  return {
    inserted: () => {
      n += count(observer.takeRecords());
      return n;
    },
    stop: () => observer.disconnect(),
  };
}

describe("Announcer", () => {
  it("renders one visually hidden alert region marked data-announcer", () => {
    render(<Announcer />);
    const regions = document.querySelectorAll("[data-announcer]");
    expect(regions.length).toBe(1);
    expect(regions[0]?.getAttribute("role")).toBe("alert");
    expect(regions[0]?.classList.contains("sr-only")).toBe(true);
    expect(regions[0]?.textContent).toBe("");
  });

  it("writes the region for both politeness values", () => {
    render(<Announcer />);
    const region = document.querySelector("[data-announcer]");
    act(() => announce("first", "polite"));
    expect(region?.textContent).toBe("first");
    act(() => announce("second", "assertive"));
    expect(region?.textContent).toBe("second");
  });

  it("speaks the same text twice: the region is cleared and set again", () => {
    render(<Announcer />);
    const region = document.querySelector("[data-announcer]");
    if (region === null) {
      throw new Error("no region");
    }
    const w = watch(region);
    act(() => announce("Couldn't save Run.", "assertive"));
    expect(w.inserted()).toBe(1);
    act(() => announce("Couldn't save Run.", "assertive"));
    expect(w.inserted()).toBe(2);
    expect(region.textContent).toBe("Couldn't save Run.");
    w.stop();
  });

  it("does nothing once the component is unmounted", () => {
    const { unmount } = render(<Announcer />);
    unmount();
    expect(() => announce("late", "polite")).not.toThrow();
  });
});
