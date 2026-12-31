import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import type { ApiResult, Failure } from "./api";
import { Combobox } from "./Combobox";

const NO_MATCH = "No matching members. You can still type a full email address.";

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const ok = (data: string[]): ApiResult<string[]> => ({ kind: "ok", data });

// Real timers throughout: wait past the 200 ms debounce rather than faking setTimeout.
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 300)));

// A search whose every call stays pending until the test resolves it, in call order.
function pendingSearch() {
  const calls: { q: string; d: ReturnType<typeof deferred<ApiResult<string[]>>> }[] = [];
  const search = vi.fn((q: string) => {
    const d = deferred<ApiResult<string[]>>();
    calls.push({ q, d });
    return d.promise;
  });
  const resolve = async (i: number, r: ApiResult<string[]>) => {
    await act(async () => {
      calls[i]?.d.resolve(r);
    });
  };
  return { search, calls, resolve };
}

type HostProps = {
  search: (q: string) => Promise<ApiResult<string[]>>;
  announce?: (m: string) => void;
  onSessionFailure?: (f: Failure) => void;
  onSubmit?: (v: string) => void;
  onAncestorKeyDown?: () => void;
  onClose?: () => void;
};

function Host(p: HostProps) {
  const [v, setV] = useState("");
  const [disabled, setDisabled] = useState(false);
  return (
    <div onKeyDown={p.onAncestorKeyDown}>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          p.onSubmit?.(v);
        }}
      >
        <Combobox
          id="m"
          label="Member email"
          value={v}
          onChange={setV}
          search={p.search}
          disabled={disabled}
          announce={p.announce ?? (() => {})}
          onSessionFailure={p.onSessionFailure}
          onClose={p.onClose}
        />
        <button type="submit">Share</button>
      </form>
      <button type="button" onClick={() => setV("")}>
        clear
      </button>
      <button type="button" onClick={() => setV("host@x.test")}>
        replace
      </button>
      <button type="button" onClick={() => setDisabled(true)}>
        disable
      </button>
    </div>
  );
}

function setup(p: HostProps) {
  // No inter-key delay: keystrokes land well inside the 200 ms debounce whatever the CI load.
  const user = userEvent.setup({ delay: null });
  const r = render(<Host {...p} />);
  const input = screen.getByRole("combobox") as HTMLInputElement;
  return { user, input, ...r };
}

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const options = () => screen.queryAllByRole("option");

// Types two characters, then resolves the first search so the list is open.
async function openList(
  ctx: ReturnType<typeof setup>,
  ps: ReturnType<typeof pendingSearch>,
  list: string[] = ["ab@x.test", "ac@x.test"],
) {
  await ctx.user.type(ctx.input, "ab");
  await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
  await ps.resolve(0, ok(list));
  expect(options()).toHaveLength(list.length);
}

describe("Combobox search triggering", () => {
  it("issues no search for 1 character", async () => {
    const search = vi.fn().mockResolvedValue(ok([]));
    const { user, input } = setup({ search });
    await user.type(input, "a");
    await settle();
    expect(search).not.toHaveBeenCalled();
  });

  it("issues exactly one search for the final value after the debounce, restarting the timer on each change", async () => {
    const search = vi.fn().mockResolvedValue(ok(["abc@x.test"]));
    const { user, input } = setup({ search });
    await user.type(input, "abc");
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    await settle();
    expect(search).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith("abc");
  });

  it("starts no search from focus, a host-set value or a selection", async () => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    await act(async () => ctx.input.focus());
    click("replace");
    await settle();
    expect(ps.search).not.toHaveBeenCalled();
    expect(ctx.input.value).toBe("host@x.test");

    await ctx.user.clear(ctx.input);
    await ctx.user.type(ctx.input, "ab");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
    await ps.resolve(0, ok(["ab@x.test"]));
    await ctx.user.click(screen.getByRole("option", { name: "ab@x.test" }));
    await settle();
    expect(ps.search).toHaveBeenCalledTimes(1);
  });
});

