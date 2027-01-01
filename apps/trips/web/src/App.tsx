import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_SEND_HOUR, DEFAULT_TIME_ZONE, getMe, saveSettings } from "./api";
import type { ApiResult, ColorScheme, Failure, Phone } from "./api";
import { ApiContext, SchemeContext } from "./apiContext";
import type { Api } from "./apiContext";
import { APP_NAME } from "./appName";
import { hourLabel } from "./hours";
import { announce, announceStatus, failureText, isSessionFailure, NO_STATUS } from "./messages";
import type { Status } from "./messages";
import { MessageProvider } from "./messageStore";
import { applyPalette, cachePalette, readCachedPalette } from "./palette";
import type { ZoneDraft } from "./ReminderTimeSettings";
import { currentTab, hrefFor, readRoute, routeKey } from "./route";
import type { Route } from "./route";
import { Settings } from "./Settings";
import { TripsList } from "./TripsList";
import { TripTimeline } from "./TripTimeline";
import { zoneLabel } from "./zones";

type Page = "normal" | "expired" | "noidentity";
type Me =
  | { s: "loading" }
  | { s: "ok"; email: string; notifs: boolean; phone: Phone | null }
  | { s: "unavailable" }
  | { s: "none" };

// The on-screen keyboard counts as open when the visual viewport is this much shorter than the window.
const KEYBOARD_GAP_PX = 150;

