// One home tile: sibling buttons (log, details, and on a done once tile the more button), tap or press-and-hold activation,
// the floating Mark not done menu and the class timing of the pop / burst / shake animations. The CSS owns the motion; this
// file only adds and removes classes. The menu is a sibling of the tile box (which clips its overflow) and floats over the
// grid, so no tile or row changes height when it opens.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import { flushSync } from "react-dom";
import type { HomeItem } from "./api";
import { HoldTracker } from "./holdTracker";
import type { HoldMode } from "./holdTracker";
import type { TileView } from "./homeModel";
import { systemClock, systemTimers } from "./writeQueue";

export interface TileHandlers {
  log(item: HomeItem): void;
  unmark(item: HomeItem): void;
  openDetails(item: HomeItem): void;
  openMenu(item: HomeItem): void;
  closeMenu(item: HomeItem): void;
}

export type TileProps = {
  item: HomeItem;
  view: TileView;
  tapMode: HoldMode;
  logAllowed: boolean;
  menuOpen: boolean;
  handlers: TileHandlers;
  failure: string | null;
  describedBy?: string;
};

const RING_LENGTH = 113.1;
const FEEDBACK_MS = 1000;
const SHAKE_MS = 600;
const EARLY_MS = 2000;
const EARLY_TEXT = "Keep holding to log";
// The menu's height with slack (the CSS menu is about 54px: one 44px item, 4px padding each side and a 1px border), used to
// decide whether it fits below the more button.
const MENU_HEIGHT_PX = 64;

type Fx = { pop: boolean; burst: boolean; shake: boolean };
const NO_FX: Fx = { pop: false, burst: false, shake: false };

function ringOffset(progress: number, target: number): string {
  const frac = target > 0 ? Math.min(progress, target) / target : 0;
  return String(Number((RING_LENGTH * (1 - frac)).toFixed(2)));
}

// holdOrigin turns a press point into the 0-100 box of the hold fill (the log button's rect); 50/50 without a usable rect.
function holdOrigin(rect: DOMRect | undefined, x: number, y: number): { x: number; y: number } {
  if (rect === undefined || rect.width === 0 || rect.height === 0) {
    return { x: 50, y: 50 };
  }
  return { x: ((x - rect.left) / rect.width) * 100, y: ((y - rect.top) / rect.height) * 100 };
}

// bottomLimit is the top of the tab bar while it is the fixed bottom bar (on wide screens it is the static header nav), else
// the viewport height.
function bottomLimit(): number {
  const tabs = document.querySelector("nav.tabs");
  if (tabs === null || getComputedStyle(tabs).position !== "fixed") {
    return window.innerHeight;
  }
  const top = tabs.getBoundingClientRect().top;
  return top > 0 ? top : window.innerHeight;
}

// insideAny: the node is one of the elements or inside one.
function insideAny(target: EventTarget | null, els: (HTMLElement | null)[]): boolean {
  return target instanceof Node && els.some((el) => el !== null && el.contains(target));
}

// opensUpward: the menu would run into the tab bar (or the viewport edge) below the more button, so it opens above it.
function opensUpward(buttonBottom: number, limit: number): boolean {
  return buttonBottom + MENU_HEIGHT_PX > limit;
}

