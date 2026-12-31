import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, MutableRefObject } from "react";
import {
  checkDestination,
  deleteDestination,
  getDestinations,
  getMe,
  getWebPushKey,
  postDestination,
  postDestinationTest,
  postNtfy,
  postNtfyReset,
  postNtfyTest,
} from "./api";
import type { ApiResult, Destination, Failure, Phone, WebPushKey } from "./api";
import {
  MSG_NTFY_SETUP_HINT,
  MSG_PHONE_UNKNOWN,
  MSG_SENDING,
  MSG_TEST_SENT_PHONE,
  added,
  announce,
  deliverable,
  failureText,
  removed,
  stillStale,
  testSentTo,
} from "./messages";
import { ConfirmPrompt, SecretPanel, safeHref } from "./parts";
import type { NewSecret, Secret } from "./parts";
import { ThisDevice, relayFrom } from "./ThisDevice";
import type { DeviceRowActions, Relay } from "./ThisDevice";
import { watchReconcile } from "./webpush";
import type { DeviceState, PrepareResult, TurnOffResult, TurnOnResult, WebPush } from "./webpush";
import { SERVER_TIMEOUT_MS, appWebPush } from "./webpush-app";
import type { KeyGoneListener } from "./webpush-app";
import {
  WP_EXPIRED_AFTER_TEST,
  WP_EXPIRED_SUFFIX,
  WP_OTHER_EXPIRED_HINT,
  WP_RECONNECTED,
  WP_TEST_OTHER,
  WP_TEST_OWN,
} from "./webpushCopy";

type Fail = (f: Failure | { kind: "ok" }) => boolean;
type Kind = "discord" | "webhook";
type Confirm = ({ k: "remove"; id: number; label: string } | { k: "reset" }) & { n: number };
type RefreshOpts = { withMe: boolean; focus?: () => boolean };
type ListState = "loading" | "ok" | "failed";

// The post-operation marker: what a Turn on / Turn off success does once the reconcile that follows it has settled.
// `armed` is the epoch that op bumped (null until its reload has returned).
type PostOp = { kind: "turn_on" | "turn_off" | "unsub_failed"; armed: number | null };
// A deferred own-row focus request armed after an own-row expiry or a successful Check again; it resolves only
// against the first reconcile result of the refreshed list (`withRemove`: Remove is part of the chain).
type OwnFocus = { epoch: number; targets: string[]; withRemove: boolean };
type DeviceOp = "on" | "off" | "unsub";
type OpResult = TurnOnResult | TurnOffResult;

// Does this op result change the server row (so the destinations are reloaded before the reconcile)?
function changesRow(op: DeviceOp, res: OpResult): boolean {
  if (res.ok) {
    return true;
  }
  return res.kind === "destination_changed" || (op === "off" && res.kind === "unsubscribe_failed");
}

const NTFY_TITLE = "Your phone notification password";
const KIND_LABEL: Record<Kind, string> = { discord: "Discord", webhook: "Webhook" };
const KIND_HINT: Record<Kind, string> = {
  discord: "Paste a Discord webhook address",
  webhook: "Your app will receive a signed POST; a signing secret is shown once after you add it",
};

const NTFY_TRIGGER = '[data-trigger="ntfy-setup"]';
const ADD_TRIGGER = '[data-trigger="add-destination"]';
const GENERATE_TRIGGER = '[data-trigger="ntfy-generate"]';
const LABEL_FIELD = "#dest-label";
const URL_FIELD = "#dest-url";
const removeSel = (id: number) => `[data-remove="${id}"]`;
const checkSel = (id: number) => `[data-check="${id}"]`;
const testSel = (id: number) => `[data-test="${id}"]`;
const TURN_ON_TRIGGER = '[data-trigger="webpush-turn-on"]';
const SEND_TEST_TRIGGER = '[data-trigger="webpush-test"]';
const UNSUB_RETRY_TRIGGER = '[data-trigger="webpush-unsubscribe-retry"]';

function focusSel(sel: string): boolean {
  const el = document.querySelector<HTMLElement>(sel);
  el?.focus();
  return el !== null;
}

