import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IncomingBatch, IncomingItem } from "./api";
import { IncomingReview } from "./IncomingReview";

afterEach(() => {
  vi.restoreAllMocks();
});

function items(n: number): IncomingItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    name: `Person ${i + 1}`,
    month: 3,
    day: 9,
    year: 1990,
    yearly: true,
    kind_name: "Birthday",
  }));
}

function batch(n: number, over: Partial<IncomingBatch> = {}): IncomingBatch {
  return { id: 7, sender_email: "alex@example.test", link: false, created_at: "2026-12-24T12:00:00", items: items(n), ...over };
}

type Opts = {
  batch?: IncomingBatch;
  busy?: boolean;
  room?: number | null;
  capError?: boolean;
  errorText?: string | null;
};

function setup(o: Opts = {}) {
  const fns = { onAdd: vi.fn(), onDecline: vi.fn(), onClose: vi.fn() };
  const ui = (p: Opts) => (
    <IncomingReview
      batch={p.batch ?? batch(7)}
      busy={p.busy ?? false}
      room={p.room ?? null}
      capError={p.capError ?? false}
      errorText={p.errorText ?? null}
      {...fns}
    />
  );
  const user = userEvent.setup();
  const r = render(ui(o));
  return { user, ...fns, rerender: (p: Opts) => r.rerender(ui(p)), unmount: r.unmount, ui };
}

function btn(name: string): HTMLElement {
  return screen.getByRole("button", { name });
}

function disabled(el: HTMLElement): boolean {
  return el.getAttribute("aria-disabled") === "true";
}

function describedBy(el: HTMLElement): string[] {
  return (el.getAttribute("aria-describedby") ?? "").split(" ").filter((s) => s !== "");
}

