import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import type { ColorScheme } from "./api";
import { TINT_NAMES } from "./colors";
import { TintPicker } from "./TintPicker";

function Harness({ scheme, initial = 0 }: { scheme: ColorScheme; initial?: number }) {
  const [v, setV] = useState(initial);
  return (
    <div>
      <TintPicker value={v} onChange={setV} name="tint" scheme={scheme} />
      <span data-testid="v">{String(v)}</span>
    </div>
  );
}

describe("TintPicker", () => {
  it("exposes six radios named per scheme in a Colour group", () => {
    const { rerender } = render(<Harness scheme="confetti" />);
    expect(screen.getByRole("radiogroup", { name: "Colour" }) === null).toBe(false);
    expect(screen.getAllByRole("radio").length).toBe(6);
    expect(screen.getByRole("radio", { name: "Peach" }) === null).toBe(false);
    rerender(<Harness scheme="candle" />);
    expect(screen.queryByRole("radio", { name: "Peach" }) === null).toBe(true);
    expect(screen.getByRole("radio", { name: "Mist" }) === null).toBe(false);
  });

  it.each(["confetti", "frosting", "candle"] as const)("names all six radios in table order: %s", (s) => {
    render(<Harness scheme={s} />);
    expect(new Set(TINT_NAMES[s]).size).toBe(6);
    const labels = screen.getAllByRole("radio").map((r) => r.closest("label")?.textContent ?? "");
    expect(labels.join(",")).toBe(TINT_NAMES[s].map((n, i) => (i === 0 ? `✓${n}` : n)).join(","));
  });

  it("gives each swatch its item colour class cN and never an inline style", () => {
    render(<Harness scheme="confetti" />);
    const swatches = Array.from(document.querySelectorAll(".swatches .sw"));
    expect(swatches.length).toBe(6);
    swatches.forEach((sw, i) => {
      expect(sw.classList.contains(`c${i}`)).toBe(true);
      expect(sw.hasAttribute("style")).toBe(false);
    });
  });

  it("marks the checked label with class on and a check glyph, and arrow keys change the value", async () => {
    const user = userEvent.setup();
    render(<Harness scheme="frosting" initial={1} />);
    const rose = screen.getByRole("radio", { name: "Rose" });
    expect((rose as HTMLInputElement).checked).toBe(true);
    expect(rose.closest("label")?.className).toBe("on");
    expect(rose.closest("label")?.textContent).toBe("✓Rose");
    expect(screen.getAllByRole("radio").filter((r) => r.closest("label")?.className === "on").length).toBe(1);
    rose.focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByTestId("v").textContent).toBe("2");
    expect(screen.getByRole("radio", { name: "Seafoam" }).closest("label")?.className).toBe("on");
  });
});
