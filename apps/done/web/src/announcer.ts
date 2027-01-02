// The one screen-reader announcement region. This is the thin first version (Step 10 replaces it): both politeness
// values write the same `role="alert"` region, which is cleared and flushed before it is set so a repeated identical
// message is spoken again. Distinct from messages.ts `announce(set, message)`, which stays.
import { createElement, useEffect, useState } from "react";
import type { ReactElement } from "react";
import { flushSync } from "react-dom";

export type Politeness = "polite" | "assertive";

type Sink = (text: string, politeness: Politeness) => void;

let sink: Sink | null = null;

export function announce(text: string, politeness: Politeness): void {
  if (sink !== null) {
    sink(text, politeness);
  }
}

export interface Announcing {
  announce(text: string, politeness: Politeness): void;
}

export const systemAnnouncer: Announcing = { announce };

export function Announcer(): ReactElement {
  const [state, setState] = useState<{ text: string; politeness: Politeness }>({ text: "", politeness: "polite" });
  useEffect(() => {
    const mine: Sink = (text, politeness) => {
      flushSync(() => setState({ text: "", politeness }));
      setState({ text, politeness });
    };
    sink = mine;
    return () => {
      if (sink === mine) {
        sink = null;
      }
    };
  }, []);
  return createElement("div", { className: "sr-only", role: "alert", "data-announcer": "", "data-politeness": state.politeness }, state.text);
}
