import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent } from "react";
import { COLOR_SCHEMES, OTHER_KINDS_ID, getBirthdays, getKinds, getMe, postBulkKind } from "./api";
import type { ApiResult, Birthday, ColorScheme, Failure, KindWithCount, KindsInfo, ListView, Settings } from "./api";
import { AddTab } from "./AddTab";
import { APP_NAME } from "./appName";
import { BirthdaysTab } from "./BirthdaysTab";
import type { CutoverState } from "./CutoverNotice";
import { todayISO } from "./dates";
import { Detail } from "./Detail";
import { EMPTY_DRAFT, clearEditDraft, draftTag, loadDraft, saveDraft, saveEditDraft } from "./draft";
import type { Draft, EditDraft } from "./draft";
import { useKindBusy } from "./kindBusy";
import { insertKind } from "./kindOrder";
import { RELOAD_PLAIN, RELOAD_WITH_DRAFT } from "./messages";
import { DatesMark, TabIcon } from "./parts";
import type { OpenDetail } from "./parts";
import { currentTab, hashFor, originOf, readRoute, routeKey, startHash } from "./route";
import type { Origin, Route, Tab } from "./route";
import { SecretPanels } from "./Secrets";
import type { NewSecret, Secret } from "./Secrets";
import { SettingsTab } from "./Settings";
import { announce } from "./util";
import { useCalendar } from "./useCalendar";
import { useRouting } from "./useRouting";
import { useSettingsSaver } from "./useSettingsSaver";
import { datesDeviceReader, datesSubscriptionReader, datesWebPush } from "./webpush-dates";

type Page = "normal" | "expired" | "noidentity";
type MeState =
  | { s: "loading" }
  | { s: "ok"; email: string }
  | { s: "unavailable" }
  | { s: "none" };
type ListAlert = "unavailable" | "generic" | null;

const PALETTE_KEY = "birthdays:palette";
const KIND_FILTER_KEY = "birthdays:kind-filter";
const KEYBOARD_GAP_PX = 150;
const TABS: { tab: Tab; label: string }[] = [
  { tab: "add", label: "Add" },
  { tab: "birthdays", label: "Dates" },
  { tab: "settings", label: "Settings" },
];

function isScheme(v: unknown): v is ColorScheme {
  return typeof v === "string" && (COLOR_SCHEMES as readonly string[]).includes(v);
}

// Confetti lives on bare :root, so a missing or unknown scheme just removes the attribute.
function applyPalette(scheme: unknown): void {
  if (isScheme(scheme)) {
    document.documentElement.setAttribute("data-palette", scheme);
  } else {
    document.documentElement.removeAttribute("data-palette");
  }
}

function readStoredPalette(): ColorScheme | null {
  try {
    const v = window.localStorage.getItem(PALETTE_KEY);
    return isScheme(v) ? v : null;
  } catch {
    return null;
  }
}

// Only a name from the fixed COLOR_SCHEMES list is ever written, never the value that came from the server.
function storePalette(scheme: ColorScheme): void {
  const known = COLOR_SCHEMES.find((s) => s === scheme);
  if (known === undefined) {
    return;
  }
  try {
    window.localStorage.setItem(PALETTE_KEY, known);
  } catch {
    // per-device convenience only
  }
}

function readKindFilter(): Set<number> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(KIND_FILTER_KEY) ?? "[]");
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((v): v is number => typeof v === "number" && Number.isInteger(v)));
    }
  } catch {
    // unreadable or blocked storage: no filter
  }
  return new Set();
}

// The list's kind filter, remembered per device. `prune` keeps only ids that are still present (full refetches only).
function useKindFilter() {
  const [filter, setFilter] = useState<Set<number>>(readKindFilter);
  useEffect(() => {
    try {
      window.localStorage.setItem(KIND_FILTER_KEY, JSON.stringify(Array.from(filter)));
    } catch {
      // per-device convenience only
    }
  }, [filter]);
  const prune = useCallback((present: ReadonlySet<number>) => {
    setFilter((f) => {
      const kept = Array.from(f).filter((id) => present.has(id));
      return kept.length === f.size ? f : new Set(kept);
    });
  }, []);
  return { filter, setFilter, prune };
}

