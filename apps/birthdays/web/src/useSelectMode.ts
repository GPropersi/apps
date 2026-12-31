import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { OTHER_KINDS_ID } from "./api";
import type { ApiResult, Birthday, KindsInfo, ListView } from "./api";
import { plural } from "./format";
import { useFailedKindsUi } from "./KindsFailed";
import { failureText } from "./messages";
import { sendResultText } from "./SendDialog";
import type { SendOutcome } from "./SendDialog";

// The server rejects more than this many ids in one bulk call (`maxBulkIDs`).
export const MAX_SELECT = 500;

const KIND_FALLBACK = "Couldn't change kind. Try again.";
const SEND_FALLBACK = "Couldn't send. Try again.";

type Params = {
  list: Birthday[] | null;
  view: ListView;
  pastOpen: boolean;
  pastIds: number[];
  shown: number[];
  kinds: KindsInfo;
  filter: ReadonlySet<number>;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onBulkKind: (ids: number[], kindId: number) => Promise<ApiResult<undefined>>;
  onNotice: (message: string) => void;
  // Refetch the list (a send found it stale); the `[list]` effect then drops vanished ids from the selection.
  onListStale: () => void;
  // Only tests pass this, to hit the cap without rendering MAX_SELECT + 1 rows; the app always uses MAX_SELECT.
  maxSelect?: number;
};

// What an open Send dialog was opened for: the owned ids and shared count at open time, and the select-mode epoch.
type SendTarget = { ids: number[]; sharedCount: number; epoch: number };