describe("IncomingReview", () => {
  it("starts with every item checked and announces the count", () => {
    setup();
    expect(screen.getByRole("status").textContent).toBe("7 of 7 checked");
    expect(screen.getAllByRole("checkbox").every((c) => (c as HTMLInputElement).checked)).toBe(true);
    expect(btn("Add 7").textContent).toBe("Add 7");
  });

  it("focuses the heading on mount", () => {
    setup();
    expect(document.activeElement === screen.getByRole("heading", { level: 3 })).toBe(true);
  });

  it("brings the review to the top of the screen on mount without a second heading scroll", () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    setup();
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.calls[0]?.[0]?.block).toBe("start");
    expect(document.getElementById("review-7")?.contains(scroll.mock.contexts[0] as Node)).toBe(true);
  });

  it("keeps Check all and Uncheck all together in one wrapper so they never split across rows", () => {
    setup();
    const wrap = btn("Check all").parentElement;
    expect(wrap?.className).toBe("checkbtns");
    expect(wrap === btn("Uncheck all").parentElement).toBe(true);
  });

  it("Uncheck all disables Add with its reason, keeps Decline all, and Check all restores", async () => {
    const { user, onDecline } = setup();
    expect(disabled(btn("Check all"))).toBe(true);
    await user.click(btn("Uncheck all"));
    expect(screen.getByRole("status").textContent).toBe("0 of 7 checked");
    expect(disabled(btn("Uncheck all"))).toBe(true);
    const add = btn("Add 0");
    expect(disabled(add)).toBe(true);
    expect(describedBy(add)).toContain("review-why-7");
    expect(document.getElementById("review-why-7")?.textContent).toBe("Check at least one date to add.");
    expect(disabled(btn("Decline all"))).toBe(false);
    await user.click(btn("Decline all"));
    expect(onDecline).toHaveBeenCalledTimes(1);
    await user.click(btn("Check all"));
    expect(screen.getByRole("status").textContent).toBe("7 of 7 checked");
    expect(disabled(btn("Add 7"))).toBe(false);
  });

  it("toggling one row updates the count and Add passes the checked ids in order", async () => {
    const { user, onAdd } = setup();
    await user.click(screen.getByRole("checkbox", { name: "Person 2" }));
    expect(screen.getByRole("status").textContent).toBe("6 of 7 checked");
    await user.click(btn("Add 6"));
    expect(onAdd).toHaveBeenCalledWith([1, 3, 4, 5, 6, 7]);
  });

  it("gates Add above room, shows the cap text in the alert, and keeps focus on Add", async () => {
    const { user, onAdd } = setup({ room: 3, capError: true });
    const add = btn("Add 7");
    expect(disabled(add)).toBe(true);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("You have room for 3 more dates. Uncheck some, or remove dates first.");
    expect(describedBy(add)).toContain("review-cap-7");
    add.focus();
    await user.click(add);
    expect(onAdd).not.toHaveBeenCalled();
    expect(document.activeElement === add).toBe(true);
  });

  it("states the reason when checked exceeds a known room even without a fresh 409", () => {
    setup({ room: 3, capError: false });
    const add = btn("Add 7");
    expect(disabled(add)).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe(
      "You have room for 3 more dates. Uncheck some, or remove dates first.",
    );
    expect(describedBy(add)).toContain("review-cap-7");
  });

  it("reads one date singular and room 0 as no room", () => {
    const one = setup({ room: 1, capError: true });
    expect(screen.getByRole("alert").textContent).toBe(
      "You have room for 1 more date. Uncheck some, or remove dates first.",
    );
    one.unmount();
    setup({ room: 0, capError: true });
    expect(screen.getByRole("alert").textContent).toBe("You have no room for more dates. Remove dates first.");
  });

  it("room null shows the generic text and does not gate Add", () => {
    setup({ room: null, capError: true });
    expect(screen.getByRole("alert").textContent).toBe(
      "You don't have room for all of these. Uncheck some, or remove dates first.",
    );
    expect(disabled(btn("Add 7"))).toBe(false);
  });

  it("keeps the cap text when checks drop back under room and re-enables Add", async () => {
    const { user } = setup({ room: 5, capError: true });
    expect(disabled(btn("Add 7"))).toBe(true);
    await user.click(screen.getByRole("checkbox", { name: "Person 1" }));
    await user.click(screen.getByRole("checkbox", { name: "Person 2" }));
    expect(screen.getByRole("alert").textContent).toBe(
      "You have room for 5 more dates. Uncheck some, or remove dates first.",
    );
    expect(disabled(btn("Add 5"))).toBe(false);
  });

  it("shows errorText in the alert, linked from Add, and the cap text wins when both are set", () => {
    const first = setup({ errorText: "Something went wrong." });
    expect(screen.getByRole("alert").textContent).toBe("Something went wrong.");
    expect(describedBy(btn("Add 7"))).toContain("review-cap-7");
    first.unmount();
    setup({ errorText: "Something went wrong.", capError: true, room: 2 });
    expect(screen.getByRole("alert").textContent).toBe(
      "You have room for 2 more dates. Uncheck some, or remove dates first.",
    );
  });

  it("orders Decline all, Not now, Add with Decline all secondary and Add alone on the next row", () => {
    setup();
    const names = screen
      .getAllByRole("button")
      .map((b) => b.textContent)
      .filter((t) => t === "Decline all" || t === "Not now" || t === "Add 7");
    expect(names.join("|")).toBe("Decline all|Not now|Add 7");
    const decline = btn("Decline all");
    expect(decline.className).toBe("secondary");
    expect(decline.parentElement === btn("Not now").parentElement).toBe(true);
    expect(decline.parentElement === btn("Add 7").parentElement).toBe(false);
  });

  it("ignores Add, Decline all and Not now while busy", async () => {
    const { user, onAdd, onDecline, onClose } = setup({ busy: true });
    for (const name of ["Adding…", "Decline all", "Not now"]) {
      expect(disabled(btn(name)), name).toBe(true);
      await user.click(btn(name));
      await user.click(btn(name));
    }
    await user.keyboard("{Escape}");
    expect(onAdd).not.toHaveBeenCalled();
    expect(onDecline).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on Not now and on Escape keydown", async () => {
    const { user, onClose } = setup();
    await user.click(btn("Not now"));
    expect(onClose).toHaveBeenCalledTimes(1);
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("resets to all checked after unmount and remount", async () => {
    const first = setup();
    await first.user.click(btn("Uncheck all"));
    first.unmount();
    setup();
    expect(screen.getByRole("status").textContent).toBe("7 of 7 checked");
  });

  it("renders a 500-item batch", () => {
    setup({ batch: batch(500) });
    expect(screen.getAllByRole("checkbox").length).toBe(500);
    expect(screen.getByRole("status").textContent).toBe("500 of 500 checked");
  });

  it("writes the contract strings", () => {
    const plain = setup();
    expect(document.querySelector(".hint")?.textContent).toBe(
      "Sent Dec 24. Uncheck any you don't want, then add the rest.",
    );
    expect(document.querySelector("div.review")?.id).toBe("review-7");
    plain.unmount();
    setup({ batch: batch(1, { link: true }) });
    expect(document.querySelector(".hint")?.textContent).toBe(
      "Sent Dec 24 · linked. Uncheck any you don't want, then add the rest. Notes and gift ideas they mark shared stay visible to both of you.",
    );
  });

  it("words each item's date from its year and yearly flag", () => {
    const list: IncomingItem[] = [
      { id: 1, name: "A", month: 3, day: 9, year: 1990, yearly: true, kind_name: "Birthday" },
      { id: 2, name: "B", month: 12, day: 1, year: null, yearly: true, kind_name: "Birthday" },
      { id: 3, name: "C", month: 7, day: 4, year: 2026, yearly: false, kind_name: "Trip" },
    ];
    setup({ batch: batch(0, { items: list }) });
    const metas = list.map((i) => document.getElementById(`review-7-meta-${i.id}`)?.textContent);
    expect(metas.join("|")).toBe("Birthday Mar 9, 1990|Birthday Dec 1 · no year|Trip Jul 4, 2026 · one-off");
  });
});
