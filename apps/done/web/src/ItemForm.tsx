import { useEffect, useRef, useState } from "react";
import type { FocusEvent, FormEvent } from "react";
import type { ColorScheme, Item, ItemInput } from "./api";
import { maxDailyCount, maxDaysTarget, maxWeeklyTotal } from "./caps";
import { CURATED_EMOJI } from "./emoji";
import { draftFromItem, MODE_LABEL, MSG_DAYS, MSG_EMOJI, MSG_GENERIC, MSG_GOAL, MSG_NAME, MSG_TOTAL, toInput, validateDraft, validateField } from "./itemRules";
import type { FormDraft, ItemField } from "./itemRules";
import { TintPicker } from "./TintPicker";

type Errors = Partial<Record<ItemField, string>>;
type EmojiSource = "grid" | "typed";

interface Props {
  initial: Item | null;
  /** The draft is rebuilt from `initial` only when this changes. */
  resetKey: string | number;
  scheme: ColorScheme;
  modeLocked: boolean;
  lockedMode: "once" | "counts" | null;
  lockReason: string;
  serverError: { field: string | null; message: string } | null;
  saving: boolean;
  status: string;
  statusError: boolean;
  onSubmit: (input: ItemInput) => void;
  onCancel: () => void;
  /** Fires on every change the person makes to the draft, never for a reset or a modeLocked adjustment. */
  onDraftChange: () => void;
  /** Fires when, and only when, the modeLocked adjustment resets a "Weekly total" target. */
  onWeeklyTotalReset: () => void;
}

const SERVER_FIELDS: readonly string[] = ["name", "emoji", "color", "mode", "target_kind", "target_value", "daily_goal"];
const ERR_ID: Record<ItemField, string> = {
  name: "item-name-e",
  emoji: "item-emoji-e",
  color: "item-color-e",
  mode: "item-mode-e",
  target_kind: "item-kind-e",
  target_value: "item-target-e",
  daily_goal: "item-goal-e",
};

function sourceFor(emoji: string): EmojiSource {
  return emoji === "" || CURATED_EMOJI.some((c) => c.emoji === emoji) ? "grid" : "typed";
}

function isItemField(f: string | null): f is ItemField {
  return f !== null && SERVER_FIELDS.includes(f);
}

// The form shows a field's own control only for some drafts: the number fields follow the chosen kind.
function controlShown(d: FormDraft, field: ItemField, modeLocked: boolean): boolean {
  switch (field) {
    case "target_value":
      return d.target_kind === "total" || d.target_kind === "days";
    case "daily_goal":
      return d.mode === "counts" && d.target_kind === "days";
    case "mode":
      return !modeLocked;
    default:
      return true;
  }
}

// A server refusal shows the field's client message; fields with none get the generic sentence.
function serverMessage(d: FormDraft, field: ItemField): string {
  switch (field) {
    case "name":
      return MSG_NAME;
    case "emoji":
      return MSG_EMOJI;
    case "target_value":
      return d.target_kind === "total" ? MSG_TOTAL : MSG_DAYS;
    case "daily_goal":
      return MSG_GOAL;
    default:
      return MSG_GENERIC;
  }
}

function focusFirstChecked(group: HTMLElement | null): void {
  const el = group?.querySelector<HTMLInputElement>("input:checked") ?? group?.querySelector<HTMLInputElement>("input");
  el?.focus();
}

function describe(hint: string | null, field: ItemField, errors: Errors): string | undefined {
  const ids = [hint, errors[field] !== undefined ? ERR_ID[field] : null].filter((s): s is string => s !== null);
  return ids.length > 0 ? ids.join(" ") : undefined;
}

