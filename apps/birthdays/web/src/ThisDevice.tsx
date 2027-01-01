import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Destination } from "./api";
import { DeviceDetails } from "./DeviceDetails";
import { DeviceNameField, RenameButton, RenameForm } from "./DeviceNameField";
import type { RenameControl } from "./DeviceNameField";
import { checkDeviceName, defaultName, liveAppleRows } from "./deviceText";
import { rowName } from "./format";
import { DEVICE_NAME_ERROR } from "./messages";
import { TapTrail } from "./TapTrail";
import { clearTrail, defaultTrail } from "./taptrail";
import type { TrailAccess } from "./taptrail";
import type { DeviceState, NeedsAttentionReason, PrepareResult, TurnOffResult, TurnOnResult, WebPush } from "./webpush";
import {
  WP_CHECKING,
  WP_DENIED,
  WP_IDLE_META,
  WP_IOS_TAB_META,
  WP_NAME_NOT_SAVED,
  WP_NOT_AVAILABLE,
  WP_NOT_CHECKED,
  WP_RELAY_DISABLED,
  WP_RETRY,
  WP_TURNED_OFF,
  WP_TURNED_ON,
  needsAttentionText,
  turnOffFailText,
  turnOnFailText,
} from "./webpushCopy";

// Whether the relay (the Dates server's web push support) answered prepare(): pending until the first answer, n/a
// when the browser has no web push at all (unsupported or an iOS tab).
export type Relay = "pending" | "enabled" | "disabled" | "unavailable" | "n/a";

// The own-row actions as one interface object (SettingsTab builds it; tests inject a fake). The three op methods
// return the module result; ThisDevice never calls webPush.turnOn/turnOff itself.
export interface DeviceRowActions {
  // The destination id (as a string) whose Send test is in flight, else null.
  testing: string | null;
  // The latest Send test sentence for a row.
  testResult: { id: number; text: string; err: boolean } | null;
  sendTest(d: Destination): void;
  checkAgain(d: Destination): void;
  remove(d: Destination): void;
  // `name` is passed only when the person edited the device name; the result says when notifications are on but the
  // name could not be saved.
  turnOn(rows: Destination[], name?: string): Promise<TurnOnResult & { nameNotSaved?: boolean }>;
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
      return "This device · expired, not used for reminders";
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
  // The tap trail (reader + clear), an interface, never a callback; the real Cache Storage one when omitted.
  trail?: TrailAccess;
  // The rename controller (Settings builds it); without it the own row has no Rename button.
  rename?: RenameControl;
  // This browser's system ("iPhone", "iPad", ...) for the Safari tab note; derived from the user agent when omitted.
  system?: string;
};

// The note above the Safari tab steps: which Home Screen devices of this system are already registered. Null when none.
function IosTabNote({ rows, system }: { rows: Destination[]; system: string }) {
  const matches = liveAppleRows(rows, system);
  if (matches.length === 0) {
    return null;
  }
  if (matches.length > 1) {
    return (
      <p className="offnote" data-testid="ios-tab-note">
        <strong>{`Dates is already on the Home Screen of ${matches.length} ${system}s.`}</strong>
        {` Reminders go to them. If one is this ${system}, you are all set: open Dates from the Home Screen to manage it.`}
      </p>
    );
  }
  const name = matches[0].label;
  const custom = name.toLowerCase() !== system.toLowerCase();
  return (
    <p className="offnote" data-testid="ios-tab-note">
      <strong>{`Dates is already on an ${system}’s Home Screen.`}</strong>
      {` Reminders go to that ${system}${custom ? `, which you called “${name}”` : ""}. If it is this one, you are all set: open Dates from the Home Screen to manage it.`}
    </p>
  );
}

