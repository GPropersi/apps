import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import {
  checkDestination,
  deleteDestination,
  getMe,
  patchSettings,
  patchDestinationLabel,
  postDestination,
  postDestinationTest,
  postNtfy,
  postNtfyReset,
  postNtfyTest,
} from "./api";
import type {
  CalendarZoom,
  ColorScheme,
  DefaultNtfy,
  Destination,
  KindsInfo,
  KindWithCount,
  ListView,
  SessionFail,
  Settings,
  StartTab,
} from "./api";
import { DeviceDetails } from "./DeviceDetails";
import { RenameButton, RenameForm } from "./DeviceNameField";
import type { RenameControl } from "./DeviceNameField";
import { rowName } from "./format";
import type { KindBusy } from "./kindBusy";
import { KindsSettings } from "./KindsSettings";
import { failureText, goneDeviceText, goneText } from "./messages";
import { clearPromptFlag, NtfyPrompt, promptFlagSet, setPromptFlag } from "./NtfyPrompt";
import { ConfirmPrompt } from "./parts";
import { defaultRule, deliverable } from "./routing";
import { RoutingSettings } from "./RoutingSettings";
import type { DefaultWrite } from "./RoutingSettings";
import type { NewSecret } from "./Secrets";
import { SendTimeSettings } from "./SendTimeSettings";
import { clearTrail, defaultTrail } from "./taptrail";
import type { TrailAccess } from "./taptrail";
import { relayFrom, ThisDevice } from "./ThisDevice";
import type { DeviceRowActions, Relay } from "./ThisDevice";
import { TimingPicker } from "./TimingPicker";
import type { RoutingInfo } from "./useRouting";
import type { SettingsSaver } from "./useSettingsSaver";
import { announce, safeHref } from "./util";
import { watchReconcile } from "./webpush";
import type { DeviceState, PrepareResult, TurnOffResult, TurnOnResult, WebPush } from "./webpush";
import {
  noDeliveryText,
  WP_DEFAULT_NTFY_OFF,
  WP_EXPIRED_AFTER_TEST,
  WP_NAME_SAVED,
  WP_OTHER_EXPIRED_HINT,
  WP_RECONNECTED,
  WP_REPLACED,
  WP_TEST_OTHER,
  WP_TEST_OWN,
} from "./webpushCopy";

const SCHEMES: { value: ColorScheme; label: string; swatch: [string, string, string] }[] = [
  { value: "confetti", label: "Confetti", swatch: ["#fff8f1", "#c8402a", "#ffefbf"] },
  { value: "frosting", label: "Frosting", swatch: ["#faf6fd", "#7e22ce", "#be185d"] },
  { value: "candle", label: "Candlelight", swatch: ["#f6f4ef", "#0f5e6e", "#f2b134"] },
];

const START_TABS: { value: StartTab; label: string }[] = [
  { value: "auto", label: "Add on phones, Dates on bigger screens" },
  { value: "add", label: "Always Add" },
  { value: "view", label: "Always Dates" },
];

const VIEWS: { value: ListView; label: string }[] = [
  { value: "upcoming", label: "Upcoming" },
  { value: "month", label: "By month" },
  { value: "name", label: "A–Z" },
  { value: "calendar", label: "Calendar" },
];

const ZOOMS: { value: CalendarZoom; label: string }[] = [
  { value: "year", label: "Year" },
  { value: "month", label: "Month" },
  { value: "week", label: "Week" },
];

const NO_OFFSETS: number[] = [];

// The bound on a device name save (the Turn on PATCH and a rename).
const DEVICE_PATCH_TIMEOUT_MS = 20_000;

const NTFY_TITLE = "Your phone notification password";
const DEST_KINDS: { value: "discord" | "webhook"; label: string }[] = [
  { value: "discord", label: "Discord webhook" },
  { value: "webhook", label: "Other webhook" },
];

type ConfirmRequest = { k: "remove"; id: number; label: string } | { k: "reset" };
type Confirm = ConfirmRequest & { n: number };
// Which row a test message is about: "ntfy", a destination id, or "list" when no row is left to sit under.
type TestTarget = "ntfy" | number | "list";

const NTFY_TRIGGER = '[data-trigger="ntfy-setup"]';
const ADD_TRIGGER = '[data-trigger="add-destination"]';
const GENERATE_TRIGGER = '[data-trigger="ntfy-generate"]';
const LABEL_FIELD = "#dest-label";
const URL_FIELD = "#dest-url";
const TURN_ON_TRIGGER = '[data-trigger="webpush-turn-on"]';
const SEND_TEST_TRIGGER = '[data-trigger="webpush-test"]';
const PROMPT_HEADING = "#ntfyprompt-h";
const DEFAULT_CHECKBOX = ".defntfy input";
const removeSel = (id: number) => `[data-remove="${id}"]`;
const renameSel = (id: number) => `[data-rename="${id}"]`;
const NO_IDS: ReadonlySet<number> = new Set();
// The open rename form: its row, a nonce to tell one form from the next, the clash-aware name taken at open, and the
// two failure texts.
type RenameOpen = { id: number; n: number; name: string; error: string; alert: string };
const checkSel = (id: number) => `[data-check="${id}"]`;
const find = (sel: string) => document.querySelector<HTMLElement>(sel);

// The post-operation marker: what a Turn on / Turn off success should do once the reconcile that follows it has
// settled. `armed` is the epoch that op bumped (null until the reload has returned and bumped).
type PostOp = { kind: "turn_on" | "turn_off"; armed: number | null };
type DeviceOp = "on" | "off" | "unsub";
type OpResult = TurnOnResult | TurnOffResult;

// Does this op result change the server row (so the destinations are reloaded before the reconcile)?
function changesRow(op: DeviceOp, res: OpResult): boolean {
  if (res.ok) {
    return true;
  }
  return res.kind === "destination_changed" || (op === "off" && res.kind === "unsubscribe_failed");
}

