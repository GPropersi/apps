import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface Props {
  labelledBy: string;
  describedBy?: string;
  // The element focused on open (a ref, because the element is rendered by `children`).
  initialFocus: RefObject<HTMLElement | null>;
  // Called for Escape, unconditionally; a caller with a request in flight passes a function that ignores it.
  onClose: () => void;
  children: ReactNode;
}

// The app's modal dialog: traps Tab, closes on Escape (without letting it reach page-level handlers), makes the rest of
// the page inert while open and restores focus to the opener on unmount. The backdrop click does nothing.
export function Dialog({ labelledBy, describedBy, initialFocus, onClose, children }: Props) {
  const [host] = useState(() => document.createElement("div"));
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const initialRef = useRef(initialFocus);
  useEffect(() => {
    onCloseRef.current = onClose;
    initialRef.current = initialFocus;
  });

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.appendChild(host);
    const inerted: Element[] = [];
    for (const el of Array.from(document.body.children)) {
      if (el !== host && !el.hasAttribute("inert")) {
        el.setAttribute("inert", "");
        inerted.push(el);
      }
    }
    (initialRef.current.current ?? dialogRef.current)?.focus();
    return () => {
      for (const el of inerted) {
        el.removeAttribute("inert");
      }
      host.remove();
      if (opener !== null && opener.isConnected) {
        opener.focus();
      } else {
        document.body.focus();
      }
    };
  }, [host]);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "Escape" && !e.nativeEvent.isComposing) {
      e.stopPropagation();
      e.preventDefault();
      onCloseRef.current();
      return;
    }
    if (e.key !== "Tab") {
      return;
    }
    // A radio group is one tab stop (the checked radio, else the first), so count only that one.
    const seen = new Set<string>();
    const all = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []);
    const items = all.filter((el) => {
      if (!(el instanceof HTMLInputElement) || el.type !== "radio" || el.name === "") {
        return true;
      }
      const group = all.filter((o) => o instanceof HTMLInputElement && o.type === "radio" && o.name === el.name);
      const stop = group.find((o) => o instanceof HTMLInputElement && o.checked) ?? group[0];
      if (el !== stop || seen.has(el.name)) {
        return false;
      }
      seen.add(el.name);
      return true;
    });
    const first = items[0];
    const last = items[items.length - 1];
    if (first === undefined || last === undefined) {
      e.preventDefault();
      return;
    }
    const active = document.activeElement;
    const outside = !dialogRef.current?.contains(active) || active === dialogRef.current;
    if (e.shiftKey && (active === first || outside)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || outside)) {
      e.preventDefault();
      first.focus();
    }
  }

  return createPortal(
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && e.preventDefault()}>
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        ref={dialogRef}
        onKeyDown={onKeyDown}
      >
        {children}
      </div>
    </div>,
    host,
  );
}