export function App() {
  const [page, setPage] = useState<Page>("normal");
  const [me, setMe] = useState<Me>({ s: "loading" });
  const [route, setRoute] = useState<Route>(readRoute);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [notice, setNotice] = useState("");

  // The colour scheme and its save bookkeeping live here, not in Settings, so a route change (Settings remounts) never
  // re-seeds them and a save that outlives Settings still updates the palette, the cache and the rollback.
  const [scheme, setScheme] = useState<ColorScheme>(() => readCachedPalette() ?? "confetti");
  const [schemeStatus, setSchemeStatus] = useState("");
  const confirmedRef = useRef<ColorScheme>(scheme);
  const seqRef = useRef(0);
  const inFlightRef = useRef(0);
  const rollbackPending = useRef(false);

  // The display name and its save bookkeeping live here for the same reason: a save that outlives Settings still lands.
  // Each save applies only the field it sent, so a colour save never overwrites the name and the reverse.
  const [name, setName] = useState("");
  const [nameStatus, setNameStatus] = useState("");
  const [nameInvalid, setNameInvalid] = useState(false);
  const [nameSaving, setNameSaving] = useState(false);
  const nameInFlightRef = useRef(false);

  // The send hour and time zone live here too. Each save sends and applies only its own field, so an answer never
  // overwrites the other control's value (each PATCH answer carries both).
  const [sendHour, setSendHour] = useState(DEFAULT_SEND_HOUR);
  const [hourStatus, setHourStatus] = useState<Status>(NO_STATUS);
  const confirmedHourRef = useRef(DEFAULT_SEND_HOUR);
  const hourInFlightRef = useRef(false);
  // The latest pick made while a save was in flight (only the latest is kept), sent once the first returns.
  const pendingHourRef = useRef<number | null>(null);
  const [timeZone, setTimeZone] = useState(DEFAULT_TIME_ZONE);
  const [zoneStatus, setZoneStatus] = useState<Status>(NO_STATUS);
  const [zoneInvalid, setZoneInvalid] = useState(false);
  const [zoneSaving, setZoneSaving] = useState(false);
  const zoneInFlightRef = useRef(false);
  // Filled by the mounted time section with what its select holds now; null while Settings is closed.
  const zoneDraftRef = useRef<ZoneDraft | null>(null);

  const reloadRef = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  // Set by a route change; consumed by the effect that focuses the new screen's heading once it has rendered.
  const focusScreen = useRef(false);
  // Filled by PhoneNotifications: clears its guards, sequence counter and open confirm after a page-level failure.
  const phoneResetRef = useRef<(() => void) | null>(null);

  // Page-level states win over section states: an expired or unconfirmed sign-in hides the placeholder.
  const sessionFailure = useCallback((f: Failure | { kind: "ok" }): boolean => {
    if (f.kind !== "session_expired" && f.kind !== "unauthenticated") {
      return false;
    }
    // The first page-level failure wins, so the banner copy and focus do not flip between the two.
    setPage((p) => (p !== "normal" ? p : f.kind === "session_expired" ? "expired" : "noidentity"));
    setMe((m) => (m.s === "loading" ? { s: "none" } : m));
    phoneResetRef.current?.();
    return true;
  }, []);

  const run = useCallback(
    async <T,>(call: () => Promise<ApiResult<T>>): Promise<ApiResult<T>> => {
      const res = await call();
      if (res.kind !== "ok" && isSessionFailure(res)) {
        sessionFailure(res);
      } else if (res.kind === "ok") {
        // A successful call proves the sign-in works again: only an expired banner clears (an unconfirmed identity does not).
        setPage((p) => (p === "expired" ? "normal" : p));
      }
      return res;
    },
    [sessionFailure],
  );

  // Applied before paint: the cached value first, then the server's, then every pick and rollback.
  useLayoutEffect(() => {
    applyPalette(scheme);
  }, [scheme]);

  useEffect(() => {
    let live = true;
    void (async () => {
      const res = await getMe();
      if (!live) {
        return;
      }
      if (res.kind === "ok") {
        // The server's value wins over the cached one.
        const server = res.data.settings.color_scheme;
        confirmedRef.current = server;
        cachePalette(server);
        setScheme(server);
        setName(res.data.settings.display_name);
        confirmedHourRef.current = res.data.settings.send_hour;
        setSendHour(res.data.settings.send_hour);
        setTimeZone(res.data.settings.time_zone);
        setMe({ s: "ok", email: res.data.email, notifs: res.data.notifs, phone: res.data.phone });
      } else if (!sessionFailure(res)) {
        setMe({ s: "unavailable" });
      }
    })();
    return () => {
      live = false;
    };
  }, [sessionFailure]);

  const pageDown = page !== "normal";

  // A page failure moves focus to Reload, but never out of an open dialog; closing the dialog then moves it.
  useEffect(() => {
    if (page !== "normal" && !dialogOpen) {
      reloadRef.current?.focus();
    }
  }, [page, dialogOpen]);

  // The tab bar hides (under 40rem, in CSS) only while the on-screen keyboard is actually open.
  useEffect(() => {
    const vv = typeof window.visualViewport === "undefined" ? null : window.visualViewport;
    if (!vv) {
      return;
    }
    // A pinch-zoom also shrinks the visual viewport, so only an unzoomed viewport counts as a keyboard.
    const onResize = () => setKeyboardOpen(Math.abs(vv.scale - 1) < 0.01 && window.innerHeight - vv.height > KEYBOARD_GAP_PX);
    onResize();
    vv.addEventListener("resize", onResize);
    return () => vv.removeEventListener("resize", onResize);
  }, []);

  // Route changes: re-read the location (an unknown hash is replaced with #/trips).
  const keyRef = useRef(routeKey(route));
  keyRef.current = routeKey(route);
  useEffect(() => {
    const sync = () => {
      const next = readRoute();
      if (routeKey(next) !== keyRef.current) {
        focusScreen.current = true;
      }
      setRoute(next);
    };
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);

  // The routed screen mounts as soon as /api/me is no longer loading (also when it failed or the page is down).
  const screenMounted = me.s !== "loading";
  const key = routeKey(route);
  useEffect(() => {
    if (focusScreen.current && screenMounted) {
      focusScreen.current = false;
      mainRef.current?.querySelector<HTMLElement>("h2[data-screen-h]")?.focus();
    }
  }, [key, screenMounted]);

  // Overlapping saves can reach the server out of order; requests are not serialised (see the PR note), the next
  // /api/me shows what the server kept. Only the latest pick updates visible state, and a rollback waits until no
  // older save is still in flight.
  function settleRollback() {
    if (rollbackPending.current && inFlightRef.current === 0) {
      rollbackPending.current = false;
      setScheme(confirmedRef.current);
      cachePalette(confirmedRef.current);
    }
  }

  async function onPick(next: ColorScheme) {
    if (pageDown) {
      return;
    }
    seqRef.current += 1;
    const mine = seqRef.current;
    inFlightRef.current += 1;
    rollbackPending.current = false;
    setScheme(next);
    const res = await run(() => saveSettings({ color_scheme: next }));
    inFlightRef.current -= 1;
    if (res.kind === "ok") {
      // Any success advances the confirmed scheme, even an older one.
      confirmedRef.current = res.data.color_scheme;
    }
    if (mine === seqRef.current) {
      if (res.kind === "ok") {
        setScheme(res.data.color_scheme);
        cachePalette(res.data.color_scheme);
        announce(setSchemeStatus, "Saved.");
      } else {
        rollbackPending.current = true;
        // The banner announces a session failure, so the status stays empty (no double announcement).
        if (isSessionFailure(res)) {
          setSchemeStatus("");
        } else {
          announce(setSchemeStatus, failureText(res.kind));
        }
      }
    }
    settleRollback();
  }

  // Saves the display name. Resolves to the name the server stored, or null when nothing was saved (a save already in
  // flight, the page down, or a failure). One save at a time: a press while one is in flight sends nothing.
  async function onSaveName(sent: string): Promise<string | null> {
    if (pageDown || nameInFlightRef.current) {
      return null;
    }
    nameInFlightRef.current = true;
    setNameSaving(true);
    setNameInvalid(false);
    const res = await run(() => saveSettings({ display_name: sent }));
    nameInFlightRef.current = false;
    setNameSaving(false);
    if (res.kind === "ok") {
      setName(res.data.display_name);
      announce(setNameStatus, "Saved.");
      return res.data.display_name;
    }
    if (isSessionFailure(res)) {
      // The banner announces a session failure, so the status stays empty (no double announcement).
      setNameStatus("");
    } else if (res.kind === "invalid_display_name") {
      // The field carries the error text; the status line stays empty.
      setNameInvalid(true);
      setNameStatus("");
    } else {
      announce(setNameStatus, failureText(res.kind));
    }
    return null;
  }

  // Picks the send hour. One hour save is in flight at a time: a pick made meanwhile shows at once and is sent after
  // the first returns, whether that one succeeded or failed.
  async function onPickHour(h: number) {
    if (pageDown) {
      return;
    }
    setSendHour(h);
    setHourStatus(NO_STATUS);
    if (hourInFlightRef.current) {
      pendingHourRef.current = h;
      return;
    }
    hourInFlightRef.current = true;
    let next: number = h;
    for (;;) {
      const sending = next;
      const res = await run(() => saveSettings({ send_hour: sending }));
      const pending = pendingHourRef.current;
      pendingHourRef.current = null;
      if (res.kind === "ok") {
        confirmedHourRef.current = res.data.send_hour;
      }
      if (res.kind !== "ok" && isSessionFailure(res)) {
        // The banner announces it, so the status stays empty; the pending pick is dropped.
        setSendHour(confirmedHourRef.current);
        setHourStatus(NO_STATUS);
        break;
      }
      if (pending !== null) {
        next = pending;
        continue;
      }
      if (res.kind === "ok") {
        setSendHour(res.data.send_hour);
        announceStatus(setHourStatus, { text: "Saved.", tone: "ok" });
      } else {
        setSendHour(confirmedHourRef.current);
        const back = `Couldn't save the send hour. It's back to ${hourLabel(confirmedHourRef.current)}.`;
        announceStatus(setHourStatus, { text: back, tone: "err" });
      }
      break;
    }
    hourInFlightRef.current = false;
  }

  // Saves the time zone. Resolves to the zone the server stored, or null when nothing was saved. One save at a time.
  async function onSaveZone(sent: string): Promise<string | null> {
    if (pageDown || zoneInFlightRef.current) {
      return null;
    }
    zoneInFlightRef.current = true;
    setZoneSaving(true);
    setZoneInvalid(false);
    setZoneStatus(NO_STATUS);
    const res = await run(() => saveSettings({ time_zone: sent }));
    zoneInFlightRef.current = false;
    setZoneSaving(false);
    // What the mounted select holds now; a pick or fill other than the sent zone is a newer choice that must survive.
    const held = zoneDraftRef.current;
    const newer = held !== null && held.edited && held.zone !== sent;
    if (res.kind === "ok") {
      setTimeZone(res.data.time_zone);
      announceStatus(setZoneStatus, { text: newer ? `Saved ${zoneLabel(sent)}.` : "Saved.", tone: "ok" });
      return res.data.time_zone;
    }
    if (isSessionFailure(res)) {
      setZoneStatus(NO_STATUS);
    } else if (res.kind === "invalid_zone") {
      if (held !== null && held.zone === sent && !newer) {
        setZoneInvalid(true);
      } else {
        const text = `Couldn't save ${zoneLabel(sent)}: that time zone isn't recognised.`;
        announceStatus(setZoneStatus, { text, tone: "err", refusal: true });
      }
    } else {
      announceStatus(setZoneStatus, { text: failureText(res.kind), tone: "err" });
    }
    return null;
  }

  // Any zone edit drops the field error and the zone status; leaving Settings drops what was already shown.
  const clearZoneMessages = useCallback(() => {
    setZoneInvalid(false);
    setZoneStatus(NO_STATUS);
  }, []);

  const email = me.s === "ok" ? me.email : null;
  const signInExpired = page === "expired";
  const api = useMemo<Api>(() => ({ run, pageDown, signInExpired, setNotice, email }), [run, pageDown, signInExpired, email]);

  const loading = me.s === "loading" && page === "normal";
  const current = currentTab(route);

  function renderHeaderWho() {
    if (loading) {
      return <span>Checking sign-in…</span>;
    }
    if (pageDown || me.s === "none") {
      return null;
    }
    if (me.s === "unavailable") {
      return <span>Sign-in status unavailable</span>;
    }
    if (me.s !== "ok") {
      return null;
    }
    if (import.meta.env.DEV) {
      return (
        <span>
          Signed in as <strong>{me.email}</strong> (dev)
        </span>
      );
    }
    return (
      <>
        <span>
          Signed in as <strong>{me.email}</strong>
        </span>
        <a className="signout" href="/cdn-cgi/access/logout">
          Sign out
        </a>
        <span className="hint">Signs you out of all family apps</span>
      </>
    );
  }

  function renderScreen() {
    if (!screenMounted) {
      return null;
    }
    if (route.name === "settings") {
      return (
        <Settings
          available={me.s === "ok"}
          scheme={scheme}
          status={schemeStatus}
          onPick={(next) => void onPick(next)}
          name={name}
          nameStatus={nameStatus}
          nameInvalid={nameInvalid}
          nameSaving={nameSaving}
          onSaveName={onSaveName}
          time={{
            sendHour,
            hourStatus,
            onPickHour: (h) => void onPickHour(h),
            timeZone,
            zoneStatus,
            zoneInvalid,
            zoneSaving,
            onSaveZone,
            onZoneEdit: clearZoneMessages,
            draftRef: zoneDraftRef,
          }}
          phone={
            me.s === "ok" && me.notifs
              ? { initialPhone: me.phone, onSessionFailure: sessionFailure, resetRef: phoneResetRef }
              : null
          }
        />
      );
    }
    if (route.name === "trip") {
      return <TripTimeline key={route.id} id={route.id} onDialogOpenChange={setDialogOpen} />;
    }
    return <TripsList onDialogOpenChange={setDialogOpen} />;
  }

  return (
    <ApiContext.Provider value={api}>
      <SchemeContext.Provider value={scheme}>
        <MessageProvider setNotice={setNotice} routeKey={key}>
          <div className="app">
            <header>
              <div className="bar">
                <h1>
                  <svg
                    viewBox="0 0 32 32"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <rect x="4" y="10" width="24" height="17" rx="4" />
                    <path d="M12 10V7a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v3M4 17h24M11 17v3M21 17v3" />
                  </svg>
                  {APP_NAME}
                </h1>
                <nav className="tabs" aria-label="Main" data-kbd={keyboardOpen ? "open" : undefined}>
                  <a href={hrefFor({ name: "trips" })} aria-current={current === "trips" ? "page" : undefined}>
                    <span className="ico">
                      <svg
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <rect x="3" y="7" width="18" height="13" rx="3" />
                        <path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M3 13h18" />
                      </svg>
                    </span>
                    Trips
                  </a>
                  <a href={hrefFor({ name: "settings" })} aria-current={current === "settings" ? "page" : undefined}>
                    <span className="ico">
                      <svg
                        viewBox="0 0 24 24"
                        aria-hidden="true"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
                        <circle cx="16" cy="7" r="2" />
                        <circle cx="10" cy="17" r="2" />
                      </svg>
                    </span>
                    Settings
                  </a>
                </nav>
                <div className="who" role="status">
                  {renderHeaderWho()}
                </div>
              </div>
            </header>
            <main ref={mainRef} data-route={route.name}>
              <p className="sr-only" role="status" aria-live="polite" data-testid="app-notice">
                {notice}
              </p>
              {pageDown && (
                <div className="alert" role="alert">
                  <p>
                    {page === "expired" ? (
                      <>
                        <strong>Your sign-in has expired.</strong>{" "}
                        {dialogOpen
                          ? "Sign in again in another tab, then try again; reloading loses what you typed."
                          : "Reload the page to sign in again."}
                      </>
                    ) : (
                      <>
                        <strong>We couldn't confirm your sign-in.</strong> Reload the page to try again.
                      </>
                    )}
                  </p>
                  <button className="primary" type="button" ref={reloadRef} onClick={() => window.location.reload()}>
                    Reload
                  </button>
                </div>
              )}

              {renderScreen()}
            </main>
          </div>
        </MessageProvider>
      </SchemeContext.Provider>
    </ApiContext.Provider>
  );
}
