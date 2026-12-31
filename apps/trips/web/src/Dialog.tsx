import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import { useMessages } from "./messageStore";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

interface Props {
  labelledBy: string;
  describedBy?: string;
  // The element focused on open (a ref, because the element is rendered by `children`).
  initialFocus: RefObject<HTMLElement | null>;
  // Called for Escape, unconditionally; a caller with a request in flight passes a function that ignores it.
  onClose: () => void;
  // The id of the one role="alert" slot rendered after the children.
  alertId: string;
  // Render the slot sr-only (a field error already shows the same text).
  alertHidden?: boolean;
  // Choice views: the slot sits visually directly under the view's heading.
  alertUnderHeading?: boolean;
  // The wider dialog (a comparison table is shown).
  wide?: boolean;
  // "alertdialog" for a confirm that asks before something is cleared; default "dialog".
  role?: "dialog" | "alertdialog";
  // Where focus goes on close when the opener is gone (before document.body).
  fallbackFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}

// The app's modal dialog: traps Tab, closes on Escape (without letting it reach page-level handlers), makes the rest of
// the page inert while open and restores focus to the opener on unmount. The backdrop click does nothing.
export function Dialog({
  labelledBy,
  describedBy,
  initialFocus,
  onClose,
  alertId,
  alertHidden,
  alertUnderHeading,
  wide,
  role = "dialog",
  fallbackFocus,
  children,
}: Props) {
  const { slotText, registerDialog, unregisterDialog } = useMessages();
  const [host] = useState(() => document.createElement("div"));
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  const initialRef = useRef(initialFocus);
  const fallbackRef = useRef(fallbackFocus);
  useEffect(() => {
    onCloseRef.current = onClose;
    initialRef.current = initialFocus;
    fallbackRef.current = fallbackFocus;
  });

  // Registered in a layout effect so that once the commit that removes the dialog has run, a say() sees no dialog open.
  useLayoutEffect(() => {
    const key = registerDialog(alertId);
    return () => unregisterDialog(key);
  }, [alertId, registerDialog, unregisterDialog]);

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
        const fallback = fallbackRef.current?.current;
        if (fallback !== undefined && fallback !== null && fallback.isConnected) {
          fallback.focus();
        } else {
          document.body.focus();
        }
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
    // Shift+Tab also wraps from an element inside the dialog that is not a tab stop (a tabindex=-1 heading, the container).
    const notStop = active instanceof HTMLElement && !items.includes(active);
    if (e.shiftKey && (active === first || !dialogRef.current?.contains(active) || notStop)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || !dialogRef.current?.contains(active))) {
      e.preventDefault();
      first.focus();
    }
  }

  return createPortal(
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && e.preventDefault()}>
      <div
        className={["dialog", wide === true ? "wide" : "", alertUnderHeading === true ? "alertfirst" : ""].filter((c) => c !== "").join(" ")}
        role={role}
        aria-modal="true"
        tabIndex={-1}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        ref={dialogRef}
        onKeyDown={onKeyDown}
      >
        {children}
        <p id={alertId} className={alertHidden === true ? "sr-only" : "fielderr"} role="alert">
          {slotText}
        </p>
      </div>
    </div>,
    host,
  );
}
