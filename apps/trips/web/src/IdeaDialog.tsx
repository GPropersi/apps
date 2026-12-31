import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, RefObject } from "react";
import { flushSync } from "react-dom";
import { AccessReason, reasonFor, writeProps } from "./accessUi";
import { asIdea } from "./api";
import type { Failure, Idea, IdeaInput, TripView } from "./api";
import { useApi } from "./apiContext";
import { Dialog } from "./Dialog";
import {
  CONFLICT_HEADING,
  CONFLICT_INSTRUCTION,
  ConflictView,
  DELETE_CONFLICT_INSTRUCTION,
  DiscardPrompt,
  useDiscardGuard,
} from "./editing";
import type { CompareRow } from "./editing";
import {
  attachOptions,
  dirtyIdeaValues,
  effectiveAttach,
  emptyIdeaForm,
  firstIdeaError,
  formFromIdea,
  ideaAccessAction,
  ideaCompareRows,
  ideaFieldFor,
  ideaInputFromForm,
  validateIdeaForm,
} from "./ideaForm";
import type { IdeaErrors, IdeaField, IdeaForm } from "./ideaForm";
import { focusField, Pick } from "./ItemDialog";
import {
  addedAgainText,
  addedText,
  deletedText,
  failureText,
  ideaGoneText,
  IDEA_DELETED_HEADING,
  IDEA_DELETED_INSTRUCTION,
  isSessionFailure,
  keptText,
  keptTheirsText,
  MSG_IDEA_DATES_CHANGED,
  MSG_IDEA_GONE_CUE,
  MSG_IDEA_TYPE_DELETED,
  savedText,
  sessionText,
} from "./messages";
import { useMessages } from "./messageStore";
import type { AccessAction } from "./roles";
import { isAccessChanged, useTripAccess } from "./tripAccess";
import type { AccessChanged } from "./tripAccess";
import { builtinInfo, customInfo } from "./typeInfo";

// What the dialog asks the screen to do. Every action names the access action its failures are checked against.
export type IdeaAction =
  | { kind: "create"; input: IdeaInput; access: AccessAction }
  | { kind: "edit"; idea: Idea; input: IdeaInput; access: AccessAction }
  | { kind: "delete"; idea: Idea; access: AccessAction }
  | { kind: "reload"; idea: Idea; access: AccessAction };

export type IdeaOutcome = Failure | { kind: "ok"; idea: Idea | null } | { kind: "gone" } | AccessChanged;

// How the dialog closed: the page message to post. Undefined means it closed without doing anything (Cancel, Discard).
export type IdeaResult = { message: string; refresh: boolean };

function isFailure(r: Exclude<IdeaOutcome, AccessChanged>): r is Failure {
  return r.kind !== "ok" && r.kind !== "gone";
}

type View = "form" | "delete" | "conflict" | "deleted" | "deleteConflict";

const FIELD_ID: Record<IdeaField, string> = { title: "idea-title", type: "idea-type", note: "idea-note", attach: "idea-attach" };
const IDEA_BUILTINS = ["food", "activity", "rest", "explore"] as const;

function fieldCtl(errs: IdeaErrors, field: IdeaField) {
  const id = FIELD_ID[field];
  return {
    id,
    "aria-invalid": errs[field] === undefined ? undefined : (true as const),
    "aria-describedby": errs[field] === undefined ? undefined : `${id}-err`,
  };
}

function FieldError({ errs, field }: { errs: IdeaErrors; field: IdeaField }) {
  return (
    <p className="fielderr" id={`${FIELD_ID[field]}-err`}>
      {errs[field] ?? ""}
    </p>
  );
}

