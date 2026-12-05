import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ANNIVERSARY_KIND_ID, OTHER_KINDS_ID, putBirthday } from "./api";
import type { Birthday, Failure, KindWithCount, KindsInfo } from "./api";
import { ONE_OFF_YEAR_TEXT, validateAdd, yearHintText } from "./AddTab";
import { MONTHS } from "./dates";
import { clearEditDraft, loadEditDraft } from "./draft";
import type { EditDraft } from "./draft";
import { KindsFailedAlert, useFailedKindsUi } from "./KindsFailed";
import { failureText } from "./messages";
import { announce } from "./util";

type Errors = ReturnType<typeof validateAdd>;
const NO_ERRORS: Errors = { name: "", month: "", day: "", year: "" };

function staleKindText(name: string): string {
  return `That kind is no longer available. The kind is now ${name}; pick the one you want and save again.`;
}

function formOf(b: Birthday): EditDraft {
  return {
    name: b.name,
    month: b.month,
    day: String(b.day),
    year: b.year === null ? "" : String(b.year),
    kindId: b.kind.id,
    yearly: b.yearly,
  };
}

function same(a: EditDraft, b: EditDraft): boolean {
  return (
    a.name === b.name &&
    a.month === b.month &&
    a.day === b.day &&
    a.year === b.year &&
    a.kindId === b.kindId &&
    a.yearly === b.yearly
  );
}

