// The Today list (temporary, master Step 9 replaces it) and the item screen: New item and Edit item share one form and
// one component, so a create keeps the form mounted when it moves to the new item's edit route.
import { useCallback, useEffect, useRef, useState } from "react";
import type { MouseEvent, RefObject } from "react";
import { createItem, getItem, listItems, updateItem } from "./api";
import type { CallResult, Item, ItemInput } from "./api";
import { maxItemsPerPerson } from "./caps";
import { ItemForm } from "./ItemForm";
import { MODE_LABEL, MSG_GENERIC } from "./itemRules";
import type { ScreenContext } from "./route";
import { Skeleton } from "./Skeleton";

export type ItemRoute = { name: "item-new" } | { name: "item-edit"; id: number };

type LoadState = "loading" | "ready" | "notfound" | "failed";
type Status = { text: string; err: boolean };
type Lock = { locked: boolean; mode: "once" | "counts" | null };
type Recheck = { kind: "auto" | "press" };

const NO_STATUS: Status = { text: "", err: false };
const SAVED: Status = { text: "Saved.", err: false };
const NOT_SAVED: Status = { text: "Not saved yet. Press Save again.", err: true };
const MSG_UNREACH = "Couldn't reach Done. Try again.";
const MSG_SAVE_FAIL = "Couldn't save. Try again.";
const MSG_LOAD_FAIL = "Couldn't load this item.";
const MSG_LOCK_REASON = "Can't change after something is logged.";

function Chevron() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M15 5l-7 7 7 7" />
    </svg>
  );
}

// A screen-level alert that appears is scrolled into view.
function useScrolled(ref: RefObject<HTMLElement | null>, shown: boolean): void {
  useEffect(() => {
    const el = ref.current;
    if (shown && el !== null && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [ref, shown]);
}

// A plain left click moves inside the app (a pushed entry, so Back returns here); anything else keeps the browser's own behaviour.
function go(e: MouseEvent<HTMLAnchorElement>, ctx: ScreenContext, to: ItemRoute): void {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
    return;
  }
  e.preventDefault();
  ctx.navigate(to);
}

export function TodayScreen({ ctx }: { ctx: ScreenContext }) {
  const { items, setItems, reportSession, reportLoadOk, signInCount, resetKey } = ctx;
  const [failed, setFailed] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);

  // Loads the list behind whatever is held. A newer load, a sign-in re-run, an account change or leaving makes an older answer stale.
  const load = useCallback(
    async (started: boolean) => {
      seq.current += 1;
      const mine = seq.current;
      setFailed(false);
      const res = await listItems();
      if (mine !== seq.current) {
        return;
      }
      if (res.kind === "ok") {
        setItems(res.data);
        reportLoadOk();
      } else if (res.kind === "session") {
        reportSession(started);
      } else {
        setFailed(true);
      }
    },
    [setItems, reportLoadOk, reportSession],
  );

  useEffect(() => {
    void load(false);
    return () => {
      seq.current += 1;
    };
  }, [signInCount, resetKey, load]);

  useScrolled(alertRef, failed);

  function tryAgain() {
    headingRef.current?.focus();
    void load(true);
  }

  const visible = items === null ? null : items.filter((i) => !i.archived);

  return (
    <section aria-labelledby="screen-h">
      <h2 id="screen-h" data-screen-h tabIndex={-1} ref={headingRef}>
        Today
      </h2>
      <p className="hint">Your grid of things to tap arrives in the next update. For now you can add and edit items.</p>
      {failed && (
        <div className="alert" ref={alertRef}>
          <p role="alert">Couldn't load your items.</p>
          <div className="actions">
            <button className="secondary" type="button" onClick={tryAgain}>
              Try again
            </button>
          </div>
        </div>
      )}
      {visible === null && !failed && <Skeleton />}
      {visible !== null && visible.length === 0 && <p>No items yet.</p>}
      {visible !== null && visible.length > 0 && (
        <ul className="itemlist">
          {visible.map((i) => (
            <li key={i.id}>
              <a className={`c${i.color}`} href={`#/items/${i.id}/edit`} onClick={(e) => go(e, ctx, { name: "item-edit", id: i.id })}>
                <span className="emo" aria-hidden="true">
                  {i.emoji}
                </span>
                {i.name}
              </a>
            </li>
          ))}
        </ul>
      )}
      <p>
        <a className="button primary" href="#/items/new" onClick={(e) => go(e, ctx, { name: "item-new" })}>
          ＋ New item
        </a>
      </p>
    </section>
  );
}

