import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { postDateTest } from "./api";
import type { Destination, Failure } from "./api";
import { failureText } from "./messages";
import { useThisDevice } from "./useThisDevice";
import type { RoutingInfo } from "./useRouting";
import { announce } from "./util";
import type { WebPush } from "./webpush";
import type { DeviceReader, SubscriptionReader } from "./webpush-dates";
import {
  WP_CHECKING,
  WP_DATE_TEST_ARIA,
  WP_DATE_TEST_BLOCKED_AFTER,
  WP_DATE_TEST_BLOCKED_BEFORE,
  WP_DATE_TEST_BUTTON,
  WP_DATE_TEST_CHANGED,
  WP_DATE_TEST_CHANGED_BASE,
  WP_DATE_TEST_GONE,
  WP_DATE_TEST_HINT,
  WP_DATE_TEST_IOS_AFTER,
  WP_DATE_TEST_IOS_BEFORE,
  WP_DATE_TEST_NOT_CHECKED,
  WP_DATE_TEST_NOW_OFF,
  WP_DATE_TEST_OFF_AFTER,
  WP_DATE_TEST_OFF_BEFORE,
  WP_DATE_TEST_SENDING,
  WP_DATE_TEST_SENDING_ARIA,
  WP_DATE_TEST_SENT,
  WP_DATE_TEST_UNSUPPORTED,
  WP_EXPIRED_AFTER_TEST,
} from "./webpushCopy";

type Tone = "ok" | "err";
// A device failure whose dests refresh is still settling: the sentence waits for the post-refresh state.
type Pending = { kind: Failure["kind"]; destsAtFailure: Destination[] | null };

const FLIP_KINDS = ["destination_stale", "destination_not_found", "destination_changed"];

// The date-screen sentence for a failed test. Never edits the shared `failureText` entries Settings pins.
export function dateTestFailureText(kind: Failure["kind"]): string {
  switch (kind) {
    case "destination_changed":
      return WP_DATE_TEST_CHANGED;
    case "destination_not_found":
      return WP_DATE_TEST_GONE;
    default:
      return failureText(kind);
  }
}

// Joins two sentences with one space, adding a final period to the first when it lacks one.
export function joinSentences(first: string, second: string): string {
  return /[.!?]$/.test(first) ? `${first} ${second}` : `${first}. ${second}`;
}

function failureSentence(kind: Failure["kind"], withSuffix: boolean): string {
  if (kind === "destination_stale") {
    return withSuffix ? joinSentences(WP_EXPIRED_AFTER_TEST, WP_DATE_TEST_NOW_OFF) : WP_EXPIRED_AFTER_TEST;
  }
  if (!withSuffix) {
    return dateTestFailureText(kind);
  }
  const base = kind === "destination_changed" ? WP_DATE_TEST_CHANGED_BASE : dateTestFailureText(kind);
  return joinSentences(base, WP_DATE_TEST_NOW_OFF);
}

const SETTINGS = <a href="#/settings">Settings</a>;