// The phone-notifications section, rendered only when /api/me says notifs is true. It owns the phone state P after the
// first render and does its own /api/me fetch for refresh, so the Notes form in App is never touched. One-time secrets
// live in memory only.
export function PhoneNotifications({
  email,
  initialPhone,
  pageDown,
  onSessionFailure,
  resetRef,
}: {
  // The signed-in person; the web push module keys its device record by a hash of it.
  email: string;
  initialPhone: Phone | null;
  pageDown: boolean;
  onSessionFailure: Fail;
  resetRef: MutableRefObject<(() => void) | null>;
}) {
  const [phone, setPhone] = useState<Phone | null>(initialPhone);
  const [dests, setDests] = useState<Destination[] | null>(null);
  const [listErr, setListErr] = useState("");
  const [refreshing, setRefreshing] = useState(true);
  const [status, setStatus] = useState("");
  const [testText, setTestText] = useState("");
  const [testOk, setTestOk] = useState(false);
  const [notice, setNotice] = useState("");
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const [confirm, setConfirmState] = useState<Confirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [ntfyOpen, setNtfyOpen] = useState(false);
  const [setupUrl, setSetupUrl] = useState<string | null>(null);
  const [ntfyBusy, setNtfyBusy] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [checking, setChecking] = useState<number[]>([]);

  // ---- This device: the key probe, the module, the relay, the derived device state and the post-operation marker ----
  // The key probe answer (null while pending); a JSON 404 means this server has no web push, and the flow is absent.
  const [probe, setProbe] = useState<ApiResult<WebPushKey> | null>(null);
  // A later key request answered the JSON 404: the flow is absent from then on.
  const [gone, setGone] = useState(false);
  const [relay, setRelay] = useState<Relay>("pending");
  const [deviceState, setDeviceState] = useState<DeviceState | null>(null);
  const [reconcileEpoch, setReconcileEpoch] = useState(0);
  // True after a reconcile rejected and no result has arrived since.
  const [checkFailed, setCheckFailed] = useState(false);
  const [listState, setListState] = useState<ListState>("loading");
  const [postOp, setPostOp] = useState<PostOp | null>(null);
  const [resultTick, setResultTick] = useState(0);
  const [deviceGen, setDeviceGen] = useState(0);
  // The own row's Send test result: a new object per test (the row hides a result it has already retired by identity).
  const [ownTest, setOwnTest] = useState<DeviceRowActions["testResult"]>(null);

  const [kind, setKind] = useState<Kind>("discord");
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [labelErr, setLabelErr] = useState("");
  const [urlErr, setUrlErr] = useState("");
  const [adding, setAdding] = useState(false);

  const alive = useRef(true);
  const seqRef = useRef(0);
  // The refresh that is awaiting an answer, re-issued once by a mutation that supersedes it.
  const inFlight = useRef<{ id: number; withMe: boolean } | null>(null);
  const reissue = useRef<{ withMe: boolean } | null>(null);
  // Double-submit guards, one per write action; the test guard covers both test routes.
  const testingRef = useRef(false);
  const setupRef = useRef(false);
  const resettingRef = useRef(false);
  const addRef = useRef(false);
  const checkIds = useRef(new Set<number>());
  const removeIds = useRef(new Set<number>());
  const confirmRef = useRef<Confirm | null>(null);
  const nonce = useRef(0);
  const secretSeq = useRef(0);
  const seenSecret = useRef(0);
  const backs = useRef(new Map<string, () => boolean>());
  const headings = useRef(new Map<string, HTMLHeadingElement>());
  const noticeOverride = useRef<string | null>(null);
  const focusAfter = useRef<(() => boolean) | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const setupH = useRef<HTMLHeadingElement>(null);
  const hasNtfySecret = secrets.some((s) => s.key === "ntfy");
  const hasNtfyRef = useRef(false);
  hasNtfyRef.current = hasNtfySecret;

  const probeRun = useRef(0);
  const epochRef = useRef(0);
  const reconcileSeq = useRef(0);
  const postOpRef = useRef<PostOp | null>(null);
  // Selectors to try in order (then the heading) once the next applied reconcile result has rendered.
  const devFocus = useRef<string[] | null>(null);
  // The control that had focus inside the own row when a result arrived: if the result unmounted it, focus is rescued.
  const lostFocus = useRef<HTMLElement | null>(null);
  const ownFocusArmed = useRef<OwnFocus | null>(null);
  const prepareAgain = useRef(false);
  // True from a row-changing device operation (or an own-row expiry) until a list fetch has been applied: the held
  // list may lack the changed row, and reconciling it would delete the device record.
  const needsFresh = useRef(false);
  const listStateRef = useRef<ListState>("loading");
  listStateRef.current = listState;
  const destsRef = useRef<Destination[] | null>(null);
  const ownIdRef = useRef<number | null>(null);
  ownIdRef.current = deviceState !== null && "rowId" in deviceState ? deviceState.rowId : null;

  // The screen's side of the adapter's listener interface; stable across renders.
  const keyGone = useMemo<KeyGoneListener>(() => ({ keyGone: () => setGone(true) }), []);
  const webPush = useMemo<WebPush | null>(
    () => (probe === null || probe.kind === "not_found" || gone ? null : appWebPush(email, probe, keyGone)),
    [email, probe, gone, keyGone],
  );

  const locked = phone === null;
  const needRetry = listErr !== "" || phone === null;
  const showSetup = ntfyOpen && phone?.ntfy === true && !hasNtfySecret;

  const say = useCallback((message: string) => announce(setStatus, message), []);
  const sayTest = useCallback((message: string, ok: boolean) => {
    setTestOk(ok);
    announce(setTestText, message);
  }, []);
  const focusHeading = useCallback(() => {
    headingRef.current?.focus();
    return headingRef.current !== null;
  }, []);

  function putConfirm(c: Confirm | null) {
    confirmRef.current = c;
    setConfirmState(c);
  }

  // Takes a sequence value for a mutation; an unanswered refresh is remembered so it can be re-issued afterwards.
  function begin(): number {
    focusAfter.current = null;
    const mine = ++seqRef.current;
    if (inFlight.current !== null) {
      reissue.current = { withMe: inFlight.current.withMe };
    }
    return mine;
  }
  const isCurrent = (mine: number) => alive.current && mine === seqRef.current;

  destsRef.current = dests;

  const setMarker = useCallback((next: PostOp | null) => {
    postOpRef.current = next;
    setPostOp(next);
  }, []);

  const bumpEpoch = useCallback((): number => {
    epochRef.current += 1;
    setReconcileEpoch(epochRef.current);
    return epochRef.current;
  }, []);

  const refresh = useCallback(
    async (o: RefreshOpts): Promise<"ok" | "failed" | "dropped"> => {
      const mine = ++seqRef.current;
      inFlight.current = { id: mine, withMe: o.withMe };
      setRefreshing(true);
      const [me, list] = await Promise.all([o.withMe ? getMe() : Promise.resolve(null), getDestinations()]);
      if (inFlight.current?.id === mine) {
        inFlight.current = null;
      }
      if (!alive.current || mine !== seqRef.current) {
        return "dropped";
      }
      setRefreshing(false);
      let failure: Failure | null = null;
      for (const r of [me, list]) {
        if (r !== null && r.kind !== "ok") {
          if (onSessionFailure(r)) {
            return "failed";
          }
          failure ??= r;
        }
      }
      if (me?.kind === "ok") {
        setPhone(me.data.phone);
      }
      setListState(list.kind === "ok" ? "ok" : "failed");
      if (list.kind === "ok") {
        const rows = list.data;
        needsFresh.current = false;
        const open = confirmRef.current;
        if (open?.k === "remove" && !rows.some((d) => d.id === open.id)) {
          putConfirm(null);
          focusAfter.current = focusHeading;
        } else if (o.focus !== undefined && failure === null) {
          focusAfter.current = o.focus;
        }
        setDests(rows);
      }
      if (failure !== null) {
        const text = failureText(failure.kind);
        setListErr(text);
        say(text);
        // A failed reload ends the operation's window and discards a pending own-row focus request without moving focus.
        if (postOpRef.current !== null) {
          setMarker(null);
        }
        ownFocusArmed.current = null;
        return "failed";
      }
      setListErr("");
      if (me?.kind === "ok" && me.data.phone === null) {
        say(MSG_PHONE_UNKNOWN);
      }
      return "ok";
    },
    [onSessionFailure, say, focusHeading, setMarker],
  );

  // A mutation whose result was overtaken by another mutation never applied it, so the list and phone counts are
  // refreshed from the server once its guards have cleared (a refresh already in flight will deliver the state itself).
  function converge(mine: number) {
    if (mine >= 0 && alive.current && mine !== seqRef.current && inFlight.current === null) {
      reissue.current = { withMe: true };
    }
  }

  // Re-issues a refresh that a finished mutation overtook (after the mutation has applied its own result).
  function flushReissue() {
    const r = reissue.current;
    reissue.current = null;
    if (r !== null && alive.current) {
      void refresh({ withMe: r.withMe });
    }
  }

  useEffect(() => {
    alive.current = true;
    void refresh({ withMe: false });
    return () => {
      alive.current = false;
      seqRef.current += 1;
      postOpRef.current = null;
    };
  }, [refresh]);

  // The key probe runs once on mount, alongside the destinations load.
  async function runProbe() {
    const run = ++probeRun.current;
    const res = await getWebPushKey(AbortSignal.timeout(SERVER_TIMEOUT_MS));
    if (!alive.current || run !== probeRun.current) {
      return;
    }
    if (res.kind === "session_expired" || res.kind === "unauthenticated") {
      onSessionFailure(res);
      return;
    }
    setProbe(res);
  }

  useEffect(() => {
    void runProbe();
    // The probe reads only refs and stable setters; it runs once per mount.
  }, []);

  // Clears every guard and pending UI state after a page-level session failure, so a later recovery starts clean.
  useEffect(() => {
    resetRef.current = () => {
      seqRef.current += 1;
      inFlight.current = null;
      reissue.current = null;
      focusAfter.current = null;
      testingRef.current = false;
      setupRef.current = false;
      resettingRef.current = false;
      addRef.current = false;
      checkIds.current.clear();
      removeIds.current.clear();
      backs.current.clear();
      confirmRef.current = null;
      setConfirmState(null);
      setConfirmBusy(false);
      setTesting(null);
      setChecking([]);
      setNtfyBusy(false);
      setAdding(false);
      setRefreshing(false);
      setTestText("");
      setStatus("");
      // Device state: a later recovery re-prepares and reconciles from scratch.
      setMarker(null);
      ownFocusArmed.current = null;
      devFocus.current = null;
      lostFocus.current = null;
      prepareAgain.current = false;
      // No reconcile may run on a list held from before the failure: the next applied list clears this.
      needsFresh.current = true;
      setListState("loading");
      reconcileSeq.current += 1;
      setDeviceState(null);
      setRelay("pending");
      setCheckFailed(false);
      setOwnTest(null);
      setDeviceGen((g) => g + 1);
      bumpEpoch();
    };
    const mine = resetRef;
    return () => {
      mine.current = null;
    };
  }, [resetRef, setMarker, bumpEpoch]);

  // Runs a requested focus move once its target has rendered.
  useEffect(() => {
    const f = focusAfter.current;
    if (f !== null && f()) {
      focusAfter.current = null;
    }
  });

  // A new or replaced secret takes focus on its heading and is announced (a combined message may override the text).
  useEffect(() => {
    const fresh = secrets.filter((s) => s.seq > seenSecret.current);
    if (fresh.length === 0) {
      return;
    }
    const newest = fresh.reduce((a, b) => (b.seq > a.seq ? b : a));
    seenSecret.current = newest.seq;
    headings.current.get(newest.key)?.focus();
    const text = noticeOverride.current ?? `${newest.title}. Copy it before you leave this page.`;
    noticeOverride.current = null;
    announce(setNotice, text);
  }, [secrets]);

  // Leaving the page loses an unacknowledged secret, so the browser is asked first.
  useEffect(() => {
    if (secrets.length === 0) {
      return;
    }
    const guard = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [secrets.length]);

  function addSecret(s: NewSecret, back: () => boolean) {
    if (!alive.current) {
      return;
    }
    backs.current.set(s.key, back);
    secretSeq.current += 1;
    const entry = { ...s, seq: secretSeq.current };
    setSecrets((prev) => [...prev.filter((x) => x.key !== s.key), entry]);
  }

  function ackSecret(key: string) {
    setSecrets((prev) => prev.filter((s) => s.key !== key));
    const back = backs.current.get(key);
    backs.current.delete(key);
    if (back === undefined || !back()) {
      focusHeading();
    }
  }

  function openConfirm(next: { k: "remove"; id: number; label: string } | { k: "reset" }) {
    nonce.current += 1;
    putConfirm({ ...next, n: nonce.current });
    say(next.k === "remove" ? `Remove destination ${next.label}? Confirm or cancel.` : "Generate a new password? Confirm or cancel.");
  }

  function cancelConfirm() {
    const was = confirmRef.current;
    putConfirm(null);
    if (was !== null) {
      focusSel(was.k === "remove" ? removeSel(was.id) : GENERATE_TRIGGER);
    }
  }

  // A destination that is gone on the server: announce it, converge on the server's state and park focus on the heading.
  function convergeNotFound() {
    say(failureText("not_found"));
    focusHeading();
    void refresh({ withMe: true });
  }

  async function onSetup() {
    if (setupRef.current || locked) {
      return;
    }
    setupRef.current = true;
    let mine = -1;
    try {
      mine = begin();
      setNtfyBusy(true);
      setTestText("");
      const res = await postNtfy();
      // A repeat call answers password:null: it never adds or replaces a secret entry.
      if (res.kind === "ok" && res.data.password !== null) {
        addSecret(
          { key: "ntfy", kind: "ntfy", title: NTFY_TITLE, value: res.data.password, setupUrl: res.data.setup_url },
          () => focusSel(NTFY_TRIGGER),
        );
      }
      if (!alive.current) {
        return;
      }
      setNtfyBusy(false);
      if (res.kind !== "ok") {
        if (!onSessionFailure(res)) {
          say(failureText(res.kind));
        }
        return;
      }
      if (!isCurrent(mine)) {
        return;
      }
      setPhone(res.data.phone);
      setSetupUrl(res.data.setup_url);
      if (res.data.password !== null) {
        setNtfyOpen(false);
      } else {
        focusAfter.current = () => {
          setupH.current?.focus();
          return setupH.current !== null;
        };
        setNtfyOpen(true);
      }
      flushReissue();
    } finally {
      setupRef.current = false;
      converge(mine);
      flushReissue();
    }
  }

  function onNtfyButton() {
    if (locked) {
      return;
    }
    if (hasNtfyRef.current) {
      // The password panel is still up: bring it back instead of opening a second panel.
      headings.current.get("ntfy")?.focus();
      announce(setNotice, `${NTFY_TITLE} is shown on this page. Copy it before you leave.`);
      return;
    }
    if (showSetup) {
      if (confirmBusy) {
        return;
      }
      if (confirmRef.current?.k === "reset") {
        putConfirm(null);
      }
      setNtfyOpen(false);
      return;
    }
    void onSetup();
  }

  async function onReset() {
    if (resettingRef.current) {
      return;
    }
    resettingRef.current = true;
    let mine = -1;
    try {
      mine = begin();
      setConfirmBusy(true);
      const res = await postNtfyReset();
      if (res.kind === "ok") {
        // The block closes after a reset (Generate unmounts), so acknowledging lands on the phone row button.
        addSecret(
          { key: "ntfy", kind: "ntfy", title: NTFY_TITLE, value: res.data.password, setupUrl: res.data.setup_url },
          () => focusSel(NTFY_TRIGGER),
        );
      }
      if (!alive.current) {
        return;
      }
      setConfirmBusy(false);
      putConfirm(null);
      if (res.kind === "ok") {
        if (isCurrent(mine)) {
          setPhone(res.data.phone);
          setSetupUrl(res.data.setup_url);
          setNtfyOpen(false);
          flushReissue();
        }
        return;
      }
      if (!onSessionFailure(res)) {
        say(failureText(res.kind));
        if (isCurrent(mine)) {
          focusSel(GENERATE_TRIGGER);
        }
      }
    } finally {
      resettingRef.current = false;
      converge(mine);
      flushReissue();
    }
  }

  // A Send test sentence: the own row's goes to its row status (a new object per test), every other one to the shared
  // test-status region.
  function sayTestFor(own: Destination | null, text: string, ok: boolean) {
    if (own === null) {
      sayTest(text, ok);
      return;
    }
    setOwnTest({ id: own.id, text, err: !ok });
  }

  // A destination replaced by another device: announce it and converge on the server's state.
  function convergeReplaced() {
    say(failureText("destination_changed"));
    focusHeading();
    void refresh({ withMe: true });
  }

  // A webpush row that expired when tested. Another device's row announces it, reloads the list and lands on its
  // Remove; the own row clears its pending test text, reloads, and arms its focus request for the first reconcile of
  // the refreshed list (the row changes only when that reconcile returns).
  async function reloadAfterWebpushStale(id: number, own: boolean) {
    if (!own) {
      sayTest(WP_EXPIRED_AFTER_TEST, false);
      say(WP_EXPIRED_AFTER_TEST);
      await refresh({ withMe: true, focus: () => focusSel(removeSel(id)) });
      return;
    }
    setOwnTest(null);
    ownFocusArmed.current = null;
    needsFresh.current = true;
    const r = await refresh({ withMe: true });
    if (alive.current && r !== "failed") {
      ownFocusArmed.current = { epoch: bumpEpoch(), targets: [TURN_ON_TRIGGER], withRemove: false };
    }
  }

  // One test at a time: the guard is held until the whole flow (including the stale refresh) has finished.
  async function onTest(target: "ntfy" | Destination) {
    if (locked || testingRef.current) {
      return;
    }
    testingRef.current = true;
    let mine = -1;
    try {
      mine = begin();
      const id = target === "ntfy" ? null : target.id;
      const web = target !== "ntfy" && target.kind === "webpush";
      // The own row's result goes to its row status only, as a new object per test.
      const ownRow = target !== "ntfy" && target.kind === "webpush" && target.id === ownIdRef.current ? target : null;
      setTesting(id === null ? "ntfy" : String(id));
      if (ownRow !== null) {
        setOwnTest(null);
        setTestText("");
      } else {
        sayTest(MSG_SENDING, true);
      }
      const res = await (target === "ntfy" ? postNtfyTest() : postDestinationTest(target.id));
      if (!alive.current) {
        return;
      }
      setTesting(null);
      if (res.kind === "ok") {
        if (web) {
          sayTestFor(ownRow, ownRow !== null ? WP_TEST_OWN : WP_TEST_OTHER, true);
        } else {
          sayTest(target === "ntfy" ? MSG_TEST_SENT_PHONE : testSentTo(target.label), true);
        }
        if (isCurrent(mine)) {
          setPhone(res.data.phone);
          flushReissue();
        }
        return;
      }
      if (onSessionFailure(res)) {
        return;
      }
      if (id !== null && res.kind === "not_found") {
        setTestText("");
        if (isCurrent(mine)) {
          convergeNotFound();
        }
        return;
      }
      if (id !== null && res.kind === "destination_changed") {
        setTestText("");
        convergeReplaced();
        return;
      }
      if (id !== null && res.kind === "destination_stale") {
        mine = -1;
        if (web) {
          await reloadAfterWebpushStale(id, ownRow !== null);
          return;
        }
        sayTest(failureText("destination_stale"), false);
        await refresh({ withMe: true, focus: () => focusSel(checkSel(id)) });
        return;
      }
      const extra = id === null && res.kind === "ntfy_not_set_up" ? MSG_NTFY_SETUP_HINT : "";
      const text = `${failureText(res.kind)}${extra}`;
      sayTestFor(ownRow, text, false);
    } finally {
      testingRef.current = false;
      converge(mine);
      flushReissue();
    }
  }

  async function onCheck(d: Destination) {
    if (locked || checkIds.current.has(d.id)) {
      return;
    }
    checkIds.current.add(d.id);
    let mine = -1;
    try {
      mine = begin();
      setChecking((c) => [...c, d.id]);
      const res = await checkDestination(d.id);
      if (!alive.current) {
        return;
      }
      setChecking((c) => c.filter((x) => x !== d.id));
      if (res.kind !== "ok") {
        if (onSessionFailure(res)) {
          return;
        }
        if (res.kind === "not_found") {
          if (isCurrent(mine)) {
            convergeNotFound();
          }
          return;
        }
        if (res.kind === "destination_changed") {
          convergeReplaced();
          return;
        }
        say(failureText(res.kind));
        return;
      }
      if (res.data.gone === true) {
        // The server deleted the row: it no longer exists in notifications. Converge like a 404.
        if (isCurrent(mine)) {
          convergeNotFound();
        }
        return;
      }
      const fresh = res.data.destination;
      if (isCurrent(mine)) {
        const web = d.kind === "webpush";
        const ownRow = web && d.id === ownIdRef.current;
        if (!fresh.stale && !ownRow) {
          focusAfter.current = () => focusSel(testSel(fresh.id));
        }
        setPhone(res.data.phone);
        setDests((all) => (all === null ? all : all.map((x) => (x.id === fresh.id ? fresh : x))));
        if (ownRow) {
          // The own row changes only when the reconcile of the updated list returns: a successful check arms its
          // focus request for that result. Another device's check leaves the own row's post-operation state alone.
          setMarker(null);
          const epoch = bumpEpoch();
          const targets = [SEND_TEST_TRIGGER, TURN_ON_TRIGGER];
          ownFocusArmed.current = !fresh.stale ? { epoch, targets, withRemove: true } : null;
        }
        flushReissue();
      }
      say(fresh.stale ? stillStale(fresh.label) : deliverable(fresh.label));
    } finally {
      checkIds.current.delete(d.id);
      converge(mine);
      flushReissue();
    }
  }

  async function onRemove(c: { id: number; label: string }) {
    if (removeIds.current.has(c.id)) {
      return;
    }
    removeIds.current.add(c.id);
    let mine = -1;
    try {
      mine = begin();
      setConfirmBusy(true);
      const wasWebpush = destsRef.current?.find((x) => x.id === c.id)?.kind === "webpush";
      const res = await deleteDestination(c.id);
      if (!alive.current) {
        return;
      }
      if (wasWebpush && (res.kind === "ok" || res.kind === "not_found")) {
        // The module only clears its record when it names this row.
        webPush?.forgetRow(c.id);
        if (c.id === ownIdRef.current) {
          setMarker(null);
          ownFocusArmed.current = null;
        }
      }
      setConfirmBusy(false);
      putConfirm(null);
      if (res.kind === "ok") {
        say(removed(c.label));
        if (isCurrent(mine)) {
          setPhone(res.data.phone);
          setDests((d) => (d === null ? d : d.filter((x) => x.id !== c.id)));
          setTestText("");
          focusHeading();
          flushReissue();
        }
        return;
      }
      if (onSessionFailure(res)) {
        return;
      }
      if (res.kind === "not_found") {
        if (isCurrent(mine)) {
          convergeNotFound();
        }
        return;
      }
      if (res.kind === "destination_changed") {
        convergeReplaced();
        return;
      }
      say(`Couldn't remove ${c.label}. ${failureText(res.kind)}`);
      if (isCurrent(mine)) {
        focusSel(removeSel(c.id));
      }
    } finally {
      removeIds.current.delete(c.id);
      converge(mine);
      flushReissue();
    }
  }

  async function onAdd(e: FormEvent) {
    e.preventDefault();
    if (addRef.current || locked) {
      return;
    }
    const l = label.trim();
    const u = url.trim();
    const le = l === "" ? failureText("invalid_label") : "";
    const ue = u === "" ? failureText("invalid_url") : "";
    setLabelErr(le);
    setUrlErr(ue);
    if (le !== "" || ue !== "") {
      focusSel(le !== "" ? LABEL_FIELD : URL_FIELD);
      say(le !== "" ? le : ue);
      return;
    }
    addRef.current = true;
    let mine = -1;
    try {
      mine = begin();
      setAdding(true);
      const res = await postDestination({ kind, label: l, url: u });
      if (res.kind === "ok" && res.data.signing_secret !== null) {
        const created = res.data.destination;
        noticeOverride.current = `Added ${created.label}. Signing secret shown below, copy it now.`;
        addSecret(
          {
            key: `webhook:${created.id}`,
            kind: "webhook",
            title: `Signing secret for webhook: ${created.label}`,
            value: res.data.signing_secret,
            setupUrl: null,
          },
          () => focusSel(ADD_TRIGGER),
        );
      }
      if (!alive.current) {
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
          focusSel(LABEL_FIELD);
        } else if (res.kind === "invalid_url" || res.kind === "url_not_public") {
          setUrlErr(text);
          focusSel(URL_FIELD);
        }
        say(text);
        return;
      }
      const created = res.data.destination;
      setLabel("");
      setUrl("");
      setLabelErr("");
      setUrlErr("");
      if (isCurrent(mine)) {
        setPhone(res.data.phone);
        setDests((d) => (d?.some((x) => x.id === created.id) === true ? d : [...(d ?? []), created]));
        flushReissue();
      }
      say(added(created.label));
    } finally {
      addRef.current = false;
      converge(mine);
      flushReissue();
    }
  }

  // ---- This device ----
  async function runPrepare(wp: WebPush) {
    let res: PrepareResult;
    try {
      res = await wp.prepare();
    } catch {
      res = { ok: false, kind: "webpush_unavailable" };
    }
    if (!alive.current) {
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

  // A new module (or a reset) starts the device state over and asks the module for its relay.
  useEffect(() => {
    reconcileSeq.current += 1; // an in-flight reconcile of the previous module must not apply
    setRelay("pending");
    setDeviceState(null);
    setCheckFailed(false);
    setMarker(null);
    ownFocusArmed.current = null;
    devFocus.current = null;
    lostFocus.current = null;
    if (webPush !== null) {
      void runPrepare(webPush);
    }
    // runPrepare only reads refs and stable setters; the module instance and the reset generation are the inputs.
  }, [webPush, deviceGen, setMarker]);

  // The flow went absent while it was shown: the row unmounted, so focus falls back to the section heading.
  useEffect(() => {
    if (gone && document.activeElement === document.body) {
      focusHeading();
    }
  }, [gone, focusHeading]);

  // Applies one reconcile result: settles the post-operation marker, resolves any pending focus request, keeps the
  // previous state until now (no flash), and handles `reconnected`.
  function applyDeviceState(st: DeviceState, runEpoch: number) {
    const marker = postOpRef.current;
    const ownRemove = "rowId" in st ? [removeSel(st.rowId)] : [];
    let targets: string[] | null = null;
    if (marker !== null && marker.armed !== null && runEpoch >= marker.armed) {
      setMarker(null);
      const hit = marker.kind === "turn_on" ? st.s === "on" || st.s === "reconnected" : marker.kind === "turn_off" ? st.s === "none" : true;
      if (hit && confirmRef.current === null) {
        const first = marker.kind === "turn_on" ? SEND_TEST_TRIGGER : marker.kind === "turn_off" ? TURN_ON_TRIGGER : UNSUB_RETRY_TRIGGER;
        targets = [first, ...ownRemove];
      }
    }
    const armedOwn = ownFocusArmed.current;
    if (armedOwn !== null && runEpoch >= armedOwn.epoch) {
      ownFocusArmed.current = null;
      if (confirmRef.current === null) {
        targets ??= [...armedOwn.targets, ...(armedOwn.withRemove ? ownRemove : [])];
      }
    }
    setCheckFailed(false);
    devFocus.current = targets;
    const active = document.activeElement;
    lostFocus.current = active instanceof HTMLElement && active.closest('[data-testid="this-device"]') !== null ? active : null;
    setDeviceState(st);
    setResultTick((t) => t + 1);
    if (st.s === "reconnected") {
      say(WP_RECONNECTED);
      void refresh({ withMe: false });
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
      if (alive.current && seq === reconcileSeq.current) {
        if (postOpRef.current?.armed != null) {
          setMarker(null);
        }
        ownFocusArmed.current = null;
        setCheckFailed(true);
      }
      return;
    }
    if (!alive.current || seq !== reconcileSeq.current) {
      return;
    }
    applyDeviceState(st, runEpoch);
  }

  // Reconcile on every change of the list or the epoch, only while the last list load succeeded and the held list is not
  // older than the latest Turn on (a reconcile on either would delete the module's device record).
  useEffect(() => {
    if (webPush === null || dests === null || listState !== "ok" || needsFresh.current) {
      return;
    }
    void runReconcile(webPush, dests, reconcileEpoch);
    // runReconcile reads only refs and stable setters.
  }, [webPush, dests, listState, reconcileEpoch]);

  useEffect(() => {
    if (webPush === null) {
      return;
    }
    return watchReconcile(window, () => {
      const rows = destsRef.current;
      if (rows !== null && listStateRef.current === "ok" && !needsFresh.current) {
        void runReconcile(webPush, rows, epochRef.current);
      }
    });
  }, [webPush]);

  // Focus requests that need the rendered result: the marker's target, then the rescue when a result unmounted the
  // focused control (Turn on, else the unsubscribe Try again, else Remove, else the heading).
  useEffect(() => {
    const wanted = devFocus.current;
    devFocus.current = null;
    if (wanted !== null) {
      lostFocus.current = null;
      if (!wanted.some((sel) => focusSel(sel))) {
        focusHeading();
      }
      return;
    }
    const lost = lostFocus.current;
    lostFocus.current = null;
    if (lost !== null && !lost.isConnected) {
      const ownId = ownIdRef.current;
      const rescued =
        focusSel(TURN_ON_TRIGGER) || focusSel(UNSUB_RETRY_TRIGGER) || (ownId !== null && focusSel(removeSel(ownId)));
      if (!rescued) {
        focusHeading();
      }
    }
  }, [deviceState, resultTick, focusHeading]);

  async function reloadAfterOp(res: OpResult, mine: PostOp | null) {
    const r = await refresh({ withMe: true });
    if (!alive.current) {
      return;
    }
    if (r === "failed") {
      if (mine !== null && postOpRef.current === mine) {
        setMarker(null);
      }
    } else {
      // A reload superseded by another action (`dropped`) is not a failure: the marker stays armed and settles on the
      // first reconcile of the next applied list.
      const armed = bumpEpoch();
      if (mine !== null && postOpRef.current === mine) {
        setMarker({ kind: mine.kind, armed });
      }
    }
    if (!res.ok && res.kind === "destination_changed") {
      say(failureText("destination_changed"));
      focusHeading();
    }
  }

  // The marker and the epoch for one op result.
  function noteOpResult(op: DeviceOp, res: OpResult) {
    if (!res.ok && res.kind === "busy") {
      flushReissue();
      return;
    }
    ownFocusArmed.current = null;
    if (!changesRow(op, res)) {
      setMarker(null);
      bumpEpoch();
      flushReissue();
      return;
    }
    needsFresh.current = true;
    let mine: PostOp | null = null;
    if (res.ok) {
      mine = { kind: op === "on" ? "turn_on" : "turn_off", armed: null };
    } else if (op === "off" && res.kind === "unsubscribe_failed") {
      mine = { kind: "unsub_failed", armed: null };
    }
    setMarker(mine);
    // The reload below supersedes any refresh this operation overtook.
    reissue.current = null;
    void reloadAfterOp(res, mine);
  }

  async function finishDeviceOp<R extends OpResult>(op: DeviceOp, pending: Promise<R>): Promise<R> {
    begin();
    ownFocusArmed.current = null;
    let res: R;
    try {
      res = await pending;
    } catch {
      res = { ok: false, kind: "generic" } as R;
    }
    if (alive.current) {
      noteOpResult(op, res);
      if (prepareAgain.current && webPush !== null) {
        prepareAgain.current = false;
        void runPrepare(webPush);
      }
    }
    return res;
  }

  // The one wrapper around every device op. The module call is the first statement, before any await, so the click's
  // user gesture is kept.
  function runDeviceOp<R extends OpResult>(op: DeviceOp, call: () => Promise<R>): Promise<R> {
    const pending = call();
    return finishDeviceOp(op, pending);
  }

  function deviceActions(): DeviceRowActions {
    const failed = Promise.resolve({ ok: false as const, kind: "generic" });
    return {
      testing,
      testResult: ownTest,
      sendTest: (d) => void onTest(d),
      checkAgain: (d) => void onCheck(d),
      remove: (d) => openConfirm({ k: "remove", id: d.id, label: d.label }),
      turnOn: (rows) => (webPush === null ? failed : runDeviceOp("on", () => webPush.turnOn(rows))),
      turnOff: () => (webPush === null ? failed : runDeviceOp("off", () => webPush.turnOff())),
      retryUnsubscribe: () => (webPush === null ? failed : runDeviceOp("unsub", () => webPush.retryUnsubscribe())),
    };
  }

  const probePending = probe === null;
  const webpushRows = (dests ?? []).filter((d) => d.kind === "webpush");
  // The own row is rendered by ThisDevice, never twice. Webpush rows are hidden while the probe is pending and until
  // the first reconcile settles, so the own row cannot show as an ordinary row first.
  const ownRowId = deviceState !== null && "rowId" in deviceState ? deviceState.rowId : null;
  const hideWebpush = probePending || (webPush !== null && deviceState === null && !checkFailed && listState !== "failed");
  const listedDests = (dests ?? []).filter((d) => d.id !== ownRowId && !(hideWebpush && d.kind === "webpush"));
  const removeIsWebpush = confirm?.k === "remove" && webpushRows.some((d) => d.id === confirm.id);

  const setupHref = setupUrl === null ? null : safeHref(setupUrl);
  const testDisabled = testing !== null || locked;

  return (
    <>
      <p className="sr-only" role="status" aria-live="polite" data-testid="secret-notice">
        {notice}
      </p>
      {secrets.map((s) => (
        <SecretPanel
          key={`${s.key}#${s.seq}`}
          secret={s}
          h2Ref={(el) => {
            if (el === null) {
              headings.current.delete(s.key);
            } else {
              headings.current.set(s.key, el);
            }
          }}
          onAck={() => ackSecret(s.key)}
        />
      ))}
      {!pageDown && (
        <section aria-labelledby="phone-h">
          <h2 id="phone-h" tabIndex={-1} ref={headingRef}>
            Phone notifications
          </h2>
          <p className="desc">
            Get notifications from this app on your phone with ntfy, or send them to a Discord or webhook address.
          </p>
          <ul className="items dests" aria-label="Notification destinations">
            {webPush !== null && (
              <ThisDevice
                webPush={webPush}
                actions={deviceActions()}
                rows={webpushRows}
                relay={relay}
                state={deviceState}
                loadFailed={listState === "failed" || checkFailed}
                postOpPending={postOp !== null}
                locked={locked}
                confirmOpen={confirm !== null}
                onRelay={setRelay}
                onSessionEnded={() => void onSessionFailure({ kind: "session_expired" })}
              />
            )}
            <li>
              <div className="pinfo">
                <strong>Phone (ntfy)</strong>
                <div className="meta">{phone === null ? "Status unknown" : phone.ntfy ? "Set up" : "Not set up yet"}</div>
              </div>
              <div className="actions">
                {phone?.ntfy === true && (
                  <button
                    className="secondary"
                    type="button"
                    data-trigger="ntfy-test"
                    aria-disabled={testDisabled ? "true" : undefined}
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
                  aria-disabled={ntfyBusy || locked ? "true" : undefined}
                  aria-expanded={phone?.ntfy === true ? showSetup : undefined}
                  aria-controls={showSetup ? "ntfy-setup" : undefined}
                  onClick={onNtfyButton}
                >
                  {phone?.ntfy !== true ? "Set up phone" : showSetup ? "Hide setup" : "Show setup again"}
                </button>
              </div>
              {showSetup && (
                <div className="ntfysetup" id="ntfy-setup" role="group" aria-labelledby="pw-h">
                  <h3 id="pw-h" tabIndex={-1} ref={setupH}>
                    Phone notifications are set up
                  </h3>
                  <p>Install the ntfy app, then follow the setup page to subscribe.</p>
                  <p className="hint">
                    Your password was shown once when you set this up. If you lost it, generate a new one.
                  </p>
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
                  <strong>{d.label}</strong>
                  <div className="meta">
                    {d.kind === "webpush" ? "browser" : d.kind} · {d.hint}
                    {d.stale ? (d.kind === "webpush" ? WP_EXPIRED_SUFFIX : " · stale, not used") : ""}
                  </div>
                </div>
                <div className="actions">
                  {d.stale ? (
                    <button
                      className="secondary"
                      type="button"
                      data-check={d.id}
                      aria-disabled={checking.includes(d.id) || locked ? "true" : undefined}
                      aria-label={`${checking.includes(d.id) ? "Checking…" : "Check again"}: ${d.label}`}
                      onClick={() => void onCheck(d)}
                    >
                      {checking.includes(d.id) ? "Checking…" : "Check again"}
                    </button>
                  ) : (
                    <button
                      className="secondary"
                      type="button"
                      data-test={d.id}
                      aria-disabled={testDisabled ? "true" : undefined}
                      aria-label={testing === String(d.id) ? `Sending…: ${d.label}` : `Send test to ${d.label}`}
                      onClick={() => void onTest(d)}
                    >
                      {testing === String(d.id) ? "Sending…" : "Send test"}
                    </button>
                  )}
                  <button
                    className="secondary"
                    type="button"
                    data-remove={d.id}
                    aria-disabled={locked ? "true" : undefined}
                    aria-label={`Remove destination ${d.label}`}
                    onClick={() => {
                      if (!locked) {
                        openConfirm({ k: "remove", id: d.id, label: d.label });
                      }
                    }}
                  >
                    Remove
                  </button>
                </div>
                {d.kind === "webpush" && d.stale && <p className="hint">{WP_OTHER_EXPIRED_HINT}</p>}
              </li>
            ))}
            <li>
              <form className="destform" noValidate onSubmit={(e) => void onAdd(e)}>
                <h3 id="dest-add-h">Add a destination</h3>
                <div className="fields" role="group" aria-labelledby="dest-add-h">
                  <div className="field">
                    <label htmlFor="dest-kind">Type</label>
                    <select
                      id="dest-kind"
                      disabled={locked}
                      value={kind}
                      onChange={(e) => setKind(e.target.value === "webhook" ? "webhook" : "discord")}
                    >
                      <option value="discord">{KIND_LABEL.discord}</option>
                      <option value="webhook">{KIND_LABEL.webhook}</option>
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor="dest-label">Label</label>
                    <input
                      id="dest-label"
                      type="text"
                      maxLength={50}
                      autoComplete="off"
                      disabled={locked}
                      value={label}
                      aria-invalid={labelErr !== "" ? true : undefined}
                      aria-describedby="dest-label-err"
                      onChange={(e) => {
                        setLabel(e.target.value);
                        setLabelErr("");
                      }}
                    />
                    <p className="fielderr" id="dest-label-err">
                      {labelErr}
                    </p>
                  </div>
                  <div className="field">
                    <label htmlFor="dest-url">Address</label>
                    <input
                      id="dest-url"
                      type="url"
                      autoComplete="off"
                      disabled={locked}
                      value={url}
                      aria-invalid={urlErr !== "" ? true : undefined}
                      aria-describedby={urlErr !== "" ? "dest-url-err dest-url-hint" : "dest-url-hint"}
                      onChange={(e) => {
                        setUrl(e.target.value);
                        setUrlErr("");
                      }}
                    />
                    <p className="hint" id="dest-url-hint">
                      {KIND_HINT[kind]}
                    </p>
                    <p className="fielderr" id="dest-url-err">
                      {urlErr}
                    </p>
                  </div>
                </div>
                <button
                  className="secondary"
                  type="submit"
                  data-trigger="add-destination"
                  aria-label="Add destination"
                  aria-disabled={adding || locked ? "true" : undefined}
                >
                  Add
                </button>
              </form>
            </li>
          </ul>
          <p
            className={testText === "" ? "status" : testOk ? "status ok" : "status err"}
            role="status"
            aria-live="polite"
            data-testid="test-status"
          >
            {testText}
          </p>
          <p className="status" role="status" aria-live="polite" data-testid="destinations-status">
            {status}
          </p>
          {dests === null && !needRetry && refreshing && <p className="loading">Loading destinations…</p>}
          {needRetry && (
            <div className="row">
              <p className="status err" role="status" data-testid="phone-error">
                {listErr !== "" ? listErr : MSG_PHONE_UNKNOWN}
              </p>
              <button
                className="secondary"
                type="button"
                aria-disabled={refreshing ? "true" : undefined}
                onClick={() => {
                  if (!refreshing) {
                    void refresh({ withMe: true, focus: focusHeading });
                  }
                }}
              >
                Try again
              </button>
            </div>
          )}
          {confirm !== null && confirm.k === "remove" && (
            <ConfirmPrompt
              key={`remove:${confirm.id}:${confirm.n}`}
              question={`Remove destination ${confirm.label}?`}
              note={
                removeIsWebpush
                  ? "That device stops getting notifications. To get them there again, open the app on that device and tap Turn on."
                  : "This app doesn't store the address, so adding it again means pasting it again. A webhook gets a new signing secret."
              }
              confirmLabel="Yes, remove"
              busy={confirmBusy}
              onConfirm={() => void onRemove(confirm)}
              onCancel={cancelConfirm}
            />
          )}
        </section>
      )}
    </>
  );
}
