import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, MouseEvent } from "react";
import {
  OTHER_KINDS_ID,
  deleteBirthday,
  deleteNote,
  deleteShare,
  getBirthday,
  postShare,
  putNote,
  searchMembers,
} from "./api";
import type { ApiResult, Birthday, BirthdayDetail, Failure, Gift, KindsInfo, Note, Settings } from "./api";
import { Combobox } from "./Combobox";
import { longDate, parseDate } from "./dates";
import type { EditDraft } from "./draft";
import { EditForm } from "./EditForm";
import { countLabel, feb29Text, isPassed, withDates } from "./format";
import { MSG_GENERIC, MSG_UNAVAILABLE, failureText } from "./messages";
import { Avatar, Chip, ConfirmPrompt, KindBadge } from "./parts";
import { AdvancedHour } from "./DateHour";
import { DateRouting } from "./DateRouting";
import { DateTest } from "./DateTest";
import { MyGifts, OthersGifts, Reminders } from "./DetailSections";
import type { Track } from "./DetailSections";
import { LinkedWith, UNLINK_QUESTION_AND_NOTE, applyMemberCut } from "./LinkedWith";
import { NotesSection, noteState } from "./NotesSection";
import { Refile } from "./Refile";
import type { NoteDraft, NoteResult } from "./NotesSection";
import { SendCopySection } from "./SendCopySection";
import type { Origin } from "./route";
import type { RoutingInfo } from "./useRouting";
import { announce } from "./util";
import type { WebPush } from "./webpush";
import type { DeviceReader, SubscriptionReader } from "./webpush-dates";

type Load =
  | { k: "loading" }
  | { k: "ok"; data: BirthdayDetail }
  | { k: "notfound" }
  | { k: "error"; unavailable: boolean }
  | { k: "session" }; // the App's banner owns this state; no skeleton behind it

const OWNER_KEEP: (keyof Birthday)[] = ["send_hour", "reminder_offsets"];
const REFILE_TAKE: (keyof Birthday)[] = ["kind", "kind_source", "owner_kind_name"];

// Every field except the three the server decides on a re-file/Match stays as the current birthday has it.
function refileKeep(cur: Birthday): (keyof Birthday)[] {
  return (Object.keys(cur) as (keyof Birthday)[]).filter((k) => !REFILE_TAKE.includes(k));
}

// The answer, with the named fields kept from the current birthday.
function mergeKept(cur: Birthday, ans: Birthday, keep: (keyof Birthday)[]): Birthday {
  const out: Birthday = { ...ans };
  const target = out as Record<keyof Birthday, unknown>;
  for (const k of keep) {
    target[k] = cur[k];
  }
  return out;
}

// Only one confirm is open at a time: opening another replaces the first.
// `n` is a nonce so re-opening the same confirm remounts the prompt and refocuses Cancel.
type Confirm =
  | { k: "delete"; n: number }
  | { k: "stop"; email: string; n: number }
  | { k: "note"; n: number }
  | { k: "unlink"; n: number };

