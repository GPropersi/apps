import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent, RefObject } from "react";
import { flushSync } from "react-dom";
import { AccessReason, reasonFor, writeProps } from "./accessUi";
import { asTodo } from "./api";
import type { Failure, Todo, TodoInput, TripView } from "./api";
import { useApi } from "./apiContext";
import { shortLabel } from "./dates";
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
import { focusField } from "./ItemDialog";
import {
  addedAgainText,
  addedText,
  alreadyDeletedText,
  deletedText,
  failureText,
  isSessionFailure,
  keptText,
  keptTheirsText,
  MSG_TODO_ANCHOR_GONE,
  MSG_TODO_GONE_CUE,
  noLongerMemberText,
  savedText,
  sessionText,
  TODO_DELETED_HEADING,
  TODO_DELETED_INSTRUCTION,
} from "./messages";
import { useMessages } from "./messageStore";
import {
  dirtyTodoValues,
  effectivePlan,
  emptyTodoForm,
  firstTodoError,
  formFromTodo,
  personName,
  planOptions,
  TODO_ACCESS,
  todoCompareRows,
  todoFieldFor,
  todoInputFromForm,
  validateTodoForm,
} from "./todoForm";
import type { TodoErrors, TodoField, TodoForm } from "./todoForm";
import { isAccessChanged, useTripAccess } from "./tripAccess";
import type { AccessChanged } from "./tripAccess";
import type { TodoAction, TodoOutcome } from "./useTodoWrites";

// How the dialog closed: the page message to post. Undefined means it closed without doing anything (Cancel, Discard).
export type TodoResult = { message: string; refresh: boolean };

function isFailure(r: Exclude<TodoOutcome, AccessChanged>): r is Failure {
  return r.kind !== "ok" && r.kind !== "gone";
}

type View = "form" | "delete" | "conflict" | "deleted" | "deleteConflict";

const FIELD_ID: Record<TodoField, string> = {
  title: "todo-title",
  start: "todo-start",
  due: "todo-due",
  plan: "todo-plan",
  who: "todo-who",
};

function fieldCtl(errs: TodoErrors, field: TodoField) {
  const id = FIELD_ID[field];
  return {
    id,
    "aria-invalid": errs[field] === undefined ? undefined : (true as const),
    "aria-describedby": errs[field] === undefined ? undefined : `${id}-err`,
  };
}

function FieldError({ errs, field }: { errs: TodoErrors; field: TodoField }) {
  return (
    <p className="fielderr" id={`${FIELD_ID[field]}-err`}>
      {errs[field] ?? ""}
    </p>
  );
}

