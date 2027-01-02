import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { getSettings, readMe } from "./api";
import { Announcer, systemAnnouncer } from "./announcer";
import { APP_NAME } from "./appName";
import { HomeStore, systemHomeLoader } from "./homeStore";
import { applyLook, cacheLook, readCachedLook } from "./palette";
import { SettingsStore } from "./settingsStore";
import { ROUTES, currentTab, entryFor, hrefFor, readRoute, routeKey } from "./route";
import type { AnyRoute, RouteTable, ScreenContext, ZoneOfferState } from "./route";
import { defaultLogSender } from "./writeClient";
import { WriteQueue, navigatorConnectivity, systemClock, systemTimers, uuidIds } from "./writeQueue";
import { browserZone } from "./zones";

type Me = { s: "loading" } | { s: "ok"; email: string } | { s: "unavailable" } | { s: "none" };
type SignIn = "ok" | "needed";
// Where focus goes once the sign-in prompt closes.
type Restore = "remembered" | "heading" | null;

const COULDNT_REACH = "Couldn't reach Done.";

// The on-screen keyboard counts as open when the visual viewport is this much shorter than the window.
const KEYBOARD_GAP_PX = 150;
// history.state marker on every entry the app pushed itself: Back then has an in-app entry to return to.
export const PUSHED_MARK = "doneAppPushed";

function pushedByApp(): boolean {
  const state: unknown = window.history.state;
  return typeof state === "object" && state !== null && (state as Record<string, unknown>)[PUSHED_MARK] === true;
}

