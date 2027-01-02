import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeItem } from "./api";
import { tileView } from "./homeModel";
import { Tile } from "./Tile";
import type { TileHandlers } from "./Tile";
import type { HoldMode } from "./holdTracker";

const ME = "me@example.test";
const SAM = "sam@example.test";

function item(over: Partial<HomeItem> = {}): HomeItem {
  return {
    id: 1,
    name: "Run",
    emoji: "x",
    color: 1,
    mode: "once",
    target_kind: "none",
    target_value: null,
    daily_goal: null,
    sharing_mode: "each",
    archived: false,
    has_logs: false,
    members: [],
    today: { done: false, count: 0, day_total: 0, by: [] },
    week: null,
    ...over,
  };
}

const doneOnce = (over: Partial<HomeItem> = {}) =>
  item({ today: { done: true, count: 1, day_total: 1, by: [{ email: ME, count: 1 }] }, ...over });
const doneBySam = () =>
  item({ sharing_mode: "together", today: { done: true, count: 0, day_total: 1, by: [{ email: SAM, count: 1 }] } });

type HarnessProps = { items: HomeItem[]; tapMode?: HoldMode; logAllowed?: boolean; calls: string[] };

function Harness({ items, tapMode = "tap", logAllowed = true, calls }: HarnessProps) {
  const [open, setOpen] = useState<number | null>(null);
  const handlers: TileHandlers = {
    log: (i) => calls.push(`log ${i.id}`),
    unmark: (i) => calls.push(`unmark ${i.id}`),
    openDetails: (i) => calls.push(`details ${i.id}`),
    openMenu: (i) => {
      calls.push(`open ${i.id}`);
      setOpen(i.id);
    },
    closeMenu: (i) => {
      calls.push(`close ${i.id}`);
      setOpen((o) => (o === i.id ? null : o));
    },
  };
  return (
    <div>
      <p id="offer">offer</p>
      {items.map((i) => (
        <Tile
          key={i.id}
          item={i}
          view={tileView(i, ME)}
          tapMode={tapMode}
          logAllowed={logAllowed}
          menuOpen={open === i.id}
          handlers={handlers}
          failure={null}
          describedBy="offer"
        />
      ))}
    </div>
  );
}

const logBtn = (name: RegExp | string) => screen.getByRole("button", { name });
const tileEl = () => document.querySelector(".tile") as HTMLElement;
const classes = () => tileEl().className;
const adv = (ms: number) => act(() => void vi.advanceTimersByTime(ms));
const focused = (el: HTMLElement) => document.activeElement === el;
const DONE = /done today$/;
const moreBtn = (name = "More for Run") => screen.getByRole("button", { name });
const hasMore = (name = "More for Run") => screen.queryByRole("button", { name }) !== null;
const menuOpen = () => screen.queryByRole("menu") !== null;
const markItem = () => screen.getByRole("menuitem", { name: "Mark not done" });

function holdCircle(): Element {
  return document.querySelector(".holdfill circle") as Element;
}