// Select mode. The message trio is written only through setSelectMsg; the nonce remounts the status span so an identical
// message is announced again (no flushSync, so it is safe from effects). exitSelect is the only way out of select mode.
export function useSelectMode({
  list,
  view,
  pastOpen,
  pastIds,
  shown,
  kinds,
  filter,
  headingRef,
  onBulkKind,
  onNotice,
  onListStale,
  maxSelect = MAX_SELECT,
}: Params) {
  const toggleRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [selectMsg, setSelectMsgText] = useState("");
  const [selectMsgTone, setSelectMsgTone] = useState<"" | "err" | "added">("");
  const [selectFallback, setSelectFallback] = useState(KIND_FALLBACK);
  const [selectNonce, setSelectNonce] = useState(0);
  const focusInSelect = useRef(false);
  const [selKind, setSelKind] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [sendOpen, setSendOpen] = useState<SendTarget | null>(null);
  const [sentTick, setSentTick] = useState(0);
  const sendOpenRef = useRef<SendTarget | null>(null);
  const sendRef = useRef<HTMLButtonElement>(null);
  // What to do once the Send dialog has unmounted (the focus move after a result or a Cancel); see the effect below.
  const afterClose = useRef<(() => void) | null>(null);
  // The text of a send error shown in the bar, so an emptied list can hand it to the app notice (never a replaced one).
  const sendErrRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(false);
  const selectEpoch = useRef(0);
  const hasDatesRef = useRef(false);
  const filterRef = useRef(filter);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const selKindRef = useRef<HTMLSelectElement>(null);
  const focusKindSelect = useRef(false);
  const failedKindsUi = useFailedKindsUi(kinds.status);
  const prevFailedKindsUi = useRef(failedKindsUi);
  hasDatesRef.current = list !== null && list.length > 0;
  filterRef.current = filter;
  // Render runs before the commit that swaps the kinds-failed row for the select, so the DOM still shows where focus is.
  if (prevFailedKindsUi.current && !failedKindsUi) {
    focusKindSelect.current = retryRef.current !== null && document.activeElement === retryRef.current;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      selectEpoch.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    prevFailedKindsUi.current = failedKindsUi;
    if (!failedKindsUi && focusKindSelect.current) {
      focusKindSelect.current = false;
      selKindRef.current?.focus();
    }
  }, [failedKindsUi]);

  // The kinds a date can be moved to (never Other kinds); the chosen one falls back to the first when it disappears.
  const kindOptions = kinds.kinds.filter((k) => k.id !== OTHER_KINDS_ID);
  const targetKind = kindOptions.find((k) => k.id === selKind) ?? kindOptions[0];

  function setSelectMsg(text: string, tone: "" | "err" | "added", fallback: string = KIND_FALLBACK) {
    // Any new message replaces a remembered send error (the send path re-sets it right after this call).
    sendErrRef.current = null;
    setSelectMsgText(text);
    setSelectMsgTone(tone);
    setSelectFallback(fallback);
    setSelectNonce((n) => n + 1);
  }

  function exitSelect() {
    selectEpoch.current += 1;
    setSelecting(false);
    setSelected(new Set());
    setSelectMsg("", "");
  }

  const listEmpty = list !== null && list.length === 0;
  if (listEmpty && selecting) {
    // Render runs before the commit that removes the controls, so the DOM still shows where focus is.
    const active = document.activeElement;
    focusInSelect.current =
      active !== null && (active === toggleRef.current || (barRef.current?.contains(active) ?? false));
  }

  // A request in flight owns the status text ("Changing N dates..."), so a tick leaves it alone.
  function tick(id: number) {
    if (!busyRef.current) {
      setSelectMsg("", "");
    }
    setSelected((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });
  }

  function selectAll() {
    if (shown.length === 0) {
      return;
    }
    if (shown.length > maxSelect) {
      setSelected(new Set(shown.slice(0, maxSelect)));
      setSelectMsg(`Selected ${maxSelect} of ${shown.length}; select the rest in a second pass.`, "");
      return;
    }
    setSelected(new Set(shown));
    setSelectMsg(`Selected ${plural(shown.length, "date")}.`, "");
  }

  function clearAll() {
    setSelected(new Set());
    setSelectMsg("Selection cleared.", "");
  }

  async function changeKind() {
    if (busyRef.current || selected.size === 0 || kinds.status !== "ok" || targetKind === undefined) {
      return;
    }
    const ids = shown.filter((id) => selected.has(id));
    if (ids.length === 0) {
      return;
    }
    const target = targetKind;
    const epoch = selectEpoch.current;
    busyRef.current = true;
    setBusy(true);
    setSelectMsg(`Changing ${plural(ids.length, "date")}…`, "");
    const res = await onBulkKind(ids, target.id);
    busyRef.current = false;
    const mounted = mountedRef.current;
    if (mounted) {
      setBusy(false);
    }
    const live = mounted && selectEpoch.current === epoch;
    if (res.kind === "session_expired" || res.kind === "unauthenticated") {
      if (live) {
        setSelectMsg("", "");
      }
      return;
    }
    const done = `Changed ${plural(ids.length, "date")} to ${target.name}.`;
    if (res.kind === "ok") {
      if (!live) {
        onNotice(done);
        return;
      }
      const f = filterRef.current;
      const note =
        f.size > 0 && !f.has(target.id)
          ? ` ${ids.length} no longer ${ids.length === 1 ? "matches" : "match"} the filter.`
          : "";
      const sent = new Set(ids);
      setSelected((prev) => new Set(Array.from(prev).filter((id) => !sent.has(id))));
      setSelectMsg(done + note, "added");
      const active = document.activeElement;
      if (active === null || active === document.body || (barRef.current?.contains(active) ?? false)) {
        statusRef.current?.focus();
      }
      return;
    }
    const text = failureText(res.kind);
    if (live || (mounted && hasDatesRef.current)) {
      setSelectMsg(text, "err");
    } else {
      onNotice(text);
    }
  }

  function clearSend() {
    sendOpenRef.current = null;
    setSendOpen(null);
  }

  // Opens the Send dialog for the owned dates in the selection. With nothing selected it does nothing; with only shared
  // dates selected it opens with an empty id list, and the dialog says so and keeps Send disabled.
  function openSend() {
    if (busyRef.current || sendOpenRef.current !== null || selected.size === 0) {
      return;
    }
    const mine = new Map((list ?? []).map((b) => [b.id, b.is_mine]));
    const chosen = shown.filter((id) => selected.has(id));
    if (chosen.length === 0) {
      return;
    }
    const ids = chosen.filter((id) => mine.get(id) === true);
    afterClose.current = null;
    const target = { ids, sharedCount: chosen.length - ids.length, epoch: selectEpoch.current };
    sendOpenRef.current = target;
    setSendOpen(target);
  }

  // Cancel or Escape: nothing is sent; a frame after the dialog is gone, focus returns to "Send copies…" (or the Dates
  // heading when select mode exited under the dialog and the button is gone).
  function cancelSend() {
    clearSend();
    afterClose.current = () => (sendRef.current ?? headingRef.current)?.focus();
  }

  // Runs once the dialog has really unmounted: the Dialog restores focus to its opener in an effect cleanup, and a
  // parent's effect runs after that cleanup in the same commit, so this focus move is the last word (a rAF is not: it
  // can fire before the passive cleanup).
  useEffect(() => {
    if (sendOpen !== null || afterClose.current === null) {
      return;
    }
    const run = afterClose.current;
    afterClose.current = null;
    run();
  }, [sendOpen]);

  // A session failure closes the dialog without moving focus. Returns false when the dialog was already closed, so the
  // failure is forwarded once even if the dialog and its recipient search both report it.
  function endSendForSession(): boolean {
    if (sendOpenRef.current === null) {
      return false;
    }
    clearSend();
    afterClose.current = null;
    return true;
  }

  function onSendResult(o: SendOutcome) {
    const target = sendOpenRef.current;
    if (target === null) {
      // The dialog was already ended (a session failure closed it): that failure owns the screen.
      return;
    }
    clearSend();
    const isErr = o.kind === "closed_error";
    const text = o.kind === "closed_error" ? failureText(o.failure.kind) : sendResultText(o);
    if (o.kind === "sent") {
      setSentTick((n) => n + 1);
    }
    if (isErr) {
      onListStale();
    }
    const live = selectEpoch.current === target.epoch;
    if (!live) {
      onNotice(text);
      afterClose.current = () => headingRef.current?.focus();
      return;
    }
    if (o.kind === "sent") {
      setSelected(new Set());
    }
    // Focus first (once the dialog has unmounted), then write the text a frame later, so the focus change cannot cut
    // the announcement off.
    afterClose.current = () => finishSend(target.epoch, text, isErr);
  }

  // The focus-then-write step of a live send result: focus the status line now, write the text a frame later.
  function finishSend(epoch: number, text: string, isErr: boolean) {
    statusRef.current?.focus();
    requestAnimationFrame(() => writeSendResult(epoch, text, isErr));
  }

  function writeSendResult(epoch: number, text: string, isErr: boolean) {
    if (!mountedRef.current || selectEpoch.current !== epoch) {
      // The refetch emptied the list first, which exited select mode: the app notice carries the text.
      onNotice(text);
      headingRef.current?.focus();
      return;
    }
    if (isErr) {
      setSelectMsg(text, "err", SEND_FALLBACK);
      sendErrRef.current = text;
    } else {
      setSelectMsg(text, "added");
    }
  }

  function toggleSelect() {
    if (view === "calendar") {
      return;
    }
    if (selecting) {
      exitSelect();
    } else {
      setSelectMsg("", "");
      setSelecting(true);
    }
  }

  // Leaving select mode because something else (an incoming review) is taking over the screen, and saying so.
  function leaveSelect() {
    exitSelect();
    setSelectMsg("Selection cleared.", "");
  }

  // Clearing rules: a user-driven change empties the message first, then announces what it removed.
  const filterKey = Array.from(filter).sort((a, b) => a - b).join(",");
  const prevFilterKey = useRef(filterKey);
  useEffect(() => {
    if (prevFilterKey.current === filterKey) {
      return;
    }
    prevFilterKey.current = filterKey;
    if (!busyRef.current) {
      setSelectMsg("", "");
    }
    if (selected.size > 0) {
      setSelected(new Set());
      setSelectMsg("Selection cleared.", "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey]);

  const prevView = useRef(view);
  useEffect(() => {
    if (prevView.current === view) {
      return;
    }
    prevView.current = view;
    const had = selected.size > 0;
    if (view === "calendar") {
      exitSelect();
    } else {
      if (!busyRef.current) {
        setSelectMsg("", "");
      }
      setSelected(new Set());
    }
    if (had) {
      setSelectMsg("Selection cleared.", "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  const prevPastOpen = useRef(pastOpen);
  useEffect(() => {
    if (prevPastOpen.current === pastOpen) {
      return;
    }
    prevPastOpen.current = pastOpen;
    if (pastOpen) {
      return;
    }
    if (!busyRef.current) {
      setSelectMsg("", "");
    }
    const gone = new Set(pastIds);
    if (Array.from(selected).some((id) => gone.has(id))) {
      setSelected(new Set(Array.from(selected).filter((id) => !gone.has(id))));
      setSelectMsg("Past dates removed from the selection.", "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pastOpen]);

  // A refetch that drops selected ids drops them from the selection too, silently.
  useEffect(() => {
    if (list === null) {
      return;
    }
    const present = new Set(list.map((b) => b.id));
    setSelected((prev) => {
      const kept = Array.from(prev).filter((id) => present.has(id));
      return kept.length === prev.size ? prev : new Set(kept);
    });
  }, [list]);

  useEffect(() => {
    if (!listEmpty || !selecting) {
      return;
    }
    // A send error still showing in the status would vanish with the status line: hand it to the app notice instead.
    const resend = sendErrRef.current !== null && selectMsgTone === "err" && selectMsg === sendErrRef.current;
    const errText = sendErrRef.current;
    sendErrRef.current = null;
    exitSelect();
    if (resend && errText !== null) {
      focusInSelect.current = false;
      onNotice(errText);
      headingRef.current?.focus();
    } else if (focusInSelect.current) {
      focusInSelect.current = false;
      headingRef.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listEmpty, selecting]);

  const barErr = selectMsgTone === "err" && selectMsg !== "";
  // The short codes fit two lines; the long ones show a fixed line, and select-status always carries the full text.
  const barErrText = selectMsg.length > 40 ? selectFallback : selectMsg;
  const allSelected = shown.length > 0 && shown.every((id) => selected.has(id));

  return {
    selecting,
    selected,
    tick,
    toggleSelect,
    leaveSelect,
    toggleRef,
    statusRef,
    selectMsg,
    selectMsgTone,
    selectNonce,
    sendOpen,
    sentTick,
    cancelSend,
    endSendForSession,
    onSendResult,
    bar: {
      sendRef,
      openSend,
      barRef,
      retryRef,
      selKindRef,
      selectedCount: selected.size,
      shownCount: shown.length,
      barErr,
      barErrText,
      allSelected,
      clearAll,
      selectAll,
      failedKindsUi,
      kinds,
      kindOptions,
      targetKind,
      setSelKind,
      busy,
      changeKind,
    },
  };
}
