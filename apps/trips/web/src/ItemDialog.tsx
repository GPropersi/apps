import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, RefObject } from "react";
import { flushSync } from "react-dom";
import { AccessReason, reasonFor, writeProps } from "./accessUi";
import { asItem, SLOTS } from "./api";
import type { CustomType, Failure, Item, ItemInput, Slot, Trip, TripView } from "./api";
import { choiceOfItem, dissolveWarning, otherTitles } from "./choices";
import { zoneLabel } from "./dates";
import { Dialog } from "./Dialog";
import {
  CONFLICT_HEADING,
  CONFLICT_INSTRUCTION,
  ConflictView,
  DELETE_CONFLICT_INSTRUCTION,
  DELETED_HEADING,
  DELETED_INSTRUCTION,
  DiscardPrompt,
  useDiscardGuard,
} from "./editing";
import type { CompareRow } from "./editing";
import {
  dirtyValues,
  emptyForm,
  fieldOrder,
  firstErrorField,
  formFromItem,
  inputFromForm,
  itemFieldFor,
  overlongDetail,
  validateForm,
} from "./itemForm";
import type { ItemErrors, ItemField, ItemForm, TimeMode } from "./itemForm";
import { dateText, itemCompareRows } from "./itemText";
import {
  addedAgainText,
  addedText,
  alreadyDeletedText,
  deletedBySomeoneText,
  deletedText,
  failureMessage,
  failureText,
  inChoiceHintText,
  isSessionFailure,
  keptText,
  keptTheirsText,
  MSG_GONE_CUE,
  MSG_TYPE_DELETED,
  savedText,
  sessionText,
} from "./messages";
import { useMessages } from "./messageStore";
import { builtinInfo, customInfo, BUILTIN_ORDER } from "./typeInfo";
import { TypeIcon } from "./TypeIcon";
import { isAccessChanged, useTripAccess } from "./tripAccess";
import type { AccessChanged } from "./tripAccess";
import { zoneOptions } from "./zones";

// What the dialog asks the screen to do. The screen owns every item write. `reload` is the null-`current` lookup: the
// screen fetches the trip and answers with the item that has this id, or "gone" when it is no longer there.
export type ItemAction =
  | { kind: "create"; input: ItemInput }
  | { kind: "edit"; item: Item; input: ItemInput }
  | { kind: "delete"; item: Item }
  | { kind: "reload"; item: Item };

export type ItemOutcome = Failure | { kind: "ok"; item: Item | null } | { kind: "gone" } | AccessChanged;

// How the dialog closed: the page message to post and whether the timeline must be refetched. Undefined means it was
// closed without doing anything (Cancel, Discard).
export type ItemResult = { message: string; refresh: boolean };

function isFailure(r: Exclude<ItemOutcome, AccessChanged>): r is Failure {
  return r.kind !== "ok" && r.kind !== "gone";
}

type View = "form" | "delete" | "conflict" | "deleted" | "deleteConflict";

const TIME_MODES: { mode: TimeMode; label: string }[] = [
  { mode: "exact", label: "Set times" },
  { mode: "slot", label: "Part of day" },
  { mode: "any", label: "Any time" },
];

export const SLOT_LABEL: Record<Slot, string> = { morning: "Morning", afternoon: "Afternoon", evening: "Evening" };

const FIELD_ID: Record<Exclude<ItemField, "details">, string> = {
  type: "item-type",
  title: "item-title",
  start_date: "item-start-date",
  start_time: "item-start-time",
  slot: "item-slot",
  end_date: "item-end-date",
  end_time: "item-end-time",
  time_zone: "item-zone",
  end_time_zone: "item-end-zone",
  link: "item-link",
};

function elementIdFor(field: ItemField, form: ItemForm): string {
  if (field === "details") {
    return `item-detail-${overlongDetail(form)?.key ?? "confirmationNumber"}`;
  }
  return FIELD_ID[field];
}

// Focuses without scrolling, then scrolls the element to the middle of the dialog, so it is never left behind the
// phone's on-screen keyboard. A radio group focuses its checked radio, else its first.
export function focusField(id: string) {
  const el = document.getElementById(id);
  if (el === null) {
    return;
  }
  const target = el instanceof HTMLFieldSetElement ? (el.querySelector<HTMLElement>("input:checked") ?? el.querySelector<HTMLElement>("input")) : el;
  if (target === null) {
    return;
  }
  target.focus({ preventScroll: true });
  target.scrollIntoView?.({ block: "center" });
}