export function App() {
  const [page, setPage] = useState<Page>("normal");
  const [me, setMe] = useState<MeState>({ s: "loading" });
  const [settings, setSettings] = useState<Settings | null>(null);
  const [cutover, setCutover] = useState<CutoverState | null>(null);
  const [route, setRoute] = useState<Route>(readRoute);
  const [today, setToday] = useState(() => todayISO());
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [notice, setNotice] = useState("");

  const [list, setList] = useState<Birthday[] | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [listAlert, setListAlert] = useState<ListAlert>(null);
  const [recent, setRecent] = useState<Birthday[]>([]);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  // Dirty owner edits, one per birthday id (kept across a detail round trip, mirrored to sessionStorage).
  const [edits, setEdits] = useState<Record<number, EditDraft>>({});
  const tagRef = useRef<string | null>(null);
  const { filter, setFilter, prune } = useKindFilter();
  const [pastOpen, setPastOpen] = useState(false);
  const [kindsState, setKindsState] = useState<{ kinds: KindWithCount[]; status: KindsInfo["status"] }>({
    kinds: [],
    status: "loading",
  });
  const kindsSeq = useRef(0);
  const inFlightKinds = useRef<number | null>(null); // request id of the GET /api/kinds in flight, null when none
  const laterUpserts = useRef(new Map<number, KindWithCount>()); // kinds upserted while the re-issued GET was pending
  const reissueId = useRef<number | null>(null); // request id of the GET that upsertKind re-issued
  const kindsStatus = useRef<KindsInfo["status"]>("loading");
  const pruneNext = useRef(false);

  const mainRef = useRef<HTMLElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const reloadRef = useRef<HTMLButtonElement>(null);
  const listSeq = useRef(0);
  const changedAt = useRef(new Map<number, { b: Birthday; seq: number }>());
  const goneAt = useRef(new Map<number, number>()); // birthday id -> the list request number current when it went
  const draftReady = useRef(false);
  const autofocusPending = useRef(true);
  const scrollRef = useRef<Record<string, number>>({});
  const keyRef = useRef(routeKey(route));
  const prevRoute = useRef<Route | null>(null);

  // Page-level states win over section states: an expired or unconfirmed sign-in disables the forms.
  const sessionFailure = useCallback((f: Failure | { kind: "ok" }): boolean => {
    if (f.kind !== "session_expired" && f.kind !== "unauthenticated") {
      return false;
    }
    // The first page-level failure wins, so the banner copy and focus do not flip between the two.
    setPage((p) => (p !== "normal" ? p : f.kind === "session_expired" ? "expired" : "noidentity"));
    setMe((m) => (m.s === "loading" ? { s: "none" } : m));
    return true;
  }, []);

  const saver = useSettingsSaver(setSettings, sessionFailure);
  const routingInfo = useRouting(me.s === "ok", sessionFailure);
  const { refetch: refetchRouting } = routingInfo;

  // The phone becoming set up changes which reminders can be delivered: reload the rules and destinations.
  // The first value (null before /api/me answers) is the baseline, never a flip.
  const ntfy = settings?.ntfy;
  const prevNtfy = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (prevNtfy.current === false && ntfy === true) {
      void refetchRouting();
    }
    prevNtfy.current = ntfy;
  }, [ntfy, refetchRouting]);

  // One-time secrets (ntfy password, webhook signing secret) wait here, above every tab, until acknowledged. They are
  // held in memory only: never in localStorage or sessionStorage, never logged.
  const [secrets, setSecrets] = useState<Secret[]>([]);
  const secretSeq = useRef(0);
  const secretBack = useRef(new Map<string, () => HTMLElement | null>());

  // A webhook secret stacks; a new ntfy password replaces only the ntfy entry (the old one is dead server-side).
  const addSecret = useCallback((s: NewSecret, back: () => HTMLElement | null) => {
    secretSeq.current += 1;
    const entry: Secret = { ...s, seq: secretSeq.current };
    secretBack.current.set(s.key, back);
    setSecrets((all) => (all.some((x) => x.key === s.key) ? all.map((x) => (x.key === s.key ? entry : x)) : [...all, entry]));
  }, []);

  // Focus goes back to the control that produced the secret when it is still mounted, else the current screen's h2.
  const ackSecret = useCallback((key: string) => {
    const back = secretBack.current.get(key)?.() ?? null;
    secretBack.current.delete(key);
    setSecrets((all) => all.filter((x) => x.key !== key));
    if (back !== null && back.isConnected) {
      back.focus();
    } else {
      mainRef.current?.querySelector<HTMLElement>("[data-screen-h]")?.focus();
    }
  }, []);

  // Desktop best effort: ask before leaving or reloading while any secret is unacknowledged.
  const hasSecrets = secrets.length > 0;
  useEffect(() => {
    if (!hasSecrets) {
      return;
    }
    const guard = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [hasSecrets]);

  // Ignores a response that a newer request has overtaken. `prune` (mount and Retry only) drops stored filter ids whose
  // kind is not in the loaded list; adding, editing or deleting a date never prunes.
  const fetchList = useCallback(
    async (pruneFilter: boolean): Promise<"ok" | "failed" | "stale"> => {
      const id = ++listSeq.current;
      setListLoading(true);
      // A full refetch requests its prune when it starts, so whichever response wins applies it exactly once, in either
      // resolution order. A stale response never sets the flag, so a later add's fetch cannot inherit it.
      pruneNext.current = pruneNext.current || pruneFilter;
      const res = await getBirthdays();
      if (id !== listSeq.current) {
        return "stale";
      }
      setListLoading(false);
      if (res.kind === "ok") {
        // A birthday found gone while this request was in flight must not come back from its older response.
        // Likewise a birthday saved while it was in flight keeps the saved values.
        const next = res.data
          .filter((b) => (goneAt.current.get(b.id) ?? -1) < id)
          .map((b) => {
            const saved = changedAt.current.get(b.id);
            return saved !== undefined && saved.seq >= id ? saved.b : b;
          });
        setList(next);
        if (pruneNext.current) {
          pruneNext.current = false;
          prune(new Set(next.map((b) => b.kind.id)));
        }
        setListAlert(null);
        return "ok";
      }
      // A failed winner must not leave its prune for a later add's fetch to consume.
      pruneNext.current = false;
      if (!sessionFailure(res)) {
        setListAlert(res.kind === "unavailable" ? "unavailable" : "generic");
      }
      return "failed";
    },
    [sessionFailure, prune],
  );

  // The one GET /api/kinds owner. Only the first fetch shows "loading"; a refetch keeps the old list (so the Kind control
  // is never unmounted), and a response that a newer request has overtaken is ignored.
  const fetchKinds = useCallback(async (): Promise<void> => {
    const id = ++kindsSeq.current;
    inFlightKinds.current = id;
    laterUpserts.current = new Map(); // only writes made after this request was sent can postdate its response
    setKindsState((s) => (s.kinds.length === 0 ? { ...s, status: "loading" } : s));
    const res = await getKinds();
    if (id !== kindsSeq.current) {
      return;
    }
    inFlightKinds.current = null;
    if (res.kind === "ok") {
      // A write coalesced into this request (sent after it) may be missing from its response: re-apply it.
      const merged = [...laterUpserts.current.values()].reduce(insertKind, res.data);
      laterUpserts.current = new Map();
      setKindsState({ kinds: merged, status: "ok" });
    } else if (!sessionFailure(res)) {
      // A failed refetch keeps a list we already have (and its "ok"), so the Kind control is never pulled away.
      setKindsState((s) => (s.kinds.length > 0 ? s : { ...s, status: "failed" }));
    }
  }, [sessionFailure]);
  // Applies one kind that a PATCH or POST returned, without a refetch. The write makes any in-flight GET stale, so that
  // response is dropped (seq bump) and, when a GET was in flight, one silent GET is re-issued so a refetch somebody
  // launched is not lost. A second upsert while that re-issue is pending sends nothing more. Before the first list has
  // arrived (or after it failed) nothing is appended: the list must never hold a custom kind without the built-ins.
  const upsertKind = useCallback(
    (kind: KindWithCount): void => {
      const reissuePending = inFlightKinds.current !== null && inFlightKinds.current === reissueId.current;
      if (kindsStatus.current !== "ok") {
        if (reissuePending) {
          // The pending GET may predate this write: re-apply the kind when it lands.
          laterUpserts.current.set(kind.id, kind);
        } else {
          void fetchKinds();
          reissueId.current = kindsSeq.current;
        }
        return;
      }
      setKindsState((s) => (s.status === "ok" ? { ...s, kinds: insertKind(s.kinds, kind) } : s));
      if (reissuePending) {
        laterUpserts.current.set(kind.id, kind);
        return;
      }
      const wasInFlight = inFlightKinds.current !== null;
      kindsSeq.current += 1;
      inFlightKinds.current = null;
      if (wasInFlight) {
        void fetchKinds();
        reissueId.current = kindsSeq.current;
      }
    },
    [fetchKinds],
  );
  useEffect(() => {
    kindsStatus.current = kindsState.status;
  }, [kindsState.status]);
  const kindsInfo: KindsInfo = useMemo(
    () => ({ ...kindsState, refetch: fetchKinds }),
    [kindsState, fetchKinds],
  );

  // Stored colour scheme before first render (no flash of Confetti); the server value wins once loaded.
  useLayoutEffect(() => {
    const stored = readStoredPalette();
    if (stored !== null) {
      applyPalette(stored);
    }
  }, []);

  const scheme = settings?.color_scheme;
  // Scheme for colour names: the server value, else the stored palette (null /api/me), else Confetti.
  const tintScheme: ColorScheme = scheme ?? readStoredPalette() ?? "confetti";
  const kindBusy = useKindBusy();
  useEffect(() => {
    if (scheme !== undefined) {
      applyPalette(scheme);
      storePalette(scheme);
    }
  }, [scheme]);

  useEffect(() => {
    let live = true;
    void (async () => {
      const res = await getMe();
      if (!live) {
        return;
      }
      if (res.kind === "ok") {
        const { email, settings: s } = res.data;
        // A restored draft counts as touched (plan draft rule): its remind value is explicit, never the auto_remind
        // default.
        const stored = loadDraft(draftTag(email));
        draftReady.current = true;
        if (stored !== null) {
          setDraft({ ...stored, remind: stored.remind ?? s.auto_remind });
        }
        setSettings(s);
        setCutover(res.data.cutover_notice === null ? null : { kind: res.data.cutover_notice, dropped: res.data.cutover_dropped });
        setMe({ s: "ok", email });
      } else if (!sessionFailure(res)) {
        setMe({ s: "unavailable" });
      }
    })();
    void fetchList(true);
    void fetchKinds();
    return () => {
      live = false;
    };
  }, [fetchList, fetchKinds, sessionFailure]);

  // Mirror the Add draft to sessionStorage (after the restore decision, so the empty draft never overwrites it).
  // Drafts are stored under this tag (a hash of the email), never under the email itself.
  const email = me.s === "ok" ? me.email : null;
  const tag = useMemo(() => (email === null ? null : draftTag(email)), [email]);
  // The web push module for this person, built once per email.
  const webPush = useMemo(() => (email === null ? null : datesWebPush(email)), [email]);
  // Read-only device access for the date screen's test button (it never mutates a device).
  const deviceReader = useMemo(() => (email === null ? null : datesDeviceReader(email)), [email]);
  const subscriptionReader = useMemo(() => (email === null ? null : datesSubscriptionReader()), [email]);
  useEffect(() => {
    tagRef.current = tag;
  }, [tag]);
  useEffect(() => {
    if (tag !== null && draftReady.current) {
      saveDraft(tag, draft);
    }
  }, [draft, tag]);

  useEffect(() => {
    if (page !== "normal") {
      reloadRef.current?.focus();
    }
  }, [page]);

  // Relative text ("in 3 days") recomputes when the tab becomes visible again.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        setToday(todayISO());
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);

  // The tab bar hides (under 40rem, in CSS) only while the on-screen keyboard is actually open.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) {
      return;
    }
    const onResize = () => setKeyboardOpen(window.innerHeight - vv.height > KEYBOARD_GAP_PX);
    vv.addEventListener("resize", onResize);
    return () => vv.removeEventListener("resize", onResize);
  }, []);

  // Route changes: remember the scroll position of the screen being left, then re-read the location.
  useEffect(() => {
    try {
      window.history.scrollRestoration = "manual";
    } catch {
      // not supported: the browser restores scroll itself
    }
    const sync = () => {
      const next = readRoute();
      // Back fires popstate and then hashchange: only the event that actually leaves the current screen saves its scroll.
      if (routeKey(next) !== keyRef.current) {
        scrollRef.current[keyRef.current] = window.scrollY;
      }
      setRoute(next);
    };
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);

  // `#/` (or no or an unknown hash) resolves once, after GET /api/me, from the start tab; replaceState keeps Back
  // from looping.
  useEffect(() => {
    if (route.kind !== "pending" || me.s === "loading") {
      return;
    }
    window.history.replaceState(window.history.state, "", startHash(settings?.start_tab ?? "auto"));
    setRoute(readRoute());
  }, [route, me.s, settings?.start_tab]);

  const key = routeKey(route);
  useLayoutEffect(() => {
    keyRef.current = key;
    if (prevRoute.current === null || prevRoute.current.kind === "pending" || route.kind === "pending") {
      return;
    }
    if (routeKey(prevRoute.current) === key) {
      return;
    }
    const stored = scrollRef.current[key];
    window.scrollTo(0, stored ?? 0);
    // Deps are intentionally [key]: restore the scroll position only when the route changes.
  }, [key]);

  // The h2 focus rule: every route change that renders a screen focuses its h2 (preventScroll when a scroll position
  // was restored). The first load, and the start-tab resolution, move no focus. Returning from a detail focuses the
  // originating link when it is still there.
  useEffect(() => {
    const prev = prevRoute.current;
    if (route.kind === "pending") {
      return;
    }
    prevRoute.current = route;
    if (prev === null || prev.kind === "pending" || routeKey(prev) === key) {
      return;
    }
    autofocusPending.current = false;
    const root = mainRef.current;
    if (root === null) {
      return;
    }
    if (prev.kind === "detail" && prev.id !== null && (route.kind === "add" || route.kind === "birthdays")) {
      const link = root.querySelector<HTMLElement>(`a[data-bid="${prev.id}"]`);
      if (link !== null) {
        link.focus({ preventScroll: true });
        return;
      }
      const fallback = root.querySelector<HTMLElement>("[data-screen-h]");
      if (scrollRef.current[key] !== undefined) {
        fallback?.focus({ preventScroll: true });
      } else {
        fallback?.focus();
      }
      return;
    }
    const h2 = root.querySelector<HTMLElement>("[data-screen-h]");
    if (scrollRef.current[key] !== undefined) {
      h2?.focus({ preventScroll: true });
    } else {
      h2?.focus();
    }
    // Deps are intentionally [key]: move focus only when the route changes.
  }, [key]);

  const open: OpenDetail = useCallback((e: MouseEvent<HTMLAnchorElement>, id: number, origin: Origin, passed?: boolean) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      return;
    }
    e.preventDefault();
    // Written before navigating, so Past is already open when the list remounts on Back and the focus effect runs.
    if (passed === true) {
      setPastOpen(true);
    }
    scrollRef.current[keyRef.current] = window.scrollY;
    window.history.pushState({ origin }, "", `#/b/${id}`);
    setRoute(readRoute());
  }, []);

  // The in-page back link: a real history Back when the entry before is an app tab (the marker we pushed), else a
  // replaceState to the Birthdays tab so it never pushes a loop.
  const detailBack = useCallback((e: MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (originOf(window.history.state) !== null) {
      window.history.back();
      return;
    }
    scrollRef.current[keyRef.current] = window.scrollY;
    window.history.replaceState(null, "", hashFor("birthdays"));
    setRoute(readRoute());
  }, []);

  const goTab = useCallback((tab: Tab) => {
    scrollRef.current[keyRef.current] = window.scrollY;
    window.history.pushState(null, "", hashFor(tab));
    setRoute(readRoute());
  }, []);

  // After Delete / Remove from my list: replaceState to the Birthdays tab so Back never lands on a dead detail.
  const setEdit = useCallback((id: number, d: EditDraft | null) => {
    setEdits((all) => {
      const next = { ...all };
      if (d === null) {
        delete next[id];
      } else {
        next[id] = d;
      }
      return next;
    });
    if (d === null) {
      clearEditDraft(id);
    } else if (tagRef.current !== null) {
      saveEditDraft(tagRef.current, id, d);
    }
  }, []);

  // A draft typed before /me answered is only in app state; mirror every current edit once the tag is known.
  useEffect(() => {
    if (tag === null) {
      return;
    }
    for (const [id, d] of Object.entries(edits)) {
      saveEditDraft(tag, Number(id), d);
    }
  }, [tag, edits]);

  // A birthday that is gone (deleted, removed, or no longer shared): drop it from every loaded list and its draft.
  const onGone = useCallback(
    (id: number) => {
      goneAt.current.set(id, listSeq.current);
      setList((l) => (l === null ? l : l.filter((b) => b.id !== id)));
      setRecent((r) => r.filter((b) => b.id !== id));
      setEdit(id, null);
    },
    [setEdit],
  );

  // An edit or reminder save updates the loaded rows without a refetch.
  const onChanged = useCallback((b: Birthday) => {
    changedAt.current.set(b.id, { b, seq: listSeq.current });
    setList((l) => (l === null ? l : l.map((x) => (x.id === b.id ? b : x))));
    setRecent((r) => r.map((x) => (x.id === b.id ? b : x)));
  }, []);

  const onRemoved = useCallback((id: number, message: string) => {
    onGone(id);
    window.history.replaceState(null, "", hashFor("birthdays"));
    setRoute(readRoute());
    announce(setNotice, message);
  }, [onGone]);

  // The bulk kind change always returns its result; the list and kinds are refetched here because the server write
  // happened (or the list/kinds were found stale), whether or not the tab is still showing.
  const onBulkKind = useCallback(
    async (ids: number[], kindId: number): Promise<ApiResult<undefined>> => {
      const res = await postBulkKind(ids, kindId);
      if (res.kind === "ok") {
        void fetchList(false);
        void fetchKinds();
      } else if (res.kind === "not_found") {
        void fetchList(false);
      } else if (res.kind === "invalid_kind_target") {
        void fetchKinds();
      } else {
        sessionFailure(res);
      }
      return res;
    },
    [fetchList, fetchKinds, sessionFailure],
  );
  const onNotice = useCallback((message: string) => announce(setNotice, message), []);

  // A kind was renamed or recoloured: refresh the dates list so rows show the new name and tint (no filter prune).
  const onKindChanged = useCallback(() => {
    void fetchList(false);
  }, [fetchList]);

  // A kind was deleted (its dates moved): drop it from the kinds list, the re-apply map and the filter right away, then
  // refetch the dates and kinds. It runs on every 204, whether or not Settings is still mounted.
  const onKindDeleted = useCallback(
    (id: number) => {
      laterUpserts.current.delete(id);
      setKindsState((s) => (s.kinds.some((k) => k.id === id) ? { ...s, kinds: s.kinds.filter((k) => k.id !== id) } : s));
      setFilter((f) => {
        if (!f.has(id)) {
          return f;
        }
        const next = new Set(f);
        next.delete(id);
        return next;
      });
      void fetchList(false);
      void fetchKinds();
      // The server drops the deleted kind's rules.
      void refetchRouting();
    },
    [fetchList, fetchKinds, setFilter, refetchRouting],
  );

  // Once a kinds list has arrived, drop stored filter ids it no longer holds. Other kinds (3) is never listed but a date
  // can carry it, so it is always kept. Never runs while loading or failed, and never against an empty list.
  useEffect(() => {
    if (kindsState.status !== "ok" || kindsState.kinds.length === 0) {
      return;
    }
    prune(new Set([...kindsState.kinds.map((k) => k.id), OTHER_KINDS_ID]));
  }, [kindsState, prune]);

  const onAdded = useCallback(
    (b: Birthday) => {
      setList((l) => (l === null ? l : [b, ...l]));
      setRecent((r) => [b, ...r]);
      void fetchList(false);
    },
    [fetchList],
  );

  const loading = me.s === "loading" && page === "normal";
  const pageDown = page !== "normal";
  const formDisabled = loading || pageDown;
  const current = currentTab(route);
  // Only Add and an owner's dirty detail edit keep what was typed across the Reload.
  const keepsDraft = route.kind === "add" || (route.kind === "detail" && route.id !== null && edits[route.id] !== undefined);
  const view: ListView = settings?.list_view ?? "upcoming";
  const cal = useCalendar(today, settings?.calendar_zoom ?? "month", (z) => saver.save({ calendar_zoom: z }));

  function renderHeaderWho() {
    if (loading) {
      return <span>Checking sign-in&hellip;</span>;
    }
    if (pageDown || me.s === "none") {
      return null;
    }
    if (me.s === "unavailable") {
      return <span>Sign-in status unavailable</span>;
    }
    if (me.s !== "ok") {
      return null;
    }
    if (import.meta.env.DEV) {
      return (
        <span>
          Signed in as <strong>{me.email}</strong> (dev)
        </span>
      );
    }
    return (
      <>
        <span>
          Signed in as <strong>{me.email}</strong>
        </span>
        <a className="signout" href="/cdn-cgi/access/logout">
          Sign out
        </a>
        <span className="hint">Signs you out of all family apps</span>
      </>
    );
  }

  function renderScreen() {
    if (route.kind === "pending") {
      return (
        <section aria-label="Loading">
          <p className="loading">Loading&hellip;</p>
          <ul className="items skeletons" aria-hidden="true">
            {[1, 2, 3].map((n) => (
              <li key={n}>
                <div className={`skeleton w${n}`} />
              </li>
            ))}
          </ul>
        </section>
      );
    }
    if (route.kind === "add") {
      return (
        <AddTab
          disabled={formDisabled}
          draft={draft}
          setDraft={setDraft}
          settings={settings}
          today={today}
          recent={recent}
          open={open}
          kindFilter={filter}
          kinds={kindsInfo.kinds}
          kindsStatus={kindsInfo.status}
          refetchKinds={kindsInfo.refetch}
          upsertKind={upsertKind}
          tintScheme={tintScheme}
          onAdded={onAdded}
          onDefaultOffsets={(o) => saver.adopt({ default_offsets: o })}
          onSessionFailure={sessionFailure}
          nameRef={nameRef}
          autofocusPending={autofocusPending}
        />
      );
    }
    if (route.kind === "birthdays") {
      return (
        <BirthdaysTab
          list={list}
          loading={listLoading}
          alert={pageDown ? null : listAlert}
          retry={() => {
            if (!listLoading) {
              void fetchList(true);
            }
          }}
          kinds={kindsInfo}
          filter={filter}
          setFilter={setFilter}
          pastOpen={pastOpen}
          setPastOpen={setPastOpen}
          view={view}
          viewDisabled={settings === null}
          onView={(v) => saver.save({ list_view: v })}
          today={today}
          open={open}
          settings={settings}
          saveStatus={saver.status}
          goAdd={() => goTab("add")}
          cal={cal}
          onBulkKind={onBulkKind}
          cutover={cutover}
          onCutoverDismissed={() => setCutover(null)}
          onNotice={onNotice}
          onSessionFailure={sessionFailure}
          onListStale={() => void fetchList(false)}
          onDatesAdded={onKindChanged}
          routingInfo={routingInfo}
        />
      );
    }
    if (route.kind === "settings") {
      return (
        <SettingsTab
          settings={settings}
          disabled={pageDown}
          saver={saver}
          onSessionFailure={sessionFailure}
          kindsInfo={kindsInfo}
          upsertKind={upsertKind}
          kindBusy={kindBusy}
          tintScheme={tintScheme}
          onKindChanged={onKindChanged}
          onKindDeleted={onKindDeleted}
          onNotice={onNotice}
          routingInfo={routingInfo}
          addSecret={addSecret}
          hasNtfySecret={secrets.some((s) => s.key === "ntfy")}
          webPush={webPush}
          userTag={tag}
        />
      );
    }
    if (route.kind !== "detail") {
      return null;
    }
    return (
      <Detail
        key={routeKey(route)}
        id={route.id}
        origin={route.origin}
        today={today}
        tag={tag}
        settings={settings}
        disabled={pageDown}
        kinds={kindsInfo}
        routing={routingInfo}
        edit={route.id === null ? undefined : edits[route.id]}
        setEdit={setEdit}
        onBack={detailBack}
        onRemoved={onRemoved}
        onChanged={onChanged}
        onGone={onGone}
        onSessionFailure={sessionFailure}
        onNotice={onNotice}
        webPush={webPush}
        deviceReader={deviceReader}
        subscriptionReader={subscriptionReader}
      />
    );
  }

  return (
    <div className="app">
      <header>
        <div className="bar">
          <h1>
            <DatesMark />
            {APP_NAME}
          </h1>
          <nav className="tabs" aria-label="Main" data-kbd={keyboardOpen ? "open" : undefined}>
            {TABS.map((t) => (
              <a key={t.tab} href={hashFor(t.tab)} aria-current={current === t.tab ? "page" : undefined}>
                <span className="ico">
                  <TabIcon tab={t.tab} />
                </span>
                {t.label}
              </a>
            ))}
          </nav>
          <div className="who">{renderHeaderWho()}</div>
        </div>
      </header>
      <main ref={mainRef}>
        <p className="sr-only" role="status" aria-live="polite" data-testid="app-notice">
          {notice}
        </p>
        {pageDown && (
          <div className="alert" role="alert">
            <p>
              {page === "expired" ? (
                <>
                  <strong>Your sign-in has expired.</strong>{" "}
                  {keepsDraft ? RELOAD_WITH_DRAFT : RELOAD_PLAIN}
                </>
              ) : (
                <>
                  <strong>We couldn't confirm your sign-in.</strong> Reload the page to try again.
                </>
              )}
            </p>
            <button className="primary" type="button" ref={reloadRef} onClick={() => window.location.reload()}>
              Reload
            </button>
          </div>
        )}
        <SecretPanels secrets={secrets} onAck={ackSecret} />
        {renderScreen()}
      </main>
    </div>
  );
}
