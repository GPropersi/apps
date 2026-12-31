import { act, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "./Dialog";
import { MessageProvider, useMessages } from "./messageStore";
import type { MessageStore } from "./messageStore";
import { Notices } from "./Notices";

let store: MessageStore;
function Probe() {
  store = useMessages();
  return null;
}

// `dlg` is the open dialog's id ("" for none); a different id is a different dialog. `route` changes clear messages.
function Host({ dlg = "", route = "r1" }: { dlg?: string; route?: string }) {
  const [notice, setNotice] = useState("");
  return (
    <MessageProvider setNotice={setNotice} routeKey={route}>
      <p data-testid="n">{notice}</p>
      <h2 data-screen-h tabIndex={-1}>
        Page
      </h2>
      <Probe />
      <Notices />
      {dlg !== "" && <TestDialog key={dlg} id={dlg} />}
    </MessageProvider>
  );
}

function TestDialog({ id }: { id: string }) {
  const first = useRef<HTMLButtonElement>(null);
  return (
    <Dialog labelledBy={`${id}-h`} initialFocus={first} onClose={() => undefined} alertId={`${id}-alert`}>
      <h2 id={`${id}-h`}>{id}</h2>
      <button ref={first}>Ok</button>
    </Dialog>
  );
}

const notice = () => screen.getByTestId("n").textContent ?? "";
const region = () => Array.from(document.querySelectorAll(".notice p")).map((p) => p.textContent ?? "");
const slot = (id: string) => document.getElementById(`${id}-alert`)?.textContent ?? "";
const say = (t: string, action?: { label: string; run: () => void }, from?: number) => act(() => store.say(t, action, from));

let scrollSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  scrollSpy = vi.fn();
  Element.prototype.scrollIntoView = scrollSpy as unknown as typeof Element.prototype.scrollIntoView;
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("sayAfterRoute", () => {
  it("appears after one route change and not after a second", () => {
    const { rerender } = render(<Host route="r1" />);
    act(() => store.sayAfterRoute("Gone."));
    expect(region().join("|")).toBe("");
    rerender(<Host route="r2" />);
    expect(region().join("|")).toBe("Gone.");
    expect(notice()).toBe("Gone.");
    rerender(<Host route="r3" />);
    expect(region().join("|")).toBe("");
  });
});

describe("message region", () => {
  it("queues in order, keeps at most three plain messages and never drops an action message", () => {
    render(<Host />);
    say("one");
    say("two");
    expect(region().join("|")).toBe("one|two");
    say("act", { label: "Undo", run: () => undefined });
    say("three");
    say("four");
    say("five");
    expect(region().join("|")).toBe("three|four|five|act");
    expect(screen.getByRole("button", { name: "Undo" }).textContent).toBe("Undo");
  });

  it("scrolls the first message's region when say() and flushRegionScroll() run in the same tick with focus on the body", () => {
    render(<Host />);
    act(() => {
      store.say("first");
      store.flushRegionScroll();
    });
    expect(scrollSpy.mock.calls.length).toBe(1);
  });

  it("never scrolls for an action message, with focus on the body or on a page element", () => {
    render(<Host />);
    act(() => {
      store.say("act", { label: "Undo", run: () => undefined });
      store.flushRegionScroll();
    });
    expect(scrollSpy.mock.calls.length).toBe(0);
    screen.getByRole("heading", { name: "Page" }).focus();
    act(() => {
      store.say("act two", { label: "Undo", run: () => undefined });
      store.flushRegionScroll();
    });
    expect(scrollSpy.mock.calls.length).toBe(0);
  });

  it("puts an action message in the pinned region and ties its button to the message text", () => {
    render(<Host />);
    say("plain");
    say("act", { label: "Undo", run: () => undefined });
    expect(document.querySelectorAll("section.notices.pinned").length).toBe(1);
    expect(document.querySelector("section.notices.pinned")?.textContent?.includes("act")).toBe(true);
    const undo = screen.getByRole("button", { name: "Undo" });
    const id = undo.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(id)?.textContent).toBe("act");
  });

  it("clears every message on a route change", () => {
    const { rerender } = render(<Host />);
    say("one");
    say("act", { label: "Undo", run: () => undefined });
    rerender(<Host route="r2" />);
    expect(region().length).toBe(0);
    expect(document.querySelectorAll(".notices").length).toBe(0);
    act(() => store.flushRegionScroll());
    expect(scrollSpy.mock.calls.length).toBe(0);
  });

  it("names each Dismiss after its message, reachable as a button", () => {
    render(<Host />);
    say("Saved Castle tour.");
    expect(screen.getByRole("button", { name: "Dismiss: Saved Castle tour." }).textContent).toBe("Dismiss");
  });

  it("moves focus to the next message's Dismiss, else to the h2", () => {
    render(<Host />);
    say("one");
    say("two");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: one" }));
    expect(document.activeElement === screen.getByRole("button", { name: "Dismiss: two" })).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: two" }));
    expect(document.activeElement === screen.getByRole("heading", { name: "Page" })).toBe(true);
  });

  it("runs an action and focuses the h2 when it was the last message", () => {
    const run = vi.fn();
    render(<Host />);
    say("act", { label: "Undo", run });
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(run.mock.calls.length).toBe(1);
    expect(region().length).toBe(0);
    expect(document.activeElement === screen.getByRole("heading", { name: "Page" })).toBe(true);
  });

  it("focuses an off-screen h2 with preventScroll and an on-screen one without options", () => {
    render(<Host />);
    const h2 = screen.getByRole("heading", { name: "Page" });
    const focus = vi.spyOn(h2, "focus");
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(800);
    const rect = vi.spyOn(h2, "getBoundingClientRect");
    rect.mockReturnValue({ top: -300, bottom: -250 } as DOMRect);
    say("one");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: one" }));
    expect(focus.mock.calls.length).toBe(1);
    expect(JSON.stringify(focus.mock.calls[0])).toBe(JSON.stringify([{ preventScroll: true }]));
    rect.mockReturnValue({ top: 10, bottom: 50 } as DOMRect);
    say("two");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: two" }));
    expect(focus.mock.calls.length).toBe(2);
    expect(focus.mock.calls[1]?.length).toBe(0);
  });

  it("scrolls only through flushRegionScroll, only when focus is on the body, and clears the flag either way", () => {
    render(<Host />);
    say("one");
    expect(scrollSpy.mock.calls.length).toBe(0);
    const heading = screen.getByRole("heading", { name: "Page" });
    heading.focus();
    act(() => store.flushRegionScroll());
    // A focused element outside the region is kept in view (WebKit has no scroll anchoring); the region itself is not scrolled.
    expect(scrollSpy.mock.calls.length).toBe(1);
    expect(scrollSpy.mock.contexts[0] === heading).toBe(true);
    (document.activeElement as HTMLElement).blur();
    act(() => store.flushRegionScroll());
    expect(scrollSpy.mock.calls.length).toBe(1);
    say("two");
    act(() => store.flushRegionScroll());
    expect(scrollSpy.mock.calls.length).toBe(2);
    expect(JSON.stringify(scrollSpy.mock.calls[1])).toBe(JSON.stringify([{ block: "nearest" }]));
    expect(scrollSpy.mock.contexts[1] === heading).toBe(false);
    act(() => store.flushRegionScroll());
    expect(scrollSpy.mock.calls.length).toBe(2);
  });
});