export function Tile({ item, view, tapMode, logAllowed, menuOpen, handlers, failure, describedBy }: TileProps) {
  const tileRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLButtonElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRef = useRef<HTMLButtonElement>(null);
  const feedbackTimer = useRef<number | null>(null);
  const shakeTimer = useRef<number | null>(null);
  const earlyTimer = useRef<number | null>(null);
  const [fx, setFx] = useState<Fx>(NO_FX);
  const [hold, setHold] = useState<{ x: number; y: number } | null>(null);
  const [early, setEarly] = useState(false);
  const [upward, setUpward] = useState(false);
  // Only a done once tile has a menu: a counts tile's tap always adds one.
  const hasMenu = item.mode === "once" && view.done;

  const activateRef = useRef<() => void>(() => undefined);

  const [tracker] = useState(
    () =>
      new HoldTracker(
        {
          timers: systemTimers,
          clock: systemClock,
          sink: {
            progress: (started, x, y) => {
              if (!started) {
                setHold(null);
                return;
              }
              setHold(holdOrigin(logRef.current?.getBoundingClientRect(), x, y));
            },
            complete: () => activateRef.current(),
            cancelled: (isEarly) => {
              if (isEarly) {
                showEarly();
              }
            },
          },
        },
        tapMode,
      ),
  );

  function clearTimer(ref: { current: number | null }): void {
    if (ref.current !== null) {
      systemTimers.clear(ref.current);
      ref.current = null;
    }
  }

  function showEarly(): void {
    clearTimer(earlyTimer);
    setEarly(true);
    earlyTimer.current = systemTimers.set(() => {
      earlyTimer.current = null;
      setEarly(false);
    }, EARLY_MS);
  }

  function clearEarly(): void {
    clearTimer(earlyTimer);
    setEarly(false);
  }

  // restart replays an animation in full: drop the classes, force a reflow, add them back, and re-arm the one timer.
  function restart(keys: (keyof Fx)[], ms: number, timer: { current: number | null }): void {
    clearTimer(timer);
    flushSync(() => setFx((f) => ({ ...f, ...Object.fromEntries(keys.map((k) => [k, false])) })));
    void tileRef.current?.offsetWidth;
    flushSync(() => setFx((f) => ({ ...f, ...Object.fromEntries(keys.map((k) => [k, true])) })));
    timer.current = systemTimers.set(() => {
      timer.current = null;
      setFx((f) => ({ ...f, ...Object.fromEntries(keys.map((k) => [k, false])) }));
    }, ms);
  }

  // A tap on an already-done once tile only shakes; Mark not done lives in the more menu.
  function activate(): void {
    if (!logAllowed) {
      return;
    }
    if (item.mode === "counts" || !view.done) {
      clearEarly();
      restart(["pop", "burst"], FEEDBACK_MS, feedbackTimer);
      handlers.log(item);
      return;
    }
    restart(["shake"], SHAKE_MS, shakeTimer);
  }
  activateRef.current = activate;

  useEffect(() => {
    tracker.setMode(tapMode);
  }, [tracker, tapMode]);

  useEffect(() => {
    const onScroll = () => tracker.scroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      tracker.dispose();
    };
  }, [tracker]);

  useEffect(
    () => () => {
      clearTimer(feedbackTimer);
      clearTimer(shakeTimer);
      clearTimer(earlyTimer);
    },
    [],
  );

  // Opening picks the side with room and moves focus to the one item, before paint so the menu never jumps.
  useLayoutEffect(() => {
    if (!menuOpen) {
      return;
    }
    const rect = moreRef.current?.getBoundingClientRect();
    setUpward(rect === undefined ? false : opensUpward(rect.bottom, bottomLimit()));
    itemRef.current?.focus();
  }, [menuOpen]);

  // Escape closes the menu (focus back on the more button when it was in the menu); a press outside the menu and its button
  // just closes it. The listeners delegate to named functions; they are re-bound every render so they never see stale props.
  useEffect(() => {
    if (!menuOpen) {
      return;
    }
    const onKey = (e: globalThis.KeyboardEvent) => escapePressed(e.key);
    const onPress = (e: globalThis.PointerEvent) => pressed(e.target);
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPress);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPress);
    };
  });

  // A refresh that shows the item not done (no more button) or an unanswered time zone offer makes the menu stale: close it,
  // keeping focus on the tile.
  useEffect(() => {
    if (menuOpen && (!hasMenu || !logAllowed)) {
      if (menuRef.current?.contains(document.activeElement)) {
        (hasMenu ? moreRef : logRef).current?.focus();
      }
      handlers.closeMenu(item);
    }
  }, [menuOpen, hasMenu, logAllowed, handlers, item]);

  function escapePressed(key: string): void {
    if (key !== "Escape") {
      return;
    }
    if (insideAny(document.activeElement, [menuRef.current, moreRef.current])) {
      closeAndFocus();
      return;
    }
    handlers.closeMenu(item);
  }

  function pressed(target: EventTarget | null): void {
    if (!insideAny(target, [menuRef.current, moreRef.current])) {
      handlers.closeMenu(item);
    }
  }

  function closeAndFocus(): void {
    handlers.closeMenu(item);
    moreRef.current?.focus();
  }

  // The tile reads not done at once, so the more button goes with it: focus lands on the log button.
  function markNotDone(): void {
    handlers.unmark(item);
    handlers.closeMenu(item);
    logRef.current?.focus();
  }

  // A one-item menu: the arrow keys and Home/End keep focus on the item; Tab leaves and closes it.
  function onMenuKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if (e.key === "Tab") {
      // Focus leaves from the more button, so the browser's Tab (or Shift+Tab) starts from a node that stays mounted.
      moreRef.current?.focus();
      handlers.closeMenu(item);
      return;
    }
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      itemRef.current?.focus();
    }
  }

  function onMoreClick(): void {
    if (!logAllowed) {
      return;
    }
    if (menuOpen) {
      closeAndFocus();
      return;
    }
    handlers.openMenu(item);
  }

  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>): void {
    if (e.repeat) {
      e.preventDefault();
      return;
    }
    tracker.keyDown();
  }

  function onPointerDown(e: PointerEvent<HTMLButtonElement>): void {
    if (!logAllowed) {
      return;
    }
    tracker.pointerDown(e);
  }

  function onClick(e: { detail: number }): void {
    if (tracker.click(e.detail)) {
      activate();
    }
  }

  const classes = ["tile", `c${item.color}`];
  if (view.done) {
    classes.push("done");
  }
  if (hasMenu) {
    classes.push("hasmenu");
  }
  if (hold !== null) {
    classes.push("holding");
  }
  if (fx.pop) {
    classes.push("pop");
  }
  if (fx.burst) {
    classes.push("burst");
  }
  if (fx.shake) {
    classes.push("shake");
  }

  return (
    <>
      <div ref={tileRef} className={classes.join(" ")} onContextMenu={(e) => e.preventDefault()}>
        <button
          ref={logRef}
          type="button"
          className="log"
          aria-label={view.logName}
          aria-disabled={logAllowed ? undefined : "true"}
          aria-describedby={logAllowed ? undefined : describedBy}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={(e) => tracker.pointerMove(e.clientX, e.clientY)}
          onPointerUp={() => tracker.pointerUp()}
          onPointerCancel={() => tracker.pointerCancel()}
          onPointerLeave={() => tracker.pointerLeave()}
          onClick={onClick}
        >
          <span className="emo">{item.emoji}</span>
          <span className="name">{item.name}</span>
          {view.count !== null && <span className="count">{view.count}</span>}
          <span className="sub">{view.sub}</span>
          {view.ring !== null && (
            <span className="ring" aria-hidden="true">
              <svg viewBox="0 0 44 44">
                <circle className="ring-bg" cx="22" cy="22" r="18" />
                <circle
                  className="ring-fg"
                  cx="22"
                  cy="22"
                  r="18"
                  strokeDasharray={RING_LENGTH}
                  strokeDashoffset={ringOffset(view.ring.progress, view.ring.target)}
                />
              </svg>
            </span>
          )}
          <span className="check" aria-hidden="true">
            ✓
          </span>
          {/* r is 142 of a 100 x 100 box, so scale(1) covers the tile from any press point. */}
          <svg className="holdfill" aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
            <circle cx={hold?.x ?? 50} cy={hold?.y ?? 50} r="142" />
          </svg>
          <span className="holdbar" aria-hidden="true" />
          {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
            <span key={i} className="particle" aria-hidden="true" />
          ))}
        </button>
        <button type="button" className="more" aria-label={view.detailsName} onClick={() => handlers.openDetails(item)}>
          ›
        </button>
        {hasMenu && (
          <button
            ref={moreRef}
            type="button"
            className="menubtn"
            aria-label={`More for ${item.name}`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-disabled={logAllowed ? undefined : "true"}
            aria-describedby={logAllowed ? undefined : describedBy}
            onClick={onMoreClick}
          >
            <span aria-hidden="true">⋮</span>
          </button>
        )}
        {early && (
          <p className="msg" aria-hidden="true">
            {EARLY_TEXT}
          </p>
        )}
        {failure !== null && <p className="msg">{failure}</p>}
      </div>
      {menuOpen && (
        <div ref={menuRef} className={upward ? "menu up" : "menu"} role="menu" aria-label={`More for ${item.name}`} onKeyDown={onMenuKeyDown}>
          <button ref={itemRef} type="button" role="menuitem" onClick={markNotDone}>
            Mark not done
          </button>
        </div>
      )}
    </>
  );
}