describe("Combobox response ordering and closing", () => {
  it("ignores a slow response for an old query that arrives after a newer one", async () => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    await ctx.user.type(ctx.input, "ab");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
    await ctx.user.type(ctx.input, "c");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(2));
    await ps.resolve(1, ok(["abc@x.test"]));
    await ps.resolve(0, ok(["old@x.test", "older@x.test"]));
    expect(options().map((o) => o.textContent)).toEqual(["abc@x.test"]);
  });

  it("ignores a response after unmount", async () => {
    const ps = pendingSearch();
    const announce = vi.fn();
    const ctx = setup({ search: ps.search, announce });
    await ctx.user.type(ctx.input, "ab");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
    ctx.unmount();
    await ps.resolve(0, ok(["ab@x.test"]));
    expect(announce).not.toHaveBeenCalled();
  });

  const closers: [string, (ctx: ReturnType<typeof setup>) => Promise<void> | void][] = [
    ["blur", (c) => act(() => c.input.blur())],
    ["Tab", (c) => c.user.tab()],
    ["Escape", (c) => c.user.keyboard("{Escape}")],
    [
      "selection",
      async (c) => {
        await c.user.keyboard("{ArrowDown}{Enter}");
      },
    ],
    ["disabled", () => click("disable")],
    ["a host-cleared value", () => click("clear")],
  ];

  it.each(closers)("ignores a late response after %s", async (name, close) => {
    const ps = pendingSearch();
    const announce = vi.fn();
    const ctx = setup({ search: ps.search, announce });
    await openList(ctx, ps);
    announce.mockClear();
    // A second search is now pending while the first list is still showing.
    await ctx.user.type(ctx.input, "c");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(2));
    if (name === "selection") {
      // Typing cleared the highlight; the open list is still shown while the search is in flight.
      expect(options()).toHaveLength(2);
    }
    await close(ctx);
    expect(options()).toHaveLength(0);
    await ps.resolve(1, ok(["abc@x.test"]));
    expect(options()).toHaveLength(0);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(announce).not.toHaveBeenCalled();
  });

  it("cancels a pending debounce timer when the value drops under 2 characters", async () => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    await ctx.user.type(ctx.input, "ab");
    click("clear");
    await settle();
    expect(ps.search).not.toHaveBeenCalled();
  });

  it("ignores a deferred search resolved after the host clears the value", async () => {
    const ps = pendingSearch();
    const announce = vi.fn();
    const ctx = setup({ search: ps.search, announce });
    await ctx.user.type(ctx.input, "ab");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
    click("clear");
    await ps.resolve(0, ok(["ab@x.test"]));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(announce).not.toHaveBeenCalled();
  });

  it("a host-set value change cancels pending and in-flight work without starting a search", async () => {
    const ps = pendingSearch();
    const announce = vi.fn();
    const ctx = setup({ search: ps.search, announce });
    await openList(ctx, ps);
    announce.mockClear();
    await ctx.user.type(ctx.input, "c");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(2));
    click("replace");
    expect(screen.queryByRole("listbox")).toBeNull();
    await ps.resolve(1, ok(["abc@x.test"]));
    await settle();
    expect(ps.search).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(announce).not.toHaveBeenCalled();
    // A pending debounce timer is cancelled too.
    await ctx.user.type(ctx.input, "zz");
    click("replace");
    await settle();
    expect(ps.search).toHaveBeenCalledTimes(2);
  });
});