export function ItemForm(props: Props) {
  const { initial, resetKey, scheme, modeLocked, lockedMode, lockReason, serverError, saving, status, statusError } = props;
  const { onSubmit, onCancel, onDraftChange, onWeeklyTotalReset } = props;

  const [seenKey, setSeenKey] = useState(resetKey);
  const [draft, setDraft] = useState<FormDraft>(() => draftFromItem(initial));
  const [src, setSrc] = useState<EmojiSource>(() => sourceFor(draftFromItem(initial).emoji));
  const [errors, setErrors] = useState<Errors>({});
  const [alert, setAlert] = useState<string | null>(null);

  // Fields whose error came from the server: a blur must not clear them (only changing the control does).
  const serverFields = useRef(new Set<ItemField>());
  const wasLocked = useRef(false);
  const composing = useRef(false);

  if (resetKey !== seenKey) {
    const fresh = draftFromItem(initial);
    setSeenKey(resetKey);
    setDraft(fresh);
    setSrc(sourceFor(fresh.emoji));
    setErrors({});
    setAlert(null);
    // A rebuilt draft needs the locked-mode adjustment again, and no stale composition or server mark.
    wasLocked.current = false;
    composing.current = false;
    serverFields.current.clear();
  }

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const srcRef = useRef(src);
  srcRef.current = src;
  const pressGuard = useRef(false);
  const formRef = useRef<HTMLFormElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLAnchorElement>(null);
  const alertRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const typedRef = useRef<HTMLInputElement>(null);
  const emojiGroupRef = useRef<HTMLDivElement>(null);
  const colorRef = useRef<HTMLDivElement>(null);
  const modeRef = useRef<HTMLDivElement>(null);
  const kindRef = useRef<HTMLDivElement>(null);
  const targetRef = useRef<HTMLInputElement>(null);
  const goalRef = useRef<HTMLInputElement>(null);

  // The locked mode wins over the draft; a weekly total cannot stay on a once-a-day item.
  const effective: FormDraft = modeLocked && lockedMode !== null ? { ...draft, mode: lockedMode } : draft;
  const effectiveRef = useRef(effective);
  effectiveRef.current = effective;
  const mode = effective.mode === "counts" ? "counts" : "once";
  const typedValue = src === "typed" ? draft.emoji : "";
  const emojiOnTyped = src === "typed" && draft.emoji !== "";

  function focusField(field: ItemField): void {
    switch (field) {
      case "name":
        nameRef.current?.focus();
        return;
      case "emoji":
        if (srcRef.current === "typed" && draftRef.current.emoji !== "") {
          typedRef.current?.focus();
        } else {
          focusFirstChecked(emojiGroupRef.current);
        }
        return;
      case "color":
        focusFirstChecked(colorRef.current);
        return;
      case "mode":
        focusFirstChecked(modeRef.current);
        return;
      case "target_kind":
        focusFirstChecked(kindRef.current);
        return;
      case "target_value":
        targetRef.current?.focus();
        return;
      case "daily_goal":
        goalRef.current?.focus();
        return;
    }
  }

  // modeLocked turning true: set the mode, drop a weekly total, and show any failure inline.
  useEffect(() => {
    if (!modeLocked) {
      wasLocked.current = false;
      return;
    }
    if (wasLocked.current) {
      return;
    }
    wasLocked.current = true;
    const cur = draftRef.current;
    let next = cur;
    if (lockedMode !== null && cur.mode !== lockedMode) {
      next = { ...next, mode: lockedMode };
    }
    const reset = lockedMode === "once" && next.target_kind === "total";
    if (reset) {
      next = { ...next, target_kind: "none", target_value: "" };
    }
    if (next !== cur) {
      setDraft(next);
    }
    if (reset) {
      onWeeklyTotalReset();
    }
    const failure = validateDraft(next);
    if (failure !== null) {
      setErrors((e) => ({ ...e, [failure.field]: failure.message }));
    }
  }, [modeLocked, lockedMode, seenKey]);

  // A server refusal: place it on its control and focus it, or show the form alert.
  useEffect(() => {
    if (serverError === null) {
      setAlert(null);
      return;
    }
    const d = effectiveRef.current;
    const f = serverError.field;
    serverFields.current.clear();
    if (isItemField(f) && controlShown(d, f, modeLocked)) {
      const message = serverMessage(d, f);
      serverFields.current.add(f);
      setAlert(null);
      setErrors((e) => ({ ...e, [f]: message }));
      focusField(f);
      return;
    }
    setAlert(serverError.message);
  }, [serverError]);

  useEffect(() => {
    const el = alertRef.current;
    if (alert !== null && el !== null && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [alert]);

  // The press guard: a pointer going down on Save, Cancel or the Back link outside the form. Cleared by click,
  // pointercancel or the next focus of a field; not by pointerup (on touch the blur comes after it).
  useEffect(() => {
    function isPress(t: EventTarget | null): boolean {
      return t instanceof Element && (saveRef.current?.contains(t) === true || cancelRef.current?.contains(t) === true || t.closest("a.back") !== null);
    }
    function down(e: Event): void {
      if (isPress(e.target)) {
        pressGuard.current = true;
      }
    }
    function clear(): void {
      pressGuard.current = false;
    }
    function focusIn(e: Event): void {
      if (e.target instanceof HTMLInputElement && formRef.current?.contains(e.target) === true) {
        pressGuard.current = false;
      }
    }
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("click", clear, true);
    document.addEventListener("pointercancel", clear, true);
    document.addEventListener("focusin", focusIn, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("click", clear, true);
      document.removeEventListener("pointercancel", clear, true);
      document.removeEventListener("focusin", focusIn, true);
    };
  }, []);

  function update(patch: Partial<FormDraft>, clear: ItemField[]): void {
    setDraft((d) => ({ ...d, ...patch }));
    if (clear.length > 0) {
      for (const f of clear) {
        serverFields.current.delete(f);
      }
      setErrors((e) => {
        const next = { ...e };
        for (const f of clear) {
          delete next[f];
        }
        return next;
      });
    }
    onDraftChange();
  }

  function goingToPress(related: EventTarget | null): boolean {
    if (pressGuard.current) {
      return true;
    }
    return related instanceof Element && (saveRef.current?.contains(related) === true || cancelRef.current?.contains(related) === true || related.closest("a.back") !== null);
  }

  // Blur validation: that field only, never moves focus. `group` is the wrapper whose inside does not count as leaving.
  function blur(field: ItemField, e: FocusEvent<HTMLElement>, group: boolean): void {
    if (composing.current) {
      return;
    }
    const related = e.relatedTarget;
    if (group && related instanceof Node && e.currentTarget.contains(related)) {
      return;
    }
    if (goingToPress(related) || serverFields.current.has(field)) {
      return;
    }
    const message = validateField(effective, field);
    setErrors((prev) => {
      const next = { ...prev };
      if (message === null) {
        delete next[field];
      } else {
        next[field] = message;
      }
      return next;
    });
  }

  function submit(e: FormEvent): void {
    e.preventDefault();
    if (saving) {
      return;
    }
    const failure = validateDraft(effective);
    if (failure !== null) {
      setErrors((prev) => ({ ...prev, [failure.field]: failure.message }));
      focusField(failure.field);
      return;
    }
    setErrors({});
    onSubmit(toInput(effective));
  }

  const compose = {
    onCompositionStart: () => {
      composing.current = true;
    },
    onCompositionEnd: () => {
      composing.current = false;
    },
  };

  const kindOptions: { value: string; label: string }[] =
    mode === "once"
      ? [
          { value: "none", label: "No target" },
          { value: "days", label: "Days a week" },
        ]
      : [
          { value: "none", label: "No target" },
          { value: "total", label: "Weekly total" },
          { value: "days", label: "Days reaching a daily goal" },
        ];

  const targetLabel = effective.target_kind === "total" ? "Weekly total" : "Days a week";
  const targetHint = effective.target_kind === "total" ? `1 to ${maxWeeklyTotal}.` : `1 to ${maxDaysTarget}.`;
  const emojiErr = errors.emoji;

  return (
    <>
      {alert !== null && (
        <div className="alert" role="alert" ref={alertRef}>
          <p>{alert}</p>
        </div>
      )}
      <form className="stack" ref={formRef} onSubmit={submit} noValidate>
        <section className="stack">
          <div className="field">
            <label htmlFor="item-name">Name</label>
            <input
              type="text"
              id="item-name"
              ref={nameRef}
              value={draft.name}
              aria-invalid={errors.name !== undefined ? "true" : undefined}
              aria-describedby={describe("item-name-h", "name", errors)}
              onChange={(e) => update({ name: e.target.value }, ["name"])}
              onBlur={(e) => blur("name", e, false)}
              {...compose}
            />
            <p className="hint" id="item-name-h">
              Up to 60 characters.
            </p>
            {errors.name !== undefined && (
              <p className="fielderr" id={ERR_ID.name}>
                {errors.name}
              </p>
            )}
          </div>

          <fieldset onBlur={(e) => blur("emoji", e, true)}>
            <legend>Emoji</legend>
            <div
              className="emoji-grid"
              role="radiogroup"
              aria-label="Emoji"
              ref={emojiGroupRef}
              aria-invalid={emojiErr !== undefined && !emojiOnTyped ? "true" : undefined}
              aria-describedby={emojiErr !== undefined && !emojiOnTyped ? ERR_ID.emoji : undefined}
            >
              {CURATED_EMOJI.map((c) => {
                const on = src === "grid" && draft.emoji === c.emoji;
                return (
                  <label key={c.emoji} className={on ? "on" : undefined}>
                    <input
                      type="radio"
                      name="item-emoji"
                      aria-label={c.name}
                      checked={on}
                      onChange={() => {
                        setSrc("grid");
                        update({ emoji: c.emoji }, ["emoji"]);
                      }}
                    />
                    <span aria-hidden="true">{c.emoji}</span>
                  </label>
                );
              })}
            </div>
            {emojiErr !== undefined && !emojiOnTyped && (
              <p className="fielderr" id={ERR_ID.emoji}>
                {emojiErr}
              </p>
            )}
            <div className="field">
              <label htmlFor="item-emoji-own">Or type your own</label>
              <input
                type="text"
                id="item-emoji-own"
                ref={typedRef}
                value={typedValue}
                aria-invalid={emojiErr !== undefined && emojiOnTyped ? "true" : undefined}
                aria-describedby={emojiErr !== undefined && emojiOnTyped ? `item-emoji-h ${ERR_ID.emoji}` : "item-emoji-h"}
                onChange={(e) => {
                  setSrc("typed");
                  update({ emoji: e.target.value }, ["emoji"]);
                }}
                {...compose}
              />
              <p className="hint" id="item-emoji-h">
                One emoji only.
              </p>
              {emojiErr !== undefined && emojiOnTyped && (
                <p className="fielderr" id={ERR_ID.emoji}>
                  {emojiErr}
                </p>
              )}
            </div>
          </fieldset>

          <fieldset onBlur={(e) => blur("color", e, true)}>
            <legend>Colour</legend>
            <div ref={colorRef}>
              <TintPicker
                value={Number(draft.color)}
                onChange={(i) => update({ color: String(i) }, ["color"])}
                name="item-color"
                scheme={scheme}
                invalid={errors.color !== undefined}
                describedBy={errors.color !== undefined ? ERR_ID.color : undefined}
              />
            </div>
            {errors.color !== undefined && (
              <p className="fielderr" id={ERR_ID.color}>
                {errors.color}
              </p>
            )}
          </fieldset>

          {modeLocked ? (
            <div className="locked" role="group" aria-label="How it counts" aria-describedby="item-lock-reason">
              <span>
                <strong>How it counts:</strong> {MODE_LABEL[lockedMode ?? mode]}
              </span>
              <span className="hint" id="item-lock-reason">
                {lockReason}
              </span>
            </div>
          ) : (
            <fieldset onBlur={(e) => blur("mode", e, true)}>
              <legend id="item-mode-l">How it counts</legend>
              <div
                className="seg"
                role="radiogroup"
                aria-labelledby="item-mode-l"
                ref={modeRef}
                aria-invalid={errors.mode !== undefined ? "true" : undefined}
                aria-describedby={errors.mode !== undefined ? ERR_ID.mode : undefined}
              >
                {(["once", "counts"] as const).map((m) => (
                  <label key={m} className={mode === m ? "on" : undefined}>
                    <input
                      type="radio"
                      name="item-mode"
                      checked={mode === m}
                      onChange={() =>
                        update(m === "once" && draft.target_kind === "total" ? { mode: m, target_kind: "none", target_value: "" } : { mode: m }, [
                          "mode",
                          "target_kind",
                          "target_value",
                          "daily_goal",
                        ])
                      }
                    />
                    <span>{MODE_LABEL[m]}</span>
                  </label>
                ))}
              </div>
              {errors.mode !== undefined && (
                <p className="fielderr" id={ERR_ID.mode}>
                  {errors.mode}
                </p>
              )}
            </fieldset>
          )}

          <fieldset>
            <legend id="item-kind-l">Weekly target</legend>
            <div
              className="opts"
              role="radiogroup"
              aria-labelledby="item-kind-l"
              ref={kindRef}
              aria-invalid={errors.target_kind !== undefined ? "true" : undefined}
              aria-describedby={errors.target_kind !== undefined ? ERR_ID.target_kind : undefined}
              onBlur={(e) => blur("target_kind", e, true)}
            >
              {kindOptions.map((o) => (
                <label key={o.value}>
                  <input
                    type="radio"
                    name="item-kind"
                    checked={effective.target_kind === o.value}
                    onChange={() => update({ target_kind: o.value, target_value: "" }, ["target_kind", "target_value", "daily_goal"])}
                  />
                  <span>{o.label}</span>
                </label>
              ))}
            </div>
            {errors.target_kind !== undefined && (
              <p className="fielderr" id={ERR_ID.target_kind}>
                {errors.target_kind}
              </p>
            )}
            {controlShown(effective, "target_value", modeLocked) && (
              <div className="field">
                <label htmlFor="item-target">{targetLabel}</label>
                <input
                  type="number"
                  id="item-target"
                  inputMode="numeric"
                  ref={targetRef}
                  value={draft.target_value}
                  aria-invalid={errors.target_value !== undefined ? "true" : undefined}
                  aria-describedby={describe("item-target-h", "target_value", errors)}
                  onChange={(e) => update({ target_value: e.target.value }, ["target_value"])}
                  onBlur={(e) => blur("target_value", e, false)}
                  {...compose}
                />
                <p className="hint" id="item-target-h">
                  {targetHint}
                </p>
                {errors.target_value !== undefined && (
                  <p className="fielderr" id={ERR_ID.target_value}>
                    {errors.target_value}
                  </p>
                )}
              </div>
            )}
            {controlShown(effective, "daily_goal", modeLocked) && (
              <div className="field">
                <label htmlFor="item-goal">Daily goal</label>
                <input
                  type="number"
                  id="item-goal"
                  inputMode="numeric"
                  ref={goalRef}
                  value={draft.daily_goal}
                  aria-invalid={errors.daily_goal !== undefined ? "true" : undefined}
                  aria-describedby={describe("item-goal-h", "daily_goal", errors)}
                  onChange={(e) => update({ daily_goal: e.target.value }, ["daily_goal"])}
                  onBlur={(e) => blur("daily_goal", e, false)}
                  {...compose}
                />
                <p className="hint" id="item-goal-h">
                  {`1 to ${maxDailyCount}.`}
                </p>
                {errors.daily_goal !== undefined && (
                  <p className="fielderr" id={ERR_ID.daily_goal}>
                    {errors.daily_goal}
                  </p>
                )}
              </div>
            )}
          </fieldset>
        </section>
        <div className="actions">
          <button type="submit" className="primary" ref={saveRef} aria-disabled={saving ? "true" : undefined}>
            Save
          </button>
          <a
            className="button secondary"
            href="#/"
            ref={cancelRef}
            onClick={(e) => {
              e.preventDefault();
              onCancel();
            }}
          >
            Cancel
          </a>
        </div>
        <p className={statusError ? "status err" : "status"} role="status">
          {status}
        </p>
      </form>
    </>
  );
}
