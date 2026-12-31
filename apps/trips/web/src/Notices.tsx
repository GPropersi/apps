import { useEffect } from "react";
import { flushSync } from "react-dom";
import { useMessages } from "./messageStore";
import type { Message } from "./messageStore";

// The class on <html> while an action message is pinned: CSS adds page bottom space and scroll padding for it (the
// stylesheet does not use :has(), for older iOS).
const PINNED_CLASS = "has-pinned-message";

// Focus an element; one that is off screen is focused without scrolling so dismissing a message deep in the page does not
// jump away from where the person is.
function focusUnlessOnScreen(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  if (r.bottom < 0 || r.top > window.innerHeight) {
    el.focus({ preventScroll: true });
  } else {
    el.focus();
  }
}

// Focus the page heading (same rule).
function focusHeading() {
  const h = document.querySelector<HTMLElement>("h2[data-screen-h]");
  if (h !== null) {
    focusUnlessOnScreen(h);
  }
}

function NoticeItem({ m, onRemove }: { m: Message; onRemove: (m: Message) => void }) {
  const textId = `msg-text-${m.id}`;
  return (
    <div className="notice" data-msg={m.id}>
      <p id={textId}>{m.text}</p>
      <div className="row">
        {m.action !== undefined && (
          <button
            className="primary"
            type="button"
            aria-describedby={textId}
            onClick={() => {
              m.action?.run();
              onRemove(m);
            }}
          >
            {m.action.label}
          </button>
        )}
        <button className="secondary" type="button" aria-label={`Dismiss: ${m.text}`} onClick={() => onRemove(m)}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

// The page's message region: an inline section (never a live region: dialogs and app-notice announce). Plain messages stay
// in normal flow; action messages (those with a button, like Undo) sit in a second region pinned to the bottom of the
// screen so they stay in view wherever the page is scrolled. Renders nothing when empty.
export function Notices() {
  const { messages, dismiss, regionRef } = useMessages();
  const plain = messages.filter((m) => m.action === undefined);
  const pinned = messages.filter((m) => m.action !== undefined);
  const hasPinned = pinned.length > 0;

  useEffect(() => {
    if (!hasPinned) {
      return;
    }
    const root = document.documentElement;
    root.classList.add(PINNED_CLASS);
    return () => root.classList.remove(PINNED_CLASS);
  }, [hasPinned]);

  function remove(m: Message) {
    const idx = messages.findIndex((x) => x.id === m.id);
    const rest = messages.filter((x) => x.id !== m.id);
    flushSync(() => dismiss(m.id));
    const next = rest[idx] ?? rest[rest.length - 1];
    const btn = next === undefined ? null : document.querySelector<HTMLElement>(`[data-msg="${next.id}"] button.secondary`);
    if (btn !== null) {
      focusUnlessOnScreen(btn);
    } else {
      focusHeading();
    }
  }

  if (messages.length === 0) {
    return null;
  }
  return (
    <>
      {plain.length > 0 && (
        <section className="notices" aria-label="Messages" tabIndex={-1} ref={regionRef}>
          {plain.map((m) => (
            <NoticeItem key={m.id} m={m} onRemove={remove} />
          ))}
        </section>
      )}
      {hasPinned && (
        <section className="notices pinned" aria-label="Messages with actions" tabIndex={-1}>
          {pinned.map((m) => (
            <NoticeItem key={m.id} m={m} onRemove={remove} />
          ))}
        </section>
      )}
    </>
  );
}
