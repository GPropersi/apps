import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { flushSync } from "react-dom";
import { announce } from "./messages";

export type MessageAction = { label: string; run: () => void };
export type Message = { id: number; text: string; action?: MessageAction };

// At most this many plain messages show at once; the oldest plain one drops first. Action messages are never dropped.
const MAX_PLAIN = 3;

export type MessageStore = {
  // The page region's messages, oldest first.
  messages: Message[];
  // What the open dialog's role="alert" slot shows: a failure (setAlert) outranks an outcome text (say).
  slotText: string;
  // Posts an outcome message. `from` is the key of the dialog that started the write (currentDialogKey()).
  say: (text: string, action?: MessageAction, from?: number) => void;
  // Queues a message that is published once, right after the next route change (which clears the others), then dropped.
  sayAfterRoute: (text: string) => void;
  currentDialogKey: () => number | null;
  dismiss: (id: number) => void;
  // Dialog-local failure/validation text: fills only the open dialog's slot, never queued or moved.
  setAlert: (text: string) => void;
  // Empties the slot's outcome (say) text.
  clearSay: () => void;
  // Scrolls the region into view when a message is waiting and focus is on document.body; clears the flag either way.
  flushRegionScroll: () => void;
  // Dialog registration (a layout effect in Dialog): returns the per-open key.
  registerDialog: (alertId: string) => number;
  unregisterDialog: (key: number) => void;
  // Set by the page region (Notices) on its section.
  regionRef: RefObject<HTMLElement | null>;
};

const NO_REGION: RefObject<HTMLElement | null> = { current: null };

// The default works without a provider: nothing is stored, nothing is shown.
const DEFAULT_STORE: MessageStore = {
  messages: [],
  slotText: "",
  say: () => undefined,
  sayAfterRoute: () => undefined,
  currentDialogKey: () => null,
  dismiss: () => undefined,
  setAlert: () => undefined,
  clearSay: () => undefined,
  flushRegionScroll: () => undefined,
  registerDialog: () => 0,
  unregisterDialog: () => undefined,
  regionRef: NO_REGION,
};

const MessageContext = createContext<MessageStore>(DEFAULT_STORE);

export function useMessages(): MessageStore {
  return useContext(MessageContext);
}

type SayText = { text: string; action?: MessageAction };

