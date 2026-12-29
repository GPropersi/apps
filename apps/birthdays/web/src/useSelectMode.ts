import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { OTHER_KINDS_ID } from "./api";
import type { ApiResult, Birthday, KindsInfo, ListView } from "./api";
import { plural } from "./format";
import { useFailedKindsUi } from "./KindsFailed";
import { failureText } from "./messages";

// The server rejects more than this many ids in one bulk call (`maxBulkIDs`).
export const MAX_SELECT = 500;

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
  // Only tests pass this, to hit the cap without rendering MAX_SELECT + 1 rows; the app always uses MAX_SELECT.
  maxSelect?: number;
};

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
  maxSelect = MAX_SELECT,
}: Params) {
  const toggleRef = useRef<HTMLButtonElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [selectMsg, setSelectMsgText] = useState("");
  const [selectMsgTone, setSelectMsgTone] = useState<"" | "err" | "added">("");
  const [selectNonce, setSelectNonce] = useState(0);
  const focusInSelect = useRef(false);
  const [selKind, setSelKind] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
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

  function setSelectMsg(text: string, tone: "" | "err" | "added") {
    setSelectMsgText(text);
    setSelectMsgTone(tone);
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
    exitSelect();
    if (focusInSelect.current) {
      focusInSelect.current = false;
      headingRef.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listEmpty, selecting]);

  const barErr = selectMsgTone === "err" && selectMsg !== "";
  // The short codes fit two lines; the long ones show a fixed line, and select-status always carries the full text.
  const barErrText = selectMsg.length > 40 ? "Couldn't change kind. Try again." : selectMsg;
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
    bar: {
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
