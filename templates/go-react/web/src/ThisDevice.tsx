import { useEffect, useId, useRef, useState } from "react";
import type { Destination } from "./api";
import type { DeviceState, NeedsAttentionReason, PrepareResult, TurnOffResult, TurnOnResult, WebPush } from "./webpush";
import {
  WP_CHECKING,
  WP_DENIED,
  WP_EXPIRED_META,
  WP_EXPIRED_STATUS,
  WP_EXPIRED_STATUS_NO_TURN_ON,
  WP_IDLE_META,
  WP_IOS_HEADING,
  WP_IOS_HINT,
  WP_IOS_STEP_ADD_AFTER,
  WP_IOS_STEP_ADD_BEFORE,
  WP_IOS_STEP_ADD_BOLD,
  WP_IOS_STEP_OPEN,
  WP_IOS_STEP_SHARE,
  WP_IOS_TAB_META,
  WP_NOT_AVAILABLE,
  WP_NOT_CHECKED,
  WP_RELAY_DISABLED,
  WP_RETRY,
  WP_TURNED_OFF,
  WP_TURNED_ON,
  WP_UNSUBSCRIBE_FAILED,
  needsAttentionText,
  turnOffFailText,
  turnOnFailText,
} from "./webpushCopy";

// Whether the relay (the server's web push support) answered prepare(): pending until the first answer, n/a when the
// browser has no web push at all (unsupported or an iOS tab).
export type Relay = "pending" | "enabled" | "disabled" | "unavailable" | "n/a";

// The own-row actions as one interface object (the screen builds it; tests inject a fake). The three op methods return
// the module result; ThisDevice never calls webPush.turnOn/turnOff itself.
export interface DeviceRowActions {
  // The destination id (as a string) whose Send test is in flight, else null.
  testing: string | null;
  // The latest Send test sentence for a row.
  testResult: { id: number; text: string; err: boolean } | null;
  sendTest(d: Destination): void;
  checkAgain(d: Destination): void;
  remove(d: Destination): void;
  turnOn(rows: Destination[]): Promise<TurnOnResult>;
  turnOff(): Promise<TurnOffResult>;
  retryUnsubscribe(): Promise<TurnOffResult>;
}

type Base =
  | { tier: "none" }
  | { tier: "denied" }
  | { tier: "expired" }
  | { tier: "on" }
  | { tier: "needs_attention"; reason: NeedsAttentionReason };

export type View =
  | { tier: "checking" }
  | { tier: "ios_tab" }
  | { tier: "unsupported" }
  | { tier: "hidden" }
  | { tier: "relay_disabled"; base: Base }
  | { tier: "relay_unavailable"; base: Base }
  | Base;

function baseOf(state: DeviceState, blockedByPermission: boolean): Base {
  switch (state.s) {
    case "needs_attention":
      return { tier: "needs_attention", reason: state.reason };
    case "expired":
      return { tier: "expired" };
    case "on":
    case "reconnected":
      return { tier: "on" };
    default:
      return blockedByPermission ? { tier: "denied" } : { tier: "none" };
  }
}

// The precedence of the This device row: the first match wins. Pure and total: every combination maps to one view.
export function deviceView(relay: Relay, state: DeviceState, hasWebpushRows: boolean, blockedByPermission: boolean): View {
  if (relay === "pending") {
    return { tier: "checking" };
  }
  if (state.s === "ios_tab") {
    return { tier: "ios_tab" };
  }
  if (state.s === "unsupported") {
    return { tier: "unsupported" };
  }
  const base = baseOf(state, blockedByPermission);
  if (relay === "disabled") {
    return !hasWebpushRows && state.s === "none" ? { tier: "hidden" } : { tier: "relay_disabled", base };
  }
  if (relay === "unavailable") {
    return { tier: "relay_unavailable", base };
  }
  return base;
}

type Tone = "" | "ok" | "err";
type Msg = { text: string; tone: Tone };
const NO_MSG: Msg = { text: "", tone: "" };
type Op = "on" | "off" | "unsub";

export function relayFrom(res: PrepareResult): Relay | null {
  if (res.ok) {
    return "enabled";
  }
  switch (res.kind) {
    case "webpush_disabled":
      return "disabled";
    case "webpush_unavailable":
    case "sw_unavailable":
      return "unavailable";
    case "unsupported":
    case "ios_tab":
      return "n/a";
    default:
      return null; // busy and session_ended change nothing here
  }
}

