import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useKindBusy } from "./kindBusy";

describe("useKindBusy", () => {
  it("starts with no busy ids", () => {
    const { result } = renderHook(() => useKindBusy());
    expect(result.current.has(1)).toBe(false);
    expect(result.current.ids.size).toBe(0);
  });

  it("marks an id busy after begin and clear after end", () => {
    const { result } = renderHook(() => useKindBusy());
    act(() => result.current.begin(1));
    expect(result.current.has(1)).toBe(true);
    expect(result.current.ids.has(1)).toBe(true);
    expect(result.current.has(2)).toBe(false);
    act(() => result.current.end(1));
    expect(result.current.has(1)).toBe(false);
    expect(result.current.ids.size).toBe(0);
  });

  it("stays busy until every begin has a matching end", () => {
    const { result } = renderHook(() => useKindBusy());
    act(() => {
      result.current.begin(1);
      result.current.begin(1);
    });
    act(() => result.current.end(1));
    expect(result.current.has(1)).toBe(true);
    expect(result.current.ids.has(1)).toBe(true);
    act(() => result.current.end(1));
    expect(result.current.has(1)).toBe(false);
    expect(result.current.ids.has(1)).toBe(false);
  });

  it("ignores end on an id that is not busy", () => {
    const { result } = renderHook(() => useKindBusy());
    act(() => result.current.end(5));
    expect(result.current.has(5)).toBe(false);
    act(() => result.current.begin(5));
    expect(result.current.has(5)).toBe(true);
    act(() => result.current.end(5));
    expect(result.current.has(5)).toBe(false);
  });
});