// Both item routes render this one component at the same tree position. It starts a fresh ItemBody whenever the route
// key changes (another item, or the new account), except for the create-to-edit replace, which the body announces first.
export function ItemScreen({ route, ctx }: { route: ItemRoute; ctx: ScreenContext }) {
  const key = route.name === "item-edit" ? `edit:${route.id}` : "new";
  const [inst, setInst] = useState({ key, n: 0 });
  const [adopted, setAdopted] = useState<string | null>(null);
  if (inst.key !== key) {
    setInst({ key, n: adopted === key ? inst.n : inst.n + 1 });
    setAdopted(null);
  }
  const onAdopt = useCallback((id: number) => {
    setAdopted(`edit:${id}`);
  }, []);
  return <ItemBody key={`${inst.n}:${ctx.resetKey}`} route={route} ctx={ctx} onAdopt={onAdopt} />;
}

// The items a create made that the entry snapshot did not hold and whose fields match the sent input: the highest id.
function matchCreated(list: Item[], baseline: Set<number>, input: ItemInput): Item | null {
  let found: Item | null = null;
  for (const i of list) {
    if (!baseline.has(i.id) && i.name === input.name.trim() && i.emoji === input.emoji && i.color === input.color && (found === null || i.id > found.id)) {
      found = i;
    }
  }
  return found;
}

function isAcceptedButUnreadable(res: CallResult<Item>): boolean {
  return res.kind === "unavailable" || (res.kind === "error" && res.status >= 200 && res.status < 300);
}