// "Send a test" in the My reminders card: sends this date's reminder to this device only, via its own row id.
export function DateTest({
  birthdayId,
  webPush,
  deviceReader,
  subscriptionReader,
  routing,
  disabled,
  onNotFound,
  onSessionFailure,
}: {
  birthdayId: number;
  webPush: WebPush | null;
  deviceReader: DeviceReader | null;
  subscriptionReader: SubscriptionReader | null;
  routing: RoutingInfo;
  disabled: boolean;
  // The date itself is gone (`not_found`): Detail shows its not-found panel.
  onNotFound: () => void;
  onSessionFailure: (f: Failure) => boolean;
}) {
  const device = useThisDevice(webPush, deviceReader, subscriptionReader, routing);
  const state = device.state;
  const hintId = useId();
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState("");
  const [tone, setTone] = useState<Tone>("ok");
  const [refreshed, setRefreshed] = useState(false);
  const sendingRef = useRef(false);
  const alive = useRef(true);
  const pending = useRef<Pending | null>(null);
  const latest = useRef({ routing, onNotFound, onSessionFailure, disabled });
  latest.current = { routing, onNotFound, onSessionFailure, disabled };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function say(text: string, t: Tone) {
    setTone(t);
    announce(setStatus, text);
  }

  // Announces a device failure once, from the state after the dests refresh settled for the new array.
  const dests = routing.dests;
  const settledFor = device.forDests;
  useEffect(() => {
    const p = pending.current;
    if (!refreshed || p === null || !alive.current) {
      return;
    }
    if (dests === p.destsAtFailure || settledFor !== dests) {
      return;
    }
    pending.current = null;
    setRefreshed(false);
    // announce() flushes synchronously, which React refuses inside an effect: defer it (pending is already cleared).
    const sentence = failureSentence(p.kind, state.s !== "on");
    queueMicrotask(() => {
      if (alive.current) {
        say(sentence, "err");
      }
    });
  }, [refreshed, dests, settledFor, state.s]);

  function deviceFailed(kind: Failure["kind"]) {
    const p: Pending = { kind, destsAtFailure: latest.current.routing.dests };
    pending.current = p;
    void latest.current.routing.reloadDests().then((applied) => {
      if (!alive.current || pending.current !== p) {
        return;
      }
      if (applied) {
        setRefreshed(true);
        return;
      }
      pending.current = null;
      say(failureSentence(kind, false), "err");
    });
  }

  async function send() {
    if (state.s !== "on" || latest.current.disabled || sendingRef.current) {
      return;
    }
    sendingRef.current = true;
    pending.current = null;
    setRefreshed(false);
    setSending(true);
    setStatus("");
    let res: Awaited<ReturnType<typeof postDateTest>>;
    try {
      res = await postDateTest(birthdayId, state.rowId);
    } catch {
      res = { kind: "generic" };
    }
    sendingRef.current = false;
    if (!alive.current) {
      return;
    }
    setSending(false);
    if (res.kind === "ok") {
      say(WP_DATE_TEST_SENT, "ok");
      return;
    }
    if (latest.current.onSessionFailure(res)) {
      return;
    }
    if (res.kind === "not_found") {
      latest.current.onNotFound();
      return;
    }
    if (FLIP_KINDS.includes(res.kind)) {
      deviceFailed(res.kind);
      return;
    }
    if (res.kind === "not_webpush") {
      void latest.current.routing.reloadDests();
    }
    say(dateTestFailureText(res.kind), "err");
  }

  let hint: ReactNode = WP_DATE_TEST_HINT;
  switch (state.s) {
    case "checking":
      hint = WP_CHECKING;
      break;
    case "check_failed":
      hint = WP_DATE_TEST_NOT_CHECKED;
      break;
    case "off":
      hint = (
        <>
          {WP_DATE_TEST_OFF_BEFORE}
          {SETTINGS}
          {WP_DATE_TEST_OFF_AFTER}
        </>
      );
      break;
    case "blocked":
      hint = (
        <>
          {WP_DATE_TEST_BLOCKED_BEFORE}
          {SETTINGS}
          {WP_DATE_TEST_BLOCKED_AFTER}
        </>
      );
      break;
    case "ios_tab":
      hint = (
        <>
          {WP_DATE_TEST_IOS_BEFORE}
          {SETTINGS}
          {WP_DATE_TEST_IOS_AFTER}
        </>
      );
      break;
    case "unsupported":
      hint = WP_DATE_TEST_UNSUPPORTED;
      break;
    default:
      break;
  }

  const busy = sending || state.s === "checking";
  const blocked = state.s !== "on" || sending || disabled;
  return (
    <div className="datetest">
      <div className="row">
        <button
          className="secondary"
          type="button"
          data-trigger="date-test"
          aria-describedby={hintId}
          aria-label={sending ? WP_DATE_TEST_SENDING_ARIA : WP_DATE_TEST_ARIA}
          aria-disabled={blocked ? "true" : undefined}
          aria-busy={busy ? "true" : undefined}
          onClick={() => void send()}
        >
          {sending ? WP_DATE_TEST_SENDING : WP_DATE_TEST_BUTTON}
        </button>
      </div>
      <p className="hint" id={hintId}>
        {hint}
      </p>
      <p className={`status ${tone}`} role="status">
        {status}
      </p>
    </div>
  );
}