export function Detail({
  id,
  origin,
  today,
  tag,
  settings,
  disabled,
  kinds,
  routing,
  edit,
  setEdit,
  onBack,
  onRemoved,
  onChanged,
  onGone,
  onSessionFailure,
  onNotice,
  webPush,
  deviceReader,
  subscriptionReader,
}: {
  id: number | null;
  origin: Origin;
  today: string;
  tag: string | null;
  settings: Settings | null;
  disabled: boolean;
  kinds: KindsInfo;
  routing: RoutingInfo;
  edit: EditDraft | undefined;
  setEdit: (id: number, d: EditDraft | null) => void;
  onBack: (e: MouseEvent<HTMLAnchorElement>) => void;
  onRemoved: (id: number, message: string) => void;
  onChanged: (b: Birthday) => void;
  onGone: (id: number) => void;
  onSessionFailure: (f: Failure) => boolean;
  onNotice: (text: string) => void;
  // This device's read-only push state for the test-reminder button (DateTest); null while no email.
  webPush: WebPush | null;
  deviceReader: DeviceReader | null;
  subscriptionReader: SubscriptionReader | null;
}) {
  const [load, setLoad] = useState<Load>(id === null ? { k: "notfound" } : { k: "loading" });
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState("");
  const [live, setLive] = useState("");
  const [shareEmail, setShareEmail] = useState("");
  const [shareErr, setShareErr] = useState("");
  const [shareAlert, setShareAlert] = useState("");
  const [pending, setPending] = useState(0); // refreshes in flight; only the newest applies
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [giftsAwaited, setGiftsAwaited] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [refetchingLink, setRefetchingLink] = useState(false); // the post re-file routing reload is pending
  // null follows the saved note; the draft lives here so no refresh, kind change or Reload can drop it.
  const [notesDraft, setNotesDraft] = useState<NoteDraft | null>(null);
  const [noteBusy, setNoteBusy] = useState<"save" | "delete" | null>(null);
  const noteBusyRef = useRef<"save" | "delete" | null>(null);
  const knownNotes = useRef<Note[] | undefined>(undefined);
  const focusNoteHint = useRef(false);
  const noteHintRef = useRef<HTMLParagraphElement>(null);
  const linkHolds = useRef(0); // post re-file routing refetches in flight
  const seq = useRef(0);
  const pendingRef = useRef(0);
  const writeSeq = useRef(0);
  const writesInFlight = useRef(0);
  const owed = useRef(false); // a refresh was started and nothing has applied since
  const reloadingRef = useRef(false);
  const focusHint = useRef(false);
  const focusHeading = useRef(false);
  const failRef = useRef<(f: Failure) => string | null>(() => null);
  const onChangedRef = useRef(onChanged);
  const kindsRef = useRef(kinds);
  const alertBox = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const alive = useRef(true);
  const passedRef = useRef(false); // read at settle time by the send-hour writer
  const confirmRef = useRef<Confirm | null>(null);
  const nonce = useRef(0);
  const busyRef = useRef(false);
  const sharingRef = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const sharedHeading = useRef<HTMLHeadingElement>(null);
  const shareInput = useRef<HTMLInputElement>(null);

  const say = useCallback((message: string) => announce(setLive, message), []);

  const fetchDetail = useCallback(async () => {
    const mine = ++seq.current;
    if (id === null) {
      setLoad({ k: "notfound" });
      return;
    }
    owed.current = false;
    setRefreshFailed(false);
    setLoad({ k: "loading" });
    const res = await getBirthday(id);
    if (mine !== seq.current) {
      return; // overtaken by a newer request or a different birthday
    }
    if (res.kind === "ok") {
      setLoad({ k: "ok", data: res.data });
    } else if (res.kind === "not_found") {
      setLoad({ k: "notfound" });
      onGone(id);
    } else if (onSessionFailure(res)) {
      setLoad({ k: "session" });
    } else {
      setLoad({ k: "error", unavailable: res.kind === "unavailable" });
    }
  }, [id, onSessionFailure, onGone]);

  useEffect(() => {
    void fetchDetail();
    return () => {
      seq.current++;
    };
  }, [fetchDetail]);

  // The App keys Detail by birthday id, so a late response from an unmounted Detail must not touch state.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Every local write applied through here also moves `writeSeq`, so a refresh that started earlier (and may carry an
  // older snapshot of what was just written) is discarded.
  const patch = useCallback((fn: (d: BirthdayDetail) => BirthdayDetail) => {
    writeSeq.current++;
    setLoad((l) => (l.k === "ok" ? { k: "ok", data: fn(l.data) } : l));
  }, []);

  // A failed call: null when the App's banner or the not-found panel already says it, else the copy to show.
  const fail = (f: Failure): string | null => {
    if (onSessionFailure(f)) {
      return null;
    }
    if (f.kind === "not_found" && id !== null) {
      if (alive.current) {
        confirmRef.current = null;
        setConfirm(null);
        setLoad({ k: "notfound" });
      }
      onGone(id);
      return null;
    }
    return failureText(f.kind);
  };

  // The send dialog's failures: a not-found also lands focus on the heading once the dialog has unmounted.
  const failSend = (f: Failure): string | null => {
    const msg = fail(f);
    if (f.kind === "not_found") {
      requestAnimationFrame(() => headingRef.current?.focus());
    }
    return msg;
  };

  failRef.current = fail;
  onChangedRef.current = onChanged;

  // Wraps a gift write: `writeSeq` moves when the request is sent and again when it succeeds, and `writesInFlight`
  // spans the two, so a refresh that overlapped the write in any way is discarded, so a stale snapshot never overwrites the write.
  const track: Track = useCallback(async <T extends { kind: string }>(send: () => Promise<T>): Promise<T> => {
    writeSeq.current++;
    writesInFlight.current++;
    let res: T;
    try {
      res = await send();
    } finally {
      writesInFlight.current--;
    }
    if (res.kind === "ok" || res.kind === "not_found") {
      writeSeq.current++;
    }
    return res;
  }, []);

  // A silent re-read of the detail (no loading state, so every section and its drafts stay mounted). Latest wins via
  // `seq`; a response that overlapped a local write is discarded, and a discarded refresh (either scope) re-issues once.
  const refreshDetail = useCallback(
    async function run(scope: "all" | "sections", again = false): Promise<void> {
      if (id === null) {
        return;
      }
      const mine = ++seq.current;
      const wrote = writeSeq.current;
      pendingRef.current++;
      setPending(pendingRef.current);
      owed.current = true;
      try {
        const res = await getBirthday(id);
        if (!alive.current || mine !== seq.current) {
          return;
        }
        if (writeSeq.current !== wrote || writesInFlight.current > 0) {
          if (!again) {
            await run(scope, true);
          }
          return;
        }
        if (res.kind === "ok") {
          owed.current = false;
          setRefreshFailed(false);
          const fresh = res.data;
          if (!fresh.birthday.kind.gift_ideas) {
            noteFocusLeaving();
          }
          if (!fresh.birthday.kind.notes) {
            noteFocusLeaving("[data-notes]");
          }
          if (scope === "all") {
            setLoad({ k: "ok", data: fresh });
            onChangedRef.current(fresh.birthday);
          } else {
            setLoad((l) =>
              l.k === "ok"
                ? {
                    k: "ok",
                    data: {
                      ...l.data,
                      gifts: fresh.gifts,
                      notes: fresh.notes,
                      birthday: { ...l.data.birthday, kind: fresh.birthday.kind },
                      linked_with: fresh.linked_with,
                    },
                  }
                : l,
            );
          }
          return;
        }
        owed.current = false;
        const msg = failRef.current(res);
        if (msg === null) {
          return; // the App banner or the not-found panel already says it
        }
        setRefreshFailed(true);
        sayOnce(msg);
      } finally {
        pendingRef.current--;
        if (alive.current) {
          setPending(pendingRef.current);
          if (pendingRef.current === 0 && owed.current) {
            // The sections never arrived (every attempt discarded or superseded): show the failure, never a blank area.
            owed.current = false;
            setRefreshFailed(true);
          }
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id, say],
  );

  function noteFocusLeaving(section = "[data-gifts]") {
    const el = document.activeElement;
    if (el !== null && el.closest(section) !== null) {
      if (section === "[data-gifts]") {
        focusHint.current = true;
      } else {
        focusNoteHint.current = true;
      }
    }
  }

  // The one kind-change tail (owner save, re-file, Match). The answer is a whole-date snapshot that can carry a stale
  // `send_hour`/`reminder_offsets`, so it is merged onto the current birthday: a re-file/Match takes only the kind
  // fields from the answer, an owner save keeps the current hour and offsets and takes the rest.
  function applyKindChange(next: Birthday, announcement: string | undefined, mode: "owner" | "refile") {
    const merge = (cur: Birthday): Birthday => mergeKept(cur, next, mode === "owner" ? OWNER_KEEP : refileKeep(cur));
    const was = (latest.current ?? next).kind;
    const toggled = was.gift_ideas !== next.kind.gift_ideas || was.notes !== next.kind.notes;
    if (!next.kind.gift_ideas) {
      noteFocusLeaving();
    }
    if (!was.gift_ideas && next.kind.gift_ideas) {
      setGiftsAwaited(true);
    }
    // The list row updates even when this Detail was left mid-request; only the local state writes are skipped.
    if (alive.current) {
      patch((d) => ({ ...d, birthday: merge(d.birthday) }));
    }
    onChanged(merge(latest.current ?? next));
    if (!alive.current) {
      return;
    }
    if (mode === "refile") {
      // The routing view follows the new effective kind; hold the date card's setup link until it lands (a counter,
      // so overlapping refetches never clear the hold early).
      linkHolds.current++;
      setRefetchingLink(true);
      void routing.refetch().finally(() => {
        linkHolds.current--;
        if (alive.current && linkHolds.current === 0) {
          setRefetchingLink(false);
        }
      });
    }
    if (toggled) {
      void refreshDetail("sections");
    }
    // Last: `say` flushes synchronously, so the pending refresh and the awaited gifts must already be recorded.
    if (announcement !== undefined && !(mode === "refile" && passedRef.current)) {
      say(announcement);
    }
  }

  // Sends one note write: `noteBusy` spans the request, and the write counter moves (via `track`) on send and success.
  async function runNote<T>(kind: "save" | "delete", send: () => Promise<ApiResult<T>>): Promise<ApiResult<T> | null> {
    if (noteBusyRef.current !== null) {
      return null;
    }
    noteBusyRef.current = kind;
    setNoteBusy(kind);
    const res = await track(send);
    noteBusyRef.current = null;
    if (!alive.current) {
      return null;
    }
    setNoteBusy(null);
    return res;
  }

  function closeNoteConfirm() {
    if (confirmRef.current !== null && confirmRef.current.k === "note") {
      confirmRef.current = null;
      setConfirm(null);
    }
  }

  async function saveNote(): Promise<NoteResult | null> {
    if (b === null || disabled || noteBusyRef.current !== null) {
      return null;
    }
    const sent = noteState(effNotes, notesDraft).value;
    closeNoteConfirm(); // only one affordance is live
    const res = await runNote("save", () => putNote(b.id, sent));
    if (res === null || res.kind !== "ok") {
      return res;
    }
    const mine = res.data;
    patch((d) => ({ ...d, notes: [mine, ...(d.notes ?? knownNotes.current ?? []).filter((n) => !n.mine)] }));
    // Clears only if the person did not keep typing while the request was in flight.
    setNotesDraft((cur) => (cur !== null && cur.text === sent.text && cur.shared === sent.shared ? null : cur));
    if (latest.current !== null && !latest.current.kind.notes) {
      focusNoteHint.current = true;
    }
    return { ok: true };
  }

  async function removeNote(): Promise<NoteResult | null> {
    if (b === null || disabled || noteBusyRef.current !== null) {
      return null;
    }
    const res = await runNote("delete", () => deleteNote(b.id));
    if (res === null || res.kind !== "ok") {
      return res;
    }
    patch((d) => ({ ...d, notes: (d.notes ?? knownNotes.current ?? []).filter((n) => !n.mine) }));
    setNotesDraft(null);
    closeNoteConfirm();
    if (latest.current !== null && !latest.current.kind.notes) {
      focusNoteHint.current = true;
    }
    return { ok: true };
  }

  function discardNote() {
    setNotesDraft(null);
    focusNoteHint.current = true;
  }

  // Announces a refresh failure unless a role=alert already carries the same text.
  function sayOnce(msg: string) {
    const shown = Array.from(document.querySelectorAll('[role="alert"]')).some((n) => n.textContent === msg);
    if (!shown) {
      say(msg);
    }
  }

  async function reloadDate() {
    if (reloadingRef.current || pendingRef.current > 0) {
      return;
    }
    reloadingRef.current = true;
    setReloading(true);
    const inAlert = alertBox.current !== null && alertBox.current.contains(document.activeElement);
    try {
      await Promise.all([kindsRef.current.refetch(), refreshDetail("all")]);
    } finally {
      reloadingRef.current = false;
      if (alive.current) {
        focusHeading.current = inAlert;
        setReloading(false);
      }
    }
  }

  const data = load.k === "ok" ? load.data : null;
  const b = data === null ? null : data.birthday;
  kindsRef.current = kinds;
  const giftsOn = b === null || b.kind.gift_ideas;
  const staleKind =
    b !== null &&
    kinds.status === "ok" &&
    b.kind.id > OTHER_KINDS_ID &&
    !kinds.kinds.some((k) => k.id === b.kind.id);
  // With Notes off the server omits `notes`; the last list seen stands in so a draft that equals the saved note stays clean.
  if (data !== null && data.notes !== undefined) {
    knownNotes.current = data.notes;
  }
  const effNotes = data === null ? undefined : (data.notes ?? (b !== null && b.kind.notes ? undefined : knownNotes.current));
  const { saved: savedNote, dirty: noteDirty } = noteState(effNotes, notesDraft);
  // Notes on but never arrived (and nothing pending): the same failure surface as a failed refresh.
  const notesMissing = b !== null && b.kind.notes && data !== null && data.notes === undefined && pending === 0;
  const notesShown = b !== null && (b.kind.notes || noteDirty);
  const alertShown = staleKind || refreshFailed || notesMissing;
  const notesLoading = b !== null && b.kind.notes && data?.notes === undefined && notesDraft === null && pending > 0;
  // Edit-save scoped (never from `pending` alone): the gift section that just turned on waits for its gifts.
  const giftsLoading = giftsAwaited && pending > 0;
  const hintRef = useRef<HTMLParagraphElement>(null);

  // After a refresh or save turned Gift ideas off while focus sat inside its sections: move to the kept line.
  useEffect(() => {
    if (focusHint.current) {
      focusHint.current = false; // consumed (or moot) in the commit that followed the apply
      if (!giftsOn) {
        hintRef.current?.focus();
        say(hintRef.current?.textContent ?? "");
      }
    }
  });

  // The same for Notes: a Save, Discard or Delete (or a refresh) removed the section focus sat in.
  useEffect(() => {
    if (focusNoteHint.current) {
      focusNoteHint.current = false;
      if (noteHintRef.current !== null) {
        noteHintRef.current.focus();
        say(noteHintRef.current.textContent ?? "");
      }
    }
  });

  // The delete-note confirm never outlives its section or its note, so it cannot reappear later.
  const noteConfirmStale = confirm !== null && confirm.k === "note" && (!notesShown || savedNote === undefined || !(b !== null && b.kind.notes));
  useEffect(() => {
    if (noteConfirmStale) {
      confirmRef.current = null;
      setConfirm(null);
      // The prompt (and the focus inside it) went away without a user action: land on the nearest sensible target,
      // but never steal focus from wherever the person already is.
      const at = document.activeElement;
      if (at === null || at === document.body) {
        const target =
          document.querySelector<HTMLElement>("[data-note-delete]") ??
          noteHintRef.current ??
          document.getElementById("nt-h");
        target?.focus();
      }
    }
  }, [noteConfirmStale]);

  useEffect(() => {
    if (pending === 0 && giftsAwaited) {
      setGiftsAwaited(false);
    }
  }, [pending, giftsAwaited]);

  // After a Reload that removed the alert the focused button was in: focus the heading and say so.
  useEffect(() => {
    if (focusHeading.current && !reloading) {
      focusHeading.current = false;
      // Only when focus was dropped by the removed alert; never steal it from wherever the person moved meanwhile.
      const at = document.activeElement;
      if (!alertShown && b !== null && (at === null || at === document.body)) {
        headingRef.current?.focus();
        say("Date reloaded.");
      }
    }
  }, [reloading, alertShown, say, b]);
  // A reminder save can finish after the name was edited: it reports the newest birthday to the list.
  const latest = useRef<Birthday | null>(null);
  useEffect(() => {
    latest.current = b;
  }, [b]);

  function open(
    c: { k: "delete" } | { k: "stop"; email: string } | { k: "note" } | { k: "unlink" },
    question: string,
    el: HTMLElement,
  ) {
    if (busyRef.current) {
      return;
    }
    opener.current = el;
    nonce.current++;
    const next: Confirm = { ...c, n: nonce.current };
    confirmRef.current = next;
    setConfirm(next);
    setAlert("");
    setShareAlert("");
    say(`${question} Confirm or cancel.`);
  }

  function cancel() {
    confirmRef.current = null;
    setConfirm(null);
    const el = opener.current;
    if (el !== null && el.isConnected) {
      el.focus();
    }
  }

  async function onDelete() {
    if (b === null || busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setAlert("");
    const res = await deleteBirthday(b.id);
    busyRef.current = false;
    setBusy(false);
    if (res.kind === "ok" || res.kind === "not_found") {
      onRemoved(b.id, b.is_mine ? `Deleted ${b.name}.` : `Removed ${b.name} from your list.`);
      return;
    }
    const msg = fail(res);
    if (msg !== null) {
      setAlert(msg);
    }
  }

  // An Unlink result arrived: close only an Unlink confirm, empty the list, and land on the heading only when
  // focus is not somewhere the person moved it.
  function onUnlinked() {
    if (confirmRef.current !== null && confirmRef.current.k === "unlink") {
      confirmRef.current = null;
      setConfirm(null);
    }
    patch((d) => ({ ...d, linked_with: [] }));
    const at = document.activeElement;
    if (at === null || at === document.body || document.getElementById("lw-h")?.parentElement?.contains(at) === true) {
      headingRef.current?.focus();
    }
  }

  async function onStop(target: string) {
    if (b === null || busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setShareAlert("");
    const res = await deleteShare(b.id, target);
    busyRef.current = false;
    setBusy(false);
    if (res.kind === "ok") {
      patch((d) => ({ ...d, shares: (d.shares ?? []).filter((s) => s !== target) }));
      // Only close (and move focus for) the confirm this request belonged to; a newer one stays open.
      const was = confirmRef.current;
      if (was !== null && was.k === "stop" && was.email === target) {
        confirmRef.current = null;
        setConfirm(null);
        sharedHeading.current?.focus();
      }
      say(`Stopped sharing with ${target}.`);
      return;
    }
    const msg = fail(res);
    if (msg !== null) {
      setShareAlert(msg);
    }
  }

  async function onShare(e: FormEvent) {
    e.preventDefault();
    if (b === null || sharingRef.current || disabled) {
      return;
    }
    setShareAlert("");
    const target = shareEmail.trim();
    if (target === "") {
      setShareErr(failureText("invalid_email"));
      shareInput.current?.focus();
      return;
    }
    sharingRef.current = true;
    const res = await postShare(b.id, target);
    sharingRef.current = false;
    if (res.kind === "ok") {
      const added = res.data.email;
      patch((d) => ({
        ...d,
        shares: (d.shares ?? []).some((s) => s === added) ? d.shares : [...(d.shares ?? []), added],
      }));
      setShareEmail("");
      setShareErr("");
      say(`Shared with ${added}.`);
      shareInput.current?.focus();
      return;
    }
    if (res.kind === "self_share" || res.kind === "invalid_email" || res.kind === "too_many_shares") {
      setShareErr(failureText(res.kind));
      shareInput.current?.focus();
      return;
    }
    const msg = fail(res);
    if (msg !== null) {
      setShareAlert(msg);
    }
  }

  const dated = b === null ? null : withDates([b], today)[0];
  const count =
    dated === undefined || dated === null
      ? null
      : dated.b.yearly
        ? countLabel(dated.b, parseDate(dated.occ).y)
        : "one-off";
  const passed = dated !== undefined && dated !== null && isPassed(dated);
  passedRef.current = passed;
  // A date that turns past while open removes the focused override control; park focus on the passed note, silently.
  // prevPassed only moves while a date is loaded, so the first load of an already-past date never triggers it.
  const prevPassed = useRef<boolean | null>(null);
  useEffect(() => {
    if (b === null) {
      return;
    }
    const was = prevPassed.current;
    prevPassed.current = passed;
    if (was === false && passed) {
      const at = document.activeElement;
      if (at === null || at === document.body) {
        document.getElementById("rm-passed")?.focus();
      }
    }
  }, [b, passed]);
  const feb = b === null || dated === undefined || dated === null ? null : feb29Text(b, dated.occ);
  const heading = b !== null ? b.name : load.k === "notfound" ? "Date not found" : "Date";
  const label = origin === "add" ? "Add" : "Dates";
  const deleteQuestion =
    b === null ? "" : b.is_mine ? `Delete ${b.name} for everyone?` : `Remove ${b.name} from your list?`;
  const allGifts: Gift[] | null = data === null ? null : data.gifts;
  const myGifts = useMemo(() => (allGifts ?? []).filter((g) => g.mine), [allGifts]);
  const othersGifts = useMemo(() => (allGifts ?? []).filter((g) => !g.mine), [allGifts]);
  const shares = data?.shares ?? [];

  return (
    <>
      <nav className="back" aria-label="Back">
        <a href={`#/${origin}`} onClick={onBack}>
          &larr; {label}
        </a>
      </nav>
      <p className="sr-only" role="status" aria-live="polite" data-testid="detail-live">
        {live}
      </p>
      <section aria-labelledby="detail-h">
        <div className="dhead">
          {b !== null && <Avatar name={b.name} big />}
          <h2 id="detail-h" data-screen-h tabIndex={-1} ref={headingRef}>
            {heading}
          </h2>
          {dated !== undefined && dated !== null && (
            <span className="push">
              {passed ? <span className="chip">passed</span> : <Chip days={dated.days} />}
            </span>
          )}
          {b !== null && dated !== undefined && dated !== null && (
            <p className="meta">
              <KindBadge kind={b.kind} /> {longDate(dated.occ)}
              {count !== null && ` · ${count}`}
              {feb !== null && ` · ${feb}`}
            </p>
          )}
        </div>

        {load.k === "loading" && (
          <>
            <p className="loading" role="status">Loading date&hellip;</p>
            <div className="skeleton w1" aria-hidden="true" />
          </>
        )}
        {load.k === "notfound" && (
          <div className="alert" role="alert">
            <p>
              <strong>That date isn't here.</strong> {failureText("not_found")}
            </p>
            <a className="button secondary" href="#/birthdays">
              Back to dates
            </a>
          </div>
        )}
        {load.k === "error" && (
          <div className="alert" role="alert">
            <p>
              <strong>Couldn't load this date.</strong> {load.unavailable ? MSG_UNAVAILABLE : MSG_GENERIC}
            </p>
            <button className="secondary" type="button" onClick={() => void fetchDetail()}>
              Try again
            </button>
          </div>
        )}
        {b !== null && alertShown && (
          <div className="alert" role="alert" ref={alertBox}>
            {staleKind && (
              <p>
                This date's kind, {b.kind.name}, was deleted. It now has another kind.
              </p>
            )}
            {(refreshFailed || notesMissing) && <p>Couldn't reload. Try again.</p>}
            <button
              className="secondary"
              type="button"
              aria-disabled={reloading || pending > 0 ? "true" : undefined}
              onClick={() => void reloadDate()}
            >
              {reloading ? "Reloading…" : "Reload this date"}
            </button>
          </div>
        )}
        {b !== null && b.is_mine && (
          <EditForm
            b={b}
            edit={edit}
            setEdit={setEdit}
            tag={tag}
            disabled={disabled}
            kinds={kinds.kinds}
            kindsStatus={kinds.status}
            refetchKinds={kinds.refetch}
            onSaved={(saved) => {
              const prev = (latest.current ?? b).kind;
              applyKindChange(
                saved,
                saved.kind.id !== prev.id ? `Now filed under ${saved.kind.name}.` : undefined,
                "owner",
              );
            }}
            fail={fail}
          />
        )}
        {b !== null && !b.is_mine && (
          <p className="meta sharedby">Shared with you by {b.owner_email}. Only they can edit it.</p>
        )}
        {b !== null && !b.is_mine && !passed && (
          <Refile
            b={b}
            kinds={kinds}
            disabled={disabled}
            passedRef={passedRef}
            track={track}
            fail={fail}
            apply={(next, announcement) => applyKindChange(next, announcement, "refile")}
          />
        )}
      </section>

      {b !== null && (
        <Reminders
          id={b.id}
          offsets={b.reminder_offsets}
          owner={b.is_mine}
          sendHour={b.send_hour}
          passed={passed}
          settings={settings}
          disabled={disabled}
          onSaved={(offsets) => {
            // The list row is updated even when this Detail was left mid-save (the Detail is keyed by id, so the
            // row is this birthday's); only the local state write is skipped.
            if (alive.current) {
              patch((d) => ({ ...d, birthday: { ...d.birthday, reminder_offsets: offsets } }));
            }
            onChanged({ ...(latest.current ?? b), reminder_offsets: offsets });
          }}
          fail={fail}
        >
          {b.reminder_offsets.length === 0 && (
            <p className="hint" data-testid="no-offsets-hint">
              No reminders are on for this date, so these choices apply once you turn one on.
            </p>
          )}
          <AdvancedHour
            id={b.id}
            sendHour={b.send_hour}
            settings={settings}
            disabled={disabled}
            passedRef={passedRef}
            track={track}
            say={say}
            fail={fail}
            onSaved={(sendHour) => {
              if (alive.current) {
                patch((d) => ({ ...d, birthday: { ...d.birthday, send_hour: sendHour } }));
              }
              onChanged({ ...(latest.current ?? b), send_hour: sendHour });
            }}
          />
          <DateRouting
            b={b}
            routingInfo={routing}
            linkHeldExtra={refetchingLink}
            settings={settings}
            disabled={disabled}
            track={track}
            say={say}
            onGone={() => void fail({ kind: "not_found" })}
          />
          <DateTest
            birthdayId={b.id}
            webPush={webPush}
            deviceReader={deviceReader}
            subscriptionReader={subscriptionReader}
            routing={routing}
            disabled={disabled}
            onNotFound={() => void fail({ kind: "not_found" })}
            onSessionFailure={onSessionFailure}
          />
        </Reminders>
      )}
      {b !== null && (
        <p className={notesLoading ? "loading" : "sr-only"} role="status">
          {notesLoading ? "Loading…" : ""}
        </p>
      )}
      {b !== null && notesShown && (
        <NotesSection
          notes={effNotes}
          draft={notesDraft}
          kindName={b.kind.name}
          kindOn={b.kind.notes}
          onDraftChange={setNotesDraft}
          onSave={saveNote}
          onDelete={removeNote}
          onDiscard={discardNote}
          onAskDelete={(el) => {
            if (!disabled) {
              open({ k: "note" }, "Delete your note?", el);
            }
          }}
          onCancelDelete={cancel}
          confirm={confirm !== null && confirm.k === "note" ? `note:${confirm.n}` : null}
          noteBusy={noteBusy}
          disabled={disabled}
          pendingRefresh={pending}
          refreshFailed={refreshFailed}
          fail={fail}
        />
      )}
      {b !== null && !notesShown && (
        <p className="hint" tabIndex={-1} ref={noteHintRef}>
          Notes are off for {b.kind.name}. Turning them off keeps your notes; turn them back on in{" "}
          <a href="#/settings">Settings</a> to see them.
        </p>
      )}
      {b !== null && (
        <p className={giftsLoading ? "loading" : "sr-only"} role="status">
          {giftsLoading ? "Loading…" : ""}
        </p>
      )}
      {b !== null && b.kind.gift_ideas && (
        <MyGifts
          id={b.id}
          gifts={myGifts}
          setGifts={(fn) => patch((d) => ({ ...d, gifts: fn(d.gifts) }))}
          disabled={disabled}
          fail={fail}
          say={say}
          track={track}
          loading={giftsLoading}
        />
      )}
      {b !== null && b.kind.gift_ideas && !giftsLoading && <OthersGifts gifts={othersGifts} />}
      {b !== null && !b.kind.gift_ideas && (
        <p className="hint" tabIndex={-1} ref={hintRef}>
          Gift ideas are off for {b.kind.name}. Turning them off keeps your ideas; turn them back on in{" "}
          <a href="#/settings">Settings</a> to see them.
        </p>
      )}

      {b !== null && b.is_mine && load.k === "ok" && (
        <LinkedWith
          id={b.id}
          members={load.data.linked_with}
          disabled={disabled}
          say={say}
          track={track}
          fail={fail}
          refresh={() => refreshDetail("sections")}
          patchMember={(email, iCut) => patch((d) => ({ ...d, linked_with: applyMemberCut(d.linked_with, email, iCut) }))}
          busy={busy}
          confirmKey={confirm?.k === "unlink" ? `unlink:${confirm.n}` : null}
          onAskUnlink={(el) => open({ k: "unlink" }, UNLINK_QUESTION_AND_NOTE, el)}
          onCancelUnlink={cancel}
          onUnlinked={onUnlinked}
        />
      )}

      {b !== null && b.is_mine && load.k === "ok" && (
        <SendCopySection id={b.id} name={b.name} disabled={disabled} say={say} fail={failSend} onNotice={onNotice} />
      )}

      {b !== null && b.is_mine && (
        <section aria-labelledby="sh-h">
          <h2 id="sh-h" tabIndex={-1} ref={sharedHeading}>
            Share live (being retired)
          </h2>
          {shares.length === 0 ? (
            <p className="empty">Not shared with anyone.</p>
          ) : (
            <ul className="items" aria-label="People this date is shared with">
              {shares.map((s) => (
                <li key={s}>
                  <span className="pinfo">{s}</span>
                  <button
                    className="secondary"
                    type="button"
                    disabled={disabled}
                    aria-label={`Stop sharing with ${s}`}
                    onClick={(e) =>
                      open({ k: "stop", email: s }, `Stop sharing with ${s}?`, e.currentTarget)
                    }
                  >
                    Stop sharing
                  </button>
                </li>
              ))}
            </ul>
          )}
          <p className="hint">Stopping removes their reminders and gift ideas for this date.</p>
          {confirm !== null && confirm.k === "stop" && (
            <ConfirmPrompt
              key={`stop:${confirm.email}:${confirm.n}`}
              question={`Stop sharing with ${confirm.email}?`}
              confirmLabel="Yes, stop sharing"
              busy={busy}
              onConfirm={() => void onStop(confirm.email)}
              onCancel={cancel}
            />
          )}
          <div role="alert">{shareAlert !== "" && <p className="status err">{shareAlert}</p>}</div>
          <form className="detailform" onSubmit={(e) => void onShare(e)} noValidate aria-label="Share this date">
            <div className="field name">
              <Combobox
                id="share-email"
                label="Share with (email they sign in with)"
                inputRef={shareInput}
                value={shareEmail}
                disabled={disabled}
                invalid={shareErr !== ""}
                describedBy="share-email-err"
                onChange={(v) => {
                  setShareEmail(v);
                  setShareErr("");
                }}
                search={(q) => searchMembers(b.id, q)}
                announce={say}
                onSessionFailure={onSessionFailure}
              />
              <p className="fielderr" id="share-email-err">
                {shareErr}
              </p>
            </div>
            <button className="secondary" type="submit" disabled={disabled}>
              Share
            </button>
          </form>
        </section>
      )}

      {b !== null && (
        <section aria-labelledby="del-h">
          <h2 id="del-h">{b.is_mine ? "Delete" : "Remove from my list"}</h2>
          <p className="hint">
            {b.is_mine
              ? "Removes it for everyone it's shared with, along with their reminders and gift ideas."
              : "You'll stop seeing it, and your reminders and gift ideas for it are deleted."}
          </p>
          <div className="row">
            <button
              className="danger"
              type="button"
              disabled={disabled}
              onClick={(e) => open({ k: "delete" }, deleteQuestion, e.currentTarget)}
            >
              {b.is_mine ? "Delete" : "Remove from my list"}
            </button>
          </div>
          {confirm !== null && confirm.k === "delete" && (
            <ConfirmPrompt
              key={`delete:${confirm.n}`}
              question={deleteQuestion}
              confirmLabel={b.is_mine ? "Yes, delete" : "Yes, remove"}
              busy={busy}
              onConfirm={() => void onDelete()}
              onCancel={cancel}
            />
          )}
          <div role="alert">{alert !== "" && <p className="status err">{alert}</p>}</div>
        </section>
      )}
    </>
  );
}