export function TodoDialog({
  view: tripView,
  todo,
  today,
  onSubmit,
  onClose,
  onRefetch,
  fallbackFocus,
  accessFocus,
}: {
  // The held view: it changes while the dialog is open (a refetch after a failure), so the choices follow it.
  view: TripView;
  // Absent for add.
  todo?: Todo;
  // The browser's local date: a new to-do starts today.
  today: string;
  fallbackFocus?: RefObject<HTMLElement | null>;
  accessFocus?: RefObject<HTMLElement | null>;
  onSubmit: (action: TodoAction) => Promise<TodoOutcome>;
  onClose: (result?: TodoResult) => void;
  // Asks the page for a silent refetch of the view (it keeps the held view fresh; nothing is announced).
  onRefetch: () => void;
}) {
  const { setAlert: setSlotAlert, clearSay } = useMessages();
  const { email } = useApi();
  const trip = tripView.trip;
  const members = tripView.members;
  const editing = todo !== undefined;
  const options = planOptions(tripView.items);
  const [baseline, setBaseline] = useState<TodoForm>(() => (todo === undefined ? emptyTodoForm(today, email) : formFromTodo(todo)));
  const [form, setForm] = useState<TodoForm>(baseline);
  const guard = useDiscardGuard(dirtyTodoValues(baseline, options), dirtyTodoValues(form, options), () => onClose());
  const [view, setView] = useState<View>("form");
  const [newer, setNewer] = useState<Todo | null>(null);
  const newerRef = useRef<Todo | null>(null);
  const [shown, setShown] = useState<Todo | null>(null);
  // Written only on an item_gone answer to an edit; while set, Save adds the to-do again. Reset only by closing.
  const [recordGone, setRecordGone] = useState(false);
  const goneRef = useRef(false);
  const [conflictSeq, setConflictSeq] = useState(0);
  const [errors, setErrors] = useState<TodoErrors>({});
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

  const access = tripAccess.access(tripId, TODO_ACCESS, trip.role);
  const reason = reasonFor(access.state);
  const lost = access.state === "lost";
  let viewInstruction = "";
  if (view === "conflict") {
    viewInstruction = CONFLICT_INSTRUCTION;
  } else if (view === "deleted") {
    viewInstruction = TODO_DELETED_INSTRUCTION;
  } else if (view === "deleteConflict") {
    viewInstruction = DELETE_CONFLICT_INSTRUCTION;
  }
  const alertText = reason ?? (alert !== "" ? alert : viewInstruction);
  const blocked = access.state !== "ok" || busyText !== "";

  useLayoutEffect(() => {
    setSlotAlert(alertText);
  }, [alertText, setSlotAlert]);

  function change(patch: Partial<TodoForm>, ...cleared: TodoField[]) {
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

  function toggleWho(address: string, on: boolean) {
    const key = address.toLowerCase();
    change({ assignees: on ? [...form.assignees.filter((a) => a !== key), key] : form.assignees.filter((a) => a !== key) }, "who");
  }

  function takeFailure(f: Failure) {
    const signIn = sessionText(f);
    if (signIn !== null) {
      setAlert(signIn);
      return;
    }
    if (f.kind === "not_member") {
      const gone = f.emails.map((e) => e.toLowerCase());
      const text = noLongerMemberText(f.emails.map((e) => personName(e, members)));
      const keep = (list: string[]) => list.filter((a) => !gone.includes(a));
      setForm((cur) => ({ ...cur, assignees: keep(cur.assignees) }));
      setBaseline((cur) => ({ ...cur, assignees: keep(cur.assignees) }));
      setAlert(text);
      setErrors({ who: text });
      onRefetch();
      focusField(FIELD_ID.who);
      return;
    }
    if (f.kind === "anchor_gone") {
      setAlert(MSG_TODO_ANCHOR_GONE);
      setForm((cur) => ({ ...cur, plan: "" }));
      setErrors({ plan: MSG_TODO_ANCHOR_GONE });
      onRefetch();
      focusField(FIELD_ID.plan);
      return;
    }
    const text = failureText(f.kind);
    setAlert(text);
    const field = todoFieldFor(f.kind);
    if (field !== null) {
      setErrors({ [field]: text });
      focusField(FIELD_ID[field]);
    }
  }

  function showFailure(f: Failure) {
    setAlert(sessionText(f) ?? failureText(f.kind));
  }

  async function call(action: TodoAction, text: string): Promise<Exclude<TodoOutcome, AccessChanged> | undefined> {
    busyRef.current = true;
    clearSay();
    setBusyText(text);
    setAlert("");
    setErrors({});
    let r: TodoOutcome;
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

  function remember(current: Todo | null) {
    if (current !== null) {
      newerRef.current = current;
      setNewer(current);
    }
  }

  function showView(next: "conflict" | "deleteConflict", current: Todo | null) {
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
  async function save(input: TodoInput) {
    const base = newerRef.current ?? todo;
    const leaving = view !== "form";
    const create = goneRef.current || base === undefined;
    const action: TodoAction = create ? { kind: "create", input, access: TODO_ACCESS } : { kind: "edit", todo: base, input, access: TODO_ACCESS };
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
      showView("conflict", asTodo(r.current));
      return;
    }
    if (r.kind === "item_gone" && !create) {
      markGone();
      return;
    }
    if (!isSessionFailure(r)) {
      flushSync(() => setView("form"));
    }
    takeFailure(r);
    if (leaving && !isSessionFailure(r) && todoFieldFor(r.kind) === null && r.kind !== "not_member") {
      titleRef.current?.focus();
    }
  }

  async function reloadNewer(): Promise<Todo | "gone" | undefined> {
    if (todo === undefined) {
      return undefined;
    }
    const r = await call({ kind: "reload", todo: newerRef.current ?? todo, access: TODO_ACCESS }, "Reloading…");
    if (r === undefined) {
      return undefined;
    }
    if (isFailure(r)) {
      showFailure(r);
      return undefined;
    }
    if (r.kind === "gone" || r.todo === null) {
      return "gone";
    }
    remember(r.todo);
    return r.todo;
  }

  async function removeTodo(base: Todo, afterConflict: boolean) {
    const r = await call({ kind: "delete", todo: base, access: TODO_ACCESS }, "Deleting…");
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
      onClose({ message: failureText("item_gone"), refresh: true });
      return;
    }
    if (r.kind === "version_conflict") {
      showView("deleteConflict", asTodo(r.current));
      return;
    }
    if (afterConflict && !isSessionFailure(r)) {
      flushSync(() => setView("delete"));
      cancelDeleteRef.current?.focus();
    }
    showFailure(r);
  }

  async function keepMine() {
    if (busyRef.current || blocked || todo === undefined) {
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
    await save(todoInputFromForm(form, options));
  }

  async function deleteAnyway() {
    if (busyRef.current || blocked || todo === undefined) {
      return;
    }
    let base: Todo;
    if (shown !== null) {
      base = shown;
    } else {
      const got = await reloadNewer();
      if (got === undefined) {
        return;
      }
      if (got === "gone") {
        onClose({ message: alreadyDeletedText((newerRef.current ?? todo).title), refresh: true });
        return;
      }
      base = got;
    }
    remember(base);
    await removeTodo(base, true);
  }

  // Use theirs and Keep it send no request (they only drop the person's own edit), so an access change never disables them.
  function takeTheirs() {
    if (busyRef.current || todo === undefined) {
      return;
    }
    if (view === "deleted") {
      onClose({ message: alreadyDeletedText(todo.title), refresh: true });
    } else {
      onClose({ message: keptTheirsText((shown ?? newer ?? todo).title), refresh: true });
    }
  }

  function keepIt() {
    if (busyRef.current || todo === undefined) {
      return;
    }
    onClose({ message: keptText((shown ?? newer ?? todo).title), refresh: true });
  }

  function submitForm(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current || blocked || guard.discarding) {
      return;
    }
    const found = validateTodoForm(form);
    const first = firstTodoError(found);
    if (first !== null) {
      setErrors(found);
      setAlert(found[first] ?? "");
      focusField(FIELD_ID[first]);
      return;
    }
    void save(todoInputFromForm(form, options));
  }

  function confirmDelete() {
    if (busyRef.current || blocked || todo === undefined) {
      return;
    }
    void removeTodo(newerRef.current ?? todo, false);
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

  const base = newer ?? todo;
  const plan = effectivePlan(form.plan, options);
  const planDate = options.find((o) => o.value === plan)?.date;
  const compareRows: CompareRow[] | null = shown === null ? null : todoCompareRows(form, shown, options, members, email, tripView.items);
  const heading = editing ? "Edit to-do" : "Add to-do";
  const errs = errors;
  const mine = email === null ? "" : email.toLowerCase();
  const people = [...members].sort((a, b) => Number(b.email.toLowerCase() === mine) - Number(a.email.toLowerCase() === mine));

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
      labelledBy={view === "form" || choiceView ? "todo-dlg-h" : "todo-del-h"}
      describedBy={view === "delete" ? "todo-del-p" : undefined}
      initialFocus={titleRef}
      onClose={onEscape}
      alertId="todo-alert"
      fallbackFocus={access.state === "ok" ? fallbackFocus : (accessFocus ?? fallbackFocus)}
      alertHidden={reason !== null || Object.values(errs).some((m) => m !== undefined)}
      alertUnderHeading={choiceView || view === "deleteConflict"}
      wide={view === "conflict" && compareRows !== null}
    >
      {view === "conflict" || view === "deleted" ? (
        <>
          <h2 id="todo-dlg-h">{heading}</h2>
          <ConflictView
            key={`${view}-${conflictSeq}`}
            heading={view === "conflict" ? CONFLICT_HEADING : TODO_DELETED_HEADING}
            rows={view === "conflict" ? compareRows : null}
            primaryLabel="Keep mine"
            primaryClass="primary"
            secondaryLabel="Use theirs"
            blocked={blocked}
            secondaryBlocked={busyText !== ""}
            describedBy={reason === null ? undefined : "todo-alert"}
            onPrimary={() => void keepMine()}
            onSecondary={takeTheirs}
            status={alertLine}
          />
        </>
      ) : view === "deleteConflict" ? (
        <>
          <h2 id="todo-del-h">{`Delete ${base?.title ?? "this to-do"}?`}</h2>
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
            describedBy={reason === null ? undefined : "todo-alert"}
            onPrimary={() => void deleteAnyway()}
            onSecondary={keepIt}
            status={alertLine}
          />
        </>
      ) : view === "form" ? (
        <form noValidate onSubmit={submitForm}>
          <h2 id="todo-dlg-h">{heading}</h2>
          {recordGone && <p className="hint">{MSG_TODO_GONE_CUE}</p>}
          <div className="field">
            <label htmlFor="todo-title">What needs doing</label>
            <input
              {...fieldCtl(errs, "title")}
              ref={titleRef}
              type="text"
              value={form.title}
              onChange={(e) => change({ title: e.target.value }, "title")}
            />
            <FieldError errs={errs} field="title" />
          </div>
          <div className="daterow">
            <div className="field">
              <label htmlFor="todo-start">Start</label>
              <input {...fieldCtl(errs, "start")} type="date" value={form.start} onChange={(e) => change({ start: e.target.value }, "start", "due")} />
              <FieldError errs={errs} field="start" />
            </div>
            <div className="field">
              <label htmlFor="todo-due">Due (optional)</label>
              <input {...fieldCtl(errs, "due")} type="date" value={form.due} onChange={(e) => change({ due: e.target.value }, "due")} />
              <FieldError errs={errs} field="due" />
            </div>
          </div>
          <div className="field">
            <label htmlFor="todo-plan">For which plan (optional)</label>
            <select {...fieldCtl(errs, "plan")} value={plan} onChange={(e) => change({ plan: e.target.value }, "plan")}>
              <option value="">No plan</option>
              {options.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
            {planDate !== undefined && <p className="hint">{`Its date sets when this is due: ${shortLabel(planDate)}.`}</p>}
            <FieldError errs={errs} field="plan" />
          </div>
          <fieldset className="field" id={FIELD_ID.who} aria-describedby={errs.who === undefined ? undefined : `${FIELD_ID.who}-err`}>
            <legend>Who does it</legend>
            <div className="checks">
              {people.map((m) => {
                const key = m.email.toLowerCase();
                return (
                  <label key={key} className="checkopt">
                    <input type="checkbox" checked={form.assignees.includes(key)} onChange={(e) => toggleWho(m.email, e.target.checked)} />
                    {key === mine ? "You" : m.name}
                  </label>
                );
              })}
            </div>
            <p className="hint">Leave everyone unticked for nobody assigned.</p>
            <FieldError errs={errs} field="who" />
          </fieldset>
          {alertLine}
          <div className="btns">
            <button className="primary" type="submit" {...writeProps(blocked, reason, "todo-alert")}>
              {editing || recordGone ? "Save" : "Add to-do"}
            </button>
            <button className="secondary" type="button" aria-disabled={busyText !== "" ? "true" : undefined} onClick={cancel}>
              {lost ? "Close" : "Cancel"}
            </button>
          </div>
          {editing && !recordGone && (
            <div className="kdanger">
              <button className="danger" type="button" ref={openDeleteRef} {...writeProps(blocked, reason, "todo-alert")} onClick={openDelete}>
                Delete to-do…
              </button>
            </div>
          )}
          {guard.discarding && <DiscardPrompt onKeepEditing={guard.keepEditing} onDiscard={guard.discard} />}
        </form>
      ) : (
        <>
          <h2 id="todo-del-h">{`Delete ${base?.title ?? "this to-do"}?`}</h2>
          <p id="todo-del-p">This removes the to-do for everyone on the trip. It can't be undone.</p>
          {alertLine}
          <div className="btns">
            <button className="danger" type="button" {...writeProps(blocked, reason, "todo-alert")} onClick={confirmDelete}>
              Delete to-do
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
