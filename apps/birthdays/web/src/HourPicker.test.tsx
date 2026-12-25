import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { Settings } from "./api";
import { HourPicker } from "./HourPicker";

const SETTINGS = { send_hour: 7 } as Settings;

function setup(over: Partial<Parameters<typeof HourPicker>[0]> = {}) {
  const onPick = vi.fn();
  const onReset = vi.fn();
  render(
    <HourPicker
      idPrefix="x"
      value={null}
      settings={SETTINGS}
      disabled={false}
      error=""
      onPick={onPick}
      onReset={onReset}
      {...over}
    />,
  );
  return { onPick, onReset, user: userEvent.setup() };
}
const sel = () => screen.getByRole("combobox") as HTMLSelectElement;

describe("HourPicker", () => {
  it("null value: Default chip, hint, no Reset, placeholder selected", () => {
    setup();
    expect(document.querySelector(".chip")?.textContent).toBe("Default");
    expect(document.getElementById("x-hour-hint")?.textContent).toBe("Default follows your send hour in Settings (7 AM).");
    expect(screen.queryByRole("button", { name: "Reset to default" })).toBeNull();
    expect(sel().value).toBe("");
  });

  it("a value: Custom chip, hint, Reset, that hour selected", () => {
    setup({ value: 21 });
    expect(document.querySelector(".chip")?.textContent).toBe("Custom");
    expect(document.getElementById("x-hour-hint")?.textContent).toBe("Only this date. Your send hour in Settings is 7 AM.");
    expect(screen.getByRole("button", { name: "Reset to default" })).toBeInTheDocument();
    expect(sel().value).toBe("21");
  });

  it("the first option is the placeholder, then 24 hours", () => {
    setup();
    const opts = Array.from(sel().options);
    expect(opts.length).toBe(25);
    expect(opts[0].value).toBe("");
    expect(opts[0].textContent).toBe("Follow Settings (7 AM)");
  });

  it("null settings: the placeholder drops the hour", () => {
    setup({ settings: null });
    expect(sel().options[0].textContent).toBe("Follow Settings");
  });

  it("picking a real hour, even the Settings hour, calls onPick with a number", async () => {
    const { onPick, onReset, user } = setup();
    await user.selectOptions(sel(), "7");
    expect(onPick).toHaveBeenCalledWith(7);
    expect(onReset).not.toHaveBeenCalled();
  });

  it("choosing the placeholder or the button calls onReset, not onPick", async () => {
    const { onPick, onReset, user } = setup({ value: 9 });
    await user.selectOptions(sel(), "");
    await user.click(screen.getByRole("button", { name: "Reset to default" }));
    expect(onReset).toHaveBeenCalledTimes(2);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("an error sets aria-invalid and is described", () => {
    setup({ error: "Nope" });
    expect(sel()).toHaveAttribute("aria-invalid", "true");
    expect(sel().getAttribute("aria-describedby")).toBe("x-hour-hint x-hour-err");
    expect(document.getElementById("x-hour-err")?.textContent).toBe("Nope");
  });

  it("disabled disables the select and Reset", () => {
    setup({ value: 9, disabled: true });
    expect(sel()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Reset to default" })).toBeDisabled();
  });

  it("ids follow idPrefix", () => {
    setup({ idPrefix: "add" });
    expect(sel().id).toBe("add-hour");
    expect(document.getElementById("add-hour-h")).not.toBeNull();
    expect(document.getElementById("add-hour-hint")).not.toBeNull();
    expect(document.getElementById("add-hour-err")).not.toBeNull();
  });
});