describe("dialog slot and timing", () => {
  it("gives a reopened dialog of the same kind a new key", () => {
    const { rerender } = render(<Host dlg="d1" />);
    const first = store.currentDialogKey();
    rerender(<Host />);
    expect(store.currentDialogKey()).toBe(null);
    rerender(<Host dlg="d1" />);
    expect(store.currentDialogKey() === first).toBe(false);
  });

  it("writes only the owner's slot while it is open, then carries the text to the region without a second announcement", () => {
    const { rerender } = render(<Host dlg="d1" />);
    const key = store.currentDialogKey() ?? -1;
    say("Saved.", undefined, key);
    expect(slot("d1")).toBe("Saved.");
    expect(notice()).toBe("");
    expect(region().length).toBe(0);
    rerender(<Host />);
    expect(notice()).toBe("");
    expect(region().join("|")).toBe("Saved.");
  });

  it("posts a say after the dialog closed to app-notice and the region exactly once", () => {
    const { rerender } = render(<Host dlg="d1" />);
    const key = store.currentDialogKey() ?? -1;
    rerender(<Host />);
    say("Saved later.", undefined, key);
    expect(notice()).toBe("Saved later.");
    expect(region().join("|")).toBe("Saved later.");
  });

  it("sends a say whose owner was replaced by a different dialog to the region only", () => {
    const { rerender } = render(<Host dlg="d1" />);
    const oldKey = store.currentDialogKey() ?? -1;
    rerender(<Host dlg="d2" />);
    say("Late.", undefined, oldKey);
    expect(slot("d2")).toBe("");
    expect(notice()).toBe("");
    expect(region().join("|")).toBe("Late.");
  });

  it("follows the open dialog for a say without an owner", () => {
    render(<Host dlg="d1" />);
    say("Plain.");
    expect(slot("d1")).toBe("Plain.");
    expect(notice()).toBe("");
  });

  it("announces an identical failure again after the slot is cleared, and an identical say around clearSay", () => {
    render(<Host dlg="d1" />);
    const seen: string[] = [];
    for (const t of ["Nope.", "", "Nope."]) {
      act(() => store.setAlert(t));
      seen.push(slot("d1"));
    }
    expect(seen.join("|")).toBe("Nope.||Nope.");
    act(() => store.setAlert(""));
    const said: string[] = [];
    for (let i = 0; i < 2; i++) {
      say("Same.");
      said.push(slot("d1"));
      act(() => store.clearSay());
      said.push(slot("d1"));
    }
    expect(said.join("|")).toBe("Same.||Same.|");
  });

  it("shows a failure over an outcome, keeps the outcome after an empty setAlert, and clearSay empties only the say text", () => {
    render(<Host dlg="d1" />);
    say("Outcome.");
    act(() => store.setAlert("Failure."));
    expect(slot("d1")).toBe("Failure.");
    act(() => store.setAlert(""));
    expect(slot("d1")).toBe("Outcome.");
    act(() => store.setAlert("Failure."));
    act(() => store.clearSay());
    expect(slot("d1")).toBe("Failure.");
    act(() => store.setAlert(""));
    expect(slot("d1")).toBe("");
  });

  it("never lets a setAlert text reach the region", () => {
    const { rerender } = render(<Host dlg="d1" />);
    act(() => store.setAlert("Field error."));
    rerender(<Host />);
    expect(region().length).toBe(0);
    expect(notice()).toBe("");
  });

  it("renders Dialog without a provider", () => {
    render(<TestDialog id="solo" />);
    expect(screen.getByRole("dialog", { name: "solo" }).querySelectorAll('[role="alert"]').length).toBe(1);
  });
});