export function MessageProvider({
  setNotice,
  routeKey,
  children,
}: {
  // The always-rendered app-notice live region's setter (the channel used when no dialog is open).
  setNotice: Dispatch<SetStateAction<string>>;
  // A change clears every message.
  routeKey: string;
  children: ReactNode;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [slotSay, setSlotSay] = useState("");
  const [slotAlert, setSlotAlert] = useState("");
  const dialogRef = useRef<{ key: number; alertId: string } | null>(null);
  const sayRef = useRef<SayText | null>(null);
  const keyRef = useRef(0);
  const idRef = useRef(0);
  const needsScroll = useRef(false);
  const pendingFlush = useRef(false);
  const [flushTick, setFlushTick] = useState(0);
  const regionRef = useRef<HTMLElement | null>(null);
  const setNoticeRef = useRef(setNotice);
  setNoticeRef.current = setNotice;

  const afterRouteRef = useRef<string[]>([]);
  const firstRoute = useRef(true);

  const queue = useCallback((text: string, action?: MessageAction) => {
    idRef.current += 1;
    const msg: Message = action === undefined ? { id: idRef.current, text } : { id: idRef.current, text, action };
    setMessages((prev) => {
      const next = [...prev, msg];
      let plain = next.filter((m) => m.action === undefined).length;
      const out: Message[] = [];
      for (const m of next) {
        if (m.action === undefined && plain > MAX_PLAIN) {
          plain -= 1;
          continue;
        }
        out.push(m);
      }
      return out;
    });
    // An action message is pinned to the bottom of the screen, so posting one never scrolls the page.
    if (action === undefined) {
      needsScroll.current = true;
    }
  }, []);

  // A route change clears every message, then publishes what sayAfterRoute queued (once: the queue is emptied).
  useEffect(() => {
    if (firstRoute.current) {
      firstRoute.current = false;
      return;
    }
    setMessages([]);
    needsScroll.current = false;
    const waiting = afterRouteRef.current;
    afterRouteRef.current = [];
    for (const text of waiting) {
      announce(setNoticeRef.current, text);
      queue(text);
    }
  }, [routeKey, queue]);

  const sayAfterRoute = useCallback((text: string) => {
    afterRouteRef.current.push(text);
  }, []);

  const say = useCallback(
    (text: string, action?: MessageAction, from?: number) => {
      const open = dialogRef.current;
      if (open !== null && (from === undefined || from === open.key)) {
        // The owning dialog is open: its slot only, never app-notice. Clear first so identical text is announced again.
        flushSync(() => setSlotSay(""));
        sayRef.current = action === undefined ? { text } : { text, action };
        setSlotSay(text);
        return;
      }
      if (open === null) {
        announce(setNoticeRef.current, text);
      }
      // A different dialog is open: region only, unannounced.
      queue(text, action);
    },
    [queue],
  );

  const registerDialog = useCallback((alertId: string) => {
    keyRef.current += 1;
    dialogRef.current = { key: keyRef.current, alertId };
    sayRef.current = null;
    setSlotSay("");
    setSlotAlert("");
    return keyRef.current;
  }, []);

  const unregisterDialog = useCallback(
    (key: number) => {
      if (dialogRef.current?.key !== key) {
        return;
      }
      dialogRef.current = null;
      const carried = sayRef.current;
      sayRef.current = null;
      setSlotSay("");
      setSlotAlert("");
      if (carried !== null) {
        // Shown in the slot already (and announced there): the region gets it without a second announcement.
        queue(carried.text, carried.action);
      }
    },
    [queue],
  );

  const setAlert = useCallback((text: string) => {
    if (dialogRef.current !== null) {
      setSlotAlert(text);
    }
  }, []);

  const clearSay = useCallback(() => {
    sayRef.current = null;
    setSlotSay("");
  }, []);

  const dismiss = useCallback((id: number) => {
    setMessages((prev) => prev.filter((m) => m.id !== id));
  }, []);

  const currentDialogKey = useCallback(() => dialogRef.current?.key ?? null, []);

  const keepFocusOrRegionInView = useCallback(() => {
    needsScroll.current = false;
    const a = document.activeElement;
    if (a === null || a === document.body) {
      regionRef.current?.scrollIntoView({ block: "nearest" });
    } else if (a instanceof HTMLElement && !a.closest("section.notices")) {
      // The region just grew above the content; an engine without scroll anchoring (WebKit) leaves the focused element
      // pushed off the edge, so keep it in view (focus wins over the region).
      a.scrollIntoView?.({ block: "nearest" });
    }
  }, []);

  const flushRegionScroll = useCallback(() => {
    if (!needsScroll.current) {
      return;
    }
    if (regionRef.current === null) {
      // The first message's region is not committed yet: finish after the commit (the layout effect below).
      pendingFlush.current = true;
      setFlushTick((t) => t + 1);
      return;
    }
    keepFocusOrRegionInView();
  }, [keepFocusOrRegionInView]);

  useLayoutEffect(() => {
    if (pendingFlush.current) {
      pendingFlush.current = false;
      if (needsScroll.current) {
        keepFocusOrRegionInView();
      }
    }
  }, [flushTick, messages, keepFocusOrRegionInView]);

  const slotText = slotAlert !== "" ? slotAlert : slotSay;
  const value = useMemo<MessageStore>(
    () => ({
      messages,
      slotText,
      say,
      sayAfterRoute,
      currentDialogKey,
      dismiss,
      setAlert,
      clearSay,
      flushRegionScroll,
      registerDialog,
      unregisterDialog,
      regionRef,
    }),
    [messages, slotText, say, sayAfterRoute, currentDialogKey, dismiss, setAlert, clearSay, flushRegionScroll, registerDialog, unregisterDialog],
  );
  return <MessageContext.Provider value={value}>{children}</MessageContext.Provider>;
}