describe("Tile", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("names both buttons and keeps the order log then details, never nested", () => {
    render(<Harness items={[item()]} calls={[]} />);
    const buttons = screen.getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("aria-label")).join("|")).toBe("Run, not done today, log|Run, details");
    expect(document.querySelectorAll("button button").length).toBe(0);
  });

  it("a tap logs once; Enter and Space activation logs once each", () => {
    const calls: string[] = [];
    render(<Harness items={[item()]} calls={calls} />);
    fireEvent.click(logBtn(/log$/), { detail: 1 });
    expect(calls.join("|")).toBe("log 1");
    fireEvent.keyDown(logBtn(/log$/), { key: "Enter", repeat: false });
    fireEvent.click(logBtn(/log$/), { detail: 0 });
    fireEvent.keyDown(logBtn(/log$/), { key: " ", repeat: false });
    fireEvent.click(logBtn(/log$/), { detail: 0 });
    expect(calls.length).toBe(3);
  });

  it("keydown with repeat is default-prevented; without repeat it is not", () => {
    render(<Harness items={[item()]} calls={[]} />);
    expect(fireEvent.keyDown(logBtn(/log$/), { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(logBtn(/log$/), { key: "Enter", repeat: false })).toBe(true);
  });

  it("prevents contextmenu on the tile", () => {
    render(<Harness items={[item()]} calls={[]} />);
    expect(fireEvent.contextMenu(tileEl())).toBe(false);
  });

  it("aria-disabled blocks tap and hold and points at the offer", () => {
    const calls: string[] = [];
    const { rerender } = render(<Harness items={[item()]} calls={calls} logAllowed={false} />);
    expect(logBtn(/log$/).getAttribute("aria-disabled")).toBe("true");
    expect(logBtn(/log$/).getAttribute("aria-describedby")).toBe("offer");
    fireEvent.click(logBtn(/log$/), { detail: 1 });
    expect(calls.length).toBe(0);
    rerender(<Harness items={[item()]} calls={calls} logAllowed={false} tapMode="hold" />);
    fireEvent.pointerDown(logBtn(/log$/), { button: 0, isPrimary: true });
    adv(700);
    fireEvent.pointerUp(logBtn(/log$/));
    expect(calls.length).toBe(0);
    expect(classes().includes("holding")).toBe(false);
  });

  describe("hold mode", () => {
    const press = () => fireEvent.pointerDown(logBtn(/log$/), { button: 0, isPrimary: true, clientX: 5, clientY: 5 });

    it("logs only on release after 650 ms, and the click after it logs nothing more", () => {
      const calls: string[] = [];
      render(<Harness items={[item()]} calls={calls} tapMode="hold" />);
      press();
      adv(649);
      adv(1);
      expect(calls.length).toBe(0);
      fireEvent.pointerUp(logBtn(/log$/));
      expect(calls.join("|")).toBe("log 1");
      fireEvent.click(logBtn(/log$/), { detail: 1 });
      expect(calls.length).toBe(1);
    });

    it("an early release logs nothing, shows the message for 2 s and a click(detail 1) logs nothing", () => {
      const calls: string[] = [];
      render(<Harness items={[item()]} calls={calls} tapMode="hold" />);
      press();
      adv(300);
      fireEvent.pointerUp(logBtn(/log$/));
      expect(classes().includes("holding")).toBe(false);
      expect(screen.getByText("Keep holding to log").getAttribute("aria-hidden")).toBe("true");
      fireEvent.click(logBtn(/log$/), { detail: 1 });
      expect(calls.length).toBe(0);
      adv(1999);
      expect(screen.queryByText("Keep holding to log") === null).toBe(false);
      adv(1);
      expect(screen.queryByText("Keep holding to log") === null).toBe(true);
    });

    it("a log clears the early message at once", () => {
      render(<Harness items={[item()]} calls={[]} tapMode="hold" />);
      press();
      adv(100);
      fireEvent.pointerUp(logBtn(/log$/));
      fireEvent.click(logBtn(/log$/), { detail: 0 });
      expect(screen.queryByText("Keep holding to log") === null).toBe(true);
    });

    const cancels: [string, () => void][] = [
      ["pointercancel", () => fireEvent.pointerCancel(logBtn(/log$/))],
      ["pointerleave", () => fireEvent.pointerLeave(logBtn(/log$/))],
      ["scroll", () => fireEvent.scroll(window)],
      ["11 px movement", () => fireEvent.pointerMove(logBtn(/log$/), { clientX: 5, clientY: 16 })],
    ];
    for (const [name, cancel] of cancels) {
      it(`${name} cancels: no log, holding removed, click(detail 1) logs nothing, detail 0 click still logs`, () => {
        const calls: string[] = [];
        render(<Harness items={[item()]} calls={calls} tapMode="hold" />);
        press();
        expect(classes().includes("holding")).toBe(true);
        adv(700);
        cancel();
        expect(classes().includes("holding")).toBe(false);
        fireEvent.pointerUp(logBtn(/log$/));
        fireEvent.click(logBtn(/log$/), { detail: 1 });
        expect(calls.length).toBe(0);
        fireEvent.keyDown(logBtn(/log$/), { key: "Enter", repeat: false });
        fireEvent.click(logBtn(/log$/), { detail: 0 });
        expect(calls.join("|")).toBe("log 1");
      });
    }

    it("an early release then a detail 0 click logs at once", () => {
      const calls: string[] = [];
      render(<Harness items={[item()]} calls={calls} tapMode="hold" />);
      press();
      adv(100);
      fireEvent.pointerUp(logBtn(/log$/));
      fireEvent.click(logBtn(/log$/), { detail: 0 });
      expect(calls.join("|")).toBe("log 1");
    });

    it("pointerdown adds holding and sets cx/cy; completion removes it; tap mode never adds it", () => {
      const { rerender } = render(<Harness items={[item()]} calls={[]} tapMode="hold" />);
      press();
      expect(classes().includes("holding")).toBe(true);
      expect(holdCircle().getAttribute("cx")).toBe("50");
      expect(holdCircle().getAttribute("r")).toBe("142");
      adv(700);
      fireEvent.pointerUp(logBtn(/log$/));
      expect(classes().includes("holding")).toBe(false);
      rerender(<Harness items={[item()]} calls={[]} tapMode="tap" />);
      press();
      expect(classes().includes("holding")).toBe(false);
    });

    it("the fill origin is the press point as a percentage of the log button", () => {
      const rect = { left: 10, top: 20, width: 200, height: 100 } as DOMRect;
      const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
      try {
        render(<Harness items={[item()]} calls={[]} tapMode="hold" />);
        fireEvent.pointerDown(logBtn(/log$/), { button: 0, isPrimary: true, clientX: 60, clientY: 45 });
        expect(`${holdCircle().getAttribute("cx")},${holdCircle().getAttribute("cy")}`).toBe("25,25");
      } finally {
        spy.mockRestore();
      }
    });

    it("a tap mode change cancels a hold", () => {
      const { rerender } = render(<Harness items={[item()]} calls={[]} tapMode="hold" />);
      press();
      rerender(<Harness items={[item()]} calls={[]} tapMode="tap" />);
      expect(classes().includes("holding")).toBe(false);
    });

    it("unmounting mid-hold clears the fill timer and leaves no tile", () => {
      const { unmount } = render(<Harness items={[item()]} calls={[]} tapMode="hold" />);
      press();
      expect(vi.getTimerCount()).toBe(1);
      unmount();
      expect(vi.getTimerCount()).toBe(0);
      expect(document.querySelectorAll(".tile").length).toBe(0);
    });

    it("never starts on a non-primary button", () => {
      render(<Harness items={[item()]} calls={[]} tapMode="hold" />);
      fireEvent.pointerDown(logBtn(/log$/), { button: 2, isPrimary: true });
      expect(classes().includes("holding")).toBe(false);
    });

    it("an early release on a done tile does nothing; a full hold only shakes", () => {
      const calls: string[] = [];
      render(<Harness items={[doneOnce()]} calls={calls} tapMode="hold" />);
      const b = logBtn(DONE);
      fireEvent.pointerDown(b, { button: 0, isPrimary: true });
      adv(200);
      fireEvent.pointerUp(b);
      expect(classes().includes("shake")).toBe(false);
      fireEvent.pointerDown(b, { button: 0, isPrimary: true });
      adv(700);
      fireEvent.pointerUp(b);
      expect(classes().includes("shake")).toBe(true);
      expect(calls.length).toBe(0);
      expect(screen.queryByRole("menu") === null).toBe(true);
    });
  });

  describe("done tiles and the more menu", () => {
    it("shows the more button only on a done once tile", () => {
      const counts = item({ mode: "counts", today: { done: true, count: 3, day_total: 3, by: [{ email: ME, count: 3 }] } });
      const { unmount } = render(<Harness items={[item()]} calls={[]} />);
      expect(hasMore()).toBe(false);
      unmount();
      const second = render(<Harness items={[counts]} calls={[]} />);
      expect(hasMore()).toBe(false);
      second.unmount();
      render(<Harness items={[doneOnce()]} calls={[]} />);
      expect(hasMore()).toBe(true);
    });

    it("names the more button, marks it as a menu button and keeps it between the log and details buttons", () => {
      render(<Harness items={[doneOnce()]} calls={[]} />);
      expect(moreBtn().getAttribute("aria-haspopup")).toBe("menu");
      expect(moreBtn().getAttribute("aria-expanded")).toBe("false");
      const names = screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"));
      expect(names.join("|")).toBe("Run, done today|Run, details|More for Run");
      expect(document.querySelectorAll("button button").length).toBe(0);
    });

    it("a tap on a done once tile only shakes: no menu, no write, no message", () => {
      const calls: string[] = [];
      render(<Harness items={[doneOnce()]} calls={calls} />);
      fireEvent.click(logBtn(DONE), { detail: 1 });
      expect(calls.length).toBe(0);
      expect(classes().includes("shake")).toBe(true);
      expect(classes().includes("pop")).toBe(false);
      expect(menuOpen()).toBe(false);
      expect(document.querySelectorAll(".msg").length).toBe(0);
      adv(600);
      expect(classes().includes("shake")).toBe(false);
    });

    it("the more button opens the menu with focus on Mark not done and the details button stays", () => {
      const calls: string[] = [];
      render(<Harness items={[doneOnce()]} calls={calls} />);
      fireEvent.click(moreBtn());
      expect(calls.join("|")).toBe("open 1");
      expect(moreBtn().getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByRole("menu").getAttribute("aria-label")).toBe("More for Run");
      expect(focused(markItem())).toBe(true);
      expect(hasMore("Run, details")).toBe(true);
    });

    it("Escape closes the menu with focus back on the more button", () => {
      render(<Harness items={[doneOnce()]} calls={[]} />);
      fireEvent.click(moreBtn());
      fireEvent.keyDown(markItem(), { key: "Escape" });
      expect(menuOpen()).toBe(false);
      expect(focused(moreBtn())).toBe(true);
      expect(moreBtn().getAttribute("aria-expanded")).toBe("false");
    });

    it("a press outside closes it and leaves focus alone; a press inside the menu or on the button does not close it", () => {
      render(<Harness items={[doneOnce()]} calls={[]} />);
      fireEvent.click(moreBtn());
      fireEvent.pointerDown(markItem());
      fireEvent.pointerDown(moreBtn());
      expect(menuOpen()).toBe(true);
      expect(focused(markItem())).toBe(true);
      fireEvent.pointerDown(document.body);
      expect(menuOpen()).toBe(false);
      expect(focused(moreBtn())).toBe(false);
    });

    it("Escape with focus elsewhere closes the menu without taking focus", () => {
      render(<Harness items={[doneOnce()]} calls={[]} />);
      fireEvent.click(moreBtn());
      logBtn(DONE).focus();
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(menuOpen()).toBe(false);
      expect(focused(logBtn(DONE))).toBe(true);
    });

    it("renders the menu outside the clipped tile box, as its sibling", () => {
      render(<Harness items={[doneOnce()]} calls={[]} />);
      fireEvent.click(moreBtn());
      expect(document.querySelectorAll(".tile [role=menu]").length).toBe(0);
      expect(screen.getByRole("menu").previousElementSibling?.className.includes("tile") ?? false).toBe(true);
    });

    it("the more button toggles: a second press closes with focus on it", () => {
      render(<Harness items={[doneOnce()]} calls={[]} />);
      fireEvent.click(moreBtn());
      fireEvent.click(moreBtn());
      expect(menuOpen()).toBe(false);
      expect(focused(moreBtn())).toBe(true);
    });

    it("arrow keys, Home and End keep focus on the one item; Tab closes the menu", () => {
      render(<Harness items={[doneOnce()]} calls={[]} />);
      fireEvent.click(moreBtn());
      for (const key of ["ArrowDown", "ArrowUp", "Home", "End"]) {
        expect(fireEvent.keyDown(markItem(), { key }), key).toBe(false);
        expect(focused(markItem()), key).toBe(true);
      }
      fireEvent.keyDown(markItem(), { key: "Tab" });
      expect(menuOpen()).toBe(false);
      expect(focused(moreBtn())).toBe(true);
    });

    it("choosing Mark not done calls unmark once, closes the menu and puts focus on the log button", () => {
      const calls: string[] = [];
      render(<Harness items={[doneOnce()]} calls={calls} />);
      fireEvent.click(moreBtn());
      fireEvent.click(markItem());
      expect(calls.filter((c) => c === "unmark 1").length).toBe(1);
      expect(menuOpen()).toBe(false);
      expect(focused(logBtn(DONE))).toBe(true);
    });

    it("a Together tile done only by another member has the same menu and unmark", () => {
      const calls: string[] = [];
      render(<Harness items={[doneBySam()]} calls={calls} />);
      expect(logBtn(/done today by sam$/).getAttribute("aria-label")).toBe("Run, done today by sam");
      fireEvent.click(moreBtn());
      fireEvent.click(markItem());
      expect(calls.join("|")).toBe("open 1|unmark 1|close 1");
    });

    it("opening a second tile's menu closes the first and focus lands on the second's item", () => {
      render(<Harness items={[doneOnce(), doneOnce({ id: 2, name: "Read" })]} calls={[]} />);
      fireEvent.click(moreBtn());
      fireEvent.click(moreBtn("More for Read"));
      expect(screen.getAllByRole("menu").length).toBe(1);
      expect(screen.getByRole("menu").getAttribute("aria-label")).toBe("More for Read");
      expect(focused(markItem())).toBe(true);
    });

    it("a rerender to not done while the menu has focus closes it with focus on the log button", () => {
      const { rerender } = render(<Harness items={[doneOnce()]} calls={[]} />);
      fireEvent.click(moreBtn());
      rerender(<Harness items={[item()]} calls={[]} />);
      expect(menuOpen()).toBe(false);
      expect(hasMore()).toBe(false);
      expect(focused(logBtn(/log$/))).toBe(true);
    });

    it("while the offer disables taps the more button is aria-disabled, points at the offer and opens nothing", () => {
      const calls: string[] = [];
      render(<Harness items={[doneOnce()]} calls={calls} logAllowed={false} />);
      expect(moreBtn().getAttribute("aria-disabled")).toBe("true");
      expect(moreBtn().getAttribute("aria-describedby")).toBe("offer");
      fireEvent.click(moreBtn());
      expect(calls.length).toBe(0);
      expect(menuOpen()).toBe(false);
    });

    it("an open menu closes when the offer appears, with focus on the disabled more button", () => {
      const { rerender } = render(<Harness items={[doneOnce()]} calls={[]} />);
      fireEvent.click(moreBtn());
      rerender(<Harness items={[doneOnce()]} calls={[]} logAllowed={false} />);
      expect(menuOpen()).toBe(false);
      expect(focused(moreBtn())).toBe(true);
    });

    it("opens downward by default and upward when it would run into the bottom of the viewport", () => {
      const { unmount } = render(<Harness items={[doneOnce()]} calls={[]} />);
      fireEvent.click(moreBtn());
      expect(screen.getByRole("menu").className).toBe("menu");
      unmount();
      const rect = { bottom: window.innerHeight - 10, top: 0, left: 0, right: 0, width: 0, height: 0 } as DOMRect;
      const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
      try {
        render(<Harness items={[doneOnce()]} calls={[]} />);
        fireEvent.click(moreBtn());
        expect(screen.getByRole("menu").className).toBe("menu up");
      } finally {
        spy.mockRestore();
      }
    });

    it("measures against the tab bar only while it is the fixed bottom bar", () => {
      const nav = document.createElement("nav");
      nav.className = "tabs";
      document.body.appendChild(nav);
      const btnBottom = window.innerHeight - 100;
      const rectOf = (el: HTMLElement) =>
        ({ bottom: el.tagName === "NAV" ? window.innerHeight : btnBottom, top: el.tagName === "NAV" ? window.innerHeight - 60 : 0 }) as DOMRect;
      const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        return rectOf(this);
      });
      try {
        const first = render(<Harness items={[doneOnce()]} calls={[]} />);
        fireEvent.click(moreBtn());
        expect(screen.getByRole("menu").className).toBe("menu");
        first.unmount();
        nav.style.position = "fixed";
        render(<Harness items={[doneOnce()]} calls={[]} />);
        fireEvent.click(moreBtn());
        expect(screen.getByRole("menu").className).toBe("menu up");
      } finally {
        spy.mockRestore();
        nav.remove();
      }
    });
  });

  describe("counts tiles", () => {
    const counts = (over: Partial<HomeItem> = {}) =>
      item({ mode: "counts", today: { done: true, count: 3, day_total: 3, by: [{ email: ME, count: 3 }] }, ...over });

    it("logs every tap, never shakes, shows no more button and opens no menu", () => {
      const calls: string[] = [];
      render(<Harness items={[counts({ daily_goal: 3 })]} calls={calls} />);
      fireEvent.click(logBtn(/add 1$/), { detail: 1 });
      fireEvent.click(logBtn(/add 1$/), { detail: 1 });
      expect(calls.join("|")).toBe("log 1|log 1");
      expect(classes().includes("shake")).toBe(false);
      expect(menuOpen() || hasMore()).toBe(false);
    });

    it("renders the count and sub text with a daily goal, and no count on a once item", () => {
      const { unmount } = render(<Harness items={[counts({ daily_goal: 5 })]} calls={[]} />);
      expect(document.querySelector(".count")?.textContent).toBe("3");
      expect(document.querySelector(".sub")?.textContent).toBe("of 5 today");
      unmount();
      render(<Harness items={[item()]} calls={[]} />);
      expect(document.querySelector(".count") === null).toBe(true);
    });

    it("two taps 900 ms apart: the second removes and re-adds pop/burst, which last until 1 s after it", () => {
      render(<Harness items={[counts()]} calls={[]} />);
      const obs = new MutationObserver(() => undefined);
      obs.observe(tileEl(), { attributes: true, attributeFilter: ["class"], attributeOldValue: true });
      const had = () => obs.takeRecords().map((r) => String((r.oldValue ?? "").includes("pop")));
      fireEvent.click(logBtn(/add 1$/), { detail: 1 });
      expect(had().join("|")).toBe("false");
      adv(900);
      expect(classes().includes("pop") && classes().includes("burst")).toBe(true);
      fireEvent.click(logBtn(/add 1$/), { detail: 1 });
      expect(had().join("|")).toBe("true|false");
      adv(999);
      expect(classes().includes("pop") && classes().includes("burst")).toBe(true);
      adv(1);
      expect(classes().includes("pop") || classes().includes("burst")).toBe(false);
      obs.disconnect();
    });
  });

  it("a once log plays pop and burst right away and the fallback timer removes them", () => {
    render(<Harness items={[item()]} calls={[]} />);
    fireEvent.click(logBtn(/log$/), { detail: 1 });
    expect(classes().includes("pop") && classes().includes("burst")).toBe(true);
    adv(1000);
    expect(classes().includes("pop") || classes().includes("burst")).toBe(false);
  });

  it("the ring's stroke-dashoffset follows weekly progress and the ring is aria-hidden", () => {
    render(<Harness items={[item({ week: { start: "2027-01-03", progress: 1, target: 4 } })]} calls={[]} />);
    expect(document.querySelector(".ring-fg")?.getAttribute("stroke-dashoffset")).toBe("84.82");
    expect(document.querySelector(".ring-fg")?.getAttribute("stroke-dasharray")).toBe("113.1");
    expect(document.querySelector(".ring")?.getAttribute("aria-hidden")).toBe("true");
    expect(logBtn(/1 of 4 this week/).getAttribute("aria-label")).toBe("Run, not done today, 1 of 4 this week, log");
  });

  it("eight particles, all aria-hidden", () => {
    render(<Harness items={[item()]} calls={[]} />);
    expect(document.querySelectorAll(".particle[aria-hidden=true]").length).toBe(8);
  });

  it("the details button reports the item", () => {
    const calls: string[] = [];
    render(<Harness items={[item()]} calls={calls} />);
    fireEvent.click(screen.getByRole("button", { name: "Run, details" }));
    expect(calls.join("|")).toBe("details 1");
  });
});