export function IdeaDialog({
  view: tripView,
  idea,
  defaultAttach,
  onSubmit,
  onClose,
  onRefetch,
  fallbackFocus,
  accessFocus,
}: {
  // The held view: it changes while the dialog is open (a refetch after a failure), so the choices follow it.
  view: TripView;
  // Absent for add.
  idea?: Idea;
  // The "Attach to" choice an added idea starts with.
  defaultAttach: string;
  fallbackFocus?: RefObject<HTMLElement | null>;
  accessFocus?: RefObject<HTMLElement | null>;
  onSubmit: (action: IdeaAction) => Promise<IdeaOutcome>;
  onClose: (result?: IdeaResult) => void;
  // Asks the page for a silent refetch of the view (it keeps the held view fresh; nothing is announced).
  onRefetch: () => void;
}) {
  const { setAlert: setSlotAlert, clearSay } = useMessages();
  const { email } = useApi();
  const trip = tripView.trip;
  const types = tripView.types;
  const editing = idea !== undefined;
  // The idea's own out-of-range place stays offered until the server refuses it once (then the Anytime fallback applies).
  const [keepOutside, setKeepOutside] = useState(true);
  const options = attachOptions(tripView, keepOutside ? idea : undefined);
  const [initialForm] = useState(() => (idea === undefined ? emptyIdeaForm(defaultAttach) : formFromIdea(idea)));
  const [form, setForm] = useState<IdeaForm>(initialForm);
  const [initialVec] = useState(() => dirtyIdeaValues(initialForm, options));
  const guard = useDiscardGuard(initialVec, dirtyIdeaValues(form, options), () => onClose());
  const [view, setView] = useState<View>("form");
  const [newer, setNewer] = useState<Idea | null>(null);
  const newerRef = useRef<Idea | null>(null);
  const [shown, setShown] = useState<Idea | null>(null);
  // Written only on an item_gone answer to an edit; while set, Save adds the idea again. Reset only by closing.
  const [recordGone, setRecordGone] = useState(false);
  const goneRef = useRef(false);
  const [conflictSeq, setConflictSeq] = useState(0);
  const [errors, setErrors] = useState<IdeaErrors>({});
  const [alert, setAlert] = useState("");
  const [busyText, setBusyText] = useState("");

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

  // The idea as the held view has it now (its `can_edit` follows a refetch after a role_denied), else the copy taken at open.
  const held = idea === undefined ? undefined : (tripView.ideas.find((i) => i.id === idea.id) ?? idea);
  // Once the record is gone, Save adds a new idea, which anyone on the trip may do.
  const accessAction: AccessAction = recordGone ? "add_idea" : ideaAccessAction(held, email);
  const access = tripAccess.access(tripId, accessAction, trip.role);
  const reason = reasonFor(access.state);
  const lost = access.state === "lost";
  let viewInstruction = "";
  if (view === "conflict") {
    viewInstruction = CONFLICT_INSTRUCTION;
  } else if (view === "deleted") {
    viewInstruction = IDEA_DELETED_INSTRUCTION;
  } else if (view === "deleteConflict") {
    viewInstruction = DELETE_CONFLICT_INSTRUCTION;
  }
  const alertText = reason ?? (alert !== "" ? alert : viewInstruction);
  const blocked = access.state !== "ok" || busyText !== "";

  useLayoutEffect(() => {
    setSlotAlert(alertText);
  }, [alertText, setSlotAlert]);

  function change(patch: Partial<IdeaForm>, ...cleared: IdeaField[]) {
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

  function takeFailure(f: Failure, input: IdeaInput) {
    const signIn = sessionText(f);
    if (signIn !== null) {
      setAlert(signIn);
      return;
    }
    if (f.kind === "invalid_type" && input.type === "custom") {
      // The custom type was deleted under the dialog: drop it, leave no type chosen, and refresh the radios.
      setForm((cur) => ({ ...cur, type: null, customTypeId: null }));
      setAlert(MSG_IDEA_TYPE_DELETED);
      setErrors({ type: MSG_IDEA_TYPE_DELETED });
      onRefetch();
      focusField(FIELD_ID.type);
      return;
    }
    if (f.kind === "outside_trip_dates") {
      setAlert(MSG_IDEA_DATES_CHANGED);
      setKeepOutside(false);
      onRefetch();
      return;
    }
    if (f.kind === "anchor_gone") {
      setAlert(failureText(f.kind));
      setForm((cur) => ({ ...cur, attach: "any" }));
      onRefetch();
      return;
    }
    const text = failureText(f.kind);
    setAlert(text);
    const field = ideaFieldFor(f.kind);
    if (field !== null) {
      setErrors({ [field]: text });
      focusField(FIELD_ID[field]);
    }
  }

  function showFailure(f: Failure) {
    setAlert(sessionText(f) ?? failureText(f.kind));
  }

  async function call(action: IdeaAction, text: string): Promise<Exclude<IdeaOutcome, AccessChanged> | undefined> {
    busyRef.current = true;
    clearSay();
    setBusyText(text);
    setAlert("");
    setErrors({});
    let r: IdeaOutcome;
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

  function remember(current: Idea | null) {
    if (current !== null) {
      newerRef.current = current;
      setNewer(current);
    }
  }

  function showView(next: "conflict" | "deleteConflict", current: Idea | null) {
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
  async function save(input: IdeaInput) {
    const base = newerRef.current ?? idea;
    const leaving = view !== "form";
    const create = goneRef.current || base === undefined;
    const action: IdeaAction = create
      ? { kind: "create", input, access: "add_idea" }
      : { kind: "edit", idea: base, input, access: accessAction };
    const r = await call(action, "Saving…");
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
      showView("conflict", asIdea(r.current));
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
    if (leaving && !isSessionFailure(r) && ideaFieldFor(r.kind) === null) {
      titleRef.current?.focus();
    }
  }

  async function reloadNewer(): Promise<Idea | "gone" | undefined> {
    if (idea === undefined) {
      return undefined;
    }
    const r = await call({ kind: "reload", idea: newerRef.current ?? idea, access: accessAction }, "Reloading…");
    if (r === undefined) {
      return undefined;
    }
    if (isFailure(r)) {
      showFailure(r);
      return undefined;
    }
    if (r.kind === "gone" || r.idea === null) {
      return "gone";
    }
    remember(r.idea);
    return r.idea;
  }

  async function removeIdea(base: Idea, afterConflict: boolean) {
    const r = await call({ kind: "delete", idea: base, access: accessAction }, "Deleting…");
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
      onClose({ message: ideaGoneText(base.title), refresh: true });
      return;
    }
    if (r.kind === "version_conflict") {
      showView("deleteConflict", asIdea(r.current));
      return;
    }
    if (afterConflict && !isSessionFailure(r)) {
      flushSync(() => setView("delete"));
      cancelDeleteRef.current?.focus();
    }
    showFailure(r);
  }

  async function keepMine() {
    if (busyRef.current || blocked || idea === undefined) {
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
    await save(ideaInputFromForm(form, options));
  }

  async function deleteAnyway() {
    if (busyRef.current || blocked || idea === undefined) {
      return;
    }
    let base: Idea;
    if (shown !== null) {
      base = shown;
    } else {
      const got = await reloadNewer();
      if (got === undefined) {
        return;
      }
      if (got === "gone") {
        onClose({ message: ideaGoneText((newerRef.current ?? idea).title), refresh: true });
        return;
      }
      base = got;
    }
    remember(base);
    await removeIdea(base, true);
  }

  // Use theirs and Keep it send no request (they only drop the person's own edit), so an access change never disables them.
  function takeTheirs() {
    if (busyRef.current || idea === undefined) {
      return;
    }
    if (view === "deleted") {
      onClose({ message: ideaGoneText(idea.title), refresh: true });
    } else {
      onClose({ message: keptTheirsText((shown ?? newer ?? idea).title), refresh: true });
    }
  }

  function keepIt() {
    if (busyRef.current || idea === undefined) {
      return;
    }
    onClose({ message: keptText((shown ?? newer ?? idea).title), refresh: true });
  }

  function submitForm(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    const found = validateIdeaForm(form, types);
    const first = firstIdeaError(found);
    if (first !== null) {
      setErrors(found);
      setAlert(found[first] ?? "");
      focusField(FIELD_ID[first]);
      return;
    }
    void save(ideaInputFromForm(form, options));
  }

  function confirmDelete() {
    if (busyRef.current || blocked || idea === undefined) {
      return;
    }
    void removeIdea(newerRef.current ?? idea, false);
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

  const base = newer ?? idea;
  const attach = effectiveAttach(form.attach, options);
  const compareRows: CompareRow[] | null =
    shown === null ? null : ideaCompareRows(ideaInputFromForm(form, options), shown, types, options, attach);
  const customMissing = form.type === "custom" && !types.some((t) => t.id === form.customTypeId);
  const heading = editing ? "Edit idea" : "Add idea";
  const errs = errors;

  const alertLine = (
    <>
      <AccessReason text={reason} />
      <p className="hint" role="status">
        {busyText}
      </p>
    </>
  );

  const choiceView = view === "conflict" || view === "deleted";

  return (
    <Dialog
      labelledBy={view === "form" || choiceView ? "idea-dlg-h" : "idea-del-h"}
      describedBy={view === "delete" ? "idea-del-p" : undefined}
      initialFocus={titleRef}
      onClose={onEscape}
      alertId="idea-alert"
      fallbackFocus={access.state === "ok" ? fallbackFocus : (accessFocus ?? fallbackFocus)}
      alertHidden={reason !== null || Object.values(errs).some((m) => m !== undefined)}
      alertUnderHeading={choiceView || view === "deleteConflict"}
      wide={view === "conflict" && compareRows !== null}
    >
      {view === "conflict" || view === "deleted" ? (
        <>
          <h2 id="idea-dlg-h">{heading}</h2>
          <ConflictView
            key={`${view}-${conflictSeq}`}
            heading={view === "conflict" ? CONFLICT_HEADING : IDEA_DELETED_HEADING}
            rows={view === "conflict" ? compareRows : null}
            primaryLabel="Keep mine"
            primaryClass="primary"
            secondaryLabel="Use theirs"
            blocked={blocked}
            secondaryBlocked={busyText !== ""}
            describedBy={reason === null ? undefined : "idea-alert"}
            onPrimary={() => void keepMine()}
            onSecondary={takeTheirs}
            status={alertLine}
          />
        </>
      ) : view === "deleteConflict" ? (
        <>
          <h2 id="idea-del-h">{`Delete ${base?.title ?? "this idea"}?`}</h2>
          <ConflictView
            key={`deleteConflict-${conflictSeq}`}
            heading={CONFLICT_HEADING}
            rows={null}
            note={shown === null ? undefined : `The newer version is "${shown.title}".`}
            primaryLabel="Delete anyway"
            primaryClass="danger"
            secondaryLabel="Keep it"
            blocked={blocked}
            secondaryBlocked={busyText !== ""}
            describedBy={reason === null ? undefined : "idea-alert"}
            onPrimary={() => void deleteAnyway()}
            onSecondary={keepIt}
            status={alertLine}
          />
        </>
      ) : view === "form" ? (
        <form noValidate onSubmit={submitForm}>
          <h2 id="idea-dlg-h">{heading}</h2>
          {recordGone && <p className="hint">{MSG_IDEA_GONE_CUE}</p>}
          <div className="field">
            <label htmlFor="idea-title">Idea</label>
            <input
              {...fieldCtl(errs, "title")}
              ref={titleRef}
              type="text"
              value={form.title}
              onChange={(e) => change({ title: e.target.value }, "title")}
            />
            <FieldError errs={errs} field="title" />
          </div>
          <fieldset className="pickgroup" role="radiogroup" {...fieldCtl(errs, "type")} aria-labelledby="idea-type-l">
            <legend id="idea-type-l">Type</legend>
            <div className="picks">
              {IDEA_BUILTINS.map((t) => (
                <Pick
                  key={t}
                  name="idea-type"
                  value={t}
                  checked={form.type === t}
                  label={builtinInfo(t).name}
                  icon={builtinInfo(t).icon}
                  tint={builtinInfo(t).tint}
                  onChange={() => change({ type: t, customTypeId: null }, "type")}
                />
              ))}
              {types.map((t) => {
                const info = customInfo(t);
                return (
                  <Pick
                    key={`c${t.id}`}
                    name="idea-type"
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
                <Pick name="idea-type" value="custom-removed" checked label="Custom (removed)" icon="star" tint={0} onChange={() => undefined} />
              )}
            </div>
            <FieldError errs={errs} field="type" />
          </fieldset>
          <div className="field">
            <label htmlFor="idea-note">Note (optional)</label>
            <textarea
              {...fieldCtl(errs, "note")}
              rows={3}
              value={form.note}
              onChange={(e) => change({ note: e.target.value }, "note")}
            />
            <FieldError errs={errs} field="note" />
          </div>
          <div className="field">
            <label htmlFor="idea-attach">Attach to</label>
            <select {...fieldCtl(errs, "attach")} value={attach} onChange={(e) => change({ attach: e.target.value }, "attach")}>
              {options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            <FieldError errs={errs} field="attach" />
          </div>
          {alertLine}
          <div className="btns">
            <button className="primary" type="submit" {...writeProps(blocked, reason, "idea-alert")}>
              {editing || recordGone ? "Save" : "Add idea"}
            </button>
            <button className="secondary" type="button" aria-disabled={busyText !== "" ? "true" : undefined} onClick={cancel}>
              {lost ? "Close" : "Cancel"}
            </button>
          </div>
          {editing && !recordGone && idea.can_edit && (
            <div className="kdanger">
              <button className="danger" type="button" ref={openDeleteRef} {...writeProps(blocked, reason, "idea-alert")} onClick={openDelete}>
                Delete idea…
              </button>
            </div>
          )}
          {guard.discarding && <DiscardPrompt onKeepEditing={guard.keepEditing} onDiscard={guard.discard} />}
        </form>
      ) : (
        <>
          <h2 id="idea-del-h">{`Delete ${base?.title ?? "this idea"}?`}</h2>
          <p id="idea-del-p">This removes the idea for everyone on the trip. It can't be undone.</p>
          {alertLine}
          <div className="btns">
            <button className="danger" type="button" {...writeProps(blocked, reason, "idea-alert")} onClick={confirmDelete}>
              Delete idea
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