describe("Combobox keyboard", () => {
  it("ArrowDown highlights the first option and Enter fills the input without submitting", async () => {
    const ps = pendingSearch();
    const onSubmit = vi.fn();
    const ctx = setup({ search: ps.search, onSubmit });
    await openList(ctx, ps);
    expect(ctx.input).toHaveAttribute("aria-expanded", "true");
    expect(ctx.input).not.toHaveAttribute("aria-activedescendant");
    expect(options().every((o) => o.getAttribute("aria-selected") === "false")).toBe(true);
    await ctx.user.keyboard("{ArrowDown}");
    const [first, second] = options();
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(second).toHaveAttribute("aria-selected", "false");
    expect(ctx.input).toHaveAttribute("aria-activedescendant", first?.id);
    await ctx.user.keyboard("{Enter}");
    expect(ctx.input.value).toBe("ab@x.test");
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("wraps the highlight with ArrowDown and ArrowUp", async () => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    await openList(ctx, ps);
    await ctx.user.keyboard("{ArrowUp}");
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
    await ctx.user.keyboard("{ArrowDown}");
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
    await ctx.user.keyboard("{ArrowUp}");
    expect(options()[1]).toHaveAttribute("aria-selected", "true");
  });

  it("Enter with nothing highlighted submits the raw text and closes the list", async () => {
    const ps = pendingSearch();
    const onSubmit = vi.fn();
    const ctx = setup({ search: ps.search, onSubmit });
    await openList(ctx, ps);
    await ctx.user.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledWith("ab");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("clears the highlight on typing, so Enter submits the typed text", async () => {
    const ps = pendingSearch();
    const onSubmit = vi.fn();
    const ctx = setup({ search: ps.search, onSubmit });
    await openList(ctx, ps);
    await ctx.user.keyboard("{ArrowDown}");
    await ctx.user.keyboard("c");
    expect(options().every((o) => o.getAttribute("aria-selected") === "false")).toBe(true);
    expect(ctx.input).not.toHaveAttribute("aria-activedescendant");
    await ctx.user.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledWith("abc");
  });

  const closePaths: [string, (ctx: ReturnType<typeof setup>) => Promise<void> | void][] = [
    ["blur", (c) => act(() => c.input.blur())],
    ["Tab", (c) => c.user.tab()],
    ["Escape", (c) => c.user.keyboard("{Escape}")],
    ["selection", (c) => c.user.keyboard("{ArrowDown}{Enter}")],
    ["Enter with no highlight", (c) => c.user.keyboard("{Enter}")],
  ];

  it.each(closePaths)("opens nothing on ArrowDown or ArrowUp after %s", async (name, close) => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    await openList(ctx, ps);
    await close(ctx);
    await act(async () => ctx.input.focus());
    await ctx.user.keyboard("{ArrowDown}{ArrowUp}{ArrowDown}");
    expect(screen.queryByRole("listbox"), name).toBeNull();
    expect(ctx.input).toHaveAttribute("aria-expanded", "false");
    // Only a new typed search that returns results opens it again.
    await ctx.user.keyboard("c");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(2));
    await ps.resolve(1, ok(["abc@x.test"]));
    expect(options().map((o) => o.textContent)).toEqual(["abc@x.test"]);
  });

  it("Enter with no highlight cancels a pending debounce so no list opens afterwards", async () => {
    const ps = pendingSearch();
    const announce = vi.fn();
    const onSubmit = vi.fn();
    const ctx = setup({ search: ps.search, announce, onSubmit });
    await ctx.user.type(ctx.input, "ab{Enter}");
    expect(onSubmit).toHaveBeenCalledWith("ab");
    await settle();
    expect(ps.search).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(announce).not.toHaveBeenCalled();
  });

  it("Enter with no highlight cancels an in-flight search", async () => {
    const ps = pendingSearch();
    const announce = vi.fn();
    const onSubmit = vi.fn();
    const ctx = setup({ search: ps.search, announce, onSubmit });
    await ctx.user.type(ctx.input, "ab");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
    await ctx.user.keyboard("{Enter}");
    expect(onSubmit).toHaveBeenCalledWith("ab");
    await ps.resolve(0, ok(["ab@x.test"]));
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(announce).not.toHaveBeenCalled();
  });

  it("keeps the highlight on the same email while it is present in a newer response, else clears it", async () => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    await openList(ctx, ps, ["ab@x.test", "ac@x.test"]);
    // Typing clears the highlight; the list stays open while the request is in flight, so arrow onto ab@ then.
    await ctx.user.keyboard("c");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(2));
    await ctx.user.keyboard("{ArrowDown}");
    expect(options()[0]).toHaveAttribute("aria-selected", "true");
    await ps.resolve(1, ok(["aa@x.test", "ab@x.test"]));
    const sel = options().filter((o) => o.getAttribute("aria-selected") === "true");
    expect(sel.map((o) => o.textContent)).toEqual(["ab@x.test"]);
    expect(ctx.input).toHaveAttribute("aria-activedescendant", sel[0]?.id);
    await ctx.user.keyboard("d");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(3));
    await ctx.user.keyboard("{ArrowDown}");
    expect(options().filter((o) => o.getAttribute("aria-selected") === "true")).toHaveLength(1);
    await ps.resolve(2, ok(["zz@x.test"]));
    expect(options().filter((o) => o.getAttribute("aria-selected") === "true")).toHaveLength(0);
    expect(ctx.input).not.toHaveAttribute("aria-activedescendant");
  });

  it("Escape with the list open closes it and does not reach an ancestor; closed, it is untouched", async () => {
    const ps = pendingSearch();
    const onAncestorKeyDown = vi.fn();
    const ctx = setup({ search: ps.search, onAncestorKeyDown });
    await openList(ctx, ps);
    onAncestorKeyDown.mockClear();
    const openEv = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      ctx.input.dispatchEvent(openEv);
    });
    expect(openEv.defaultPrevented).toBe(true);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onAncestorKeyDown).not.toHaveBeenCalled();
    await ctx.user.keyboard("{Escape}");
    expect(onAncestorKeyDown).toHaveBeenCalledTimes(1);
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    ctx.input.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  });

  it("onClose fires when Escape closes the list", async () => {
    const ps = pendingSearch();
    const onClose = vi.fn();
    const ctx = setup({ search: ps.search, onClose });
    await openList(ctx, ps);
    onClose.mockClear();
    await ctx.user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("the no-match hint alone: Escape dismisses it, stops there and calls onClose", async () => {
    const ps = pendingSearch();
    const onAncestorKeyDown = vi.fn();
    const onClose = vi.fn();
    const ctx = setup({ search: ps.search, onAncestorKeyDown, onClose });
    await ctx.user.type(ctx.input, "zz");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
    await ps.resolve(0, ok([]));
    expect(screen.getByText(NO_MATCH)).toBeInTheDocument();
    onAncestorKeyDown.mockClear();
    onClose.mockClear();
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      ctx.input.dispatchEvent(ev);
    });
    expect(screen.queryByText(NO_MATCH)).toBeNull();
    expect(onAncestorKeyDown).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  const closers: [string, (c: ReturnType<typeof setup>) => Promise<void> | void][] = [
    ["selection", (c) => c.user.keyboard("{ArrowDown}{Enter}")],
    ["Tab", (c) => c.user.tab()],
    ["a value under 2 characters", () => void click("clear")],
    ["disabled", () => void click("disable")],
  ];

  it.each(closers)("onClose fires on %s", async (_name, act1) => {
    const ps = pendingSearch();
    const onClose = vi.fn();
    const ctx = setup({ search: ps.search, onClose });
    await openList(ctx, ps);
    onClose.mockClear();
    await act1(ctx);
    expect(onClose).toHaveBeenCalled();
  });

  it("onClose fires when blur closes the list", async () => {
    const ps = pendingSearch();
    const onClose = vi.fn();
    const ctx = setup({ search: ps.search, onClose });
    await openList(ctx, ps);
    onClose.mockClear();
    await act(async () => ctx.input.blur());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("blur closes the list without changing the value", async () => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    await openList(ctx, ps);
    await act(async () => ctx.input.blur());
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(ctx.input.value).toBe("ab");
  });

  it("scrolls the highlighted option into view when available, and does not throw without scrollIntoView", async () => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    await openList(ctx, ps);
    await ctx.user.keyboard("{ArrowDown}");
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    try {
      await ctx.user.keyboard("{ArrowDown}");
      expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    } finally {
      // jsdom has no scrollIntoView, so restore that state.
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });
});

describe("Combobox listbox and mouse", () => {
  it("has the accessible name, aria-controls only while rendered, and a closed input with no listbox", async () => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    expect(ctx.input).toHaveAttribute("type", "email");
    expect(ctx.input).toHaveAttribute("autocomplete", "off");
    expect(ctx.input).toHaveAttribute("aria-autocomplete", "list");
    expect(ctx.input).not.toHaveAttribute("aria-controls");
    expect(screen.queryByRole("listbox")).toBeNull();
    await openList(ctx, ps);
    const list = screen.getByRole("listbox", { name: "Suggested members" });
    expect(ctx.input).toHaveAttribute("aria-controls", list.id);
    expect(options().every((o) => o.id.startsWith("m-"))).toBe(true);
    await ctx.user.keyboard("{Escape}");
    expect(ctx.input).not.toHaveAttribute("aria-controls");
  });

  it("mousedown on the listbox container does not blur the input", async () => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    await openList(ctx, ps);
    const notPrevented = fireEvent.mouseDown(screen.getByRole("listbox"));
    expect(notPrevented).toBe(false);
    expect(ctx.input).toHaveFocus();
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("clicking an option fills the input, closes the list, keeps focus and does not submit", async () => {
    const ps = pendingSearch();
    const onSubmit = vi.fn();
    const ctx = setup({ search: ps.search, onSubmit });
    await openList(ctx, ps);
    await ctx.user.click(screen.getByRole("option", { name: "ac@x.test" }));
    expect(ctx.input.value).toBe("ac@x.test");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(ctx.input).toHaveFocus();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("Combobox announcements and hint", () => {
  it("announces the count, and the same count only once until a close", async () => {
    const ps = pendingSearch();
    const announce = vi.fn();
    const ctx = setup({ search: ps.search, announce });
    await openList(ctx, ps, ["ab@x.test", "ac@x.test"]);
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenLastCalledWith("2 suggestions available");
    await ctx.user.keyboard("c");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(2));
    await ps.resolve(1, ok(["x1@x.test", "x2@x.test"]));
    expect(announce).toHaveBeenCalledTimes(1);
    await ctx.user.keyboard("d");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(3));
    await ps.resolve(2, ok(["y@x.test"]));
    expect(announce).toHaveBeenLastCalledWith("1 suggestions available");
    expect(announce).toHaveBeenCalledTimes(2);
    // A close resets the remembered count, so the same count announces afresh.
    await ctx.user.keyboard("{Escape}");
    await ctx.user.keyboard("e");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(4));
    await ps.resolve(3, ok(["y@x.test"]));
    expect(announce).toHaveBeenCalledTimes(3);
  });

  it("announces no-match once for repeated empty results, a visible non-status hint, and no listbox", async () => {
    const ps = pendingSearch();
    const announce = vi.fn();
    const ctx = setup({ search: ps.search, announce });
    await ctx.user.type(ctx.input, "zz");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
    await ps.resolve(0, ok([]));
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(NO_MATCH);
    const hint = screen.getByText(NO_MATCH);
    expect(hint).toHaveClass("hint");
    expect(hint).not.toHaveAttribute("role");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    await ctx.user.keyboard("y");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(2));
    await ps.resolve(1, ok([]));
    expect(announce).toHaveBeenCalledTimes(1);
    expect(screen.getByText(NO_MATCH)).toBeInTheDocument();
  });

  it("Escape on the no-match hint dismisses it and does not reach an ancestor; the next Escape does", async () => {
    const ps = pendingSearch();
    const onAncestorKeyDown = vi.fn();
    const ctx = setup({ search: ps.search, onAncestorKeyDown });
    await ctx.user.type(ctx.input, "zz");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
    await ps.resolve(0, ok([]));
    expect(screen.queryByText(NO_MATCH) !== null).toBe(true);
    onAncestorKeyDown.mockClear();
    const first = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      ctx.input.dispatchEvent(first);
    });
    expect(first.defaultPrevented).toBe(true);
    expect(screen.queryByText(NO_MATCH)).toBeNull();
    expect(onAncestorKeyDown).not.toHaveBeenCalled();
    await ctx.user.keyboard("{Escape}");
    expect(onAncestorKeyDown).toHaveBeenCalledTimes(1);
  });

  it("announces no-match again after a close", async () => {
    const ps = pendingSearch();
    const announce = vi.fn();
    const ctx = setup({ search: ps.search, announce });
    await ctx.user.type(ctx.input, "zz");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
    await ps.resolve(0, ok([]));
    expect(announce).toHaveBeenCalledTimes(1);
    await ctx.user.keyboard("{Escape}");
    await ctx.user.keyboard("y");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(2));
    await ps.resolve(1, ok([]));
    expect(announce).toHaveBeenCalledTimes(2);
    expect(announce).toHaveBeenLastCalledWith(NO_MATCH);
  });

  it("closes an open list when a later search fails, announcing nothing more", async () => {
    for (const kind of ["generic", "session_expired"] as const) {
      const ps = pendingSearch();
      const announce = vi.fn();
      const onSessionFailure = vi.fn();
      const ctx = setup({ search: ps.search, announce, onSessionFailure });
      await openList(ctx, ps);
      expect(announce).toHaveBeenCalledTimes(1);
      await ctx.user.keyboard("c");
      await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(2));
      expect(options()).toHaveLength(2);
      await ps.resolve(1, { kind } as Failure);
      expect(screen.queryByRole("listbox")).toBeNull();
      expect(announce).toHaveBeenCalledTimes(1);
      expect(onSessionFailure).toHaveBeenCalledTimes(kind === "session_expired" ? 1 : 0);
      ctx.unmount();
    }
  });

  it("announces no-match again after a non-empty list", async () => {
    const ps = pendingSearch();
    const announce = vi.fn();
    const ctx = setup({ search: ps.search, announce });
    await openList(ctx, ps);
    await ctx.user.keyboard("c");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(2));
    await ps.resolve(1, ok([]));
    expect(announce).toHaveBeenLastCalledWith(NO_MATCH);
    expect(announce).toHaveBeenCalledTimes(2);
  });

  const hintClearers: [string, (ctx: ReturnType<typeof setup>) => Promise<void> | void][] = [
    ["typing", (c) => c.user.keyboard("q")],
    ["blur", (c) => act(() => c.input.blur())],
    ["Tab", (c) => c.user.tab()],
    ["Escape", (c) => c.user.keyboard("{Escape}")],
    ["disabled", () => click("disable")],
    ["a value under 2 characters", () => click("clear")],
    ["unmount", (c) => c.unmount()],
  ];

  it.each(hintClearers)("removes the no-match hint on %s", async (_name, act1) => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    await ctx.user.type(ctx.input, "zz");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
    await ps.resolve(0, ok([]));
    expect(screen.getByText(NO_MATCH)).toBeInTheDocument();
    await act1(ctx);
    expect(screen.queryByText(NO_MATCH)).toBeNull();
  });

  it("leaves no hint after a later successful search", async () => {
    const ps = pendingSearch();
    const ctx = setup({ search: ps.search });
    await ctx.user.type(ctx.input, "zz");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(1));
    await ps.resolve(0, ok([]));
    await ctx.user.keyboard("y");
    await waitFor(() => expect(ps.search).toHaveBeenCalledTimes(2));
    await ps.resolve(1, ok(["zzy@x.test"]));
    expect(screen.queryByText(NO_MATCH)).toBeNull();
    expect(options()).toHaveLength(1);
  });
});

