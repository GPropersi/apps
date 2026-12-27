import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { Dialog } from "./Dialog";
import { TintPicker } from "./TintPicker";

function Harness() {
  const [open, setOpen] = useState(false);
  const first = useRef<HTMLButtonElement>(null);
  return (
    <div>
      <button onClick={() => setOpen(true)}>Opener</button>
      {open && (
        <Dialog labelledBy="t" describedBy="d" initialFocus={first} onClose={() => setOpen(false)}>
          <h2 id="t">Title</h2>
          <p id="d">Body</p>
          <button ref={first}>One</button>
          <button>Two</button>
          <button>Three</button>
        </Dialog>
      )}
    </div>
  );
}

function rootInert(): boolean {
  return document.body.children[0]?.hasAttribute("inert") === true;
}

describe("Dialog", () => {
  it("focuses initialFocus, wraps Tab and Shift+Tab, and Escape restores focus to the opener", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Opener" });
    await user.click(opener);
    expect(screen.getByRole("dialog", { name: "Title" }).getAttribute("aria-describedby")).toBe("d");
    expect(screen.getByRole("dialog").getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement === screen.getByRole("button", { name: "One" })).toBe(true);
    await user.tab({ shift: true });
    expect(document.activeElement === screen.getByRole("button", { name: "Three" })).toBe(true);
    await user.tab();
    expect(document.activeElement === screen.getByRole("button", { name: "One" })).toBe(true);
    await user.tab();
    await user.tab();
    expect(document.activeElement === screen.getByRole("button", { name: "Three" })).toBe(true);
    await user.tab();
    expect(document.activeElement === screen.getByRole("button", { name: "One" })).toBe(true);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement === opener).toBe(true);
  });

  it("does not let Escape reach a document keydown listener", async () => {
    const user = userEvent.setup();
    const seen = vi.fn();
    document.addEventListener("keydown", seen);
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Opener" }));
    seen.mockClear();
    await user.keyboard("a");
    expect(seen.mock.calls.length).toBe(1);
    seen.mockClear();
    await user.keyboard("{Escape}");
    document.removeEventListener("keydown", seen);
    expect(seen.mock.calls.length).toBe(0);
  });

  it("wraps Tab when the last focusable content is a radio group (one tab stop)", async () => {
    const user = userEvent.setup();
    function WithRadios() {
      const first = useRef<HTMLButtonElement>(null);
      return (
        <Dialog labelledBy="t" initialFocus={first} onClose={() => undefined}>
          <h2 id="t">Title</h2>
          <button ref={first}>One</button>
          <TintPicker value={2} onChange={() => undefined} name="t" scheme="confetti" />
        </Dialog>
      );
    }
    render(<WithRadios />);
    await user.tab();
    expect(document.activeElement === screen.getByRole("radio", { name: "Mint" })).toBe(true);
    await user.tab();
    expect(document.activeElement === screen.getByRole("button", { name: "One" })).toBe(true);
    await user.tab({ shift: true });
    expect(document.activeElement === screen.getByRole("radio", { name: "Mint" })).toBe(true);
  });

  it("wraps Shift+Tab from the dialog container itself to the last focusable", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Opener" }));
    screen.getByRole("dialog").focus();
    expect(document.activeElement === screen.getByRole("dialog")).toBe(true);
    await user.tab({ shift: true });
    expect(document.activeElement === screen.getByRole("button", { name: "Three" })).toBe(true);
  });

  it("marks the app root inert while open and clears it after close and after unmount", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Harness />);
    expect(rootInert()).toBe(false);
    await user.click(screen.getByRole("button", { name: "Opener" }));
    expect(rootInert()).toBe(true);
    await user.keyboard("{Escape}");
    expect(rootInert()).toBe(false);
    await user.click(screen.getByRole("button", { name: "Opener" }));
    expect(rootInert()).toBe(true);
    unmount();
    expect(document.querySelectorAll("[inert]").length).toBe(0);
  });

  it("ignores a backdrop click", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Opener" }));
    const backdrop = screen.getByRole("dialog").parentElement;
    if (backdrop === null) {
      throw new Error("no backdrop");
    }
    await user.click(backdrop);
    expect(screen.queryByRole("dialog") === null).toBe(false);
  });
});
