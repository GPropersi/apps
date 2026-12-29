import { flushSync } from "react-dom";
import { useMessages } from "./messageStore";
import type { Message } from "./messageStore";

// Focus the page heading; an off-screen one is focused without scrolling so dismissing the last message deep in the
// page does not jump to the top.
function focusHeading() {
  const h = document.querySelector<HTMLElement>("h2[data-screen-h]");
  if (h === null) {
    return;
  }
  const r = h.getBoundingClientRect();
  if (r.bottom < 0 || r.top > window.innerHeight) {
    h.focus({ preventScroll: true });
  } else {
    h.focus();
  }
}

// The page's message region: an inline section (never a live region: dialogs and app-notice announce). Renders nothing
// when empty.
export function Notices() {
  const { messages, dismiss, regionRef } = useMessages();

  function remove(m: Message) {
    const idx = messages.findIndex((x) => x.id === m.id);
    const rest = messages.filter((x) => x.id !== m.id);
    flushSync(() => dismiss(m.id));
    const next = rest[idx] ?? rest[rest.length - 1];
    const btn = next === undefined ? null : document.querySelector<HTMLElement>(`[data-msg="${next.id}"] button.secondary`);
    if (btn !== null) {
      btn.focus();
    } else {
      focusHeading();
    }
  }

  if (messages.length === 0) {
    return null;
  }
  return (
    <section className="notices" aria-label="Messages" tabIndex={-1} ref={regionRef}>
      {messages.map((m) => (
        <div className="notice" key={m.id} data-msg={m.id}>
          <p>{m.text}</p>
          <div className="row">
            {m.action !== undefined && (
              <button
                className="primary"
                type="button"
                onClick={() => {
                  m.action?.run();
                  remove(m);
                }}
              >
                {m.action.label}
              </button>
            )}
            <button className="secondary" type="button" aria-label={`Dismiss: ${m.text}`} onClick={() => remove(m)}>
              Dismiss
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
