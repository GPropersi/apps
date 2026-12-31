import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, RefObject } from "react";
import { flushSync } from "react-dom";
import { AccessReason, reasonFor, writeProps } from "./accessUi";
import { asType } from "./api";
import type { CustomType, Failure, Idea, IdeaRef, Item, ItemRef, TypeInput } from "./api";
import { useScheme } from "./apiContext";
import { plural } from "./dates";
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
  addedTypeText,
  alreadyDeletedText,
  deletedBySomeoneText,
  deletedTypeText,
  failureText,
  isSessionFailure,
  keptText,
  keptTheirsText,
  MSG_DUPLICATE_TYPE,
  MSG_TYPE_GONE_CUE,
  savedTypeText,
  sessionText,
  typeInUseText,
} from "./messages";
import { useMessages } from "./messageStore";
import { strandRows } from "./TripDialog";
import { isAccessChanged, useTripAccess } from "./tripAccess";
import type { AccessChanged } from "./tripAccess";
import { customInfo, TINT_NAMES } from "./typeInfo";
import { TYPE_ICONS, TypeIcon } from "./TypeIcon";

// What the dialog asks the screen to do. `reload` is the null-`current` lookup: the screen fetches the trip and answers
// with the type that has this id, or "gone" when it is no longer there.
export type TypeAction =
  | { kind: "create"; input: TypeInput }
  | { kind: "edit"; type: CustomType; input: TypeInput }
  | { kind: "delete"; type: CustomType }
  | { kind: "reload"; type: CustomType };

export type TypeOutcome = Failure | { kind: "ok"; type: CustomType | null } | { kind: "gone" } | AccessChanged;

// What the dialog tells the page after an outcome that returns to the list: the message to post once the refetch settled
// and the name for the refresh-failure texts.
export type TypeChange = { message: string; name: string };

// A text the page wants shown in the dialog's slot (a failed or session-failed refetch). A higher `seq` is a newer text.
export type TypeNote = { text: string; seq: number };

function isFailure(r: Exclude<TypeOutcome, AccessChanged>): r is Failure {
  return r.kind !== "ok" && r.kind !== "gone";
}

type View = "list" | "edit" | "delete" | "conflict" | "deleted" | "deleteConflict";

const MAX_NAME = 40;
const MSG_TYPE_NAME = `Enter a name of 1 to ${MAX_NAME} characters.`;
const DEFAULT_FORM: TypeForm = { name: "", icon: "star", tint: 0 };

type TypeForm = { name: string; icon: string; tint: number };

function formOf(t: CustomType | null): TypeForm {
  return t === null ? DEFAULT_FORM : { name: t.name, icon: t.icon, tint: t.tint };
}

function vecOf(f: TypeForm): string[] {
  return [f.name, f.icon, String(f.tint)];
}

function nameLength(name: string): number {
  return Array.from(name.trim()).length;
}

function editButtonId(id: number): string {
  return `type-edit-${id}`;
}

