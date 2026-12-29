import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConfirmPrompt } from "./parts";

describe("ConfirmPrompt", () => {
  it("shows Cancel by default", () => {
    render(<ConfirmPrompt question="Delete?" confirmLabel="Delete" busy={false} onConfirm={() => {}} onCancel={() => {}} />);
    expect(screen.getByRole("button", { name: "Cancel" }) === null).toBe(false);
  });

  it("renders cancelLabel, focuses it on mount, and cancels with it and Escape", async () => {
    const onCancel = vi.fn();
    render(
      <ConfirmPrompt
        question="Cancel the send?"
        confirmLabel="Yes, cancel send"
        cancelLabel="Keep it"
        busy={false}
        onConfirm={() => {}}
        onCancel={onCancel}
      />,
    );
    const keep = screen.getByRole("button", { name: "Keep it" });
    expect(document.activeElement === keep).toBe(true);
    expect(screen.queryByRole("button", { name: "Cancel" }) === null).toBe(true);
    await userEvent.click(keep);
    expect(onCancel).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(2);
  });
});
