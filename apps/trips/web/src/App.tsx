import { useCallback, useEffect, useRef, useState } from "react";
import { getMe } from "./api";
import type { Failure, Phone } from "./api";
import { APP_NAME } from "./appName";
import { PhoneNotifications } from "./PhoneNotifications";

type Page = "normal" | "expired" | "noidentity";
type Me =
  | { s: "loading" }
  | { s: "ok"; email: string; notifs: boolean; phone: Phone | null }
  | { s: "unavailable" }
  | { s: "none" };

export function App() {
  const [page, setPage] = useState<Page>("normal");
  const [me, setMe] = useState<Me>({ s: "loading" });

  const reloadRef = useRef<HTMLButtonElement>(null);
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

  useEffect(() => {
    let live = true;
    void (async () => {
      const res = await getMe();
      if (!live) {
        return;
      }
      if (res.kind === "ok") {
        setMe({ s: "ok", email: res.data.email, notifs: res.data.notifs, phone: res.data.phone });
      } else if (!sessionFailure(res)) {
        setMe({ s: "unavailable" });
      }
    })();
    return () => {
      live = false;
    };
  }, [sessionFailure]);

  useEffect(() => {
    if (page !== "normal") {
      reloadRef.current?.focus();
    }
  }, [page]);

  const loading = me.s === "loading" && page === "normal";
  const pageDown = page !== "normal";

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

  return (
    <div className="app">
      <header>
        <div className="bar">
          <h1>{APP_NAME}</h1>
          <div className="who" role="status">
            {renderHeaderWho()}
          </div>
        </div>
      </header>
      <main>
        {pageDown && (
          <div className="alert" role="alert">
            <p>
              {page === "expired" ? (
                <>
                  <strong>Your sign-in has expired.</strong> Reload the page to sign in again.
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

        {!pageDown && (
          <section aria-labelledby="empty-h">
            <h2 id="empty-h">Nothing here yet</h2>
            <p className="desc">Trips is being built. Your trips will show up here.</p>
          </section>
        )}

        {me.s === "ok" && me.notifs && (
          <PhoneNotifications
            initialPhone={me.phone}
            pageDown={pageDown}
            onSessionFailure={sessionFailure}
            resetRef={phoneResetRef}
          />
        )}
      </main>
    </div>
  );
}
