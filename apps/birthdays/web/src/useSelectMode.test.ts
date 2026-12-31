import { act, renderHook } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ApiResult, KindsInfo } from "./api";
import { MAX_SELECT, useSelectMode } from "./useSelectMode";

// The 500-id cap lives in the hook, which takes the shown ids as plain numbers. Testing it here needs no rendered rows,
// so it costs microseconds on any runner; rendering 501 rows through App cost seconds and timed out on the CI runner.

const KINDS: KindsInfo = {
  kinds: [{ id: 1, name: "Birthday", built_in: true, tint: 0, gift_ideas: true, notes: true, date_count: 0 }],
  status: "ok",
  refetch: async () => {},
};

const ok: ApiResult<undefined> = { kind: "ok", data: undefined };

// Ids run opposite to the display order, so only the order of `shown` decides which ids a cap keeps.
const shownOf = (n: number) => Array.from({ length: n }, (_, i) => 2000 - i);

function mountHook(shown: number[]) {
  const onBulkKind = vi.fn<(ids: number[], kindId: number) => Promise<ApiResult<undefined>>>(async () => ok);
  const hook = renderHook(() =>
    useSelectMode({
      list: null,
      view: "name",
      pastOpen: false,
      pastIds: [],
      shown,
      kinds: KINDS,
      filter: new Set(),
      headingRef: createRef<HTMLHeadingElement>(),
      onBulkKind,
      onNotice: () => {},
      onListStale: () => {},
    }),
  );
  return { ...hook, onBulkKind };
}

describe("useSelectMode cap", () => {
  it("MAX_SELECT matches the server's bulk limit", () => {
    expect(MAX_SELECT).toBe(500);
  });

  it("caps Select all at 500 ids in display order and says so", () => {
    const shown = shownOf(MAX_SELECT + 1);
    const { result } = mountHook(shown);
    act(() => result.current.bar.selectAll());
    expect(result.current.selected.size).toBe(500);
    expect(result.current.selected.has(shown[0]!)).toBe(true);
    expect(result.current.selected.has(shown[499]!)).toBe(true);
    expect(result.current.selected.has(shown[500]!)).toBe(false);
    expect(result.current.selectMsg).toBe("Selected 500 of 501; select the rest in a second pass.");
    expect(result.current.bar.allSelected).toBe(false);
  });

  it("selects everything at exactly 500 shown, with no cap message", () => {
    const { result } = mountHook(shownOf(MAX_SELECT));
    act(() => result.current.bar.selectAll());
    expect(result.current.selected.size).toBe(500);
    expect(result.current.selectMsg.startsWith("Selected 500 of")).toBe(false);
    expect(result.current.bar.allSelected).toBe(true);
  });

  it("sends exactly 500 ids, in display order, for 501 shown dates", async () => {
    const shown = shownOf(MAX_SELECT + 1);
    const { result, onBulkKind } = mountHook(shown);
    act(() => result.current.bar.selectAll());
    await act(async () => {
      await result.current.bar.changeKind();
    });
    expect(onBulkKind.mock.calls.length).toBe(1);
    const [ids, kindId] = onBulkKind.mock.calls[0]!;
    expect(ids.length).toBe(500);
    expect(ids[0]).toBe(2000);
    expect(ids[499]).toBe(1501);
    expect(ids.join(",") === shown.slice(0, 500).join(",")).toBe(true);
    expect(kindId).toBe(1);
  });
});