function ItemBody({ route, ctx, onAdopt }: { route: ItemRoute; ctx: ScreenContext; onAdopt: (id: number) => void }) {
  const { reportSession, reportLoadOk, noteStarted, replaceRoute, signInCount } = ctx;
  const id = route.name === "item-edit" ? route.id : null;

  const [item, setItem] = useState<Item | null>(null);
  const [loadState, setLoadState] = useState<LoadState>(id === null ? "ready" : "loading");
  const [formKey, setFormKey] = useState(0);
  const [status, setStatus] = useState<Status>(NO_STATUS);
  const [serverError, setServerError] = useState<{ field: string | null; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [lock, setLock] = useState<Lock>({ locked: false, mode: null });

  const alive = useRef(true);
  const version = useRef(0);
  const busy = useRef(false);
  const needsLoad = useRef(id !== null);
  const loading = useRef(false);
  const loadSeq = useRef(0);
  const baseline = useRef<Set<number> | null>(null);
  const baselineLoading = useRef(false);
  const createSent = useRef(false);
  const unreconciled = useRef<{ input: ItemInput; sentV: number } | null>(null);
  const recheck = useRef<Recheck | null>(null);
  const refused = useRef(false);
  const modeRefetch = useRef(false);
  const lockedMessage = useRef<string | null>(null);
  const lastSignIn = useRef(signInCount);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const notFoundRef = useRef<HTMLDivElement>(null);
  const failedRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function setBusy(saveOn: boolean, checkOn: boolean) {
    busy.current = saveOn || checkOn;
    setSaving(saveOn);
    setChecking(checkOn);
  }

  // ---- edit: load the stored item ----
  const loadEdit = useCallback(
    async (started: boolean) => {
      if (id === null) {
        return;
      }
      loadSeq.current += 1;
      const mine = loadSeq.current;
      loading.current = true;
      setLoadState("loading");
      const res = await getItem(id);
      if (!alive.current) {
        if (res.kind === "session") {
          reportSession(started);
        }
        return;
      }
      if (mine !== loadSeq.current) {
        return;
      }
      loading.current = false;
      if (res.kind === "ok") {
        needsLoad.current = false;
        setItem(res.data);
        if (res.data.has_logs) {
          setLock({ locked: true, mode: res.data.mode });
        }
        setFormKey((k) => k + 1);
        setLoadState("ready");
        reportLoadOk();
      } else if (res.kind === "session") {
        reportSession(started);
      } else if (res.kind === "error" && res.status === 404) {
        needsLoad.current = false;
        setLoadState("notfound");
      } else {
        needsLoad.current = false;
        setLoadState("failed");
      }
    },
    [id, reportSession, reportLoadOk],
  );

  useEffect(() => {
    if (needsLoad.current && !loading.current) {
      void loadEdit(false);
    }
  }, [signInCount, loadEdit]);

  // ---- create: the entry snapshot of the list, the baseline a lost create is matched against ----
  const loadBaseline = useCallback(async () => {
    baselineLoading.current = true;
    const res = await listItems();
    baselineLoading.current = false;
    if (!alive.current) {
      return;
    }
    if (res.kind === "ok") {
      if (!createSent.current && baseline.current === null) {
        baseline.current = new Set(res.data.map((i) => i.id));
      }
      reportLoadOk();
    } else if (res.kind === "session") {
      reportSession(false);
    }
  }, [reportLoadOk, reportSession]);

  useEffect(() => {
    if (id === null && baseline.current === null && !baselineLoading.current && !createSent.current) {
      void loadBaseline();
    }
  }, [id, signInCount, loadBaseline]);

  // ---- outcomes ----
  function fail(message: string) {
    setServerError({ field: null, message });
  }

  function place(res: Extract<CallResult<Item>, { kind: "error" }>) {
    setServerError({ field: res.field, message: MSG_GENERIC });
  }

  // The stored item of a create: the form moves to its edit route without a remount, a refetch or a focus move.
  function adopt(stored: Item, unchanged: boolean, result: Status) {
    unreconciled.current = null;
    needsLoad.current = false;
    onAdopt(stored.id);
    replaceRoute({ name: "item-edit", id: stored.id });
    setItem(stored);
    if (unchanged) {
      setFormKey((k) => k + 1);
    }
    setStatus(result);
  }

  // Checks the list for the create whose answer was lost. "post" means the list was read and held no match (press only).
  async function reconcile(kind: Recheck["kind"], afterSignIn: boolean): Promise<"post" | "done"> {
    const orig = unreconciled.current;
    const snap = baseline.current;
    if (orig === null || snap === null) {
      unreconciled.current = null;
      setChecking(false);
      busy.current = false;
      if (kind === "press" && afterSignIn) {
        setStatus(NOT_SAVED);
      }
      return kind === "press" && !afterSignIn ? "post" : "done";
    }
    busy.current = true;
    setChecking(true);
    const res = await listItems();
    if (!alive.current) {
      if (res.kind === "session") {
        reportSession(kind === "press");
      }
      return "done";
    }
    if (res.kind === "session") {
      recheck.current = { kind };
      reportSession(kind === "press");
      return "done";
    }
    busy.current = false;
    setChecking(false);
    if (res.kind !== "ok") {
      fail(MSG_UNREACH);
      return "done";
    }
    reportLoadOk();
    const found = matchCreated(res.data, snap, orig.input);
    if (found !== null) {
      const unchanged = version.current === orig.sentV;
      adopt(found, unchanged, unchanged || kind === "auto" ? SAVED : NOT_SAVED);
      return "done";
    }
    if (kind === "press" && !afterSignIn) {
      return "post";
    }
    if (kind === "press") {
      setStatus(NOT_SAVED);
    } else {
      fail(MSG_UNREACH);
    }
    return "done";
  }

  async function postCreate(input: ItemInput, sentV: number) {
    busy.current = true;
    createSent.current = true;
    setBusy(true, false);
    const res = await createItem(input);
    if (!alive.current) {
      if (res.kind === "session") {
        reportSession(true);
      }
      return;
    }
    setBusy(false, false);
    if (res.kind === "ok") {
      adopt(res.data, version.current === sentV, SAVED);
    } else if (res.kind === "session") {
      createSent.current = false;
      refused.current = true;
      reportSession(true);
    } else if (isAcceptedButUnreadable(res)) {
      if (baseline.current === null) {
        unreconciled.current = null;
        fail(MSG_UNREACH);
        return;
      }
      unreconciled.current = { input, sentV };
      await reconcile("auto", false);
    } else if (res.kind === "error" && res.status === 400 && res.code === "invalid") {
      place(res);
    } else if (res.kind === "error" && res.status === 409 && res.code === "too_many_items") {
      fail(`You have ${maxItemsPerPerson} items, the most Done keeps.`);
    } else {
      fail(MSG_SAVE_FAIL);
    }
  }

  async function saveCreate(input: ItemInput, sentV: number) {
    if (unreconciled.current !== null) {
      const out = await reconcile("press", false);
      if (out !== "post") {
        return;
      }
    }
    await postCreate(input, sentV);
  }

  // A 409 mode_locked: the stored mode wins; every other edit stays in the form.
  async function refetchLocked(itemId: number, started: boolean) {
    modeRefetch.current = false;
    busy.current = true;
    setSaving(true);
    const res = await getItem(itemId);
    if (!alive.current) {
      if (res.kind === "session") {
        reportSession(started);
      }
      return;
    }
    setBusy(false, false);
    if (res.kind === "ok") {
      modeRefetch.current = false;
      const stored = res.data;
      const message = `How it counts can't change now. ${stored.name} already has logs, so it stays "${MODE_LABEL[stored.mode]}". Your other changes are kept.`;
      lockedMessage.current = message;
      setItem(stored);
      setLock({ locked: true, mode: stored.mode });
      setServerError({ field: null, message });
    } else if (res.kind === "session") {
      modeRefetch.current = true;
      reportSession(started);
    } else if (res.kind === "error" && res.status === 404) {
      setLoadState("notfound");
    } else {
      fail(MSG_LOAD_FAIL);
    }
  }

  async function saveUpdate(itemId: number, input: ItemInput, sentV: number) {
    busy.current = true;
    setBusy(true, false);
    const res = await updateItem(itemId, input);
    if (!alive.current) {
      if (res.kind === "session") {
        reportSession(true);
      }
      return;
    }
    if (res.kind === "error" && res.status === 409 && res.code === "mode_locked") {
      await refetchLocked(itemId, true);
      return;
    }
    setBusy(false, false);
    if (res.kind === "ok") {
      setItem(res.data);
      if (version.current === sentV) {
        setFormKey((k) => k + 1);
      }
      setStatus(SAVED);
    } else if (res.kind === "session") {
      refused.current = true;
      reportSession(true);
    } else if (res.kind === "error" && res.status === 400 && res.code === "invalid") {
      place(res);
    } else if (res.kind === "error" && res.status === 404) {
      setLoadState("notfound");
    } else if (res.kind === "unavailable") {
      fail(MSG_UNREACH);
    } else {
      fail(MSG_SAVE_FAIL);
    }
  }

  function submit(input: ItemInput) {
    if (busy.current) {
      return;
    }
    noteStarted();
    setStatus(NO_STATUS);
    setServerError(null);
    lockedMessage.current = null;
    refused.current = false;
    const sentV = version.current;
    if (id === null) {
      void saveCreate(input, sentV);
    } else {
      void saveUpdate(id, input, sentV);
    }
  }

  // After a same-account sign-in: what was refused runs again by itself (loads and refetches), or says it was not saved.
  useEffect(() => {
    if (lastSignIn.current === signInCount) {
      return;
    }
    lastSignIn.current = signInCount;
    if (modeRefetch.current && id !== null) {
      refused.current = false;
      void refetchLocked(id, false);
    } else if (recheck.current !== null) {
      const r = recheck.current;
      recheck.current = null;
      void reconcile(r.kind, true);
    } else if (refused.current) {
      refused.current = false;
      setStatus(NOT_SAVED);
    }
  }, [signInCount]);

  function draftChanged() {
    version.current += 1;
    setStatus((s) => (s.text === SAVED.text ? NO_STATUS : s));
  }

  // The form reports a removed weekly total after the lock was applied: the alert says so.
  function weeklyTotalReset() {
    const base = lockedMessage.current;
    if (base !== null) {
      setServerError({ field: null, message: `${base} The weekly total was removed: the target is now "No target".` });
    }
  }

  function tryAgain() {
    headingRef.current?.focus();
    void loadEdit(true);
  }

  useScrolled(notFoundRef, loadState === "notfound");
  useScrolled(failedRef, loadState === "failed");

  const heading = loadState === "notfound" ? "Item not found" : id === null ? "New item" : item !== null ? `Edit ${item.name}` : "Edit item";

  return (
    <div className="stack" role="region" aria-labelledby="screen-h">
      <a className="back" href="#/" onClick={ctx.back}>
        <Chevron />
        Back
      </a>
      <h2 id="screen-h" data-screen-h tabIndex={-1} ref={headingRef}>
        {heading}
      </h2>
      {loadState === "loading" && <Skeleton />}
      {loadState === "notfound" && (
        <div className="alert" ref={notFoundRef}>
          <p role="alert">This item was not found. It may have been deleted.</p>
        </div>
      )}
      {loadState === "failed" && (
        <div className="alert" ref={failedRef}>
          <p role="alert">{MSG_LOAD_FAIL}</p>
          <div className="actions">
            <button className="secondary" type="button" onClick={tryAgain}>
              Try again
            </button>
          </div>
        </div>
      )}
      {loadState === "ready" && (
        <ItemForm
          initial={item}
          resetKey={formKey}
          scheme={ctx.scheme}
          modeLocked={lock.locked}
          lockedMode={lock.mode}
          lockReason={MSG_LOCK_REASON}
          serverError={serverError}
          saving={saving || checking}
          status={status.text}
          statusError={status.err}
          onSubmit={submit}
          onCancel={ctx.goBack}
          onDraftChange={draftChanged}
          onWeeklyTotalReset={weeklyTotalReset}
        />
      )}
    </div>
  );
}