// The control an item_in_choice refusal is about: a form field or the "When" group.
type RefusedControl = ItemField | "when";

const CHOICE_HINT_ID = "item-choice-hint";
const WHEN_ID = "item-when";

// The control that changed against the saved plan, the first of: the type (to stay or travel), the date, the "When" group
// (time mode), the slot, the start time. Null when none of them differs (the alert alone then explains it).
function refusedControl(saved: Item, input: ItemInput, form: ItemForm, tripZone: string): RefusedControl | null {
  if ((input.type === "stay" || input.type === "travel") && saved.type !== "stay" && saved.type !== "travel") {
    return "type";
  }
  if (input.start_date !== saved.start_date) {
    return "start_date";
  }
  if (form.timeMode !== formFromItem(saved, tripZone).timeMode) {
    return "when";
  }
  if (input.slot !== saved.slot) {
    return "slot";
  }
  if (input.start_time !== saved.start_time) {
    return "start_time";
  }
  return null;
}

function fieldCtl(errs: ItemErrors, field: ItemField, id: string, refused: RefusedControl | null = null) {
  const msg = errs[field];
  if (refused === field) {
    const own = msg === undefined ? "" : ` ${id}-err`;
    return { id, "aria-invalid": true as const, "aria-describedby": `${CHOICE_HINT_ID} item-alert${own}` };
  }
  return {
    id,
    "aria-invalid": msg === undefined ? undefined : (true as const),
    "aria-describedby": msg === undefined ? undefined : `${id}-err`,
  };
}

function FieldError({ errs, field, id }: { errs: ItemErrors; field: ItemField; id: string }) {
  return (
    <p className="fielderr" id={`${id}-err`}>
      {errs[field] ?? ""}
    </p>
  );
}

export function Pick({
  name,
  value,
  checked,
  label,
  icon,
  tint,
  onChange,
}: {
  name: string;
  value: string;
  checked: boolean;
  label: string;
  icon?: string;
  tint?: number;
  onChange: () => void;
}) {
  return (
    <label className="pickopt">
      <input type="radio" name={name} value={value} checked={checked} onChange={onChange} />
      <span className={tint === undefined ? "pickface" : `pickface tint${tint}`}>
        {icon !== undefined && <TypeIcon name={icon} />}
        {label}
      </span>
    </label>
  );
}

function ZoneSelect({
  label,
  field,
  id,
  errs,
  value,
  zones,
  onChange,
}: {
  label: string;
  field: ItemField;
  id: string;
  errs: ItemErrors;
  value: string;
  zones: string[];
  onChange: (v: string) => void;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select {...fieldCtl(errs, field, id)} value={value} onChange={(e) => onChange(e.target.value)}>
        {zones.map((z) => (
          <option key={z} value={z}>
            {zoneLabel(z)}
          </option>
        ))}
      </select>
      <FieldError errs={errs} field={field} id={id} />
    </div>
  );
}

function InputField({
  label,
  field,
  id,
  errs,
  type,
  value,
  onChange,
  inputRef,
  refused,
}: {
  label: string;
  field: ItemField;
  id: string;
  errs: ItemErrors;
  type: "text" | "date" | "time" | "url";
  value: string;
  onChange: (v: string) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
  refused?: RefusedControl | null;
}) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input {...fieldCtl(errs, field, id, refused)} ref={inputRef} type={type} value={value} onChange={(e) => onChange(e.target.value)} />
      <FieldError errs={errs} field={field} id={id} />
    </div>
  );
}