function CheckingRow({ text }: { text: string }) {
  return (
    <li data-testid="this-device" className="devcheck">
      <div className="pinfo">
        <strong>This device</strong>
        <div className="meta">{text}</div>
      </div>
    </li>
  );
}

function metaFor(base: Base): string {
  switch (base.tier) {
    case "on":
      return "This device · on";
    case "expired":
      return WP_EXPIRED_META;
    case "needs_attention":
      return "This device · needs attention";
    default:
      return WP_IDLE_META;
  }
}

function baseOfView(view: View): Base | null {
  switch (view.tier) {
    case "checking":
    case "ios_tab":
    case "unsupported":
    case "hidden":
      return null;
    case "relay_disabled":
    case "relay_unavailable":
      return view.base;
    default:
      return view;
  }
}

type Props = {
  // Used only for the relay retry's prepare(); Turn on and Turn off go through `actions`.
  webPush: WebPush;
  actions: DeviceRowActions;
  // The webpush destinations (own row included).
  rows: Destination[];
  relay: Relay;
  // null before the first reconcile result.
  state: DeviceState | null;
  loadFailed: boolean;
  // True while the post-operation marker is set (keeps Turn on, Turn off and the unsubscribe retry busy).
  postOpPending: boolean;
  locked: boolean;
  confirmOpen: boolean;
  // A successful relay retry reports the new relay value here (the parent keeps its own copy in step).
  onRelay?: (relay: Relay) => void;
  onSessionEnded?: () => void;
};

function stateKeyOf(state: DeviceState | null): string {
  if (state === null) {
    return "";
  }
  return state.s === "needs_attention" ? `${state.s}:${state.reason}` : state.s;
}