export function TypesDialog({
  tripId,
  types,
  items,
  ideas,
  note,
  onSubmit,
  onChanged,
  onClose,
  fallbackFocus,
  accessFocus,
}: {
  // The trip these types belong to; reported to the access provider while the dialog is open.
  tripId?: number;
  types: CustomType[];
  items: Item[];
  ideas: Idea[];
  note: TypeNote | null;
  fallbackFocus?: RefObject<HTMLElement | null>;
  // Where focus goes instead when the access state is not `ok` (the trip heading: the opener is gone with the role).
  accessFocus?: RefObject<HTMLElement | null>;
  onSubmit: (action: TypeAction) => Promise<TypeOutcome>;
  onChanged: (change: TypeChange) => void;
  onClose: () => void;
}) {
  const scheme = useScheme();
  const tintNames = TINT_NAMES[scheme];
  const { setAlert: setSlotAlert, clearSay } = useMessages();
  const tripAccess = useTripAccess();
  const accessRef = useRef(tripAccess);
  accessRef.current = tripAccess;
  // The access state is the provider's, derived from the role and this dialog's action (no trip id reads `ok`).
  const access = tripAccess.access(tripId ?? null, "edit_plan");
  const reason = reasonFor(access.state);
  const lost = access.state === "lost";
  const [view, setView] = useState<View>("list");
  // The type being edited as it was when the form opened; null for add.
  const [editing, setEditing] = useState<CustomType | null>(null);
  const [form, setForm] = useState<TypeForm>(DEFAULT_FORM);
  const [initialVec, setInitialVec] = useState<string[]>(() => vecOf(DEFAULT_FORM));
  // In `lost` every way out ends the whole dialog (the page then goes back to the trips list), not just the edit view.
  const guard = useDiscardGuard(initialVec, vecOf(form), () => (lost ? onClose() : backToList(editing?.id ?? null)));
  // The newest server record this dialog has seen; Save, Keep mine and Delete anyway send its version. `shown` is the
  // record of the conflict on screen (null when it was unreadable).
  const [newer, setNewer] = useState<CustomType | null>(null);
  const newerRef = useRef<CustomType | null>(null);
  const [shown, setShown] = useState<CustomType | null>(null);
  // Written only on an item_gone answer to an edit; while set, Save adds the type again. Reset by opening a form.
  const [recordGone, setRecordGone] = useState(false);
  const goneRef = useRef(false);
  const [conflictSeq, setConflictSeq] = useState(0);
  const [nameError, setNameError] = useState("");
  const [alert, setAlert] = useState("");
  const [busyText, setBusyText] = useState("");
  const [inUse, setInUse] = useState<{ items: ItemRef[]; ideas: IdeaRef[] } | null>(null);
  const [seenSeq, setSeenSeq] = useState(0);

  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const noteSeqRef = useRef(0);
  const addRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const cancelDeleteRef = useRef<HTMLButtonElement>(null);
  const openDeleteRef = useRef<HTMLButtonElement>(null);
  noteSeqRef.current = note?.seq ?? 0;

  useEffect(() => {
    mountedRef.current = true;
    if (tripId !== undefined) {
      accessRef.current.dialogOpened(tripId);
    }
    return () => {
      mountedRef.current = false;
      if (tripId !== undefined) {
        accessRef.current.dialogClosed(tripId);
      }
    };
  }, []);

  const noteText = note !== null && note.seq > seenSeq ? note.text : "";
  let viewInstruction = "";
  if (view === "conflict") {
    viewInstruction = CONFLICT_INSTRUCTION;
  } else if (view === "deleted") {
    viewInstruction = DELETED_INSTRUCTION;
  } else if (view === "deleteConflict") {
    viewInstruction = DELETE_CONFLICT_INSTRUCTION;
  }
  let alertText = viewInstruction;
  if (reason !== null) {
    alertText = reason;
  } else if (alert !== "") {
    alertText = alert;
  } else if (noteText !== "") {
    alertText = noteText;
  }
  // Every write control disables together; an expired sign-in never disables (a retry may succeed after signing in elsewhere).
  const blocked = access.state !== "ok" || busyText !== "";

  // The one writer of the slot: the access reason, else the local failure, else the page's refresh text, else the
  // view's instruction.
  useLayoutEffect(() => {
    setSlotAlert(alertText);
  }, [alertText, setSlotAlert]);

  // Every view switch and every submit start: the previous outcome text and the page's refresh text are over.
  function leaveView() {
    clearSay();
    setSeenSeq(noteSeqRef.current);
  }

  function focusListTarget(id: number | null) {
    const el = id === null ? null : document.getElementById(editButtonId(id));
    (el ?? addRef.current)?.focus();
  }

  function showList() {
    guard.reset();
    leaveView();
    flushSync(() => {
      setView("list");
      setAlert("");
      setInUse(null);
      setNameError("");
    });
  }

  // Cancel, Discard and Escape from the edit view: back to the list, nothing written.
  function backToList(focusId: number | null) {
    showList();
    focusListTarget(focusId);
  }

  // An outcome that returns to the list and asks the page to refetch: the page patches the held view first, so the
  // type's Edit button exists when focus moves.
  function finish(change: TypeChange, focusId: number | null) {
    showList();
    onChanged(change);
    focusListTarget(focusId);
  }

  function enterEdit(t: CustomType | null) {
    if (busyRef.current || blocked) {
      return;
    }
    const f = formOf(t);
    guard.reset();
    leaveView();
    newerRef.current = null;
    goneRef.current = false;
    flushSync(() => {
      setEditing(t);
      setForm(f);
      setInitialVec(vecOf(f));
      setNewer(null);
      setShown(null);
      setRecordGone(false);
      setNameError("");
      setAlert("");
      setInUse(null);
      setView("edit");
    });
    nameRef.current?.focus();
  }

  function change(patch: Partial<TypeForm>) {
    setForm((f) => ({ ...f, ...patch }));
    if (patch.name !== undefined && nameError !== "") {
      setNameError("");
    }
  }

  function takeFailure(f: Failure) {
    const signIn = sessionText(f);
    if (signIn !== null) {
      setAlert(signIn);
      return;
    }
    if (f.kind === "duplicate_type" || f.kind === "invalid_name") {
      const text = f.kind === "duplicate_type" ? MSG_DUPLICATE_TYPE : MSG_TYPE_NAME;
      setAlert(text);
      setNameError(text);
      nameRef.current?.focus();
      return;
    }
    setAlert(failureText(f.kind));
  }

  // A failure that has no field of its own: shown in the slot (an expired sign-in says to sign in again and try again).
  function showFailure(f: Failure) {
    setAlert(sessionText(f) ?? failureText(f.kind));
  }

  // Resolves undefined when the dialog went away meanwhile or access changed (the dialog stays as it is, with the
  // handler's message in the slot, and the caller does nothing more).
  async function call(action: TypeAction, text: string): Promise<Exclude<TypeOutcome, AccessChanged> | undefined> {
    busyRef.current = true;
    leaveView();
    setBusyText(text);
    setAlert("");
    setNameError("");
    let r: TypeOutcome;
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

  function remember(current: CustomType | null) {
    if (current !== null) {
      newerRef.current = current;
      setNewer(current);
    }
  }

  function showChoice(next: "conflict" | "deleteConflict", current: CustomType | null) {
    remember(current);
    setShown(current);
    setConflictSeq((n) => n + 1);
    leaveView();
    setView(next);
  }

  function markGone() {
    goneRef.current = true;
    setRecordGone(true);
    setShown(null);
    setConflictSeq((n) => n + 1);
    leaveView();
    setView("deleted");
  }

  // Create, or an edit against the newest version this dialog has seen; once the record is known gone, always a create.
  async function save(input: TypeInput) {
    const base = newerRef.current ?? editing;
    const leaving = view !== "edit";
    const create = goneRef.current || base === null;
    const r = await call(create ? { kind: "create", input } : { kind: "edit", type: base, input }, "Saving…");
    if (r === undefined) {
      return;
    }
    if (r.kind === "ok" && r.type !== null) {
      const saved = r.type;
      const message = editing === null || goneRef.current ? addedTypeText(saved.name) : savedTypeText(saved.name);
      finish({ message, name: saved.name }, saved.id);
      return;
    }
    if (!isFailure(r)) {
      return;
    }
    if (r.kind === "version_conflict" && !create) {
      showChoice("conflict", asType(r.current));
      return;
    }
    if (r.kind === "item_gone" && !create) {
      markGone();
      return;
    }
    if (!isSessionFailure(r)) {
      flushSync(() => setView("edit"));
    }
    takeFailure(r);
    if (leaving && !isSessionFailure(r) && r.kind !== "duplicate_type" && r.kind !== "invalid_name") {
      nameRef.current?.focus();
    }
  }

  // Refetches the type to learn its version. "gone" when it is no longer there; undefined on a failure (shown in the
  // slot, the current view stays up with the input intact).
  async function reloadNewer(): Promise<CustomType | "gone" | undefined> {
    const base = newerRef.current ?? editing;
    if (base === null) {
      return undefined;
    }
    const r = await call({ kind: "reload", type: base }, "Reloading…");
    if (r === undefined) {
      return undefined;
    }
    if (isFailure(r)) {
      showFailure(r);
      return undefined;
    }
    if (r.kind === "gone" || r.type === null) {
      return "gone";
    }
    remember(r.type);
    return r.type;
  }

  async function removeType(base: CustomType, afterConflict: boolean) {
    const r = await call({ kind: "delete", type: base }, "Deleting…");
    if (r === undefined) {
      return;
    }
    if (r.kind === "ok") {
      finish({ message: deletedTypeText(base.name), name: base.name }, null);
      return;
    }
    if (!isFailure(r)) {
      return;
    }
    if (r.kind === "item_gone") {
      finish({ message: alreadyDeletedText(base.name), name: base.name }, null);
      return;
    }
    if (r.kind === "version_conflict") {
      showChoice("deleteConflict", asType(r.current));
      return;
    }
    if (r.kind === "type_in_use") {
      flushSync(() => {
        setView("delete");
        setInUse({ items: r.items, ideas: r.ideas });
        setAlert(
          r.items.length + r.ideas.length > 0 ? typeInUseText(r.items.length, r.ideas.length) : failureText("type_in_use"),
        );
      });
      cancelDeleteRef.current?.focus();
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
    if (busyRef.current || blocked || editing === null) {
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
    if (busyRef.current || blocked || editing === null) {
      return;
    }
    let base: CustomType;
    if (shown !== null) {
      base = shown;
    } else {
      const got = await reloadNewer();
      if (got === undefined) {
        return;
      }
      if (got === "gone") {
        const name = (newerRef.current ?? editing).name;
        finish({ message: alreadyDeletedText(name), name }, null);
        return;
      }
      base = got;
    }
    remember(base);
    await removeType(base, true);
  }

  // Use theirs and Keep it send no request (they only drop the person's own edit), so an access change never disables them.
  function takeTheirs() {
    if (busyRef.current || editing === null) {
      return;
    }
    if (view === "deleted") {
      finish({ message: deletedBySomeoneText(editing.name), name: editing.name }, null);
      return;
    }
    const name = (shown ?? newer ?? editing).name;
    finish({ message: keptTheirsText(name), name }, editing.id);
  }

  function keepIt() {
    if (busyRef.current || editing === null) {
      return;
    }
    const name = (shown ?? newer ?? editing).name;
    finish({ message: keptText(name), name }, editing.id);
  }

  function submitForm(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    if (nameLength(form.name) < 1 || nameLength(form.name) > MAX_NAME) {
      setNameError(MSG_TYPE_NAME);
      setAlert(MSG_TYPE_NAME);
      nameRef.current?.focus();
      return;
    }
    void save(inputFromForm(form));
  }

  function confirmDelete() {
    if (busyRef.current || blocked || editing === null || inUse !== null) {
      return;
    }
    void removeType(newerRef.current ?? editing, false);
  }

  function openDelete() {
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    leaveView();
    flushSync(() => {
      setView("delete");
      setAlert("");
      setNameError("");
      setInUse(null);
    });
    cancelDeleteRef.current?.focus();
  }

  function cancelDelete() {
    if (busyRef.current) {
      return;
    }
    leaveView();
    flushSync(() => {
      setView("edit");
      setAlert("");
      setInUse(null);
    });
    openDeleteRef.current?.focus();
  }

  function cancelEdit() {
    if (!busyRef.current) {
      guard.requestClose();
    }
  }

  // Dialog calls this on Escape unconditionally. Nothing happens while a request is in flight or in the choice views;
  // on the list it closes; on the delete confirm it is Cancel; in the discard view Keep editing; on the form it asks to
  // go back.
  function onEscape() {
    if (busyRef.current || view === "conflict" || view === "deleted" || view === "deleteConflict") {
      return;
    }
    if (view === "list") {
      onClose();
    } else if (view === "delete") {
      cancelDelete();
    } else if (guard.discarding) {
      guard.keepEditing();
    } else {
      guard.requestClose();
    }
  }

  function inputFromForm(f: TypeForm): TypeInput {
    return { name: f.name.trim(), icon: f.icon, tint: f.tint };
  }

  const base = newer ?? editing;
  const title = editing === null ? "Add type" : `Edit ${editing.name}`;
  const compareRows: CompareRow[] | null =
    shown === null
      ? null
      : [
          { label: "Name", yours: form.name.trim(), theirs: shown.name },
          { label: "Icon", yours: form.icon, theirs: shown.icon },
          { label: "Colour", yours: tintNames[form.tint] ?? "", theirs: tintNames[shown.tint] ?? "" },
        ];
  const choiceView = view === "conflict" || view === "deleted";

  const alertLine = (
    <>
      <AccessReason text={reason} />
      <p className="hint" role="status">
        {busyText}
      </p>
    </>
  );

  function usesText(t: CustomType): string {
    const n = items.filter((i) => i.type === "custom" && i.custom_type_id === t.id).length;
    const m = ideas.filter((i) => i.type === "custom" && i.custom_type_id === t.id).length;
    if (n === 0 && m === 0) {
      return "No items";
    }
    return [n > 0 ? plural(n, "item", "items") : "", m > 0 ? plural(m, "idea", "ideas") : ""].filter((s) => s !== "").join(", ");
  }

  return (
    <Dialog
      labelledBy={view === "delete" || view === "deleteConflict" ? "types-del-h" : "types-dlg-h"}
      describedBy={view === "delete" ? "types-del-p" : undefined}
      initialFocus={addRef}
      onClose={onEscape}
      alertId="type-alert"
      fallbackFocus={access.state === "ok" ? fallbackFocus : (accessFocus ?? fallbackFocus)}
      alertHidden={reason !== null || (view === "edit" && nameError !== "")}
      alertUnderHeading={choiceView || view === "deleteConflict"}
      wide={view === "conflict" && compareRows !== null}
    >
      {view === "list" ? (
        <>
          <h2 id="types-dlg-h">Types</h2>
          <p className="hint">Your own types for this trip, beside the six built-in ones.</p>
          {types.length === 0 ? (
            <p className="hint">No custom types yet.</p>
          ) : (
            <ul className="typelist">
              {types.map((t) => {
                const info = customInfo(t);
                return (
                  <li key={t.id}>
                    <span className={`pill tint${info.tint}`}>
                      <TypeIcon name={info.icon} />
                      {info.name}
                    </span>
                    <span className="uses">{usesText(t)}</span>
                    <button
                      className="secondary"
                      type="button"
                      id={editButtonId(t.id)}
                      aria-label={`Edit ${t.name}`}
                      {...writeProps(blocked, reason, "type-alert")}
                      onClick={() => enterEdit(t)}
                    >
                      Edit
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {alertLine}
          <div className="btns">
            <button className="primary" type="button" ref={addRef} {...writeProps(blocked, reason, "type-alert")} onClick={() => enterEdit(null)}>
              <TypeIcon name="plus" />
              Add type
            </button>
            <button className="secondary" type="button" onClick={onClose}>
              {lost ? "Close" : "Done"}
            </button>
          </div>
        </>
      ) : choiceView ? (
        <>
          <h2 id="types-dlg-h">{title}</h2>
          <ConflictView
            key={`${view}-${conflictSeq}`}
            heading={view === "conflict" ? CONFLICT_HEADING : DELETED_HEADING}
            rows={view === "conflict" ? compareRows : null}
            primaryLabel="Keep mine"
            primaryClass="primary"
            secondaryLabel="Use theirs"
            blocked={blocked}
            secondaryBlocked={busyText !== ""}
            describedBy={reason === null ? undefined : "type-alert"}
            onPrimary={() => void keepMine()}
            onSecondary={takeTheirs}
            status={alertLine}
          />
        </>
      ) : view === "deleteConflict" ? (
        <>
          <h2 id="types-del-h">{`Delete type ${base?.name ?? "this type"}?`}</h2>
          <ConflictView
            key={`deleteConflict-${conflictSeq}`}
            heading={CONFLICT_HEADING}
            rows={null}
            note={shown === null ? undefined : `The newer version is "${shown.name}".`}
            primaryLabel="Delete anyway"
            primaryClass="danger"
            secondaryLabel="Keep it"
            blocked={blocked}
            secondaryBlocked={busyText !== ""}
            describedBy={reason === null ? undefined : "type-alert"}
            onPrimary={() => void deleteAnyway()}
            onSecondary={keepIt}
            status={alertLine}
          />
        </>
      ) : view === "edit" ? (
        <form noValidate onSubmit={submitForm}>
          <h2 id="types-dlg-h">{title}</h2>
          {recordGone && <p className="hint">{MSG_TYPE_GONE_CUE}</p>}
          <div className="field">
            <label htmlFor="type-name">Name</label>
            <input
              id="type-name"
              ref={nameRef}
              type="text"
              value={form.name}
              aria-invalid={nameError === "" ? undefined : true}
              aria-describedby={nameError === "" ? undefined : "type-name-err"}
              onChange={(e) => change({ name: e.target.value })}
            />
            <p className="fielderr" id="type-name-err">
              {nameError}
            </p>
          </div>
          <fieldset className="pickgroup" role="radiogroup" aria-labelledby="type-icon-l">
            <legend id="type-icon-l">Icon</legend>
            <div className="picks">
              {TYPE_ICONS.map((i) => (
                <label className="pickopt" key={i}>
                  <input type="radio" name="type-icon" value={i} checked={form.icon === i} onChange={() => change({ icon: i })} />
                  <span className="pickface tile">
                    <TypeIcon name={i} />
                    <span className="sr-only">{i}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          <fieldset className="pickgroup swatches" role="radiogroup" aria-labelledby="type-tint-l">
            <legend id="type-tint-l">Colour</legend>
            <div className="picks">
              {tintNames.map((n, i) => (
                <label className="pickopt" key={n}>
                  <input type="radio" name="type-tint" value={String(i)} checked={form.tint === i} onChange={() => change({ tint: i })} />
                  <span className={`pickface tint${i}`}>{n}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <div className="preview">
            <span className="hint">Preview</span>
            <span className={`pill tint${form.tint}`}>
              <TypeIcon name={form.icon} />
              {form.name.trim() === "" ? "Type name" : form.name.trim()}
            </span>
          </div>
          {alertLine}
          <div className="btns">
            <button className="primary" type="submit" {...writeProps(blocked, reason, "type-alert")}>
              Save
            </button>
            <button className="secondary" type="button" aria-disabled={busyText !== "" ? "true" : undefined} onClick={cancelEdit}>
              {lost ? "Close" : "Cancel"}
            </button>
          </div>
          {editing !== null && !recordGone && (
            <div className="kdanger">
              <button className="danger" type="button" ref={openDeleteRef} {...writeProps(blocked, reason, "type-alert")} onClick={openDelete}>
                Delete type…
              </button>
            </div>
          )}
          {guard.discarding && <DiscardPrompt onKeepEditing={guard.keepEditing} onDiscard={guard.discard} />}
        </form>
      ) : (
        <>
          <h2 id="types-del-h">{`Delete type ${base?.name ?? "this type"}?`}</h2>
          <p id="types-del-p">It leaves the legend and the type picker. This can't be undone.</p>
          {inUse !== null && inUse.items.length + inUse.ideas.length > 0 && (
            <ul className="strand" id="type-strand" aria-labelledby="type-alert" tabIndex={0}>
              {strandRows(inUse.items, inUse.ideas).map((r) => (
                <li key={r.key}>{r.text}</li>
              ))}
            </ul>
          )}
          {alertLine}
          <div className="btns">
            <button className="danger" type="button" {...writeProps(blocked || inUse !== null, reason, "type-alert")} onClick={confirmDelete}>
              Delete type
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