describe("Combobox failures", () => {
  const swallowed: Failure["kind"][] = [
    "generic",
    "unavailable",
    "rate_limited",
    "not_found",
    "not_owner" as Failure["kind"],
    "invalid_text",
    "busy" as Failure["kind"],
  ];

  it.each(swallowed)("swallows a %s failure: list closed, input usable, nothing announced", async (kind) => {
    const search = vi.fn().mockResolvedValue({ kind } as Failure);
    const announce = vi.fn();
    const onSessionFailure = vi.fn();
    const onSubmit = vi.fn();
    const { user, input } = setup({ search, announce, onSessionFailure, onSubmit });
    await user.type(input, "ab");
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    await settle();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryByText(NO_MATCH)).toBeNull();
    expect(announce).not.toHaveBeenCalled();
    expect(onSessionFailure).not.toHaveBeenCalled();
    await user.type(input, "c{Enter}");
    expect(input.value).toBe("abc");
    expect(onSubmit).toHaveBeenCalledWith("abc");
  });

  it("swallows an unknown future failure kind through the default branch", async () => {
    const search = vi.fn().mockResolvedValue({ kind: "zzz_future" } as unknown as Failure);
    const onSessionFailure = vi.fn();
    const { user, input } = setup({ search, onSessionFailure });
    await user.type(input, "ab");
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    await settle();
    expect(onSessionFailure).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it.each(["session_expired", "unauthenticated"] as const)("routes %s to onSessionFailure once", async (kind) => {
    const search = vi.fn().mockResolvedValue({ kind } as Failure);
    const announce = vi.fn();
    const onSessionFailure = vi.fn();
    const { user, input } = setup({ search, announce, onSessionFailure });
    await user.type(input, "ab");
    await waitFor(() => expect(onSessionFailure).toHaveBeenCalledTimes(1));
    await settle();
    expect(onSessionFailure).toHaveBeenCalledTimes(1);
    expect(onSessionFailure).toHaveBeenCalledWith({ kind });
    expect(announce).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});