export function ItemDialog({
  trip,
  types,
  item,
  defaultDate,
  onSubmit,
  onClose,
  fallbackFocus,
  accessFocus,
  heldView,
  onRefused,
}: {
  trip: Trip;
  // The page's held view (kept fresh by its refetches): where the choice hint and the delete warning come from.
  heldView?: Pick<TripView, "items" | "choices" | "marks">;
  // An item_in_choice refusal happened: the page refetches quietly, the dialog stays open.
  onRefused?: () => void;
  types: CustomType[];
  // Absent for add.
  item?: Item;
  defaultDate?: string;
  // Where focus goes on close when the opener is gone (the day heading the item was under).
  fallbackFocus?: RefObject<HTMLElement | null>;
  // Where it goes instead when the access state is not `ok` (the trip heading: the opener's controls are gone with the role).
  accessFocus?: RefObject<HTMLElement | null>;
  onSubmit: (action: ItemAction) => Promise<ItemOutcome>;
  onClose: (result?: ItemResult) => void;
}) {
  const { setAlert: setSlotAlert, clearSay } = useMessages();
  const editing = item !== undefined;
  const [initialForm] = useState(() => (item === undefined ? emptyForm(trip, defaultDate) : formFromItem(item, trip.time_zone)));
  const [form, setForm] = useState<ItemForm>(initialForm);
  const [initialVec] = useState(() => dirtyValues(initialForm));
  const guard = useDiscardGuard(initialVec, dirtyValues(form), () => onClose());
  const [zones] = useState(() => zoneOptions(trip.time_zone, initialForm.timeZone, initialForm.endTimeZone));
  const [view, setView] = useState<View>("form");
  // The newest server record this dialog has seen; Save, Keep mine and Delete anyway send its version. `shown` is the
  // record of the conflict on screen (null when it was unreadable).
  const [newer, setNewer] = useState<Item | null>(null);
  const newerRef = useRef<Item | null>(null);
  const [shown, setShown] = useState<Item | null>(null);
  // Written only on an item_gone answer to an edit; while set, Save adds the plan again. Reset only by closing.
  const [recordGone, setRecordGone] = useState(false);
  const goneRef = useRef(false);
  const [conflictSeq, setConflictSeq] = useState(0);
  const [errors, setErrors] = useState<ItemErrors>({});
  const [alert, setAlert] = useState("");
  const [busyText, setBusyText] = useState("");
  // Set by an item_in_choice refusal: the control that changed, and the other options' titles the refusal named.
  const [refused, setRefused] = useState<RefusedControl | null>(null);
  const [refusedTitles, setRefusedTitles] = useState<string[] | null>(null);

  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const titleRef = useRef<HTMLInputElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const openDeleteRef = useRef<HTMLButtonElement>(null);

  const tripAccess = useTripAccess();
  const accessRef = useRef(tripAccess);
  accessRef.current = tripAccess;
  const tripId = trip.id;
  useEffect(() => {
    mountedRef.current = true;
    accessRef.current.dialogOpened(tripId);
    return () => {
      mountedRef.current = false;
      accessRef.current.dialogClosed(tripId);
    };
  }, []);

  // The access state is the provider's, derived from the role and this dialog's action.
  const access = tripAccess.access(tripId, "edit_plan", trip.role);
  const reason = reasonFor(access.state);
  const lost = access.state === "lost";
  let viewInstruction = "";
  if (view === "conflict") {
    viewInstruction = CONFLICT_INSTRUCTION;
  } else if (view === "deleted") {
    viewInstruction = DELETED_INSTRUCTION;
  } else if (view === "deleteConflict") {
    viewInstruction = DELETE_CONFLICT_INSTRUCTION;
  }
  const alertText = reason ?? (alert !== "" ? alert : viewInstruction);
  // Every write control disables together; an expired sign-in never disables (a retry may succeed after signing in elsewhere).
  const blocked = access.state !== "ok" || busyText !== "";

  // The one writer of the slot: the access reason, else the local failure, else the view's instruction.
  useLayoutEffect(() => {
    setSlotAlert(alertText);
  }, [alertText, setSlotAlert]);

  const errs: ItemErrors = {};
  for (const f of fieldOrder(form)) {
    const m = errors[f];
    if (m !== undefined) {
      errs[f] = m;
    }
  }

  // The choice the plan is in (live or degenerate) in the held view, and the titles of its other options.
  const ownChoice = item === undefined || heldView === undefined ? undefined : choiceOfItem(heldView, item.id);
  // The held view wins over the refusal's titles once it knows the choice.
  const hintTitles: string[] | null =
    ownChoice !== undefined && heldView !== undefined && item !== undefined ? otherTitles(heldView, ownChoice, item.id) : refusedTitles;
  const dissolve: string | null =
    ownChoice !== undefined && heldView !== undefined && item !== undefined ? dissolveWarning(heldView, ownChoice, item.id) : null;

  function change(patch: Partial<ItemForm>, ...cleared: ItemField[]) {
    if (refused !== null && (refused === "when" ? "timeMode" in patch : cleared.includes(refused))) {
      setRefused(null);
    }
    setForm((f) => ({ ...f, ...patch }));
    if (cleared.some((f) => errors[f] !== undefined)) {
      setErrors((e) => {
        const next = { ...e };
        for (const f of cleared) {
          delete next[f];
        }
        return next;
      });
    }
  }

  function takeFailure(f: Failure, input: ItemInput) {
    const signIn = sessionText(f);
    if (signIn !== null) {
      setAlert(signIn);
      return;
    }
    if (f.kind === "item_in_choice") {
      const saved = newerRef.current ?? item;
      setAlert(failureMessage(f));
      setRefusedTitles(f.choice?.titles ?? []);
      if (saved !== undefined) {
        const control = refusedControl(saved, input, form, trip.time_zone);
        setRefused(control);
        if (control !== null && control !== "details") {
          focusField(control === "when" ? WHEN_ID : FIELD_ID[control]);
        }
      }
      onRefused?.();
      return;
    }
    const text = f.kind === "invalid_type" && input.type === "custom" ? MSG_TYPE_DELETED : failureText(f.kind);
    setAlert(text);
    const field = itemFieldFor(f.kind, input, trip);
    if (field !== null) {
      setErrors({ [field]: text });
      focusField(elementIdFor(field, form));
    }
  }

  // A failure that has no field of its own: shown in the slot (an expired sign-in says to sign in again and try again).
  function showFailure(f: Failure) {
    setAlert(sessionText(f) ?? failureText(f.kind));
  }

  // Resolves undefined when the dialog went away meanwhile or access changed (the dialog stays as it is, with the
  // handler's message in the slot, and the caller does nothing more).
  async function call(action: ItemAction, text: string): Promise<Exclude<ItemOutcome, AccessChanged> | undefined> {
    busyRef.current = true;
    clearSay();
    setBusyText(text);
    setAlert("");
    setErrors({});
    setRefused(null);
    let r: ItemOutcome;
    try {
      r = await onSubmit(action);
    } catch {
      r = { kind: "generic" };
    }
    if (!mountedRef.current) {
      return undefined;
    }
    busyRef.current = false;
    setBusyText("");
    if (isAccessChanged(r)) {
      setAlert(r.message);
      return undefined;
    }
    return r;
  }

  function remember(current: Item | null) {
    if (current !== null) {
      newerRef.current = current;
      setNewer(current);
    }
  }

  function showView(next: "conflict" | "deleteConflict", current: Item | null) {
    remember(current);
    setShown(current);
    setConflictSeq((n) => n + 1);
    clearSay();
    setView(next);
  }

  function markGone() {
    goneRef.current = true;
    setRecordGone(true);
    setShown(null);
    setConflictSeq((n) => n + 1);
    clearSay();
    setView("deleted");
  }

  // Create, or an edit against the newest version this dialog has seen; once the record is known gone, always a create.
  async function save(input: ItemInput) {
    const base = newerRef.current ?? item;
    const leaving = view !== "form";
    const create = goneRef.current || base === undefined;
    const r = await call(create ? { kind: "create", input } : { kind: "edit", item: base, input }, "Saving…");
    if (r === undefined) {
      return;
    }
    if (r.kind === "ok") {
      let message = addedText(input.title);
      if (goneRef.current) {
        message = addedAgainText(input.title);
      } else if (editing) {
        message = savedText(input.title);
      }
      onClose({ message, refresh: true });
      return;
    }
    if (!isFailure(r)) {
      return;
    }
    if (r.kind === "version_conflict" && !create) {
      showView("conflict", asItem(r.current));
      return;
    }
    if (r.kind === "item_gone" && !create) {
      markGone();
      return;
    }
    if (!isSessionFailure(r)) {
      flushSync(() => setView("form"));
    }
    takeFailure(r, input);
    if (leaving && !isSessionFailure(r) && r.kind !== "item_in_choice" && itemFieldFor(r.kind, input, trip) === null) {
      titleRef.current?.focus();
    }
  }

  // Refetches the item to learn its version. "gone" when it is no longer there; undefined on a failure (shown in the
  // slot, the current view stays up with the input intact).
  async function reloadNewer(): Promise<Item | "gone" | undefined> {
    if (item === undefined) {
      return undefined;
    }
    const r = await call({ kind: "reload", item: newerRef.current ?? item }, "Reloading…");
    if (r === undefined) {
      return undefined;
    }
    if (isFailure(r)) {
      showFailure(r);
      return undefined;
    }
    if (r.kind === "gone" || r.item === null) {
      return "gone";
    }
    remember(r.item);
    return r.item;
  }

  async function removeItem(base: Item, afterConflict: boolean) {
    const r = await call({ kind: "delete", item: base }, "Deleting…");
    if (r === undefined) {
      return;
    }
    if (r.kind === "ok") {
      onClose({ message: deletedText(base.title), refresh: true });
      return;
    }
    if (!isFailure(r)) {
      return;
    }
    if (r.kind === "item_gone") {
      onClose({ message: alreadyDeletedText(base.title), refresh: true });
      return;
    }
    if (r.kind === "version_conflict") {
      showView("deleteConflict", asItem(r.current));
      return;
    }
    // A failed Delete anyway goes back to the confirm with the failure shown there.
    if (afterConflict && !isSessionFailure(r)) {
      flushSync(() => setView("delete"));
      cancelDeleteRef.current?.focus();
    }
    showFailure(r);
  }

  async function keepMine() {
    if (busyRef.current || blocked || item === undefined) {
      return;
    }
    if (view === "conflict") {
      if (shown === null) {
        const got = await reloadNewer();
        if (got === undefined) {
          return;
        }
        if (got === "gone") {
          markGone();
          return;
        }
      } else {
        remember(shown);
      }
    }
    await save(inputFromForm(form));
  }

  async function deleteAnyway() {
    if (busyRef.current || blocked || item === undefined) {
      return;
    }
    let base: Item;
    if (shown !== null) {
      base = shown;
    } else {
      const got = await reloadNewer();
      if (got === undefined) {
        return;
      }
      if (got === "gone") {
        onClose({ message: alreadyDeletedText((newerRef.current ?? item).title), refresh: true });
        return;
      }
      base = got;
    }
    remember(base);
    await removeItem(base, true);
  }

  // Use theirs and Keep it send no request (they only drop the person's own edit), so an access change never disables them.
  function takeTheirs() {
    if (busyRef.current || item === undefined) {
      return;
    }
    if (view === "deleted") {
      onClose({ message: deletedBySomeoneText(item.title), refresh: true });
    } else {
      onClose({ message: keptTheirsText((shown ?? newer ?? item).title), refresh: true });
    }
  }

  function keepIt() {
    if (busyRef.current || item === undefined) {
      return;
    }
    onClose({ message: keptText((shown ?? newer ?? item).title), refresh: true });
  }

  function submitForm(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    const found = validateForm(form, trip, types);
    const first = firstErrorField(form, found);
    if (first !== null) {
      setErrors(found);
      setAlert(found[first] ?? "");
      focusField(elementIdFor(first, form));
      return;
    }
    void save(inputFromForm(form));
  }

  function confirmDelete() {
    if (busyRef.current || blocked || item === undefined) {
      return;
    }
    void removeItem(newerRef.current ?? item, false);
  }

  function openDelete() {
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    clearSay();
    flushSync(() => {
      setView("delete");
      setAlert("");
      setErrors({});
    });
    cancelDeleteRef.current?.focus();
  }

  function cancelDelete() {
    if (busyRef.current) {
      return;
    }
    clearSay();
    flushSync(() => {
      setView("form");
      setAlert("");
    });
    openDeleteRef.current?.focus();
  }

  function cancel() {
    if (!busyRef.current) {
      guard.requestClose();
    }
  }

  // Dialog calls this on Escape unconditionally. Nothing happens while a request is in flight or in the choice views;
  // on the delete confirm it is Cancel; in the discard view Keep editing; on the form it asks to close.
  function onEscape() {
    if (busyRef.current || view === "conflict" || view === "deleted" || view === "deleteConflict") {
      return;
    }
    if (view === "delete") {
      cancelDelete();
    } else if (guard.discarding) {
      guard.keepEditing();
    } else {
      guard.requestClose();
    }
  }

  function pickBuiltin(type: Item["type"]) {
    change({ type }, "type");
  }

  const base = newer ?? item;
  const compareRows: CompareRow[] | null = shown === null ? null : itemCompareRows(inputFromForm(form), shown, types);
  const customMissing = form.type === "custom" && !types.some((t) => t.id === form.customTypeId);
  const heading = editing ? "Edit item" : "Add item";

  const alertLine = (
    <>
      <AccessReason text={reason} />
      <p className="hint" role="status">
        {busyText}
      </p>
    </>
  );

  const choiceView = view === "conflict" || view === "deleted";
  const noteParts: string[] = [];
  if (shown !== null) {
    noteParts.push(`The newer version is "${shown.title}", ${dateText(shown)}.`);
  }
  if (dissolve !== null) {
    noteParts.push(dissolve);
  }
  const deleteNote = noteParts.length === 0 ? undefined : noteParts.join(" ");

  return (
    <Dialog
      labelledBy={view === "form" || choiceView ? "item-dlg-h" : "item-del-h"}
      describedBy={view === "delete" ? (dissolve === null ? "item-del-p" : "item-del-p item-del-warn") : undefined}
      initialFocus={titleRef}
      onClose={onEscape}
      alertId="item-alert"
      fallbackFocus={access.state === "ok" ? fallbackFocus : (accessFocus ?? fallbackFocus)}
      alertHidden={reason !== null || Object.values(errs).some((m) => m !== undefined)}
      alertUnderHeading={choiceView || view === "deleteConflict"}
      wide={view === "conflict" && compareRows !== null}
    >
      {view === "conflict" || view === "deleted" ? (
        <>
          <h2 id="item-dlg-h">{heading}</h2>
          <ConflictView
            key={`${view}-${conflictSeq}`}
            heading={view === "conflict" ? CONFLICT_HEADING : DELETED_HEADING}
            rows={view === "conflict" ? compareRows : null}
            primaryLabel="Keep mine"
            primaryClass="primary"
            secondaryLabel="Use theirs"
            blocked={blocked}
            secondaryBlocked={busyText !== ""}
            describedBy={reason === null ? undefined : "item-alert"}
            onPrimary={() => void keepMine()}
            onSecondary={takeTheirs}
            status={alertLine}
          />
        </>
      ) : view === "deleteConflict" ? (
        <>
          <h2 id="item-del-h">{`Delete ${base?.title ?? "this item"}?`}</h2>
          <ConflictView
            key={`deleteConflict-${conflictSeq}`}
            heading={CONFLICT_HEADING}
            rows={null}
            note={deleteNote}
            primaryLabel="Delete anyway"
            primaryClass="danger"
            secondaryLabel="Keep it"
            blocked={blocked}
            secondaryBlocked={busyText !== ""}
            describedBy={reason === null ? undefined : "item-alert"}
            onPrimary={() => void deleteAnyway()}
            onSecondary={keepIt}
            status={alertLine}
          />
        </>
      ) : view === "form" ? (
        <form noValidate onSubmit={submitForm}>
          <h2 id="item-dlg-h">{heading}</h2>
          {recordGone && <p className="hint">{MSG_GONE_CUE}</p>}
          {hintTitles !== null && (
            <p className="inchoice" id={CHOICE_HINT_ID}>
              {inChoiceHintText(hintTitles)}
            </p>
          )}
          <fieldset
            className="pickgroup"
            role="radiogroup"
            {...fieldCtl(errs, "type", FIELD_ID.type, refused)}
            aria-labelledby="item-type-l"
          >
            <legend id="item-type-l">Type</legend>
            <div className="picks">
              {BUILTIN_ORDER.map((t) => (
                <Pick
                  key={t}
                  name="item-type"
                  value={t}
                  checked={form.type === t}
                  label={builtinInfo(t).name}
                  icon={builtinInfo(t).icon}
                  tint={builtinInfo(t).tint}
                  onChange={() => pickBuiltin(t)}
                />
              ))}
              {types.map((t) => {
                const info = customInfo(t);
                return (
                  <Pick
                    key={`c${t.id}`}
                    name="item-type"
                    value={`custom-${t.id}`}
                    checked={form.type === "custom" && form.customTypeId === t.id}
                    label={info.name}
                    icon={info.icon}
                    tint={info.tint}
                    onChange={() => change({ type: "custom", customTypeId: t.id }, "type")}
                  />
                );
              })}
              {customMissing && (
                <Pick
                  name="item-type"
                  value="custom-removed"
                  checked
                  label="Custom (removed)"
                  icon="star"
                  tint={0}
                  onChange={() => undefined}
                />
              )}
            </div>
            <FieldError errs={errs} field="type" id="item-type" />
          </fieldset>
          <InputField
            label="Title"
            field="title"
            id="item-title"
            errs={errs}
            type="text"
            value={form.title}
            onChange={(v) => change({ title: v }, "title")}
            inputRef={titleRef}
          />
          {form.type === "travel" ? (
            <>
              <div className="daterow">
                <InputField
                  label="Departs date"
                  field="start_date"
                  refused={refused}
                  id="item-start-date"
                  errs={errs}
                  type="date"
                  value={form.startDate}
                  onChange={(v) => change({ startDate: v }, "start_date", "end_date")}
                />
                <InputField
                  label="Departs time (optional)"
                  field="start_time"
                  refused={refused}
                  id="item-start-time"
                  errs={errs}
                  type="time"
                  value={form.startTime}
                  onChange={(v) => change({ startTime: v }, "start_time", "end_date")}
                />
              </div>
              <ZoneSelect
                label="Departs time zone"
                field="time_zone"
                id="item-zone"
                errs={errs}
                value={form.timeZone}
                zones={zones}
                onChange={(v) => change({ timeZone: v }, "time_zone", "end_date")}
              />
              <div className="daterow">
                <InputField
                  label="Arrives date (optional)"
                  field="end_date"
                  id="item-end-date"
                  errs={errs}
                  type="date"
                  value={form.endDate}
                  onChange={(v) => change({ endDate: v }, "end_date")}
                />
                <InputField
                  label="Arrives time (optional)"
                  field="end_time"
                  id="item-end-time"
                  errs={errs}
                  type="time"
                  value={form.endTime}
                  onChange={(v) => change({ endTime: v }, "end_time", "start_time", "end_date")}
                />
              </div>
              <ZoneSelect
                label="Arrives time zone"
                field="end_time_zone"
                id="item-end-zone"
                errs={errs}
                value={form.endTimeZone}
                zones={zones}
                onChange={(v) => change({ endTimeZone: v }, "end_time_zone", "end_date")}
              />
            </>
          ) : form.type === "stay" ? (
            <>
              <div className="daterow">
                <InputField
                  label="Check-in date"
                  field="start_date"
                  refused={refused}
                  id="item-start-date"
                  errs={errs}
                  type="date"
                  value={form.startDate}
                  onChange={(v) => change({ startDate: v }, "start_date", "end_date")}
                />
                <InputField
                  label="Check-in time (optional)"
                  field="start_time"
                  refused={refused}
                  id="item-start-time"
                  errs={errs}
                  type="time"
                  value={form.startTime}
                  onChange={(v) => change({ startTime: v }, "start_time")}
                />
              </div>
              <div className="daterow">
                <InputField
                  label="Check-out date"
                  field="end_date"
                  id="item-end-date"
                  errs={errs}
                  type="date"
                  value={form.endDate}
                  onChange={(v) => change({ endDate: v }, "end_date")}
                />
                <InputField
                  label="Check-out time (optional)"
                  field="end_time"
                  id="item-end-time"
                  errs={errs}
                  type="time"
                  value={form.endTime}
                  onChange={(v) => change({ endTime: v }, "end_time")}
                />
              </div>
              <ZoneSelect
                label="Time zone"
                field="time_zone"
                id="item-zone"
                errs={errs}
                value={form.timeZone}
                zones={zones}
                onChange={(v) => change({ timeZone: v }, "time_zone")}
              />
            </>
          ) : (
            <>
              <InputField
                label="Date"
                field="start_date"
                refused={refused}
                id="item-start-date"
                errs={errs}
                type="date"
                value={form.startDate}
                onChange={(v) => change({ startDate: v }, "start_date")}
              />
              <fieldset
                className="pickgroup"
                role="radiogroup"
                id={WHEN_ID}
                aria-invalid={refused === "when" ? true : undefined}
                aria-describedby={refused === "when" ? `${CHOICE_HINT_ID} item-alert` : undefined}
                aria-labelledby="item-when-l"
              >
                <legend id="item-when-l">When</legend>
                <div className="picks">
                  {TIME_MODES.map((m) => (
                    <Pick
                      key={m.mode}
                      name="item-when"
                      value={m.mode}
                      checked={form.timeMode === m.mode}
                      label={m.label}
                      onChange={() => change({ timeMode: m.mode }, "start_time", "end_time", "slot", "time_zone")}
                    />
                  ))}
                </div>
              </fieldset>
              {form.timeMode === "exact" && (
                <>
                  <div className="daterow">
                    <InputField
                      label="Start time"
                      field="start_time"
                      refused={refused}
                      id="item-start-time"
                      errs={errs}
                      type="time"
                      value={form.startTime}
                      onChange={(v) => change({ startTime: v }, "start_time", "end_time")}
                    />
                    <InputField
                      label="End time (optional)"
                      field="end_time"
                      id="item-end-time"
                      errs={errs}
                      type="time"
                      value={form.endTime}
                      onChange={(v) => change({ endTime: v }, "end_time")}
                    />
                  </div>
                  <ZoneSelect
                    label="Time zone"
                    field="time_zone"
                    id="item-zone"
                    errs={errs}
                    value={form.timeZone}
                    zones={zones}
                    onChange={(v) => change({ timeZone: v }, "time_zone")}
                  />
                </>
              )}
              {form.timeMode === "slot" && (
                <fieldset className="pickgroup" role="radiogroup" {...fieldCtl(errs, "slot", FIELD_ID.slot, refused)} aria-labelledby="item-slot-l">
                  <legend id="item-slot-l">Part of day</legend>
                  <div className="picks">
                    {SLOTS.map((s) => (
                      <Pick
                        key={s}
                        name="item-slot"
                        value={s}
                        checked={form.slot === s}
                        label={SLOT_LABEL[s]}
                        onChange={() => change({ slot: s }, "slot")}
                      />
                    ))}
                  </div>
                  <FieldError errs={errs} field="slot" id="item-slot" />
                </fieldset>
              )}
            </>
          )}
          <fieldset className="booking">
            <legend>Booking details</legend>
            <div className="field">
              <label htmlFor="item-detail-confirmationNumber">Confirmation number</label>
              <input
                id="item-detail-confirmationNumber"
                type="text"
                value={form.confirmationNumber}
                aria-invalid={overlongDetail(form)?.key === "confirmationNumber" && errs.details !== undefined ? true : undefined}
                aria-describedby={errs.details === undefined ? undefined : "item-details-err"}
                onChange={(e) => change({ confirmationNumber: e.target.value }, "details")}
              />
            </div>
            <div className="field">
              <label htmlFor="item-detail-address">Address</label>
              <input
                id="item-detail-address"
                type="text"
                value={form.address}
                aria-invalid={overlongDetail(form)?.key === "address" && errs.details !== undefined ? true : undefined}
                aria-describedby={errs.details === undefined ? undefined : "item-details-err"}
                onChange={(e) => change({ address: e.target.value }, "details")}
              />
            </div>
            <InputField
              label="Link"
              field="link"
              id="item-link"
              errs={errs}
              type="url"
              value={form.link}
              onChange={(v) => change({ link: v }, "link")}
            />
            <div className="field">
              <label htmlFor="item-detail-cost">Cost</label>
              <input
                id="item-detail-cost"
                type="text"
                value={form.cost}
                aria-invalid={overlongDetail(form)?.key === "cost" && errs.details !== undefined ? true : undefined}
                aria-describedby={errs.details === undefined ? undefined : "item-details-err"}
                onChange={(e) => change({ cost: e.target.value }, "details")}
              />
            </div>
            <div className="field">
              <label htmlFor="item-detail-notes">Notes</label>
              <textarea
                id="item-detail-notes"
                rows={3}
                value={form.notes}
                aria-invalid={overlongDetail(form)?.key === "notes" && errs.details !== undefined ? true : undefined}
                aria-describedby={errs.details === undefined ? undefined : "item-details-err"}
                onChange={(e) => change({ notes: e.target.value }, "details")}
              />
            </div>
            <p className="fielderr" id="item-details-err">
              {errs.details ?? ""}
            </p>
          </fieldset>
          {alertLine}
          <div className="btns">
            <button className="primary" type="submit" {...writeProps(blocked, reason, "item-alert")}>
              {editing || recordGone ? "Save" : "Add item"}
            </button>
            <button className="secondary" type="button" aria-disabled={busyText !== "" ? "true" : undefined} onClick={cancel}>
              {lost ? "Close" : "Cancel"}
            </button>
          </div>
          {editing && !recordGone && (
            <div className="kdanger">
              <button className="danger" type="button" ref={openDeleteRef} {...writeProps(blocked, reason, "item-alert")} onClick={openDelete}>
                Delete item…
              </button>
            </div>
          )}
          {guard.discarding && <DiscardPrompt onKeepEditing={guard.keepEditing} onDiscard={guard.discard} />}
        </form>
      ) : (
        <>
          <h2 id="item-del-h">{`Delete ${base?.title ?? "this item"}?`}</h2>
          <p id="item-del-p">This removes the plan for everyone on the trip. It can't be undone.</p>
          {dissolve !== null && (
            <p className="hint" id="item-del-warn">
              {dissolve}
            </p>
          )}
          {alertLine}
          <div className="btns">
            <button className="danger" type="button" {...writeProps(blocked, reason, "item-alert")} onClick={confirmDelete}>
              Delete item
            </button>
            <button className="secondary" type="button" ref={cancelDeleteRef} aria-disabled={busyText !== "" ? "true" : undefined} onClick={cancelDelete}>
              Cancel
            </button>
          </div>
        </>
      )}
    </Dialog>
  );
}