export function App({ routes = ROUTES }: { routes?: RouteTable }) {
  const [me, setMe] = useState<Me>({ s: "loading" });
  const [route, setRoute] = useState<AnyRoute>(() => readRoute(routes));
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [signIn, setSignIn] = useState<SignIn>("ok");
  const [promptStatus, setPromptStatus] = useState("");
  const [promptFocusTick, setPromptFocusTick] = useState(0);
  const [notice, setNotice] = useState("");
  const [signInCount, setSignInCount] = useState(0);
  const [resetKey, setResetKey] = useState(0);
  const [tick, setTick] = useState(0);
  const promptRef = useRef<HTMLDivElement>(null);
  const signInRef = useRef<SignIn>("ok");
  // Counts every time the prompt opens: an answer that started before it opened is stale.
  const epochRef = useRef(0);
  // The last account email /api/me confirmed; null until one was.
  const confirmedRef = useRef<string | null>(null);
  // Counts account switches: a response to a request started under an older one is dropped.
  const genRef = useRef(0);
  const sessionRef = useRef<(started: boolean) => void>(() => undefined);
  // Guards a settings load: a newer load (or an unmount) makes an older answer stale.
  const loadSeq = useRef(0);
  const storeRef = useRef<SettingsStore | null>(null);
  if (storeRef.current === null) {
    storeRef.current = new SettingsStore({
      emit: () => setTick((t) => t + 1),
      session: (started) => sessionRef.current(started),
      noteStarted: () => setNotice(""),
    });
  }
  const store = storeRef.current;
  const loadOkRef = useRef<() => void>(() => undefined);
  // The write queue and the home store live as long as App, so pending writes and home data survive a visit to Settings.
  const queueRef = useRef<WriteQueue | null>(null);
  if (queueRef.current === null) {
    queueRef.current = new WriteQueue({
      sender: defaultLogSender,
      clock: systemClock,
      ids: uuidIds,
      timers: systemTimers,
      connectivity: navigatorConnectivity,
      session: { paused: (started) => sessionRef.current(started) },
    });
  }
  const queue = queueRef.current;
  const homeRef = useRef<HomeStore | null>(null);
  if (homeRef.current === null) {
    homeRef.current = new HomeStore({
      loader: systemHomeLoader,
      settings: { applyLoad: (d) => store.applyLoad(d), confirmed: () => store.confirmed, saveCount: () => store.saveCount },
      clock: systemClock,
      timers: systemTimers,
      session: {
        reportSession: (started) => sessionRef.current(started),
        reportLoadOk: () => loadOkRef.current(),
        signedOut: () => signInRef.current === "needed",
      },
      viewer: { email: () => confirmedRef.current?.toLowerCase() ?? null },
      announcer: systemAnnouncer,
      queue,
      emit: () => setTick((t) => t + 1),
    });
  }
  const home = homeRef.current;
  // The first-run time zone offer was answered "Not now" (page lifetime; an account switch clears it).
  const [declined, setDeclined] = useState(false);
  const meInFlight = useRef(false);
  const rememberedRef = useRef<HTMLElement | null>(null);
  const restoreRef = useRef<Restore>(null);
  const mainRef = useRef<HTMLElement>(null);
  // Set by a route-key change; consumed by the effect that focuses the new screen's heading once it has rendered.
  const focusScreen = useRef(false);
  const scrollRef = useRef<Record<string, number>>({});
  const key = routeKey(route);
  const keyRef = useRef(key);

  const focusHeading = useCallback(() => {
    mainRef.current?.querySelector<HTMLElement>("h2[data-screen-h]")?.focus();
  }, []);

  // Remembers the focused element (when it is not the prompt's own) so sign-in can give focus back to it.
  const remember = useCallback(() => {
    const a = document.activeElement;
    if (a instanceof HTMLElement && a !== document.body && !(promptRef.current?.contains(a) ?? false)) {
      rememberedRef.current = a;
    }
  }, []);

  // Any call() answered `session`, from any screen: the prompt opens over the current screen, which stays mounted.
  // `started` is true when the person started that request; it pulls focus to a prompt that is already up.
  const reportSession = useCallback(
    (started: boolean) => {
      // Whatever opened (or re-asked for) the sign-in prompt, no write goes out while the session is in doubt.
      queue.pause();
      setMe((m) => (m.s === "loading" ? { s: "none" } : m));
      if (signInRef.current === "ok") {
        rememberedRef.current = null;
        remember();
        signInRef.current = "needed";
        epochRef.current += 1;
        setPromptStatus("");
        setSignIn("needed");
        setPromptFocusTick((t) => t + 1);
      } else if (started) {
        remember();
        setPromptFocusTick((t) => t + 1);
      }
    },
    [remember, queue],
  );

  // While no email was ever confirmed, a successful load asks /api/me again (one at a time). An answer that started
  // before the prompt opened is ignored, so it cannot record a newly signed-in account as the first one.
  const reportLoadOk = useCallback(() => {
    if (confirmedRef.current !== null || signInRef.current !== "ok" || meInFlight.current) {
      return;
    }
    meInFlight.current = true;
    const epoch = epochRef.current;
    void readMe().then((res) => {
      meInFlight.current = false;
      if (epoch !== epochRef.current || signInRef.current !== "ok" || confirmedRef.current !== null) {
        return;
      }
      if (res.kind === "ok") {
        confirmedRef.current = res.data.email;
        setMe({ s: "ok", email: res.data.email });
      } else if (res.kind === "session") {
        reportSession(false);
      }
    });
  }, [reportSession]);

  sessionRef.current = reportSession;
  loadOkRef.current = reportLoadOk;

  const noteStarted = useCallback(() => setNotice(""), []);

  // Boot: who is signed in.
  useEffect(() => {
    let live = true;
    const epoch = epochRef.current;
    meInFlight.current = true;
    void (async () => {
      const res = await readMe();
      if (!live) {
        return;
      }
      meInFlight.current = false;
      if (res.kind === "session") {
        if (epoch === epochRef.current && signInRef.current === "ok" && confirmedRef.current === null) {
          reportSession(false);
        } else {
          setMe((m) => (m.s === "loading" ? { s: "none" } : m));
        }
      } else if (epoch !== epochRef.current || signInRef.current !== "ok" || confirmedRef.current !== null) {
        setMe((m) => (m.s === "loading" ? { s: "none" } : m));
      } else if (res.kind === "ok") {
        confirmedRef.current = res.data.email;
        setMe({ s: "ok", email: res.data.email });
      } else {
        setMe({ s: "unavailable" });
      }
    })();
    return () => {
      live = false;
    };
  }, [reportSession]);

  // Loads the settings (boot, after a sign-in, Try again). A refused load keeps the skeleton and runs again after sign-in.
  const runLoad = useCallback(
    async (started: boolean) => {
      loadSeq.current += 1;
      const seq = loadSeq.current;
      const gen = store.gen;
      const saves = store.saveCount;
      store.setLoad("loading");
      const res = await getSettings();
      if (seq !== loadSeq.current || gen !== store.gen) {
        return;
      }
      if (res.kind === "ok") {
        // A value saved while this load ran is newer than its answer (a zone accepted from Today, say).
        if (store.saveCount === saves) {
          store.applyLoad(res.data);
        } else {
          // Values are held (a save landed), so the load is settled without replacing them.
          store.setLoad("ok");
        }
        reportLoadOk();
      } else if (res.kind === "session") {
        reportSession(started);
      } else {
        store.setLoad("failed");
      }
    },
    [store, reportSession, reportLoadOk],
  );

  // Boot: the settings, whatever /api/me said. Runs again after each sign-in while they are not held (a failed load
  // waits for Try again).
  useEffect(() => {
    if (store.confirmed === null && store.load !== "failed") {
      void runLoad(false);
    }
    return () => {
      loadSeq.current += 1;
    };
  }, [signInCount, resetKey, store, runLoad]);

  // The home store listens to the queue and the page; StrictMode runs this effect's cleanup and start again.
  useEffect(() => {
    home.start();
    return () => {
      home.dispose();
      queue.dispose();
    };
  }, [home, queue]);

  // Connectivity returning retries offline and backoff writes (never lifts the sign-in pause).
  useEffect(() => {
    const onOnline = () => queue.kick();
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [queue]);

  // A sign-in lifts the queue's pause and its held writes go out.
  useEffect(() => {
    if (signInCount > 0) {
      queue.resume();
    }
  }, [signInCount, queue]);

  // A confirmed change of zone, day end or week start reloads home once and moves its day timer.
  const settingsZone = store.confirmed?.time_zone;
  const settingsDayEnd = store.confirmed?.day_ends_at;
  const settingsWeekStart = store.confirmed?.week_start;
  useEffect(() => {
    home.settingsChanged();
  }, [home, settingsZone, settingsDayEnd, settingsWeekStart]);

  // After a same-account sign-in, each unsent settings change is sent once (a different account reset the store).
  useEffect(() => {
    if (signInCount === 0) {
      return;
    }
    queueMicrotask(() => store.resumeAfterSignIn());
  }, [signInCount, store]);

  // The cached look applies before first paint; once settings are held the controls' values (pending picks included) do.
  useLayoutEffect(() => {
    const cached = readCachedLook();
    if (cached !== null) {
      applyLook(cached.scheme, cached.tile_look);
    }
  }, []);
  const shown = store.values();
  const confirmed = store.confirmed;
  const shownScheme = shown?.scheme;
  const shownTile = shown?.tile_look;
  useLayoutEffect(() => {
    if (shownScheme !== undefined && shownTile !== undefined) {
      applyLook(shownScheme, shownTile);
    }
  }, [shownScheme, shownTile]);
  const confirmedScheme = confirmed?.scheme;
  const confirmedTile = confirmed?.tile_look;
  useEffect(() => {
    if (confirmedScheme !== undefined && confirmedTile !== undefined) {
      cacheLook(confirmedScheme, confirmedTile);
    }
  }, [confirmedScheme, confirmedTile]);

  // The prompt takes focus when it opens, and again when a request the person started is refused while it is up.
  useEffect(() => {
    if (promptFocusTick > 0) {
      promptRef.current?.focus();
    }
  }, [promptFocusTick]);

  // Once the prompt is gone, focus returns to where it was (or the heading), unless the person moved it elsewhere.
  useEffect(() => {
    if (signIn !== "ok" || restoreRef.current === null) {
      return;
    }
    const mode = restoreRef.current;
    restoreRef.current = null;
    const el = rememberedRef.current;
    rememberedRef.current = null;
    if (mode === "remembered" && el !== null && el.isConnected) {
      el.focus();
    } else if (mode !== null) {
      focusHeading();
    }
  }, [signIn, focusHeading]);

  // Re-reads /api/me after the person signed in again (button or coming back to the tab).
  const recheck = useCallback(async () => {
    if (signInRef.current !== "needed") {
      return;
    }
    setPromptStatus("");
    const epoch = epochRef.current;
    const res = await readMe();
    if (signInRef.current !== "needed" || epoch !== epochRef.current) {
      return;
    }
    if (res.kind === "session") {
      setPromptStatus("Still signed out.");
      return;
    }
    if (res.kind !== "ok") {
      setPromptStatus(COULDNT_REACH);
      return;
    }
    const email = res.data.email;
    const previous = confirmedRef.current;
    const active = document.activeElement;
    const focusFree = active === null || active === document.body || (promptRef.current?.contains(active) ?? false);
    confirmedRef.current = email;
    setMe({ s: "ok", email });
    if (previous !== null && previous !== email) {
      // A different account: nothing held or unsent for the old one survives.
      genRef.current += 1;
      store.reset();
      // Synchronously, before signInCount changes: no held write of the old account can be sent.
      home.reset();
      setDeclined(false);
      setResetKey((k) => k + 1);
      setNotice(`You're now signed in as ${email}. Nothing was sent.`);
      restoreRef.current = "heading";
    } else {
      restoreRef.current = focusFree ? "remembered" : null;
    }
    signInRef.current = "ok";
    setSignIn("ok");
    setSignInCount((c) => c + 1);
  }, [store, home]);

  useEffect(() => {
    if (signIn !== "needed") {
      return;
    }
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        void recheck();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [signIn, recheck]);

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

  // Scroll positions are restored by hand (and saved per route key when a screen is left).
  useEffect(() => {
    try {
      window.history.scrollRestoration = "manual";
    } catch {
      // not supported: the browser restores scroll itself
    }
  }, []);

  // Re-read the location (an unknown hash is replaced with #/). Back fires popstate and then hashchange, so the key is
  // updated here at once: only the event that actually leaves the current screen saves its scroll and asks for focus.
  const sync = useCallback(() => {
    const next = readRoute(routes);
    const nextKey = routeKey(next);
    if (nextKey !== keyRef.current) {
      scrollRef.current[keyRef.current] = window.scrollY;
      keyRef.current = nextKey;
      focusScreen.current = true;
      setNotice("");
    }
    setRoute(next);
  }, [routes]);

  useEffect(() => {
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, [sync]);

  // A route-key change (not the first load) moves focus to the new heading; a saved scroll position is restored first.
  useEffect(() => {
    if (!focusScreen.current) {
      return;
    }
    focusScreen.current = false;
    const stored = scrollRef.current[key];
    window.scrollTo(0, stored ?? 0);
    const heading = mainRef.current?.querySelector<HTMLElement>("h2[data-screen-h]");
    if (stored !== undefined) {
      heading?.focus({ preventScroll: true });
    } else {
      heading?.focus();
    }
  }, [key]);

  // document.title follows the screen heading's text (first load included), however that text changes.
  useEffect(() => {
    const main = mainRef.current;
    if (main === null) {
      return;
    }
    const update = () => {
      const text = main.querySelector("h2[data-screen-h]")?.textContent?.trim() ?? "";
      if (text !== "") {
        document.title = `${text} - Done`;
      }
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(main, { subtree: true, childList: true, characterData: true });
    return () => observer.disconnect();
  }, []);

  const navigate = useCallback(
    (to: AnyRoute) => {
      window.history.pushState({ [PUSHED_MARK]: true }, "", hrefFor(to, routes));
      sync();
    },
    [routes, sync],
  );

  // Back: a real history Back when the entry before was pushed by the app, else a replace to Today (never leaves the app).
  const goBack = useCallback(() => {
    if (pushedByApp()) {
      window.history.back();
      return;
    }
    window.history.replaceState(null, "", "#/");
    sync();
  }, [sync]);

  const back = useCallback(
    (e: MouseEvent<HTMLAnchorElement>) => {
      e.preventDefault();
      goBack();
    },
    [goBack],
  );

  // A create moves to the new item's edit route in place: the location changes, the screen is not told to refocus.
  const replaceRoute = useCallback(
    (to: AnyRoute) => {
      window.history.replaceState(window.history.state, "", hrefFor(to, routes));
      keyRef.current = routeKey(to);
      setRoute(to);
    },
    [routes],
  );

  const signInNeeded = signIn === "needed";
  const retrySettings = useCallback(() => void runLoad(true), [runLoad]);
  // The store is mutated in place, so `tick` (bumped by its emit) is what makes this rebuild.
  const viewer = me.s === "ok" ? me.email.toLowerCase() : null;
  const ctx = useMemo<ScreenContext>(() => {
    const settingsUi = store.view(retrySettings);
    const zone = browserZone();
    const useDeviceZone = () => {
      if (zone !== null) {
        settingsUi.useZone(zone);
      }
    };
    const zoneOffer: ZoneOfferState = {
      show: confirmed?.is_default === true && zone !== null && !declined,
      declined,
      zone,
      saving: store.zoneSaving,
      failed: store.zoneFailed,
      accept: useDeviceZone,
      decline: () => setDeclined(true),
      retry: useDeviceZone,
    };
    return {
      navigate,
      back,
      goBack,
      replaceRoute,
      scheme: shownScheme ?? readCachedLook()?.scheme ?? "confetti",
      reportSession,
      reportLoadOk,
      noteStarted,
      signInCount,
      resetKey,
      settingsUi,
      home: home.view(viewer),
      queue,
      viewer,
      zoneOffer,
    };
  }, [navigate, back, goBack, replaceRoute, shownScheme, reportSession, reportLoadOk, noteStarted, signInCount, resetKey, store, retrySettings, tick, home, queue, viewer, declined, confirmed]);

  const loading = me.s === "loading" && !signInNeeded;
  const current = currentTab(route, routes);
  const entry = entryFor(route, routes);

  function renderHeaderWho() {
    if (loading) {
      return <span>Checking sign-in…</span>;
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

  return (
    <div className="app">
      <Announcer />
      <header>
        <div className="bar">
          <h1>{APP_NAME}</h1>
          <nav className="tabs" aria-label="Main" data-kbd={keyboardOpen ? "open" : undefined}>
            <a href="#/" aria-current={current === "today" ? "page" : undefined}>
              <span className="ico">
                <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="9" />
                  <path d="M8 12.5l3 3 5-6" />
                </svg>
              </span>
              Today
            </a>
            <a href="#/settings" aria-current={current === "settings" ? "page" : undefined}>
              <span className="ico">
                <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
                  <circle cx="16" cy="7" r="2" />
                  <circle cx="10" cy="17" r="2" />
                </svg>
              </span>
              Settings
            </a>
          </nav>
          <div className="who">
            {renderHeaderWho()}
            {/* Persistent live region: mounted empty so the text change is announced. */}
            <span role="status">{me.s === "unavailable" ? "Sign-in status unavailable" : ""}</span>
          </div>
        </div>
      </header>
      <main ref={mainRef} data-route={route.name}>
        {signInNeeded && (
          <div className="alert" ref={promptRef} tabIndex={-1} role="group" aria-labelledby="signin-msg">
            <p id="signin-msg" role="alert">
              Your sign-in has expired. What you typed is kept. Sign in again in a new tab, then come back and press "I've signed
              in".
            </p>
            <div className="actions">
              <a className="button secondary" href="/" target="_blank" rel="noopener">
                Sign in (new tab)
              </a>
              <button className="primary" type="button" onClick={() => void recheck()}>
                I've signed in
              </button>
            </div>
            <p className={promptStatus === COULDNT_REACH ? "status err" : "status"} role="status">
              {promptStatus}
            </p>
          </div>
        )}
        <p className="status" role="status">
          {notice}
        </p>

        {entry !== null && entry.render(route, ctx)}
      </main>
    </div>
  );
}