export function ThisDevice(props: Props) {
  const { webPush, actions, rows, relay: relayProp, state, loadFailed, postOpPending, locked, confirmOpen } = props;
  const { onRelay, onSessionEnded, rename } = props;
  // The Turn on name: the field is prefilled with the default name and only an edited value is sent.
  const defaultDeviceName = useMemo(
    () => defaultName(navigator.userAgent, navigator.maxTouchPoints),
    [],
  );
  const system = props.system ?? defaultDeviceName;
  const [turnOnName, setTurnOnName] = useState(defaultDeviceName);
  const [turnOnNameErr, setTurnOnNameErr] = useState("");
  const turnOnNameRef = useRef<HTMLInputElement>(null);
  // Diagnostic for the iPhone tap investigation, reviewed in the follow-up fix plan (see TapTrail.tsx). Turn on, Turn
  // off and the unsubscribe retry clear it; Remove of the own row clears it in Settings.
  const defaultTrailAccess = useMemo(() => defaultTrail(), []);
  const trail: TrailAccess = props.trail ?? defaultTrailAccess;
  // Bumped after a clear so a mounted panel re-reads (a clear can land after the panel's first read).
  const [trailEpoch, setTrailEpoch] = useState(0);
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
  const [unsubFailed, setUnsubFailed] = useState(false);
  const [msg, setMsg] = useState<Msg>(NO_MSG);
  const [pending, setPending] = useState<Msg | null>(null);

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

  const stateKind = state === null ? null : state.s;
  useEffect(() => {
    if (stateKind === "on" || stateKind === "needs_attention") {
      setBlocked(false);
      setMsg((m) => (m.text === WP_DENIED ? NO_MSG : m));
    }
  }, [stateKind]);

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
    const device = system === "iPad" ? "iPad" : "iPhone";
    const note = <IosTabNote rows={rows} system={device} />;
    const hasNote = liveAppleRows(rows, device).length > 0;
    return (
      <li data-testid="this-device">
        <div className="pinfo">
          <strong>This device</strong>
          <div className="meta">{WP_IOS_TAB_META}</div>
        </div>
        {note}
        <div className="ntfysetup" role="group" aria-labelledby={`${statusId}-ios`}>
          <h3 id={`${statusId}-ios`}>
            {hasNote ? `On a different ${device}? Add Dates to its Home Screen` : "Add Dates to your Home Screen first"}
          </h3>
          <p className="hint">{`${device} only shows notifications for web apps on the Home Screen (iOS 16.4 or later).`}</p>
          <ol className="hint">
            <li>Tap the Share button.</li>
            <li>
              Choose <strong>Add to Home Screen</strong>.
            </li>
            <li>Open Dates from the Home Screen and come back here.</li>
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
  const wantsTurnOn = base.tier === "none" || base.tier === "denied" || base.tier === "expired" || base.tier === "needs_attention";
  const wantsTurnOff = base.tier === "on" || (base.tier === "needs_attention" && base.reason === "turn_off_failed");
  const reasonDenied = base.tier === "needs_attention" && base.reason === "denied";

  type OpOutcome = (TurnOnResult | TurnOffResult) & { nameNotSaved?: boolean };
  async function settle(op: Op, run: Promise<OpOutcome>) {
    flight.current = true;
    setLastOp(op);
    setBusy(op);
    let res: OpOutcome;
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
    if (res.ok) {
      // Not awaited: a slow cache never holds up the result.
      void clearTrail(trail).then(() => setTrailEpoch((n) => n + 1));
    }
    if (op === "on") {
      showTurnOn(res);
    } else {
      showTurnOff(res);
    }
  }

  function showTurnOn(res: OpOutcome) {
    if (res.ok) {
      setBlocked(false);
      setUnsubFailed(false);
      announce(res.nameNotSaved === true ? { text: WP_NAME_NOT_SAVED, tone: "err" } : { text: WP_TURNED_ON, tone: "ok" });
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
    // The name is checked synchronously, so the module's turnOn is still reached before any await (the user gesture).
    let edited: string | undefined;
    if (showNameField) {
      const checked = checkDeviceName(turnOnName);
      if (!checked.ok) {
        setTurnOnNameErr(DEVICE_NAME_ERROR);
        turnOnNameRef.current?.focus();
        return;
      }
      setTurnOnNameErr("");
      edited = checked.name !== defaultDeviceName ? checked.name : undefined;
    }
    const run = edited === undefined ? actions.turnOn(rows) : actions.turnOn(rows, edited);
    void settle("on", run);
  }

  function onTurnOff() {
    if (flight.current || postOpPending || confirmOpen || locked) {
      return;
    }
    const run = actions.turnOff();
    void settle("off", run);
  }

  function onUnsubRetry() {
    if (flight.current || postOpPending || locked) {
      return;
    }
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
    setMsg(NO_MSG);
    actions.sendTest(own);
  }

  const turnOnBusy = busy === "on" || postOpPending;
  const turnOnShowsBusy = busy === "on" || (postOpPending && lastOp === "on");
  const turnOffBusy = busy === "off" || postOpPending;
  const turnOffShowsBusy = busy === "off" || (postOpPending && lastOp === "off");
  const unsubBusy = busy === "unsub" || postOpPending;
  const unsubShowsBusy = busy === "unsub" || (postOpPending && lastOp === "unsub");
  const testing = own !== undefined && actions.testing === String(own.id);
  const turnOnDisabled = turnOnBusy || confirmOpen || locked || base.tier === "denied" || reasonDenied;
  // The name field shows only when this device has no row yet (an expired device being reconnected has one).
  const showNameField = ownId === null && wantsTurnOn && relayTier === "ok";
  const renameControl: RenameControl | undefined =
    rename === undefined ? undefined : { ...rename, blocked: rename.blocked || busy !== null || postOpPending };
  const renaming = renameControl !== undefined && own !== undefined && renameControl.openId === own.id;

  let status: Msg = msg;
  if (status.text === "" && relayTier === "unavailable") {
    status = { text: WP_RETRY, tone: "err" };
  }
  if (status.text === "" && own !== undefined && actions.testResult !== null && actions.testResult.id === own.id) {
    status = { text: actions.testResult.text, tone: actions.testResult.err ? "err" : "ok" };
  }
  const describedBy = base.tier === "denied" ? statusId : reasonDenied ? hintId : undefined;
  const hintText =
    base.tier === "needs_attention"
      ? needsAttentionText(base.reason)
      : relayTier === "disabled" && wantsTurnOn
        ? WP_RELAY_DISABLED
        : "";
  const title = own !== undefined ? own.label : "This device";

  return (
    <li data-testid="this-device">
      <div className="pinfo">
        <strong>{title}</strong>
        <div className="meta">{metaFor(base)}</div>
        {own !== undefined && <DeviceDetails d={own} />}
      </div>
      {showNameField && (
        <DeviceNameField
          value={turnOnName}
          onChange={(next) => {
            setTurnOnName(next);
            setTurnOnNameErr("");
          }}
          error={turnOnNameErr}
          inputRef={turnOnNameRef}
          onEnter={onTurnOn}
        />
      )}
      {renaming && own !== undefined && renameControl !== undefined && (
        <RenameForm key={own.id} id={own.id} initial={own.label} control={renameControl} />
      )}
      <div className="actions" hidden={renaming ? true : undefined}>
        {wantsTurnOn && relayTier === "ok" && (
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
        {unsubFailed && (base.tier === "none" || base.tier === "denied") && (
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
            aria-label={`Check again: ${rowName(own, rows)}`}
            onClick={() => actions.checkAgain(own)}
          >
            Check again
          </button>
        )}
        {renameControl !== undefined && own !== undefined && (
          <RenameButton id={own.id} name="this device" control={renameControl} />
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
        {(base.tier === "expired" || base.tier === "needs_attention") && own !== undefined && (
          <button
            className="secondary"
            type="button"
            data-remove={own.id}
            aria-label={`Remove destination ${rowName(own, rows)}`}
            onClick={() => actions.remove(own)}
          >
            Remove
          </button>
        )}
      </div>
      {(base.tier === "on" || base.tier === "expired" || base.tier === "needs_attention") && (
        <TapTrail key={trailEpoch} reader={trail} />
      )}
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
