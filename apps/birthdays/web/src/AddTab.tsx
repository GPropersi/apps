import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent, RefObject } from "react";
import { ANNIVERSARY_KIND_ID, BIRTHDAY_KIND_ID, KIND_PILL_MAX, OTHER_KINDS_ID, createKind, postBirthday } from "./api";
import type { Birthday, ColorScheme, KindWithCount, KindsInfo, SessionFail, Settings } from "./api";
import { EMPTY_DRAFT } from "./draft";
import type { Draft } from "./draft";
import { MONTHS, MON, daysInMonth } from "./dates";
import { addedText, hourLabel, noDestination, sentAtText, withDates } from "./format";
import { HourPicker } from "./HourPicker";
import { failureText } from "./messages";
import { BirthdayRow, DestinationNotice } from "./parts";
import type { OpenDetail } from "./parts";
import { KindForm } from "./KindForm";
import { KIND_LIMIT_TEXT, MAX_KINDS } from "./messages";
import { KindsFailedAlert, useFailedKindsUi } from "./KindsFailed";
import { pointerIsFine } from "./route";
import { TimingPicker } from "./TimingPicker";
import { announce } from "./util";

const NO_OFFSETS_TEXT = failureText("invalid_offsets");
export const ONE_OFF_YEAR_TEXT = "A one-off date needs its year.";
// The picker's "+ New kind" choice. It is never stored as the draft's kind: the draft keeps the kind picked before.
const NEW_KIND_VALUE = "new";
const NEW_KIND_OPENED_TEXT = "New kind form opened below.";
const STALE_KIND_TEXT = "That kind is no longer available. The kind is now Birthday; pick the one you want and add again.";

// The hint under the year field; shared with the Detail edit form so the two never drift.
export function yearHintText(kindId: number, yearly: boolean): string {
  if (!yearly) {
    return "A one-off date needs its year. After it passes it moves to Past.";
  }
  if (kindId === BIRTHDAY_KIND_ID) {
    return "Add the year to see how old they're turning.";
  }
  return kindId === ANNIVERSARY_KIND_ID ? "Add the year to count the anniversaries." : "Add the year to count the years.";
}

type Errors = { name: string; month: string; day: string; year: string };
const NO_ERRORS: Errors = { name: "", month: "", day: "", year: "" };

// Validates the Add form; every message is specific to the field (and cleared as it is fixed).
export function validateAdd(d: Pick<Draft, "name" | "month" | "day" | "year">, yearly: boolean): Errors {
  const errors: Errors = { ...NO_ERRORS };
  if (d.name.trim() === "") {
    errors.name = "Enter a title.";
  }
  if (d.month === 0) {
    errors.month = "Pick a month.";
  }
  let year: number | null = null;
  const yearText = d.year.trim();
  if (yearText !== "") {
    if (!/^\d{4}$/.test(yearText) || Number(yearText) < 1900 || Number(yearText) > 2200) {
      errors.year = "Enter a year from 1900 to 2200.";
    } else {
      year = Number(yearText);
    }
  } else if (!yearly) {
    errors.year = ONE_OFF_YEAR_TEXT;
  }
  const dayText = d.day.trim();
  if (!/^\d{1,2}$/.test(dayText) || Number(dayText) < 1) {
    errors.day = "Enter a day.";
  } else {
    const day = Number(dayText);
    if (d.month !== 0) {
      const max = daysInMonth(d.month, year);
      if (day > max) {
        errors.day =
          d.month === 2 && day === 29 && year !== null
            ? `${year} had no February 29.`
            : `${MONTHS[d.month - 1] ?? ""} has ${max} days.`;
      }
    } else if (day > 31) {
      errors.day = "Enter a day from 1 to 31.";
    }
  }
  return errors;
}