// The owner's edit form. It reuses the Add validator and its per-field error ids. A dirty edit lives in app-level
// state per birthday id (`edit`, undefined when the form matches the server), mirrored to sessionStorage by the App.
export function EditForm({
  b,
  edit,
  setEdit,
  tag,
  disabled,
  kinds,
  kindsStatus,
  refetchKinds,
  onSaved,
  fail,
}: {
  b: Birthday;
  edit: EditDraft | undefined;
  setEdit: (id: number, d: EditDraft | null) => void;
  tag: string | null;
  disabled: boolean;
  kinds: KindWithCount[];
  kindsStatus: KindsInfo["status"];
  refetchKinds: () => void;
  onSaved: (b: Birthday) => void;
  fail: (f: Failure) => string | null;
}) {
  const [errors, setErrors] = useState<Errors>(NO_ERRORS);
  const [restored, setRestored] = useState(edit !== undefined);
  const [status, setStatus] = useState("");
  const [alert, setAlert] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const storageChecked = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const monthRef = useRef<HTMLSelectElement>(null);
  const dayRef = useRef<HTMLInputElement>(null);
  const yearRef = useRef<HTMLInputElement>(null);
  const kindRef = useRef<HTMLSelectElement>(null);
  const focusKind = useRef(false);

  const server = formOf(b);
  const form = edit ?? server;
  // The form as last rendered: an in-flight save compares it with what it sent, so typing meanwhile is not lost.
  const formRef = useRef(form);
  useEffect(() => {
    formRef.current = form;
  });

  // Other kinds is never offered (the date's own kind stays an option below, even when it is Other kinds).
  const choices = useMemo(() => kinds.filter((k) => k.id !== OTHER_KINDS_ID), [kinds]);
  const kindKnown = form.kindId === b.kind.id || choices.some((k) => k.id === form.kindId);
  const failedUi = useFailedKindsUi(kindsStatus);

  // A restored draft kind that the loaded list does not have goes back to the date's own kind, announced, focus
  // unchanged. It never runs while kinds are loading or failed: the server stays the validator then.
  useEffect(() => {
    if (kindsStatus === "ok" && !kindKnown) {
      const next = { ...formRef.current, kindId: b.kind.id };
      setEdit(b.id, same(next, formOf(b)) ? null : next);
      announce(setStatus, staleKindText(b.kind.name));
    }
  }, [kindsStatus, kindKnown, b, setEdit]);

  // After a reload the draft comes back from sessionStorage, once the signed-in person's tag is known and matches.
  useEffect(() => {
    if (storageChecked.current || tag === null) {
      return;
    }
    storageChecked.current = true;
    if (edit !== undefined) {
      return;
    }
    const stored = loadEditDraft(tag, b.id, server);
    if (stored === null) {
      return;
    }
    if (same(stored, server)) {
      clearEditDraft(b.id);
    } else {
      setEdit(b.id, stored);
      setRestored(true);
    }
  }, [tag, edit, b.id, server, setEdit]);

  function change(patch: Partial<EditDraft>, clear: (keyof Errors)[]) {
    const next = { ...form, ...patch };
    setEdit(b.id, same(next, server) ? null : next);
    setErrors((er) => {
      const out = { ...er };
      for (const k of clear) {
        out[k] = "";
      }
      return out;
    });
    setStatus("");
    setRestored(false);
  }

  function discard() {
    setEdit(b.id, null);
    setRestored(false);
    setErrors(NO_ERRORS);
    setAlert("");
    announce(setStatus, "Unsaved changes discarded.");
    nameRef.current?.focus();
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (savingRef.current || disabled) {
      return;
    }
    setAlert("");
    setStatus("");
    const found = validateAdd(form, form.yearly);
    setErrors(found);
    if (found.name !== "") {
      nameRef.current?.focus();
      return;
    }
    if (found.month !== "") {
      monthRef.current?.focus();
      return;
    }
    if (found.day !== "") {
      dayRef.current?.focus();
      return;
    }
    if (found.year !== "") {
      yearRef.current?.focus();
      return;
    }
    const sent = form;
    const yearText = sent.year.trim();
    savingRef.current = true;
    setSaving(true);
    setStatus("Saving…");
    const res = await putBirthday(b.id, {
      name: form.name.trim(),
      month: form.month,
      day: Number(form.day),
      year: yearText === "" ? null : Number(yearText),
      // An unchanged kind is never sent, so an owner whose kind list failed to load can still save other fields.
      ...(form.kindId === b.kind.id ? {} : { kind_id: form.kindId }),
      yearly: form.yearly,
    });
    savingRef.current = false;
    setSaving(false);
    setStatus("");
    if (res.kind === "ok") {
      // Keep anything typed while the request ran; clear the draft only when the form still equals what was sent.
      if (same(formRef.current, sent) || same(formRef.current, formOf(res.data))) {
        setEdit(b.id, null);
        setRestored(false);
      }
      setErrors(NO_ERRORS);
      onSaved(res.data);
      announce(setStatus, "Saved.");
      return;
    }
    // The typed values stay in the draft on every failure.
    if (res.kind === "invalid_name") {
      setErrors({ ...found, name: failureText(res.kind) });
      nameRef.current?.focus();
    } else if (res.kind === "invalid_date") {
      setErrors({ ...found, day: failureText(res.kind) });
      dayRef.current?.focus();
    } else if (res.kind === "invalid_year") {
      setErrors({ ...found, year: failureText(res.kind) });
      yearRef.current?.focus();
    } else if (res.kind === "invalid_kind_target") {
      // The kind is stale: back to the date's own kind (always an option), kinds refreshed through the App, the user
      // told, never resubmitted.
      setErrors(found);
      const next = { ...formRef.current, kindId: b.kind.id };
      setEdit(b.id, same(next, server) ? null : next);
      setRestored(false);
      refetchKinds();
      setAlert(staleKindText(b.kind.name));
      focusKind.current = true;
      kindRef.current?.focus();
    } else {
      const msg = fail(res);
      if (msg !== null) {
        setAlert(msg);
      }
    }
  }

  // Labelled from the loaded list, else the date's own kind name.
  const kindName = kinds.find((k) => k.id === form.kindId)?.name ?? b.kind.name;

  // A stale-kind rejection moves focus to the Kind select; while it is disabled (first fetch still loading) the focus
  // waits for the render that enables it.
  useEffect(() => {
    const el = kindRef.current;
    if (focusKind.current && el !== null && !el.disabled) {
      focusKind.current = false;
      el.focus();
    }
  });

  return (
    <>
      <form className="detailform editform" onSubmit={(e) => void onSubmit(e)} noValidate aria-label="Edit date">
        <div className="field">
          <label htmlFor="edit-kind">Kind</label>
          <select
            id="edit-kind"
            ref={kindRef}
            value={form.kindId}
            disabled={disabled || (kindsStatus === "loading" && !failedUi)}
            onChange={(e) => change({ kindId: Number(e.target.value) }, [])}
          >
            {kindsStatus === "ok" ? (
              <>
                {choices.map((k) => (
                  <option key={k.id} value={k.id}>
                    {k.name}
                  </option>
                ))}
                {!choices.some((k) => k.id === form.kindId) && <option value={form.kindId}>{kindName}</option>}
              </>
            ) : (
              <option value={form.kindId}>{kindName}</option>
            )}
          </select>
          {failedUi && <KindsFailedAlert onRetry={refetchKinds} />}
        </div>
        <div className="field name">
          <label htmlFor="edit-name">Title</label>
          <input
            id="edit-name"
            type="text"
            maxLength={100}
            autoComplete="off"
            ref={nameRef}
            value={form.name}
            disabled={disabled}
            aria-invalid={errors.name !== "" ? "true" : undefined}
            aria-describedby="edit-name-err"
            onChange={(e) => change({ name: e.target.value }, ["name"])}
          />
          <p className="fielderr" id="edit-name-err">
            {errors.name}
          </p>
        </div>
        <div className="daterow three">
          <div className="field">
            <label htmlFor="edit-month">Month</label>
            <select
              id="edit-month"
              ref={monthRef}
              value={form.month}
              disabled={disabled}
              aria-invalid={errors.month !== "" ? "true" : undefined}
              aria-describedby="edit-month-err"
              onChange={(e) => change({ month: Number(e.target.value) }, ["month", "day"])}
            >
              {MONTHS.map((full, i) => (
                <option key={full} value={i + 1}>
                  {full}
                </option>
              ))}
            </select>
            <p className="fielderr" id="edit-month-err">
              {errors.month}
            </p>
          </div>
          <div className="field">
            <label htmlFor="edit-day">Day</label>
            <input
              id="edit-day"
              type="text"
              inputMode="numeric"
              maxLength={2}
              autoComplete="off"
              ref={dayRef}
              value={form.day}
              disabled={disabled}
              aria-invalid={errors.day !== "" ? "true" : undefined}
              aria-describedby="edit-day-err"
              onChange={(e) => change({ day: e.target.value }, ["day"])}
            />
            <p className="fielderr" id="edit-day-err">
              {errors.day}
            </p>
          </div>
          <div className="field">
            <label htmlFor="edit-year">
              {form.kindId === ANNIVERSARY_KIND_ID ? "Wedding year" : "Year"}
              <span className="sr-only">{form.yearly ? " (optional)" : " (required)"}</span>
            </label>
            <input
              id="edit-year"
              type="text"
              inputMode="numeric"
              maxLength={4}
              autoComplete="off"
              placeholder={form.yearly ? "Optional" : "Required"}
              ref={yearRef}
              value={form.year}
              disabled={disabled}
              aria-required={form.yearly ? undefined : "true"}
              aria-invalid={errors.year !== "" ? "true" : undefined}
              aria-describedby="edit-year-hint edit-year-err"
              onChange={(e) => change({ year: e.target.value }, ["year", "day"])}
            />
            <p className="fielderr" id="edit-year-err">
              {errors.year}
            </p>
          </div>
        </div>
        <p className="hint pull" id="edit-year-hint">
          {yearHintText(form.kindId, form.yearly)}
        </p>
        <label className="check">
          <input
            type="checkbox"
            checked={form.yearly}
            disabled={disabled}
            onChange={(e) => {
              const on = e.target.checked;
              // Turning Repeats on clears only the one-off year message (and its aria-invalid), never moving focus.
              change({ yearly: on }, on && errors.year === ONE_OFF_YEAR_TEXT ? ["year"] : []);
            }}
          />
          Repeats every year
        </label>
        <button className="primary" type="submit" disabled={disabled} aria-disabled={saving ? "true" : undefined}>
          Save
        </button>
      </form>
      <div className="row draftnote" role="status" data-testid="edit-restored">
        {restored && edit !== undefined && (
          <>
            <span>Unsaved changes restored.</span>
            <button className="secondary" type="button" disabled={disabled} onClick={discard}>
              Discard
            </button>
          </>
        )}
      </div>
      <p className="status ok" role="status" data-testid="edit-status">
        {status}
      </p>
      <div role="alert">{alert !== "" && <p className="status err">{alert}</p>}</div>
    </>
  );
}
