// Today: the grid of your items. One load of /api/home feeds the tiles; a tap goes to the write queue for the day worked
// out at tap time. The screen holds no data of its own: the home store (held by App) and the queue keep it across visits.
import { useEffect, useRef, useState } from "react";
import type { MouseEvent } from "react";
import type { HomeItem } from "./api";
import { tileView } from "./homeModel";
import type { ScreenContext } from "./route";
import { Tile } from "./Tile";
import type { TileHandlers } from "./Tile";
import { ZoneOffer } from "./ZoneOffer";

const OFFER_TEXT_ID = "zone-offer-text";
const SKELETON_TILES = [0, 1, 2, 3];

// A plain left click moves inside the app (a pushed entry, so Back returns here); anything else keeps the browser's own behaviour.
function goNew(e: MouseEvent<HTMLAnchorElement>, ctx: ScreenContext): void {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
    return;
  }
  e.preventDefault();
  ctx.navigate({ name: "item-new" });
}

export function HomeScreen({ ctx }: { ctx: ScreenContext }) {
  const { home, queue, viewer, zoneOffer, signInCount, resetKey, settingsUi } = ctx;
  // The one item whose more menu is open; opening another replaces it.
  const [openItemId, setOpenItemId] = useState<number | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  // The home view is rebuilt on every change, so effects read the latest one through this ref.
  const homeRef = useRef(home);
  homeRef.current = home;
  const lastSignIn = useRef({ signInCount, resetKey });
  const lastScroll = useRef(home.alertScroll);
  const focusInOffer = useRef(false);
  const wasOffered = useRef(zoneOffer.show);

  // Showing Today (first time or return) loads home; open() comes after so the refresh reads the failures' seen flags first.
  useEffect(() => {
    homeRef.current.refresh("mount");
    homeRef.current.open();
    return () => homeRef.current.close();
  }, []);

  // A same-account sign-in or an account switch loads again behind whatever grid is held.
  useEffect(() => {
    const last = lastSignIn.current;
    if (last.signInCount === signInCount && last.resetKey === resetKey) {
      return;
    }
    lastSignIn.current = { signInCount, resetKey };
    homeRef.current.refresh("signin");
  }, [signInCount, resetKey]);

  // A failed first load or Try again pulls the alert into view; a background failure does not.
  useEffect(() => {
    if (home.alertScroll === lastScroll.current) {
      return;
    }
    lastScroll.current = home.alertScroll;
    const el = alertRef.current;
    if (el !== null && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [home.alertScroll]);

  // Once the offer is answered, focus that was inside it goes to the heading instead of falling to the body.
  useEffect(() => {
    if (wasOffered.current && !zoneOffer.show) {
      const active = document.activeElement;
      if (focusInOffer.current && (active === null || active === document.body)) {
        headingRef.current?.focus();
      }
      focusInOffer.current = false;
    }
    wasOffered.current = zoneOffer.show;
  }, [zoneOffer.show]);

  const tapMode = settingsUi.values?.tap_mode ?? "tap";
  const logAllowed = viewer !== null && !zoneOffer.show;
  const items = home.items === null ? null : home.items.filter((i) => !i.archived);
  const skeleton = (viewer === null || items === null) && !(home.failed && items === null);

  function tapLog(item: HomeItem, kind: "add" | "delta" | "remove"): void {
    const day = home.tapDay(item.id);
    if (day === null) {
      return;
    }
    if (kind === "delta") {
      queue.enqueue({ item_id: item.id, kind, day, delta: 1 });
    } else {
      queue.enqueue({ item_id: item.id, kind, day });
    }
  }

  const newItemLink = (
    <a className="button primary" href="#/items/new" onClick={(e) => goNew(e, ctx)}>
      ＋ New item
    </a>
  );

  const handlers: TileHandlers = {
    log: (item) => tapLog(item, item.mode === "counts" ? "delta" : "add"),
    unmark: (item) => tapLog(item, "remove"),
    openDetails: (item) => ctx.navigate({ name: "item-edit", id: item.id }),
    openMenu: (item) => {
      setOpenItemId(item.id);
      home.clearFailure(item.id);
    },
    closeMenu: (item) => setOpenItemId((cur) => (cur === item.id ? null : cur)),
  };

  function tryAgain(): void {
    headingRef.current?.focus();
    home.retry();
  }

  return (
    <div className="stack">
      <h2 id="screen-h" data-screen-h tabIndex={-1} ref={headingRef}>
        Today
      </h2>
      {zoneOffer.show && zoneOffer.zone !== null && (
        <div
          // Safari does not focus a button on click, so a click inside the offer counts as focus inside it too.
          onClick={() => {
            focusInOffer.current = true;
          }}
          onFocus={() => {
            focusInOffer.current = true;
          }}
          onBlur={(e) => {
            if (e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) {
              focusInOffer.current = false;
            }
          }}
        >
          <ZoneOffer
            zone={zoneOffer.zone}
            textId={OFFER_TEXT_ID}
            saving={zoneOffer.saving}
            failed={zoneOffer.failed}
            onAccept={zoneOffer.accept}
            onDecline={zoneOffer.decline}
            onRetry={zoneOffer.retry}
          />
        </div>
      )}
      {home.failed && (
        <div className="alert" ref={alertRef}>
          <p role="alert">Couldn't load your items.</p>
          <div className="actions">
            <button className="secondary" type="button" onClick={tryAgain}>
              Try again
            </button>
          </div>
        </div>
      )}
      {skeleton && (
        <ul className="grid" aria-label="Loading">
          {SKELETON_TILES.map((n) => (
            <li key={n}>
              <div className="skeleton tileskel" />
            </li>
          ))}
        </ul>
      )}
      {!skeleton && viewer !== null && items !== null && items.length === 0 && (
        <section>
          <p>Nothing to tap yet. Add the first thing you want to keep track of.</p>
          {newItemLink}
        </section>
      )}
      {!skeleton && viewer !== null && items !== null && items.length > 0 && (
        <ul className="grid" aria-label="Your items">
          {items.map((item) => (
            <li key={item.id}>
              <Tile
                item={item}
                view={tileView(item, viewer)}
                tapMode={tapMode}
                logAllowed={logAllowed}
                menuOpen={openItemId === item.id}
                handlers={handlers}
                failure={home.failures[item.id] ?? null}
                describedBy={OFFER_TEXT_ID}
              />
            </li>
          ))}
        </ul>
      )}
      {!skeleton && items !== null && items.length > 0 && <div className="tiles-actions">{newItemLink}</div>}
    </div>
  );
}