export function AddTab({
  disabled,
  draft,
  setDraft,
  settings,
  today,
  recent,
  open,
  kindFilter,
  kinds,
  kindsStatus,
  refetchKinds,
  upsertKind,
  tintScheme,
  onAdded,
  onDefaultOffsets,
  onSessionFailure,
  nameRef,
  autofocusPending,
}: {
  disabled: boolean;
  draft: Draft;
  setDraft: (u: (d: Draft) => Draft) => void;
  settings: Settings | null;
  today: string;
  recent: Birthday[];
  open: OpenDetail;
  kindFilter: ReadonlySet<number>;
  kinds: KindWithCount[];
  kindsStatus: KindsInfo["status"];
  refetchKinds: KindsInfo["refetch"];
  upsertKind: (kind: KindWithCount) => void;
  tintScheme: ColorScheme;
  onAdded: (b: Birthday) => void;
  onDefaultOffsets: (offsets: number[]) => void;
  onSessionFailure: SessionFail;
  nameRef: RefObject<HTMLInputElement | null>;
  autofocusPending: RefObject<boolean>;
}) {
  const [errors, setErrors] = useState<Errors>(NO_ERRORS);
  const [status, setStatus] = useState("");
  const [alert, setAlert] = useState("");
  const [offsetsError, setOffsetsError] = useState("");
  const [hourError, setHourError] = useState("");
  const [advOpen, setAdvOpen] = useState(draft.sendHour !== null);
  const hourSelectRef = useRef<HTMLSelectElement>(null);
  const focusHourPending = useRef(false);
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);
  const monthsRef = useRef<HTMLDivElement>(null);
  const dayRef = useRef<HTMLInputElement>(null);
  const yearRef = useRef<HTMLInputElement>(null);

  const kindGroupRef = useRef<HTMLDivElement>(null);
  const kindSelectRef = useRef<HTMLSelectElement>(null);

  const remind = draft.remind ?? settings?.auto_remind ?? false;
  const pickerValue = draft.offsets ?? settings?.default_offsets ?? [];

  // Other kinds is never offered, even if the API returns it.
  const choices = useMemo(() => kinds.filter((k) => k.id !== OTHER_KINDS_ID), [kinds]);
  const kindKnown = draft.kindId === BIRTHDAY_KIND_ID || choices.some((k) => k.id === draft.kindId);
  const failedUi = useFailedKindsUi(kindsStatus);

  // A restored draft kind that the loaded list does not have goes back to Birthday, announced, focus unchanged. It never
  // runs while kinds are loading or failed: the server stays the validator then.
  useEffect(() => {
    if (kindsStatus === "ok" && !kindKnown) {
      setDraft((d) => ({ ...d, kindId: BIRTHDAY_KIND_ID }));
      announce(setStatus, STALE_KIND_TEXT);
    }
  }, [kindsStatus, kindKnown, setDraft]);

  function focusKind(id: number) {
    const group = kindGroupRef.current;
    if (group !== null) {
      const target =
        group.querySelector<HTMLInputElement>(`input[value="${id}"]`) ??
        group.querySelector<HTMLInputElement>("input:checked") ??
        group.querySelector<HTMLInputElement>("input");
      target?.focus();
      return;
    }
    kindSelectRef.current?.focus();
  }

  // "+ New kind": `draft.kindId` keeps the kind picked before (the "remembered" one), so Cancel only has to close the form
  // and Add date never sees the sentinel. The picker shows the sentinel while the form is open.
  const [newKindOpen, setNewKindOpen] = useState(false);
  const [openWithFocus, setOpenWithFocus] = useState(false);
  const focusNameOnOpen = useRef(false); // set by a click/tap/Space/Enter, cleared by an Arrow key; read when the form opens
  const newKindNameRef = useRef<HTMLInputElement | null>(null);
  const pendingFocus = useRef<{ type: "kind"; id: number } | { type: "picker" } | null>(null);
  const customCount = choices.filter((k) => !k.built_in).length;
  const formAllowed = kindsStatus === "ok";

  function openNewKind() {
    const focus = focusNameOnOpen.current;
    focusNameOnOpen.current = false;
    setOpenWithFocus(focus);
    setNewKindOpen(true);
    if (!focus) {
      announce(setStatus, NEW_KIND_OPENED_TEXT);
    }
  }

  // The "opened below" announcement must not linger once the form is gone.
  function clearOpenedNote() {
    setStatus((s) => (s === NEW_KIND_OPENED_TEXT ? "" : s));
  }

  function pickKind(id: number) {
    focusNameOnOpen.current = false;
    clearOpenedNote();
    setNewKindOpen(false);
    setKind(id);
  }

  function cancelNewKind() {
    pendingFocus.current = { type: "picker" };
    clearOpenedNote();
    setNewKindOpen(false);
  }

  // A kinds list that stops being "ok" takes the picker away: drop the form rather than reviving it blank later.
  useEffect(() => {
    if (!formAllowed && newKindOpen) {
      setNewKindOpen(false);
      setOpenWithFocus(false);
    }
  }, [formAllowed, newKindOpen]);

  // The request applies the new kind to app state itself, so it still lands if the tab is left mid-request.
  function createKindRequest(name: string, tint: number) {
    return createKind(upsertKind, name, tint);
  }

  function onKindCreated(created: KindWithCount) {
    pendingFocus.current = { type: "kind", id: created.id };
    setDraft((d) => ({ ...d, kindId: created.id }));
    clearOpenedNote();
    setNewKindOpen(false);
  }

  function onPickerPointerDown() {
    focusNameOnOpen.current = true;
  }

  function onPickerKeyDown(e: KeyboardEvent<HTMLElement>) {
    // Only Space and Enter mean "go into the form"; any other key (Arrows, Home/End, type-ahead) leaves focus alone.
    focusNameOnOpen.current = e.key === " " || e.key === "Enter";
    if (e.key === "Escape" && newKindOpen) {
      e.preventDefault();
      cancelNewKind();
      return;
    }
    // Enter on a radio would submit the Add form: on the "+ New kind" pill it opens the form instead.
    if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.value === NEW_KIND_VALUE) {
      e.preventDefault();
      if (!newKindOpen) {
        openNewKind();
      }
    }
  }

  // Focus applied after the commit that closes the form: the picker control after Cancel/Escape, the new kind's control
  // (its radio, or the select once the list flipped to select mode) after Create.
  useEffect(() => {
    const want = pendingFocus.current;
    if (want === null || newKindOpen) {
      return;
    }
    if (want.type === "picker") {
      pendingFocus.current = null;
      const sentinel = kindGroupRef.current?.querySelector<HTMLInputElement>(`input[value="${NEW_KIND_VALUE}"]`);
      (sentinel ?? kindSelectRef.current)?.focus();
      return;
    }
    if (!formAllowed || draft.kindId !== want.id) {
      pendingFocus.current = null;
    } else if (choices.some((k) => k.id === want.id)) {
      pendingFocus.current = null;
      focusKind(want.id);
    }
  });

  // First load only: autofocus the name field on a fine pointer (mouse) device; on a phone the person taps it.
  useEffect(() => {
    if (!disabled && autofocusPending.current) {
      autofocusPending.current = false;
      if (pointerIsFine()) {
        nameRef.current?.focus();
      }
    }
  }, [disabled, autofocusPending, nameRef]);

  // After an invalid_hour the disclosure is forced open; focus lands once that commit has rendered it open.
  useEffect(() => {
    if (focusHourPending.current && advOpen && hourSelectRef.current !== null) {
      focusHourPending.current = false;
      hourSelectRef.current.focus();
    }
  });

  // A draft restored after this tab mounted (the draft loads with the session) arrives with its hour already set: open it.
  useEffect(() => {
    if (draft.sendHour !== null) {
      setAdvOpen(true);
    }
  }, [draft.sendHour]);

  function pickHour(hour: number) {
    setDraft((d) => ({ ...d, sendHour: hour }));
    setHourError("");
    announce(setStatus, `Send hour set to ${hourLabel(hour)}.`);
  }

  function resetHour() {
    setDraft((d) => ({ ...d, sendHour: null }));
    setHourError("");
    hourSelectRef.current?.focus();
    announce(setStatus, "Send hour back to default.");
  }

  function focusMonthGroup() {
    const group = monthsRef.current;
    const target = group?.querySelector<HTMLInputElement>("input:checked") ?? group?.querySelector("input");
    target?.focus();
  }

  function focusPicker() {
    // "add-0" is the first checkbox id produced by TimingPicker's id scheme; the two must change together.
    document.getElementById("add-0")?.focus();
  }

  function onNameKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter") {
      return;
    }
    // Enter confirms an IME composition; it must not move focus.
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    e.preventDefault();
    focusMonthGroup();
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (addingRef.current || disabled) {
      return;
    }
    setAlert("");
    setHourError("");
    const found = validateAdd(draft, draft.yearly);
    setErrors(found);
    const emptyPicker = remind && pickerValue.length === 0;
    setOffsetsError(emptyPicker ? NO_OFFSETS_TEXT : "");
    if (found.name !== "") {
      nameRef.current?.focus();
      return;
    }
    if (found.month !== "") {
      focusMonthGroup();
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
    if (emptyPicker) {
      focusPicker();
      return;
    }
    const year = draft.year.trim();
    addingRef.current = true;
    setAdding(true);
    announce(setStatus, "Adding…");
    const res = await postBirthday({
      name: draft.name.trim(),
      month: draft.month,
      day: Number(draft.day),
      ...(year === "" ? {} : { year: Number(year) }),
      offsets: remind ? pickerValue : [],
      kind_id: draft.kindId,
      yearly: draft.yearly,
      ...(remind && draft.sendHour !== null ? { send_hour: draft.sendHour } : {}),
    });
    addingRef.current = false;
    setAdding(false);
    setStatus("");
    if (res.kind === "ok") {
      // The picker keeps the last kind used for the next add; everything else resets (Repeats back on).
      setDraft((d) => ({ ...EMPTY_DRAFT, kindId: d.kindId }));
      setErrors(NO_ERRORS);
      setOffsetsError("");
      setHourError("");
      setAdvOpen(false);
      // The server saved the timing as the new default (non-empty only); adopt its canonical copy locally.
      if (res.data.reminder_offsets.length > 0) {
        onDefaultOffsets(res.data.reminder_offsets);
      }
      onAdded(res.data);
      const hidden = kindFilter.size > 0 && !kindFilter.has(res.data.kind.id);
      announce(setStatus, addedText(res.data, today) + (hidden ? " Hidden by your kind filter." : ""));
      nameRef.current?.focus();
      return;
    }
    // The typed values stay in the draft on every failure.
    if (onSessionFailure(res)) {
      return;
    }
    if (res.kind === "invalid_name") {
      setErrors({ ...found, name: failureText(res.kind) });
      nameRef.current?.focus();
    } else if (res.kind === "invalid_date") {
      setErrors({ ...found, day: failureText(res.kind) });
      dayRef.current?.focus();
    } else if (res.kind === "invalid_year") {
      setErrors({ ...found, year: failureText(res.kind) });
      yearRef.current?.focus();
    } else if (res.kind === "invalid_offsets") {
      setErrors(found);
      setOffsetsError(NO_OFFSETS_TEXT);
      focusPicker();
    } else if (res.kind === "invalid_hour") {
      setErrors(found);
      setHourError(failureText("invalid_hour"));
      focusHourPending.current = true;
      setAdvOpen(true);
    } else if (res.kind === "invalid_kind_target") {
      // The kind is stale: back to Birthday, kinds refreshed through the App, the user told, never resubmitted.
      setErrors(found);
      setDraft((d) => ({ ...d, kindId: BIRTHDAY_KIND_ID }));
      refetchKinds();
      setAlert(STALE_KIND_TEXT);
      focusKind(BIRTHDAY_KIND_ID);
    } else {
      setAlert(failureText(res.kind));
    }
  }

  function field<K extends keyof Draft>(key: K, value: Draft[K], clear: (keyof Errors)[]) {
    setDraft((d) => ({ ...d, [key]: value }));
    setErrors((er) => {
      const next = { ...er };
      for (const k of clear) {
        next[k] = "";
      }
      return next;
    });
  }

  const dest = noDestination(settings);
  const hintIds = dest !== null ? "add-timing-hint add-remind-hint" : "add-timing-hint";
  const anniversary = draft.kindId === ANNIVERSARY_KIND_ID;
  const yearHint = yearHintText(draft.kindId, draft.yearly);
  const kindMode = kindsStatus !== "ok" ? "single" : choices.length <= KIND_PILL_MAX ? "pills" : "select";
  const currentKindName = kinds.find((k) => k.id === draft.kindId)?.name ?? "Current kind";
  const setKind = (id: number) => setDraft((d) => ({ ...d, kindId: id }));
  const formOpen = newKindOpen && formAllowed;
  const newKindForm = formOpen && (
    <div className="newkind-wrap">
      <KindForm
        label="New kind"
        submitLabel="Create"
        initial={null}
        scheme={tintScheme}
        disabled={disabled}
        onSessionFailure={onSessionFailure}
        request={createKindRequest}
        onSaved={onKindCreated}
        onCancel={cancelNewKind}
        nameRef={newKindNameRef}
        autoFocusName={openWithFocus}
        limitText={customCount >= MAX_KINDS ? KIND_LIMIT_TEXT : undefined}
      />
      <p className="hint" id="add-newkind-note">
        Your new kind isn't created yet. Create it or cancel.
      </p>
    </div>
  );

  return (
    <>
      <section className="narrow" aria-labelledby="add-h">
        <h2 id="add-h" data-screen-h tabIndex={-1}>
          Add a date
        </h2>
        <form className="addform" onSubmit={(e) => void onSubmit(e)} noValidate>
          {kindMode === "pills" ? (
            <fieldset>
              <legend>Kind</legend>
              <div className="kinds" ref={kindGroupRef} onPointerDown={onPickerPointerDown} onKeyDown={onPickerKeyDown}>
                {choices.map((k) => (
                  <label key={k.id} className={!formOpen && draft.kindId === k.id ? "on" : undefined}>
                    <input
                      type="radio"
                      name="kind"
                      value={k.id}
                      checked={!formOpen && draft.kindId === k.id}
                      disabled={disabled}
                      onChange={() => pickKind(k.id)}
                    />
                    <span>
                      <i className={`kdot tint${k.tint}`} aria-hidden="true" />
                      {k.name}
                    </span>
                  </label>
                ))}
                <label className={formOpen ? "newkind on" : "newkind"}>
                  <input
                    type="radio"
                    name="kind"
                    value={NEW_KIND_VALUE}
                    checked={formOpen}
                    disabled={disabled}
                    onChange={openNewKind}
                  />
                  <span>+ New kind</span>
                </label>
              </div>
            </fieldset>
          ) : (
            <div className="field" onPointerDown={onPickerPointerDown} onKeyDown={onPickerKeyDown}>
              <label htmlFor="add-kind">Kind</label>
              <select
                id="add-kind"
                ref={kindSelectRef}
                value={formOpen ? NEW_KIND_VALUE : draft.kindId}
                disabled={disabled || (kindsStatus === "loading" && !failedUi)}
                onChange={(e) => (e.target.value === NEW_KIND_VALUE ? openNewKind() : pickKind(Number(e.target.value)))}
              >
                {kindMode === "select" ? (
                  <>
                    {choices.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.name}
                      </option>
                    ))}
                    <option value={NEW_KIND_VALUE}>+ New kind…</option>
                  </>
                ) : (
                  <option value={draft.kindId}>{currentKindName}</option>
                )}
              </select>
              {failedUi && <KindsFailedAlert onRetry={refetchKinds} />}
            </div>
          )}
          {newKindForm}

          <div className="field">
            <label htmlFor="add-name">Title</label>
            <input
              id="add-name"
              type="text"
              maxLength={100}
              autoComplete="off"
              enterKeyHint="next"
              placeholder="Who's celebrating?"
              ref={nameRef}
              value={draft.name}
              disabled={disabled}
              aria-invalid={errors.name !== "" ? "true" : undefined}
              aria-describedby={anniversary ? "add-name-hint add-name-err" : "add-name-err"}
              onChange={(e) => field("name", e.target.value, ["name"])}
              onKeyDown={onNameKeyDown}
            />
            {anniversary && (
              <p className="hint" id="add-name-hint">
                For an anniversary, name both people, e.g. "Mom &amp; Dad".
              </p>
            )}
            <p className="fielderr" id="add-name-err">
              {errors.name}
            </p>
          </div>

          <fieldset aria-describedby="add-month-err">
            <legend>Month</legend>
            <div className="months" ref={monthsRef} data-invalid={errors.month !== "" ? "true" : undefined}>
              {MONTHS.map((full, i) => (
                <label key={full} className={draft.month === i + 1 ? "on" : undefined}>
                  <input
                    type="radio"
                    name="month"
                    value={i + 1}
                    aria-label={full}
                    checked={draft.month === i + 1}
                    disabled={disabled}
                    onChange={() => field("month", i + 1, ["month", "day"])}
                  />
                  <span>{MON[i]}</span>
                </label>
              ))}
            </div>
            <p className="fielderr" id="add-month-err" role="alert">
              {errors.month}
            </p>
          </fieldset>

          <div className="daterow">
            <div className="field">
              <label htmlFor="add-day">Day</label>
              <input
                id="add-day"
                type="text"
                inputMode="numeric"
                maxLength={2}
                autoComplete="off"
                ref={dayRef}
                value={draft.day}
                disabled={disabled}
                aria-invalid={errors.day !== "" ? "true" : undefined}
                aria-describedby="add-day-err"
                onChange={(e) => field("day", e.target.value, ["day"])}
              />
              <p className="fielderr" id="add-day-err">
                {errors.day}
              </p>
            </div>
            <div className="field">
              <label htmlFor="add-year">
                {anniversary ? "Wedding year" : "Year"}
                <span className="sr-only">{draft.yearly ? " (optional)" : " (required)"}</span>
              </label>
              <input
                id="add-year"
                type="text"
                inputMode="numeric"
                maxLength={4}
                autoComplete="off"
                placeholder={draft.yearly ? "Optional" : "Required"}
                ref={yearRef}
                value={draft.year}
                disabled={disabled}
                aria-required={draft.yearly ? undefined : "true"}
                aria-invalid={errors.year !== "" ? "true" : undefined}
                aria-describedby="add-year-hint add-year-err"
                onChange={(e) => field("year", e.target.value, ["year", "day"])}
              />
              <p className="fielderr" id="add-year-err">
                {errors.year}
              </p>
            </div>
          </div>
          <p className="hint pull" id="add-year-hint">
            {yearHint}
          </p>

          <label className="check">
            <input
              type="checkbox"
              checked={draft.yearly}
              disabled={disabled}
              onChange={(e) => {
                const on = e.target.checked;
                setDraft((d) => ({ ...d, yearly: on }));
                if (on) {
                  setErrors((er) => (er.year === ONE_OFF_YEAR_TEXT ? { ...er, year: "" } : er));
                }
              }}
            />
            Repeats every year
          </label>

          <label className="check">
            <input
              type="checkbox"
              checked={remind}
              disabled={disabled}
              aria-describedby={dest !== null ? "add-remind-hint" : undefined}
              onChange={(e) => {
                setDraft((d) => ({ ...d, remind: e.target.checked }));
                if (!e.target.checked) {
                  setOffsetsError("");
                  setHourError("");
                }
              }}
            />
            Remind me
          </label>
          {remind && (
            <>
              <TimingPicker
                idPrefix="add"
                allowEmpty
                legend="When"
                disabled={disabled}
                error={offsetsError}
                describedBy={hintIds}
                value={pickerValue}
                onChange={(next) => {
                  setDraft((d) => ({ ...d, offsets: next }));
                  setOffsetsError("");
                }}
              />
              <p className="hint" id="add-timing-hint">
                {draft.sendHour === null
                  ? `${sentAtText(settings)}. Your choice is kept for next time. A time that has already passed this year starts next year.`
                  : `${sentAtText(settings, draft.sendHour)} for this date only. Your timing choice is kept for next time. A time that has already passed this year starts next year.`}
              </p>
            </>
          )}
          {dest !== null && (
            <div id="add-remind-hint">
              <DestinationNotice kind={dest} />
            </div>
          )}
          {remind && (
            <details
              className="advanced"
              open={advOpen}
              onToggle={(e) => setAdvOpen(e.currentTarget.open)}
              data-testid="add-advanced"
            >
              <summary>
                {draft.sendHour === null ? "Advanced options" : `Advanced options · ${hourLabel(draft.sendHour)}`}
              </summary>
              <HourPicker
                idPrefix="add"
                value={draft.sendHour}
                settings={settings}
                disabled={disabled}
                error={hourError}
                onPick={pickHour}
                onReset={resetHour}
                selectRef={hourSelectRef}
              />
            </details>
          )}

          <button
            className="primary wide"
            type="submit"
            disabled={disabled}
            aria-disabled={adding ? "true" : undefined}
          >
            Add date
          </button>
          <p className="status added" role="status" aria-live="polite" data-testid="add-status">
            {status}
          </p>
          <div role="alert" data-testid="add-alert">
            {alert !== "" && <p className="status err">{alert}</p>}
          </div>
        </form>
      </section>

      {recent.length > 0 && (
        <section className="narrow" aria-labelledby="recent-h">
          <h2 id="recent-h">Added just now</h2>
          <ul className="items">
            {withDates(recent, today).map((d) => (
              <BirthdayRow key={d.b.id} d={d} origin="add" open={open} />
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