// The Settings tab. Preference changes all go through the shared settings saver; notify responses only ever update the
// app-level counters (applyCounters), never the preference fields.
export function SettingsTab({
  settings,
  disabled,
  saver,
  onSessionFailure,
  addSecret,
  hasNtfySecret,
  kindsInfo,
  upsertKind,
  kindBusy,
  tintScheme,
  onKindChanged,
  onKindDeleted,
  onNotice,
  routingInfo,
  webPush,
  userTag,
  trail,
}: {
  // The tap trail's Cache Storage access (a fake in tests); the real one when omitted.
  trail?: TrailAccess;
  routingInfo: RoutingInfo;
  // The web push module for the signed-in person; null (no email yet) renders no This device row and calls nothing.
  webPush: WebPush | null;
  // The per-account tag (null without an email); the ntfy prompt flag key uses it.
  userTag: string | null;
  settings: Settings | null;
  disabled: boolean;
  saver: SettingsSaver;
  onSessionFailure: SessionFail;
  addSecret: (secret: NewSecret, back: () => HTMLElement | null) => void;
  hasNtfySecret: boolean;
  kindsInfo: KindsInfo;
  upsertKind: (kind: KindWithCount) => void;
  kindBusy: KindBusy;
  tintScheme: ColorScheme;
  onKindChanged: () => void;
  onKindDeleted: (id: number) => void;
  onNotice: (message: string) => void;
}) {
  const { applyCounters } = saver;
  const locked = disabled || settings === null;

  // The destinations list is owned by the app-level routing hook; every edit goes through its mutators.
  const {
    dests,
    destsStatus,
    destsError: loadErr,
    reloadDests: loadDests,
    addDest,
    removeDest,
    renameDest,
    turnOnPending,
    turnOnPendingNow,
    turnOnPatchingNow,
    beginTurnOn,
    settleTurnOn,
    replaceDest,
    isRemoved,
    refetch: refetchRouting,
    reloadRouting,
  } = routingInfo;
  // The latest destinations list, readable from async callbacks without a stale closure.
  const destsRef = useRef(dests);
  destsRef.current = dests;
  // A device's name in text: the name, plus its code when another push device has the same name.
  const nameOf = (d: Destination) => rowName(d, destsRef.current ?? []);
  const [status, setStatus] = useState("");
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [ntfySetup, setNtfySetup] = useState<string | null>(null);
  // The phone setup details under the phone row; opened by the button, closed by Hide setup or a successful reset.
  const [ntfyOpen, setNtfyOpen] = useState(false);
  const [ntfyBusy, setNtfyBusy] = useState(false);
  const [checking, setChecking] = useState<number | null>(null);
  // The one test send in flight: "ntfy" or the destination id. testText is a live region under the row it is about
  // (testTarget); a message with no row left to sit under (a destination that no longer exists) sits under the list.
  const [testing, setTesting] = useState<string | null>(null);
  const [testText, setTestText] = useState("");
  const [testOk, setTestOk] = useState(false);
  const [testTarget, setTestTarget] = useState<TestTarget>("list");

  const [kind, setKind] = useState<"discord" | "webhook">("discord");
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [labelErr, setLabelErr] = useState("");
  const [urlErr, setUrlErr] = useState("");
  const [adding, setAdding] = useState(false);

  const nonce = useRef(0);
  const checkingRef = useRef(false);
  const ntfyRef = useRef(false);
  const addingRef = useRef(false);
  const confirmBusyRef = useRef(false);
  const testingRef = useRef(false);
  const pendingFocus = useRef<number | null>(null);
  // Set only by onTest after a destination_stale, so the reload lands focus on that row's Check again.
  const pendingCheckFocus = useRef<number | null>(null);
  const destH = useRef<HTMLHeadingElement>(null);
  const setupH = useRef<HTMLHeadingElement>(null);
  // One-shot request to focus the setup heading once the block has mounted.
  const focusSetup = useRef(false);
  const live = useRef(true);
  const hasNtfyRef = useRef(hasNtfySecret);
  hasNtfyRef.current = hasNtfySecret;

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      postOpRef.current = null;
    };
  }, []);

  const say = useCallback((message: string) => announce(setStatus, message), []);

  // The destinations are reloaded each time Settings opens, so "Last sent" is current; the cached rows stay shown. While
  // the very first load is still running (nothing cached), that load already answers.
  useEffect(() => {
    // While the Turn on name PATCH is pending the reload after the save stands in for this one.
    if (destsRef.current !== null && !turnOnPatchingNow()) {
      void loadDests();
    }
    // loadDests keeps one identity for the life of the hook.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- This device: relay, derived device state, the single op wrapper and the post-operation marker ----
  const [relay, setRelay] = useState<Relay>("pending");
  const [deviceState, setDeviceState] = useState<DeviceState | null>(null);
  const [reconcileEpoch, setReconcileEpoch] = useState(0);
  // True after a reconcile rejected and no result has arrived since.
  const [checkFailed, setCheckFailed] = useState(false);
  const epochRef = useRef(0);
  const reconcileSeq = useRef(0);
  const [postOp, setPostOp] = useState<PostOp | null>(null);
  const postOpRef = useRef<PostOp | null>(null);
  // Selectors to try in order (then destH) once the next applied reconcile result has rendered.
  const focusAfter = useRef<string[] | null>(null);
  // The control that had focus inside the own row when a result arrived: if the result unmounted it, focus is rescued.
  const lostFocus = useRef<HTMLElement | null>(null);
  // Set by a Send test that found the own row expired: the epoch whose result moves focus to Turn on (null: none pending).
  const staleOwnArmed = useRef<number | null>(null);
  const [resultTick, setResultTick] = useState(0);
  const prepareAgain = useRef(false);
  const destsStatusRef = useRef(destsStatus);
  destsStatusRef.current = destsStatus;
  const confirmOpenRef = useRef(false);
  confirmOpenRef.current = confirm !== null;
  const ownIdRef = useRef<number | null>(null);
  ownIdRef.current = deviceState !== null && "rowId" in deviceState ? deviceState.rowId : null;
  const defaultTrailAccess = useMemo(() => defaultTrail(), []);
  const trailAccess: TrailAccess = trail ?? defaultTrailAccess;

  // ---- The ntfy prompt: opened by the post-operation marker, then derived state until closed ----
  const [promptOpen, setPromptOpen] = useState(false);
  const [promptErr, setPromptErr] = useState("");
  const [promptStopping, setPromptStopping] = useState(false);
  // True while the Stop PATCH is pending (also read by the derived-close effect and the async result handler).
  const stopRef = useRef(false);
  // Set when a derived close happened while Stop was pending: the outcome then goes to the status region.
  const derivedClosedRef = useRef(false);
  const prevDefaultRef = useRef<DefaultNtfy | null>(null);
  // Latest values for the async reconcile callback (a stale closure would read old settings).
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const userTagRef = useRef(userTag);
  userTagRef.current = userTag;
  const hasNtfy = settings?.ntfy === true;
  const defaultNtfy: DefaultNtfy = settings?.default_ntfy ?? "main";
  const ownOn = deviceState !== null && (deviceState.s === "on" || deviceState.s === "reconnected");
  const promptShould = hasNtfy && defaultNtfy === "main" && ownOn;

  // The prompt closes itself the moment its condition is false (never setting the flag); focus moves only if it was
  // inside the prompt or on body, to the control that caused the change.
  useEffect(() => {
    const was = prevDefaultRef.current;
    prevDefaultRef.current = defaultNtfy;
    if (!promptOpen || promptShould) {
      return;
    }
    if (stopRef.current && hasNtfy && ownOn) {
      // Only the Stop's own default_ntfy write made the condition false: its handler closes the prompt.
      return;
    }
    if (stopRef.current) {
      derivedClosedRef.current = true;
    }
    const active = document.activeElement;
    const inside = active === null || active === document.body || active.closest('[data-testid="ntfy-prompt"]') !== null;
    setPromptOpen(false);
    setPromptErr("");
    if (!inside) {
      return;
    }
    if (was === "main" && defaultNtfy === "off") {
      (find(DEFAULT_CHECKBOX) ?? destH.current)?.focus();
    } else {
      // Turn off, a reconcile, or ntfy going away: Turn on, else the heading. (Remove of the own row is unreachable
      // while the prompt is open: the own row only has Remove when expired or needing attention.)
      (find(TURN_ON_TRIGGER) ?? destH.current)?.focus();
    }
  }, [promptOpen, promptShould, defaultNtfy, hasNtfy, ownOn]);

  // Stop, Keep both and Escape are explicit closes: they set the flag and land on the own row's Send test.
  function closePromptExplicitly() {
    setPromptFlag(userTagRef.current);
    setPromptOpen(false);
    setPromptErr("");
    (find(SEND_TEST_TRIGGER) ?? destH.current)?.focus();
  }

  function onKeepBoth() {
    if (stopRef.current) {
      return;
    }
    closePromptExplicitly();
  }

  async function onStopSending() {
    if (stopRef.current || defaultRef.current) {
      return;
    }
    stopRef.current = true;
    derivedClosedRef.current = false;
    setPromptStopping(true);
    setPromptErr("");
    const res = await writeDefaultNtfy("off");
    const derived = derivedClosedRef.current;
    stopRef.current = false;
    derivedClosedRef.current = false;
    if (!live.current) {
      return;
    }
    setPromptStopping(false);
    if (res.kind === "busy" || res.kind === "session") {
      return;
    }
    if (res.kind === "ok") {
      if (!derived) {
        closePromptExplicitly();
      }
      say(WP_DEFAULT_NTFY_OFF);
      return;
    }
    const cur = settingsRef.current;
    if (derived) {
      say(res.text);
    } else if (cur === null || cur.ntfy !== true || cur.default_ntfy !== "main") {
      // The condition went false while Stop was pending and the effect deferred to this handler: close without the flag.
      setPromptOpen(false);
      setPromptErr("");
      say(res.text);
    } else {
      announce(setPromptErr, res.text);
    }
  }

  function setMarker(next: PostOp | null) {
    postOpRef.current = next;
    setPostOp(next);
  }

  function bumpEpoch(): number {
    epochRef.current += 1;
    setReconcileEpoch(epochRef.current);
    return epochRef.current;
  }

  async function runPrepare(wp: WebPush) {
    let res: PrepareResult;
    try {
      res = await wp.prepare();
    } catch {
      res = { ok: false, kind: "webpush_unavailable" };
    }
    if (!live.current) {
      return;
    }
    if (!res.ok && res.kind === "session_ended") {
      onSessionFailure({ kind: "session_expired" });
      return;
    }
    if (!res.ok && res.kind === "busy") {
      prepareAgain.current = true;
      return;
    }
    const next = relayFrom(res);
    if (next !== null) {
      setRelay(next);
    }
  }

  useEffect(() => {
    if (webPush === null) {
      return;
    }
    setRelay("pending");
    setDeviceState(null);
    setCheckFailed(false);
    setMarker(null);
    staleOwnArmed.current = null;
    focusAfter.current = null;
    lostFocus.current = null;
    void runPrepare(webPush);
    // runPrepare only reads refs and stable setters; the module instance is the one dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webPush]);

  // Applies one reconcile result: settles the post-operation marker, resolves any pending focus request, keeps the
  // previous state until now (no flash), and handles `reconnected`.
  function applyDeviceState(st: DeviceState, runEpoch: number) {
    const marker = postOpRef.current;
    let targets: string[] | null = null;
    if (marker !== null && marker.armed !== null && runEpoch >= marker.armed) {
      setMarker(null);
      const hit = marker.kind === "turn_on" ? st.s === "on" || st.s === "reconnected" : st.s === "none";
      const cur = settingsRef.current;
      const prompt =
        hit &&
        marker.kind === "turn_on" &&
        cur !== null &&
        cur.ntfy === true &&
        cur.default_ntfy === "main" &&
        !promptFlagSet(userTagRef.current);
      if (prompt) {
        derivedClosedRef.current = false;
        setPromptErr("");
        setPromptOpen(true);
      }
      if (hit && !confirmOpenRef.current) {
        targets = [prompt ? PROMPT_HEADING : marker.kind === "turn_on" ? SEND_TEST_TRIGGER : TURN_ON_TRIGGER];
      }
    }
    if (staleOwnArmed.current !== null && runEpoch >= staleOwnArmed.current) {
      staleOwnArmed.current = null;
      if (!confirmOpenRef.current) {
        targets ??= [TURN_ON_TRIGGER];
      }
    }
    setCheckFailed(false);
    // A result can land before the previous result's focus effect has run (two reconciles close together). The earlier
    // result's pending request survives unless this one carries its own: the effect clears both after it runs.
    focusAfter.current = targets ?? focusAfter.current;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest('[data-testid="this-device"]') !== null) {
      lostFocus.current = active;
    } else if (active !== null && active !== document.body) {
      // Focus is on something outside the row: nothing to rescue.
      lostFocus.current = null;
    }
    // Otherwise focus is on the body: the earlier result's control may just have unmounted (the browser drops focus to
    // the body), so its pending rescue stays.
    setDeviceState(st);
    setResultTick((t) => t + 1);
    if (st.s === "reconnected") {
      say(WP_RECONNECTED);
      void loadDests();
    }
  }

  async function runReconcile(wp: WebPush, rows: Destination[], runEpoch: number) {
    reconcileSeq.current += 1;
    const seq = reconcileSeq.current;
    let st: DeviceState;
    try {
      st = await wp.reconcile(rows.filter((d) => d.kind === "webpush"));
    } catch {
      // A rejected reconcile settles the marker without a target and shows the neutral "could not be checked" line.
      if (live.current && seq === reconcileSeq.current) {
        if (postOpRef.current?.armed != null) {
          setMarker(null);
        }
        setCheckFailed(true);
      }
      return;
    }
    if (!live.current || seq !== reconcileSeq.current) {
      return;
    }
    applyDeviceState(st, runEpoch);
  }

  // Reconcile on every change of the list or the epoch, only while the list is loaded (a reconcile with an empty list
  // would delete the module's device record).
  useEffect(() => {
    if (webPush === null || dests === null || destsStatus !== "ok" || turnOnPendingNow()) {
      return;
    }
    void runReconcile(webPush, dests, reconcileEpoch);
    // runReconcile reads only refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webPush, dests, destsStatus, reconcileEpoch]);

  useEffect(() => {
    if (webPush === null) {
      return;
    }
    return watchReconcile(window, () => {
      const rows = destsRef.current;
      if (rows !== null && destsStatusRef.current === "ok" && !turnOnPendingNow()) {
        void runReconcile(webPush, rows, epochRef.current);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [webPush]);

  // Focus requests that need the rendered result: the marker's target, then the rescue when a result unmounted the
  // focused control (Turn on, else Remove, else destH).
  useEffect(() => {
    const wanted = focusAfter.current;
    focusAfter.current = null;
    if (wanted !== null) {
      lostFocus.current = null;
      for (const sel of wanted) {
        const el = find(sel);
        if (el !== null) {
          el.focus();
          return;
        }
      }
      destH.current?.focus();
      return;
    }
    const lost = lostFocus.current;
    lostFocus.current = null;
    if (lost !== null && !lost.isConnected) {
      const ownId = ownIdRef.current;
      (find(TURN_ON_TRIGGER) ?? (ownId === null ? null : find(removeSel(ownId))) ?? destH.current)?.focus();
    }
  }, [deviceState, resultTick]);

  async function reloadAfterOp(res: OpResult, mine: PostOp | null) {
    const applied = await loadDests();
    void reloadRouting();
    void refreshCounters();
    if (!live.current) {
      return;
    }
    if (applied) {
      const armed = bumpEpoch();
      if (mine !== null && postOpRef.current === mine) {
        setMarker({ kind: mine.kind, armed });
      }
    } else if (mine !== null && postOpRef.current === mine) {
      setMarker(null);
    }
    if (!res.ok && res.kind === "destination_changed") {
      say(WP_REPLACED);
      destH.current?.focus();
    }
  }

  // The marker and the epoch for one op result (epoch and post-operation marker). `busy` is a no-op.
  function noteOpResult(op: DeviceOp, res: OpResult) {
    if (!res.ok && res.kind === "busy") {
      return;
    }
    staleOwnArmed.current = null;
    if (res.ok && op !== "on") {
      // A finished Turn off: the next Turn on prompts again.
      clearPromptFlag(userTagRef.current);
    }
    if (!changesRow(op, res)) {
      setMarker(null);
      bumpEpoch();
      return;
    }
    let mine: PostOp | null = null;
    if (res.ok) {
      mine = { kind: op === "on" ? "turn_on" : "turn_off", armed: null };
    }
    setMarker(mine);
    void reloadAfterOp(res, mine);
  }

  async function finishDeviceOp<R extends OpResult>(op: DeviceOp, pending: Promise<R>): Promise<R> {
    let res: R;
    try {
      res = await pending;
    } catch {
      res = { ok: false, kind: "generic" } as R;
    }
    if (live.current) {
      noteOpResult(op, res);
      if (prepareAgain.current && webPush !== null) {
        prepareAgain.current = false;
        void runPrepare(webPush);
      }
    } else if (op === "on" && res.ok) {
      // Settings was left: the list still reloads once the Turn on has settled, so the new row is listed on return.
      void loadDests();
    }
    return res;
  }

  // Saves the name chosen on Turn on for the new row. The PATCH is bounded; any failure counts as a failed name save.
  // A session failure also reaches the session handler, even when Settings was left.
  async function saveTurnOnName(rowId: number, name: string): Promise<boolean> {
    const res = await patchDestinationLabel(rowId, name, AbortSignal.timeout(DEVICE_PATCH_TIMEOUT_MS));
    if (res.kind === "ok") {
      renameDest(res.data.destination);
      return true;
    }
    onSessionFailure(res);
    return false;
  }

  // Turn on, then the optional name save. `wp.turnOn` is the first call, before any await (the click's user gesture).
  async function turnOnNamed(wp: WebPush, rows: Destination[], name: string | undefined) {
    const res = await wp.turnOn(rows);
    if (!res.ok) {
      return res;
    }
    // Every successful Turn on, default name included, holds reconcile until a list load has applied.
    beginTurnOn(name !== undefined);
    if (name === undefined) {
      settleTurnOn();
      return res;
    }
    const saved = await saveTurnOnName(res.rowId, name);
    settleTurnOn();
    return saved ? res : { ...res, nameNotSaved: true };
  }

  // The one wrapper around every device op. The module call is the first statement, before any await, so the click's
  // user gesture is kept.
  function runDeviceOp<R extends OpResult>(op: DeviceOp, call: () => Promise<R>): Promise<R> {
    const pending = call();
    return finishDeviceOp(op, pending);
  }

  async function onCheckOp(d: Destination) {
    await onCheck(d);
    if (live.current) {
      setMarker(null);
      staleOwnArmed.current = null;
      bumpEpoch();
    }
  }

  // A 409 destination_changed from any caller: reload, announce, focus the heading, never retry the write.
  async function onReplaced() {
    await loadDests();
    void reloadRouting();
    if (!live.current) {
      return;
    }
    say(WP_REPLACED);
    destH.current?.focus();
  }

  // ---- Rename: one form open at a time; a save outlives its form and Settings itself ----
  const [renameOpen, setRenameOpen] = useState<RenameOpen | null>(null);
  const renameOpenRef = useRef<RenameOpen | null>(null);
  const [renameSaving, setRenameSaving] = useState<ReadonlySet<number>>(NO_IDS);
  const renameSavingRef = useRef(new Set<number>());
  const renameNonce = useRef(0);
  // The row whose Rename button takes focus once the form has closed.
  const renameFocus = useRef<number | null>(null);

  function putRename(next: RenameOpen | null) {
    renameOpenRef.current = next;
    setRenameOpen(next);
  }

  function startRename(id: number) {
    const d = destsRef.current?.find((x) => x.id === id);
    const busy =
      locked || confirm !== null || checking !== null || testing !== null || ntfyBusy || confirmBusy || defaultWriting;
    if (d === undefined || busy || renameSavingRef.current.has(id) || renameOpenRef.current !== null) {
      return;
    }
    renameNonce.current += 1;
    putRename({ id, n: renameNonce.current, name: nameOf(d), error: "", alert: "" });
  }

  function cancelRename(id: number) {
    renameFocus.current = id;
    putRename(null);
  }

  function setRenameSaves() {
    if (live.current) {
      setRenameSaving(new Set(renameSavingRef.current));
    }
  }

  // The result of a save that reached the server, for a form that is still open (`open`) or already closed.
  function renameFailed(id: number, open: RenameOpen | null, text: string, invalid: boolean) {
    if (!live.current) {
      return;
    }
    if (open === null) {
      sayTest(id, text, "err");
      return;
    }
    putRename(invalid ? { ...open, error: text, alert: "" } : { ...open, error: "", alert: text });
  }

  async function saveRename(id: number, name: string) {
    if (renameSavingRef.current.has(id)) {
      return;
    }
    const current = renameOpenRef.current;
    const ticket = current !== null && current.id === id ? current.n : null;
    const label = current !== null && current.id === id ? current.name : (destsRef.current ?? []).find((x) => x.id === id)?.label ?? name;
    renameSavingRef.current.add(id);
    setRenameSaves();
    if (current !== null && current.id === id) {
      putRename({ ...current, error: "", alert: "" });
    }
    const res = await patchDestinationLabel(id, name, AbortSignal.timeout(DEVICE_PATCH_TIMEOUT_MS));
    renameSavingRef.current.delete(id);
    setRenameSaves();
    const now = renameOpenRef.current;
    const open = ticket !== null && now !== null && now.id === id && now.n === ticket ? now : null;
    if (res.kind === "ok") {
      // The list and the routing choices take the new name even when Settings was left.
      renameDest(res.data.destination);
      if (!live.current) {
        return;
      }
      if (open !== null) {
        renameFocus.current = id;
        putRename(null);
      }
      sayTest(id, WP_NAME_SAVED, "ok");
      return;
    }
    if (res.kind === "not_found") {
      if (destsRef.current?.find((x) => x.id === id)?.kind === "webpush") {
        webPush?.forgetRow(id);
      }
      if (open !== null) {
        putRename(null);
      }
      removeDest(id);
      void refetchRouting();
      if (live.current) {
        setConfirm((c) => (c !== null && c.k === "remove" && c.id === id ? null : c));
        sayTest("list", goneDeviceText(label), "err");
        if (open !== null) {
          destH.current?.focus();
        }
      }
      return;
    }
    if (onSessionFailure(res)) {
      return;
    }
    if (res.kind === "invalid_label") {
      renameFailed(id, open, failureText("invalid_label", "device-name"), true);
      return;
    }
    renameFailed(id, open, failureText(res.kind), false);
  }

  // A reload that drops the row being renamed ends the rename: focus goes to the section heading, and the removal is
  // announced under the list.
  useEffect(() => {
    const open = renameOpenRef.current;
    if (open === null || dests === null || destsStatus !== "ok" || dests.some((d) => d.id === open.id)) {
      return;
    }
    putRename(null);
    sayTest("list", goneDeviceText(open.name), "err");
    destH.current?.focus();
    // putRename and sayTest only touch refs and stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dests, destsStatus]);

  useEffect(() => {
    const id = renameFocus.current;
    if (id !== null && renameOpen === null) {
      renameFocus.current = null;
      find(renameSel(id))?.focus();
    }
  }, [renameOpen, dests]);

  function renameControl(): RenameControl {
    return {
      openId: renameOpen === null ? null : renameOpen.id,
      saving: renameSaving,
      fieldError: renameOpen === null ? "" : renameOpen.error,
      alertText: renameOpen === null ? "" : renameOpen.alert,
      blocked: locked || confirm !== null || checking !== null || testing !== null || ntfyBusy || confirmBusy || defaultWriting,
      start: startRename,
      save: (id, name) => void saveRename(id, name),
      cancel: cancelRename,
    };
  }

  function deviceActions(): DeviceRowActions {
    const failed = Promise.resolve({ ok: false as const, kind: "generic" });
    return {
      testing,
      testResult: typeof testTarget === "number" && testText !== "" ? { id: testTarget, text: testText, err: !testOk } : null,
      sendTest: (d) => void onTest(d),
      checkAgain: (d) => void onCheckOp(d),
      remove: (d) => openConfirm({ k: "remove", id: d.id, label: nameOf(d) }),
      turnOn: (rows, name) => (webPush === null ? failed : runDeviceOp("on", () => turnOnNamed(webPush, rows, name))),
      turnOff: () => (webPush === null ? failed : runDeviceOp("off", () => webPush.turnOff())),
      retryUnsubscribe: () => (webPush === null ? failed : runDeviceOp("unsub", () => webPush.retryUnsubscribe())),
    };
  }

  // The one default_ntfy write path (the "Where each kind goes" checkbox, and the ntfy prompt): single-flight, never
  // through saver.save (which is optimistic and never reverts); adopts the returned value only on success.
  const defaultRef = useRef(false);
  const [defaultWriting, setDefaultWriting] = useState(false);
  async function writeDefaultNtfy(next: DefaultNtfy): Promise<DefaultWrite> {
    if (defaultRef.current) {
      return { kind: "busy" };
    }
    defaultRef.current = true;
    setDefaultWriting(true);
    try {
      const res = await patchSettings({ default_ntfy: next });
      if (res.kind === "ok") {
        saver.adopt({ default_ntfy: res.data.default_ntfy });
        return { kind: "ok" };
      }
      if (onSessionFailure(res)) {
        return { kind: "session" };
      }
      return { kind: "failed", text: failureText(res.kind) };
    } finally {
      defaultRef.current = false;
      if (live.current) {
        setDefaultWriting(false);
      }
    }
  }

  const sayTest = useCallback((target: TestTarget, message: string, kind: "ok" | "err") => {
    setTestTarget(target);
    setTestOk(kind === "ok");
    announce(setTestText, message);
  }, []);

  // The test-message live region for one row ("list" is the one under the list). Every row keeps its own (empty)
  // region so a message is announced when it appears; only the region that owns the current message carries the
  // test id, and the list one carries it while there is no message. The list region also takes a message whose row
  // is no longer rendered (e.g. the reload after a stale result dropped it), so a message is never left unshown.
  function testStatus(target: TestTarget) {
    const rowShown = testTarget === "ntfy" || (dests ?? []).some((d) => d.id === testTarget);
    const lands = target === "list" ? testTarget === "list" || !rowShown : testTarget === target;
    const owns = testText !== "" ? lands : target === "list";
    const text = lands ? testText : "";
    return (
      <p
        className={text === "" ? "status" : testOk ? "status ok" : "status err"}
        role="status"
        data-testid={owns ? "test-status" : undefined}
      >
        {text}
      </p>
    );
  }

  // After Check again un-stales a row, focus moves to that row's Remove button once it has rendered. After a failed
  // test send marks a row stale, focus moves to its Check again button (or the heading if the row is gone).
  useEffect(() => {
    if (pendingFocus.current !== null) {
      find(removeSel(pendingFocus.current))?.focus();
      pendingFocus.current = null;
    }
    if (pendingCheckFocus.current !== null) {
      (find(checkSel(pendingCheckFocus.current)) ?? destH.current)?.focus();
      pendingCheckFocus.current = null;
    }
  }, [dests]);

  const showSetup = ntfyOpen && settings?.ntfy === true && !hasNtfySecret;
  useEffect(() => {
    if (showSetup && focusSetup.current) {
      focusSetup.current = false;
      setupH.current?.focus();
    }
  }, [showSetup]);

  function openConfirm(next: ConfirmRequest) {
    nonce.current += 1;
    const n = nonce.current;
    setConfirm({ ...next, n });
    say(next.k === "remove" ? `Remove destination ${next.label}? Confirm or cancel.` : "Generate a new password? Confirm or cancel.");
  }

  function cancelConfirm() {
    const was = confirm;
    setConfirm(null);
    if (was !== null) {
      find(was.k === "remove" ? removeSel(was.id) : GENERATE_TRIGGER)?.focus();
    }
  }

  async function onRemove(c: { id: number; label: string }) {
    if (confirmBusyRef.current) {
      return;
    }
    confirmBusyRef.current = true;
    setConfirmBusy(true);
    const res = await deleteDestination(c.id);
    confirmBusyRef.current = false;
    if (res.kind === "ok") {
      applyCounters(res.data.settings);
    }
    if (res.kind === "ok" || res.kind === "not_found") {
      if (destsRef.current?.find((x) => x.id === c.id)?.kind === "webpush") {
        // The module only clears its record when it names this row.
        webPush?.forgetRow(c.id);
      }
      if (c.id === ownIdRef.current) {
        setMarker(null);
        staleOwnArmed.current = null;
        // The own registration ended: its tap trail goes with it (a failing clear never changes the result).
        void clearTrail(trailAccess);
      }
      removeDest(c.id);
      void refetchRouting();
    }
    if (!live.current) {
      return;
    }
    setConfirmBusy(false);
    setConfirm(null);
    if (res.kind === "destination_changed") {
      await onReplaced();
      return;
    }
    if (res.kind === "ok" || res.kind === "not_found") {
      setTestText("");
      say(`Removed ${c.label}`);
      destH.current?.focus();
      return;
    }
    if (!onSessionFailure(res)) {
      say(`Couldn't remove ${c.label}. ${failureText(res.kind)}`);
      find(removeSel(c.id))?.focus();
    }
  }

  async function onReset() {
    if (confirmBusyRef.current) {
      return;
    }
    confirmBusyRef.current = true;
    setConfirmBusy(true);
    const res = await postNtfyReset();
    confirmBusyRef.current = false;
    if (res.kind === "ok") {
      applyCounters(res.data.settings);
      // The block closes after a reset (Generate unmounts), so acknowledging lands on the phone row button.
      addSecret(
        { key: "ntfy", kind: "ntfy", title: NTFY_TITLE, value: res.data.password, setupUrl: res.data.setup_url },
        () => find(NTFY_TRIGGER),
      );
    }
    if (!live.current) {
      return;
    }
    setConfirmBusy(false);
    setConfirm(null);
    if (res.kind === "ok") {
      setNtfySetup(res.data.setup_url);
      setNtfyOpen(false);
      return;
    }
    if (!onSessionFailure(res)) {
      say(failureText(res.kind));
      find(GENERATE_TRIGGER)?.focus();
    }
  }

  async function onNtfy() {
    if (ntfyRef.current) {
      return;
    }
    ntfyRef.current = true;
    setNtfyBusy(true);
    const res = await postNtfy();
    ntfyRef.current = false;
    // A repeat call answers password:null: it never adds or replaces a secret entry.
    if (res.kind === "ok") {
      applyCounters(res.data.settings);
      if (res.data.password !== null) {
        addSecret(
          { key: "ntfy", kind: "ntfy", title: NTFY_TITLE, value: res.data.password, setupUrl: res.data.setup_url },
          () => find(NTFY_TRIGGER),
        );
      }
    }
    if (!live.current) {
      return;
    }
    setNtfyBusy(false);
    if (res.kind !== "ok") {
      if (!onSessionFailure(res)) {
        say(failureText(res.kind));
      }
      return;
    }
    setNtfySetup(res.data.setup_url);
    if (res.data.password !== null) {
      focusSetup.current = false;
      setNtfyOpen(false);
    } else if (!hasNtfyRef.current) {
      focusSetup.current = true;
      setNtfyOpen(true);
    } else {
      focusSetup.current = false;
      setNtfyOpen(false);
      find("[data-secret=ntfy] h2")?.focus();
      say("Your phone notification password is shown above.");
    }
  }

  function onNtfyButton() {
    if (locked) {
      return;
    }
    if (showSetup) {
      if (confirmBusy) {
        return;
      }
      if (confirm?.k === "reset") {
        setConfirm(null);
      }
      setTestText("");
      setNtfyOpen(false);
      return;
    }
    setTestText("");
    void onNtfy();
  }

  // One test at a time: the guard is held until the whole flow (including the stale reload) has finished.
  async function onTest(target: "ntfy" | Destination) {
    if (locked || testingRef.current) {
      return;
    }
    testingRef.current = true;
    try {
      await runTest(target);
    } finally {
      testingRef.current = false;
    }
  }

  // A destination that no longer exists: drop its row everywhere and close a remove confirm opened for it (the
  // functional updater matters: the closure's confirm is stale after an await).
  function dropGoneRow(id: number, reload = true) {
    removeDest(id);
    if (reload) {
      void refetchRouting();
    }
    setConfirm((c) => (c !== null && c.k === "remove" && c.id === id ? null : c));
  }

  // Drop a gone row; announce it and move focus only the first time (a concurrent path may have already done so).
  function reportGoneRow(id: number, label: string) {
    const already = isRemoved(id);
    // A second path reporting the same gone row must not start a second refetch round.
    dropGoneRow(id, !already);
    if (!already) {
      sayTest("list", goneText(label), "err");
      destH.current?.focus();
    }
  }

  // Counters after a row vanished without a settings body. The row removal, copy and focus are already done, so a
  // non-session failure leaves them in place.
  async function refreshCounters() {
    const me = await getMe();
    if (!live.current) {
      return;
    }
    if (me.kind === "ok") {
      applyCounters(me.data.settings);
    } else {
      onSessionFailure(me);
    }
  }

  async function runTest(target: "ntfy" | Destination) {
    const id = target === "ntfy" ? null : target.id;
    const name = target === "ntfy" ? "your phone" : nameOf(target);
    const rowKey: TestTarget = target === "ntfy" ? "ntfy" : target.id;
    setTesting(target === "ntfy" ? "ntfy" : String(target.id));
    setTestText("");
    const res = await (target === "ntfy" ? postNtfyTest() : postDestinationTest(target.id));
    if (res.kind === "ok") {
      applyCounters(res.data.settings);
    }
    if (!live.current) {
      return;
    }
    setTesting(null);
    if (id !== null && isRemoved(id)) {
      return;
    }
    if (res.kind === "ok") {
      if (target !== "ntfy" && target.kind === "webpush") {
        sayTest(rowKey, target.id === ownIdRef.current ? WP_TEST_OWN : WP_TEST_OTHER, "ok");
        // The send is recorded: reload so the row shows its new last-sent date. The message above stays visible.
        void loadDests();
        return;
      }
      sayTest(rowKey, `Test sent to ${name}. It can take a few seconds to arrive.`, "ok");
      return;
    }
    if (id !== null && res.kind === "destination_changed") {
      await onReplaced();
      return;
    }
    if (id !== null && res.kind === "not_found") {
      dropGoneRow(id);
      sayTest("list", goneText(name), "err");
      destH.current?.focus();
      await refreshCounters();
      return;
    }
    if (id !== null && res.kind === "destination_stale") {
      const web = target !== "ntfy" && target.kind === "webpush";
      const own = web && id === ownIdRef.current;
      sayTest(rowKey, web ? WP_EXPIRED_AFTER_TEST : failureText("destination_stale"), "err");
      const me = await getMe();
      if (!live.current) {
        return;
      }
      if (me.kind === "ok") {
        applyCounters(me.data.settings);
      } else if (onSessionFailure(me)) {
        return;
      }
      // A webpush row expires into Turn on (own) or Remove (other); a webhook row into Check again.
      if (web && !own) {
        pendingFocus.current = id;
      } else if (!web) {
        pendingCheckFocus.current = id;
      }
      const applied = await loadDests();
      if (!applied || !live.current) {
        pendingCheckFocus.current = null;
        pendingFocus.current = null;
        return;
      }
      if (own) {
        staleOwnArmed.current = bumpEpoch();
      }
      return;
    }
    if (!onSessionFailure(res)) {
      const extra = id === null && res.kind === "ntfy_not_set_up" ? " Tap Show setup again to finish phone setup." : "";
      sayTest(rowKey, `${failureText(res.kind)}${extra}`, "err");
    }
  }

  async function onCheck(d: Destination) {
    if (checkingRef.current) {
      return;
    }
    checkingRef.current = true;
    setTestText("");
    setChecking(d.id);
    const res = await checkDestination(d.id);
    checkingRef.current = false;
    if (res.kind === "ok") {
      applyCounters(res.data.settings);
    }
    if (!live.current) {
      return;
    }
    setChecking(null);
    if (res.kind === "not_found") {
      reportGoneRow(d.id, nameOf(d));
      await refreshCounters();
      return;
    }
    if (res.kind === "destination_changed") {
      await onReplaced();
      return;
    }
    if (res.kind !== "ok") {
      if (!onSessionFailure(res)) {
        say(failureText(res.kind));
      }
      return;
    }
    const fresh = res.data.destination;
    if (res.data.gone === true) {
      reportGoneRow(fresh.id, nameOf(fresh));
      return;
    }
    if (!fresh.stale) {
      pendingFocus.current = fresh.id;
    }
    const held = destsRef.current?.find((x) => x.id === fresh.id);
    replaceDest(fresh);
    if (held !== undefined && held.stale !== fresh.stale) {
      void refetchRouting();
    }
    const freshName = nameOf(fresh);
    say(fresh.stale ? `${freshName} still can't be reached` : `${freshName} is deliverable again`);
  }

  async function onAdd(e: FormEvent) {
    e.preventDefault();
    if (addingRef.current || locked) {
      return;
    }
    const l = label.trim();
    const u = url.trim();
    const le = l === "" ? failureText("invalid_label") : "";
    const ue = u === "" ? failureText("invalid_url") : "";
    setLabelErr(le);
    setUrlErr(ue);
    if (le !== "" || ue !== "") {
      find(le !== "" ? LABEL_FIELD : URL_FIELD)?.focus();
      say(le !== "" ? le : ue);
      return;
    }
    addingRef.current = true;
    setAdding(true);
    const res = await postDestination({ kind, label: l, url: u });
    addingRef.current = false;
    // The signing secret is shown once: it is handed to the app even if the person has left Settings meanwhile.
    if (res.kind === "ok") {
      applyCounters(res.data.settings);
      addDest(res.data.destination);
      void refetchRouting();
      if (res.data.signing_secret !== null) {
        addSecret(
          {
            key: `webhook:${res.data.destination.id}`,
            kind: "webhook",
            title: `Signing secret for webhook: ${res.data.destination.label}`,
            value: res.data.signing_secret,
            setupUrl: null,
          },
          () => find(ADD_TRIGGER),
        );
      }
    }
    if (!live.current) {
      return;
    }
    setAdding(false);
    if (res.kind !== "ok") {
      if (onSessionFailure(res)) {
        return;
      }
      const text = failureText(res.kind);
      if (res.kind === "invalid_label") {
        setLabelErr(text);
        find(LABEL_FIELD)?.focus();
      } else if (res.kind === "invalid_url" || res.kind === "url_not_public") {
        setUrlErr(text);
        find(URL_FIELD)?.focus();
      }
      say(text);
      return;
    }
    const created = res.data.destination;
    setLabel("");
    setUrl("");
    setLabelErr("");
    setUrlErr("");
    setTestText("");
    say(`Added ${created.label}`);
  }

  const setupHref = ntfySetup === null ? null : safeHref(ntfySetup);
  const webpushRows = (dests ?? []).filter((d) => d.kind === "webpush");
  // The own row is rendered by ThisDevice, never twice; before the first reconcile result no webpush row is listed, so
  // the own row cannot show as an ordinary row first.
  const ownRowId = deviceState !== null && "rowId" in deviceState ? deviceState.rowId : null;
  const hideWebpush = webPush !== null && deviceState === null && !checkFailed;
  const listedDests = (dests ?? []).filter((d) => d.id !== ownRowId && !(hideWebpush && d.kind === "webpush"));

  // The no-delivery warning: mounted once settings and the destinations have loaded (its first text is static),
  // then only its text changes. Scoped to the default route.
  const warningMounted = settings !== null && dests !== null && destsStatus === "ok" && loadErr === "";
  let warningText = "";
  if (warningMounted && !deliverable(defaultRule(dests, defaultNtfy), dests, hasNtfy)) {
    const expiredRows = dests.filter((d) => d.kind === "webpush" && d.stale);
    const expired = expiredRows.length === 0 ? null : expiredRows.some((d) => d.id === ownRowId) ? "own" : "other";
    warningText = noDeliveryText(expired);
  }

  return (
    <>
      <KindsSettings
        kindsInfo={kindsInfo}
        upsertKind={upsertKind}
        kindBusy={kindBusy}
        scheme={tintScheme}
        onKindChanged={onKindChanged}
        onKindDeleted={onKindDeleted}
        onSessionFailure={onSessionFailure}
        disabled={disabled}
      />
      <section aria-labelledby="settings-h">
        <h2 id="settings-h" data-screen-h tabIndex={-1}>
          Settings
        </h2>
        <fieldset disabled={locked} className="spaced">
          <legend>Color scheme</legend>
          <div className="schemes">
            {SCHEMES.map((s) => (
              <label key={s.value} className={settings?.color_scheme === s.value ? "on" : undefined}>
                <input
                  type="radio"
                  name="palette"
                  value={s.value}
                  checked={settings?.color_scheme === s.value}
                  onChange={() => saver.save({ color_scheme: s.value })}
                />
                <span className="swatch" aria-hidden="true">
                  {s.swatch.map((c) => (
                    <i key={c} style={{ background: c }} />
                  ))}
                </span>
                {s.label}
              </label>
            ))}
          </div>
          <p className="hint">Light or dark follows your device.</p>
        </fieldset>
        <fieldset disabled={locked}>
          <legend>Open the app on</legend>
          {START_TABS.map((t) => (
            <label key={t.value} className="check">
              <input
                type="radio"
                name="start"
                value={t.value}
                checked={settings?.start_tab === t.value}
                onChange={() => saver.save({ start_tab: t.value })}
              />
              {t.label}
            </label>
          ))}
        </fieldset>
        <div className="row spaced-top">
          <div className="field">
            <label htmlFor="pref-view">Dates view</label>
            <select
              id="pref-view"
              disabled={locked}
              value={settings?.list_view ?? "upcoming"}
              onChange={(e) => saver.save({ list_view: e.target.value as ListView })}
            >
              {VIEWS.map((v) => (
                <option key={v.value} value={v.value}>
                  {v.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="pref-zoom">Calendar zoom</label>
            <select
              id="pref-zoom"
              disabled={locked}
              value={settings?.calendar_zoom ?? "month"}
              onChange={(e) => saver.save({ calendar_zoom: e.target.value as CalendarZoom })}
            >
              {ZOOMS.map((z) => (
                <option key={z.value} value={z.value}>
                  {z.label}
                </option>
              ))}
            </select>
          </div>
        </div>
        <p className="hint spaced-top">
          The Dates tab also remembers the last view you picked, on every device you sign in on.
        </p>
        <p className={saver.error ?"status err" : "status ok"} role="status" data-testid="settings-status">
          {saver.status}
        </p>
      </section>

      <section aria-labelledby="def-h">
        <h2 id="def-h">Reminders for new dates</h2>
        <label className="check">
          <input
            type="checkbox"
            disabled={locked}
            checked={settings?.auto_remind ?? false}
            onChange={(e) => saver.save({ auto_remind: e.target.checked })}
          />
          Turn reminders on when I add a date
        </label>
        <TimingPicker
          idPrefix="dt"
          legend="Default timing"
          value={saver.latest("default_offsets") ?? settings?.default_offsets ?? NO_OFFSETS}
          disabled={locked}
          allowEmpty={false}
          emptyMessage={failureText("invalid_offsets")}
          onChange={(next) => saver.save({ default_offsets: next })}
        />
      </section>

      <SendTimeSettings
        settings={settings}
        saver={saver}
        disabled={locked}
        onSessionFailure={onSessionFailure}
        onNotice={onNotice}
      />

      <section aria-labelledby="dst-h">
        <h2 id="dst-h" tabIndex={-1} ref={destH}>
          Where reminders go
        </h2>
        {warningMounted && (
          <p className="offnote devwarn" role="status" data-testid="webpush-warning">
            {warningText}
          </p>
        )}
        <ul className="items dests" aria-label="Reminder destinations">
          {webPush !== null && (
            <ThisDevice
              webPush={webPush}
              actions={deviceActions()}
              rows={webpushRows}
              relay={relay}
              state={deviceState}
              loadFailed={destsStatus === "failed" || checkFailed}
              postOpPending={postOp !== null || turnOnPending}
              rename={renameControl()}
              locked={locked}
              confirmOpen={confirm !== null}
              trail={trailAccess}
              onRelay={setRelay}
              onSessionEnded={() => void onSessionFailure({ kind: "session_expired" })}
            />
          )}
          <li>
            <div className="pinfo">
              <strong>Phone notifications (ntfy)</strong>
              <div className="meta">{settings?.ntfy === true ? "Set up" : "Not set up yet"}</div>
            </div>
            <div className="actions">
              {settings?.ntfy === true && (
                <button
                  className="secondary"
                  type="button"
                  data-trigger="ntfy-test"
                  aria-disabled={testing === "ntfy" || locked ? "true" : undefined}
                  aria-label={testing === "ntfy" ? "Sending…: your phone" : "Send test to your phone"}
                  onClick={() => void onTest("ntfy")}
                >
                  {testing === "ntfy" ? "Sending…" : "Send test"}
                </button>
              )}
              <button
                className="secondary"
                type="button"
                data-trigger="ntfy-setup"
                aria-disabled={ntfyBusy || locked || (confirm?.k === "reset" && confirmBusy) ? "true" : undefined}
                aria-expanded={settings?.ntfy === true ? showSetup : undefined}
                aria-controls={showSetup ? "ntfy-setup" : undefined}
                onClick={onNtfyButton}
              >
                {settings?.ntfy !== true ? "Set up phone" : showSetup ? "Hide setup" : "Show setup again"}
              </button>
            </div>
            {testStatus("ntfy")}
            {showSetup && (
              <div className="ntfysetup" id="ntfy-setup" role="group" aria-labelledby="pw-h">
                <h3 id="pw-h" tabIndex={-1} ref={setupH}>
                  Phone notifications are set up
                </h3>
                <p>Install the ntfy app, then follow the setup page to subscribe.</p>
                <p className="hint">Your password was shown once when you set this up. If you lost it, generate a new one.</p>
                <div className="row">
                  {setupHref !== null && (
                    <a className="signout" href={setupHref} target="_blank" rel="noopener noreferrer">
                      Open the setup page
                    </a>
                  )}
                  <button
                    className="secondary"
                    type="button"
                    data-trigger="ntfy-generate"
                    onClick={() => openConfirm({ k: "reset" })}
                  >
                    Generate a new password
                  </button>
                </div>
                {confirm !== null && confirm.k === "reset" && (
                  <ConfirmPrompt
                    key={`reset:${confirm.n}`}
                    question="Generate a new password?"
                    note="The old password stops working. You will need to enter the new one in the ntfy app."
                    confirmLabel="Yes, generate"
                    busy={confirmBusy}
                    onConfirm={() => void onReset()}
                    onCancel={cancelConfirm}
                  />
                )}
              </div>
            )}
          </li>
          {listedDests.map((d) => (
            <li key={d.id}>
              <div className="pinfo">
                {d.kind === "webpush" ? (
                  <>
                    <strong>{d.label}</strong>
                    {d.stale && <div className="meta">expired, not used for reminders</div>}
                    <DeviceDetails d={d} />
                  </>
                ) : (
                  <>
                    <strong>{`${d.kind === "discord" ? "Discord" : "Webhook"}: ${d.label}`}</strong>
                    <div className="meta">
                      {d.hint}
                      {d.stale ? " · stale, not used for reminders" : ""}
                    </div>
                  </>
                )}
              </div>
              {d.kind === "webpush" && renameOpen !== null && renameOpen.id === d.id && (
                <RenameForm key={d.id} id={d.id} initial={d.label} control={renameControl()} />
              )}
              <div className="actions" hidden={d.kind === "webpush" && renameOpen !== null && renameOpen.id === d.id ? true : undefined}>
                {d.stale ? (
                  <button
                    className="secondary"
                    type="button"
                    data-check={d.id}
                    aria-disabled={checking === d.id ? "true" : undefined}
                    aria-label={`${checking === d.id ? "Checking…" : "Check again"}: ${nameOf(d)}`}
                    onClick={() => void (d.kind === "webpush" ? onCheckOp(d) : onCheck(d))}
                  >
                    {checking === d.id ? "Checking…" : "Check again"}
                  </button>
                ) : (
                  <button
                    className="secondary"
                    type="button"
                    aria-disabled={testing === String(d.id) || locked ? "true" : undefined}
                    aria-label={testing === String(d.id) ? `Sending…: ${nameOf(d)}` : `Send test to ${nameOf(d)}`}
                    onClick={() => void onTest(d)}
                  >
                    {testing === String(d.id) ? "Sending…" : "Send test"}
                  </button>
                )}
                {d.kind === "webpush" && <RenameButton id={d.id} name={nameOf(d)} control={renameControl()} />}
                <button
                  className="secondary"
                  type="button"
                  data-remove={d.id}
                  aria-label={`Remove destination ${nameOf(d)}`}
                  onClick={() => openConfirm({ k: "remove", id: d.id, label: nameOf(d) })}
                >
                  Remove
                </button>
              </div>
              {d.kind === "webpush" && d.stale && <p className="hint">{WP_OTHER_EXPIRED_HINT}</p>}
              {testStatus(d.id)}
            </li>
          ))}
        </ul>
        {testStatus("list")}
        {dests === null && destsStatus === "loading" && loadErr === "" && (
          <p className="loading">Loading destinations&hellip;</p>
        )}
        {loadErr !== "" && (
          <div className="row">
            <p className="status err">{loadErr}</p>
            <button className="secondary" type="button" onClick={() => void loadDests()}>
              Try again
            </button>
          </div>
        )}
        {promptOpen && <NtfyPrompt busy={promptStopping} err={promptErr} onStop={() => void onStopSending()} onKeep={onKeepBoth} />}
        {confirm !== null && confirm.k === "remove" && (
          <ConfirmPrompt
            key={`remove:${confirm.id}:${confirm.n}`}
            question={`Remove destination ${confirm.label}?`}
            note="This app doesn't store the address, so adding it again means pasting it again. A webhook gets a new signing secret."
            confirmLabel="Yes, remove"
            busy={confirmBusy}
            onConfirm={() => void onRemove(confirm)}
            onCancel={cancelConfirm}
          />
        )}
        <form className="destform" noValidate onSubmit={(e) => void onAdd(e)}>
          <h3 id="dest-add-h">Add a destination</h3>
          <div className="fields" role="group" aria-labelledby="dest-add-h">
            <div className="field kind">
              <label htmlFor="dest-kind">Type</label>
              <select id="dest-kind" disabled={locked} value={kind} onChange={(e) => setKind(e.target.value as "discord" | "webhook")}>
                {DEST_KINDS.map((k) => (
                  <option key={k.value} value={k.value}>
                    {k.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="field label">
              <label htmlFor="dest-label">
                Label <span className="meta">(shown in this list)</span>
              </label>
              <input
                id="dest-label"
                type="text"
                maxLength={50}
                autoComplete="off"
                placeholder="e.g. Family server"
                disabled={locked}
                value={label}
                aria-invalid={labelErr !== "" ? true : undefined}
                aria-describedby="dest-label-err"
                onChange={(e) => setLabel(e.target.value)}
              />
              <p className="fielderr" id="dest-label-err">
                {labelErr}
              </p>
            </div>
            <div className="field url">
              <label htmlFor="dest-url">{kind === "discord" ? "Discord webhook URL" : "Webhook URL"}</label>
              <input
                id="dest-url"
                type="url"
                autoComplete="off"
                placeholder="Paste the address here"
                disabled={locked}
                value={url}
                aria-invalid={urlErr !== "" ? true : undefined}
                aria-describedby="dest-url-err"
                onChange={(e) => setUrl(e.target.value)}
              />
              <p className="fielderr" id="dest-url-err">
                {urlErr}
              </p>
            </div>
          </div>
          <button
            className="secondary"
            type="submit"
            data-trigger="add-destination"
            aria-disabled={adding || locked ? "true" : undefined}
          >
            Add
          </button>
        </form>
        <p className="status" role="status" data-testid="destinations-status">
          {status}
        </p>
      </section>

      <RoutingSettings
        kinds={kindsInfo.kinds}
        routingInfo={routingInfo}
        hasNtfy={hasNtfy}
        defaultNtfy={defaultNtfy}
        defaultWriting={defaultWriting}
        onDefaultNtfy={writeDefaultNtfy}
        loaded={settings !== null && (kindsInfo.status === "ok" || kindsInfo.kinds.length > 0)}
        kindBusy={kindBusy}
        disabled={disabled}
        refetchKinds={kindsInfo.refetch}
      />
    </>
  );
}