export function ThisDevice(props: Props) {
  const { webPush, actions, rows, relay: relayProp, state, loadFailed, postOpPending, locked, confirmOpen } = props;
  const { onRelay, onSessionEnded } = props;
  const statusId = useId();
  const hintId = useId();

  // Relay contract: `relayProp` is the parent's value. A successful retry writes the new value to this override,
  // tagged with the prop it replaced; the override applies only while the prop is unchanged, so a newer prop wins.
  const [override, setOverride] = useState<{ from: Relay; value: Relay } | null>(null);
  const relay = override !== null && override.from === relayProp ? override.value : relayProp;
  // A new prop value ends any earlier retry result, so an old override cannot come back when the prop returns to it.
  useEffect(() => {
    setOverride(null);
  }, [relayProp]);

  const [busy, setBusy] = useState<Op | "relay" | null>(null);
  const [lastOp, setLastOp] = useState<Op | null>(null);
  const flight = useRef(false);
  const [blocked, setBlocked] = useState(false);
  // The unsubscribe retry is pending: a Turn off or retry ended with `unsubscribe_failed` and none succeeded since.
  const [unsubFailed, setUnsubFailed] = useState(false);
  const [msg, setMsg] = useState<Msg>(NO_MSG);
  const [pending, setPending] = useState<Msg | null>(null);
  // The Send test result a device-state change retired (compared by identity, so a newer result shows).
  const [retiredTest, setRetiredTest] = useState<DeviceRowActions["testResult"]>(null);
  // True from the start of a Turn on, Turn off or retry until the first device-state change after it: that change is
  // the operation's own, so it keeps the operation's sentence. Any other action ends the protection.
  const ownChange = useRef(false);
  const lastTestResult = useRef(actions.testResult);
  lastTestResult.current = actions.testResult;

  // Clear then set, so an identical repeated message is spoken again.
  useEffect(() => {
    if (pending !== null) {
      setMsg(pending);
      setPending(null);
    }
  }, [pending]);

  function announce(next: Msg) {
    setMsg(NO_MSG);
    setPending(next);
  }

  function clearBlocked() {
    setBlocked(false);
    setMsg((m) => (m.text === WP_DENIED ? NO_MSG : m));
  }

  // Any device-state change clears the held operation message and the own-row test result, except the change the
  // operation itself produced, which keeps its sentence.
  const stateKey = stateKeyOf(state);
  const seenKey = useRef(stateKey);
  useEffect(() => {
    if (seenKey.current === stateKey) {
      return;
    }
    seenKey.current = stateKey;
    if (stateKey.startsWith("on") || stateKey.startsWith("needs_attention")) {
      setBlocked(false);
      setMsg((m) => (m.text === WP_DENIED ? NO_MSG : m));
    }
    if (ownChange.current) {
      ownChange.current = false;
      return;
    }
    setBlocked(false);
    setMsg(NO_MSG);
    setPending(null);
    setRetiredTest(lastTestResult.current);
  }, [stateKey]);

  // The post-operation marker ending closes the operation's window: a device-state change after it is not the
  // operation's own (the effect above runs first, so a change in the same commit still counts as its own).
  const wasPostOp = useRef(postOpPending);
  useEffect(() => {
    if (wasPostOp.current && !postOpPending) {
      ownChange.current = false;
    }
    wasPostOp.current = postOpPending;
  }, [postOpPending]);

  if (state === null) {
    return <CheckingRow text={loadFailed ? WP_NOT_CHECKED : WP_CHECKING} />;
  }

  const ownId = "rowId" in state ? state.rowId : null;
  const own = ownId === null ? undefined : rows.find((r) => r.id === ownId);
  const view = deviceView(relay, state, rows.length > 0, blocked);

  if (view.tier === "hidden") {
    return null;
  }
  if (view.tier === "checking") {
    return <CheckingRow text={WP_CHECKING} />;
  }
  if (view.tier === "ios_tab") {
    return (
      <li data-testid="this-device">
        <div className="pinfo">
          <strong>This device</strong>
          <div className="meta">{WP_IOS_TAB_META}</div>
        </div>
        <div className="ntfysetup" role="group" aria-labelledby={`${statusId}-ios`}>
          <h3 id={`${statusId}-ios`}>{WP_IOS_HEADING}</h3>
          <p className="hint">{WP_IOS_HINT}</p>
          <ol className="hint">
            <li>{WP_IOS_STEP_SHARE}</li>
            <li>
              {WP_IOS_STEP_ADD_BEFORE}
              <strong>{WP_IOS_STEP_ADD_BOLD}</strong>
              {WP_IOS_STEP_ADD_AFTER}
            </li>
            <li>{WP_IOS_STEP_OPEN}</li>
          </ol>
        </div>
      </li>
    );
  }
  if (view.tier === "unsupported") {
    return (
      <li data-testid="this-device">
        <div className="pinfo">
          <strong>This device</strong>
          <div className="meta">{WP_NOT_AVAILABLE}</div>
        </div>
      </li>
    );
  }

  const base = baseOfView(view) ?? { tier: "none" as const };
  const relayTier = view.tier === "relay_disabled" ? "disabled" : view.tier === "relay_unavailable" ? "unavailable" : "ok";
  const turnOffFailedBase = base.tier === "needs_attention" && base.reason === "turn_off_failed";
  // While the unsubscribe retry is pending the row offers only that retry (mock T8).
  const unsubPending = unsubFailed && (base.tier === "none" || base.tier === "denied" || turnOffFailedBase);
  const wantsTurnOn =
    !unsubPending &&
    (base.tier === "none" || base.tier === "denied" || base.tier === "expired" || base.tier === "needs_attention");
  const wantsTurnOff = !unsubPending && (base.tier === "on" || turnOffFailedBase);
  const reasonDenied = base.tier === "needs_attention" && base.reason === "denied";

  async function settle(op: Op, run: Promise<TurnOnResult | TurnOffResult>) {
    flight.current = true;
    setLastOp(op);
    setBusy(op);
    let res: TurnOnResult | TurnOffResult;
    try {
      res = await run;
    } catch {
      res = { ok: false, kind: "generic" };
    } finally {
      flight.current = false;
      setBusy(null);
    }
    if (!res.ok && res.kind === "session_ended") {
      onSessionEnded?.();
      return;
    }
    if (op === "on") {
      showTurnOn(res);
    } else {
      showTurnOff(res);
    }
  }

  function showTurnOn(res: TurnOnResult | TurnOffResult) {
    if (res.ok) {
      setBlocked(false);
      setUnsubFailed(false);
      announce({ text: WP_TURNED_ON, tone: "ok" });
      return;
    }
    if (res.kind === "denied") {
      setBlocked(true);
      announce({ text: WP_DENIED, tone: "err" });
      return;
    }
    clearBlocked();
    const text = turnOnFailText(res.kind);
    announce({ text, tone: res.kind === "dismissed" || res.kind === "needs_tap" ? "" : "err" });
  }

  function showTurnOff(res: TurnOnResult | TurnOffResult) {
    if (res.ok) {
      setUnsubFailed(false);
      announce({ text: WP_TURNED_OFF, tone: "ok" });
      return;
    }
    if (res.kind === "unsubscribe_failed") {
      setUnsubFailed(true);
    }
    const text = turnOffFailText(res.kind);
    announce({ text, tone: text === "" ? "" : "err" });
  }

  function onTurnOn() {
    if (flight.current || postOpPending || confirmOpen || locked) {
      return;
    }
    ownChange.current = true;
    // First statement that does work: the module's turnOn is reached before any await, keeping the user gesture.
    const run = actions.turnOn(rows);
    void settle("on", run);
  }

  function onTurnOff() {
    if (flight.current || postOpPending || confirmOpen || locked) {
      return;
    }
    ownChange.current = true;
    const run = actions.turnOff();
    void settle("off", run);
  }

  function onUnsubRetry() {
    if (flight.current || postOpPending || locked) {
      return;
    }
    ownChange.current = true;
    const run = actions.retryUnsubscribe();
    void settle("unsub", run);
  }

  async function onRelayRetry() {
    if (flight.current || locked) {
      return;
    }
    flight.current = true;
    setBusy("relay");
    let res: PrepareResult;
    try {
      res = await webPush.prepare();
    } catch {
      res = { ok: false, kind: "webpush_unavailable" };
    } finally {
      flight.current = false;
      setBusy(null);
    }
    if (!res.ok && res.kind === "session_ended") {
      onSessionEnded?.();
      return;
    }
    const next = relayFrom(res);
    if (next === null) {
      return;
    }
    setOverride({ from: relayProp, value: next });
    onRelay?.(next);
    if (next === "unavailable") {
      announce({ text: WP_RETRY, tone: "err" });
    } else {
      setMsg((m) => (m.text === WP_RETRY ? NO_MSG : m));
    }
  }

  function onSendTest() {
    if (own === undefined || actions.testing === String(own.id) || locked) {
      return;
    }
    ownChange.current = false;
    setMsg(NO_MSG);
    actions.sendTest(own);
  }

  function onCheckAgain(d: Destination) {
    ownChange.current = false;
    actions.checkAgain(d);
  }

  function onRemove(d: Destination) {
    ownChange.current = false;
    actions.remove(d);
  }

  const turnOnBusy = busy === "on" || postOpPending;
  const turnOnShowsBusy = busy === "on" || (postOpPending && lastOp === "on");
  const turnOffBusy = busy === "off" || postOpPending;
  const turnOffShowsBusy = busy === "off" || (postOpPending && lastOp === "off");
  const unsubBusy = busy === "unsub" || postOpPending;
  const unsubShowsBusy = busy === "unsub" || (postOpPending && lastOp === "unsub");
  const testing = own !== undefined && actions.testing === String(own.id);
  const turnOnDisabled = turnOnBusy || confirmOpen || locked || base.tier === "denied" || reasonDenied;
  const turnOnShown = wantsTurnOn && relayTier === "ok";

  // The status line: a held operation sentence first, then the unsubscribe retry's, the unreachable relay's, a Send
  // test result, and last what an expired row needs (the full "Tap Turn on" sentence only where Turn on is shown).
  let status: Msg = msg;
  if (status.text === "" && unsubPending) {
    status = { text: WP_UNSUBSCRIBE_FAILED, tone: "err" };
  }
  if (status.text === "" && relayTier === "unavailable") {
    status = { text: WP_RETRY, tone: "err" };
  }
  const testResult = actions.testResult;
  if (status.text === "" && own !== undefined && testResult !== null && testResult !== retiredTest && testResult.id === own.id) {
    status = { text: testResult.text, tone: testResult.err ? "err" : "ok" };
  }
  if (status.text === "" && base.tier === "expired") {
    status = { text: turnOnShown ? WP_EXPIRED_STATUS : WP_EXPIRED_STATUS_NO_TURN_ON, tone: "err" };
  }
  const describedBy = base.tier === "denied" ? statusId : reasonDenied ? hintId : undefined;
  // No hint names a Turn on the relay tier hides: relay disabled gives its own reason, relay unavailable gives none.
  let hintText = "";
  if (!unsubPending) {
    if (base.tier === "needs_attention" && !turnOffFailedBase) {
      hintText = relayTier === "disabled" ? WP_RELAY_DISABLED : relayTier === "unavailable" ? "" : needsAttentionText(base.reason);
    } else if (turnOffFailedBase) {
      hintText = needsAttentionText("turn_off_failed");
    } else if (relayTier === "disabled" && wantsTurnOn) {
      hintText = WP_RELAY_DISABLED;
    }
  }
  const title = own !== undefined && !unsubPending ? own.label : "This device";
  const meta = unsubPending ? WP_IDLE_META : metaFor(base);

  return (
    <li data-testid="this-device">
      <div className="pinfo">
        <strong>{title}</strong>
        <div className="meta">{meta}</div>
      </div>
      <div className="actions">
        {turnOnShown && (
          <button
            className="primary"
            type="button"
            data-trigger="webpush-turn-on"
            aria-disabled={turnOnDisabled ? "true" : undefined}
            aria-busy={turnOnBusy ? "true" : undefined}
            aria-describedby={describedBy}
            aria-label={turnOnShowsBusy ? "Turning on…: this device" : "Turn on notifications for this device"}
            onClick={onTurnOn}
          >
            {turnOnShowsBusy ? "Turning on…" : "Turn on"}
          </button>
        )}
        {wantsTurnOn && relayTier === "unavailable" && (
          <button
            className="secondary"
            type="button"
            data-trigger="webpush-retry"
            aria-disabled={busy === "relay" || locked ? "true" : undefined}
            aria-busy={busy === "relay" ? "true" : undefined}
            aria-label="Retry reaching the notification service"
            onClick={() => void onRelayRetry()}
          >
            Try again
          </button>
        )}
        {unsubPending && (
          <button
            className="secondary"
            type="button"
            data-trigger="webpush-unsubscribe-retry"
            aria-disabled={unsubBusy || locked ? "true" : undefined}
            aria-busy={unsubBusy ? "true" : undefined}
            aria-label={unsubShowsBusy ? "Turning off…: this device" : "Finish turning off this browser"}
            onClick={onUnsubRetry}
          >
            {unsubShowsBusy ? "Turning off…" : "Try again"}
          </button>
        )}
        {base.tier === "on" && own !== undefined && (
          <button
            className="secondary"
            type="button"
            data-trigger="webpush-test"
            aria-disabled={testing || locked ? "true" : undefined}
            aria-busy={testing ? "true" : undefined}
            aria-label={testing ? "Sending…: this device" : "Send test to this device"}
            onClick={onSendTest}
          >
            {testing ? "Sending…" : "Send test"}
          </button>
        )}
        {base.tier === "expired" && own !== undefined && (
          <button
            className="secondary"
            type="button"
            data-check={own.id}
            aria-disabled={locked ? "true" : undefined}
            aria-label={`Check again: ${own.label}`}
            onClick={() => onCheckAgain(own)}
          >
            Check again
          </button>
        )}
        {wantsTurnOff && (
          <button
            className="secondary"
            type="button"
            data-trigger="webpush-turn-off"
            aria-disabled={turnOffBusy || confirmOpen || locked ? "true" : undefined}
            aria-busy={turnOffBusy ? "true" : undefined}
            aria-label={turnOffShowsBusy ? "Turning off…: this device" : "Turn off notifications for this device"}
            onClick={onTurnOff}
          >
            {turnOffShowsBusy ? "Turning off…" : "Turn off"}
          </button>
        )}
        {!unsubPending && (base.tier === "expired" || base.tier === "needs_attention") && own !== undefined && (
          <button
            className="secondary"
            type="button"
            data-remove={own.id}
            aria-label={`Remove destination ${own.label}`}
            onClick={() => onRemove(own)}
          >
            Remove
          </button>
        )}
      </div>
      {hintText !== "" && (
        <p className="hint" id={hintId}>
          {hintText}
        </p>
      )}
      <p className={status.tone === "" ? "status" : `status ${status.tone}`} role="status" id={statusId}>
        {status.text}
      </p>
    </li>
  );
}
