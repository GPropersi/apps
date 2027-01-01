import { useEffect, useRef, useState } from "react";
import { OTHER_KINDS_ID, createKind, patchKind } from "./api";
import type { ApiResult, ColorScheme, KindWithCount, KindsInfo, SessionFail } from "./api";
import { KindDeleteDialog, dateCount } from "./KindDeleteDialog";
import type { DeleteOutcome } from "./KindDeleteDialog";
import { KindForm } from "./KindForm";
import { KIND_LIMIT_TEXT, MAX_KINDS } from "./messages";
import type { KindBusy } from "./kindBusy";
import { KindsFailedAlert, useFailedKindsUi } from "./KindsFailed";
import { failureText } from "./messages";

type Field = "gift_ideas" | "notes";
type OpenForm = { type: "add" } | { type: "edit"; id: number };
type Focus = OpenForm | { type: "heading" };

const FIELD_LABEL: Record<Field, string> = { gift_ideas: "Gift ideas", notes: "Notes" };
const OPEN_FORM_FIRST = "Finish or cancel the open form first.";

// Settings > Kinds: one card per selectable kind, with immediate Gift ideas and Notes toggles (one PATCH per change),
// an add form, and an in-place edit form for custom kinds.
export function KindsSettings({
  kindsInfo,
  upsertKind,
  kindBusy,
  scheme,
  onKindChanged,
  onKindDeleted,
  onSessionFailure,
  disabled,
}: {
  kindsInfo: KindsInfo;
  upsertKind: (kind: KindWithCount) => void;
  kindBusy: KindBusy;
  scheme: ColorScheme;
  onKindChanged: () => void;
  onKindDeleted: (id: number) => void;
  onSessionFailure: SessionFail;
  disabled: boolean;
}) {
  const { kinds, status, refetch } = kindsInfo;
  const failedUi = useFailedKindsUi(status);
  const [text, setText] = useState("");
  const [isErr, setIsErr] = useState(false);
  const [form, setForm] = useState<OpenForm | null>(null);
  const formDirty = useRef(false);
  const nameRef = useRef<HTMLInputElement | null>(null);
  const addRef = useRef<HTMLButtonElement | null>(null);
  const editRefs = useRef(new Map<number, HTMLButtonElement>());
  const pendingFocus = useRef<Focus | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const [deleting, setDeleting] = useState<KindWithCount | null>(null);

  // Counts go stale as dates change elsewhere, so refresh once per mount. The cached list shows meanwhile.
  const refetchRef = useRef(refetch);
  useEffect(() => {
    refetchRef.current = refetch;
  });
  useEffect(() => {
    refetchRef.current();
  }, []);

  // Restore focus once the element a closed form returns to is rendered (a new card's Edit appears after its upsert).
  useEffect(() => {
    const want = pendingFocus.current;
    if (want === null) {
      return;
    }
    const el =
      want.type === "heading" ? headingRef.current : want.type === "add" ? addRef.current : (editRefs.current.get(want.id) ?? null);
    if (el !== null) {
      pendingFocus.current = null;
      el.focus();
    }
  });

  function say(msg: string, err: boolean) {
    setIsErr(err);
    setText(msg);
  }

  function closeForm(focus: Focus | null) {
    formDirty.current = false;
    pendingFocus.current = focus;
    setForm(null);
  }

  function openForm(next: OpenForm) {
    if (form !== null) {
      if (formDirty.current) {
        nameRef.current?.focus();
        say(OPEN_FORM_FIRST, false);
        return;
      }
      if (form.type === next.type && (form.type === "add" || (next.type === "edit" && form.id === next.id))) {
        nameRef.current?.focus();
        return;
      }
    }
    formDirty.current = false;
    pendingFocus.current = null;
    say("", false);
    setForm(next);
  }

  async function toggle(kind: KindWithCount, field: Field, value: boolean) {
    if (disabled || kindBusy.has(kind.id)) {
      return;
    }
    kindBusy.begin(kind.id);
    say(`Saving ${kind.name}…`, false);
    const res = await patchKind(kind.id, field === "gift_ideas" ? { gift_ideas: value } : { notes: value });
    kindBusy.end(kind.id);
    if (res.kind === "ok") {
      upsertKind(res.data);
      say(`${FIELD_LABEL[field]} ${value ? "on" : "off"} for ${kind.name}.`, false);
      return;
    }
    // The controlled checkbox still shows the stored value, so a failure needs no explicit revert.
    if (onSessionFailure(res)) {
      setText("");
      return;
    }
    if (res.kind === "kind_not_found" || res.kind === "invalid_kind_target") {
      refetch();
    }
    say(failureText(res.kind), true);
  }

  // The requests update app state themselves, so they still apply if Settings unmounts before the response.
  function addRequest(name: string, tint: number) {
    return createKind(upsertKind, name, tint);
  }

  async function editRequest(id: number, name: string, tint: number): Promise<ApiResult<KindWithCount>> {
    // The form's Save is aria-disabled while the kind is busy; this covers a click that races the render.
    if (kindBusy.has(id)) {
      return { kind: "generic" };
    }
    kindBusy.begin(id);
    const res = await patchKind(id, { name, tint });
    kindBusy.end(id);
    if (res.kind === "ok") {
      upsertKind(res.data);
      onKindChanged();
    }
    return res;
  }

  const shown = kinds.filter((k) => k.id !== OTHER_KINDS_ID);
  const customs = shown.filter((k) => !k.built_in).length;
  const atLimit = customs >= MAX_KINDS;

  // An open edit form whose kind vanished from the list (deleted elsewhere, seen on a refetch) would be orphaned and
  // block Add: close it and say why.
  const editId = form !== null && form.type === "edit" ? form.id : null;
  const editGone = editId !== null && status === "ok" && !shown.some((k) => k.id === editId && !k.built_in);
  // While the delete dialog is open it settles the outcome itself (its response closes both).
  useEffect(() => {
    if (editGone && deleting === null) {
      closeForm({ type: "add" });
      say("That kind was already deleted.", false);
    }
  }, [editGone, deleting]); // closeForm and say only touch refs and state setters

  function onDeleteDone(kind: KindWithCount, outcome: DeleteOutcome) {
    setDeleting(null);
    closeForm({ type: "heading" });
    say(outcome.type === "deleted" ? outcome.text : `${kind.name} was already deleted.`, false);
  }

  return (
    <section aria-labelledby="kd-h">
      <h2 id="kd-h" tabIndex={-1} ref={headingRef}>
        Kinds
      </h2>
      <p className="hint">Birthday and Anniversary are built in. When you send a copy of a date, it keeps its kind if the other person has one with the same name.</p>
      {failedUi && <KindsFailedAlert onRetry={refetch} />}
      {!failedUi && status === "loading" && shown.length === 0 && <p className="hint">Loading kinds…</p>}
      {shown.length > 0 && (
        <ul className="kindlist">
          {shown.map((k) => {
            const guarded = disabled || kindBusy.ids.has(k.id);
            if (form !== null && form.type === "edit" && form.id === k.id && !k.built_in) {
              return (
                <li key={k.id} className="kindcard">
                  <KindForm
                    label={`Edit ${k.name}`}
                    submitLabel="Save"
                    initial={{ name: k.name, tint: k.tint }}
                    scheme={scheme}
                    disabled={guarded}
                    onSessionFailure={onSessionFailure}
                    request={(name, tint) => editRequest(k.id, name, tint)}
                    onSaved={(saved) => {
                      closeForm({ type: "edit", id: k.id });
                      say(`Saved ${saved.name}.`, false);
                    }}
                    onGone={() => {
                      closeForm({ type: "add" });
                      refetch();
                      say("That kind was already deleted.", false);
                    }}
                    onCancel={() => closeForm({ type: "edit", id: k.id })}
                    onDirtyChange={(d) => {
                      formDirty.current = d;
                    }}
                    nameRef={nameRef}
                  />
                  <div className="kdanger">
                    <p className="hint">
                      {k.date_count > 0
                        ? `${dateCount(k.date_count)} use this kind. Deleting it moves them to a kind you pick.`
                        : "No dates use this kind."}
                    </p>
                    <button
                      type="button"
                      className="danger"
                      aria-disabled={guarded ? "true" : undefined}
                      onClick={() => {
                        if (!guarded) {
                          setDeleting(k);
                        }
                      }}
                    >
                      Delete {k.name}…
                    </button>
                  </div>
                </li>
              );
            }
            return (
              <li key={k.id} className="kindcard">
                <div className="khead">
                  <i className={`kdot tint${k.tint}`} aria-hidden="true"></i>
                  <span className="kname">
                    <strong>{k.name}</strong>
                    <span className="meta">{dateCount(k.date_count)}</span>
                  </span>
                  {k.built_in ? (
                    <span className="chip builtin">Built in</span>
                  ) : (
                    <button
                      type="button"
                      className="secondary"
                      aria-label={`Edit ${k.name}`}
                      aria-disabled={guarded ? "true" : undefined}
                      ref={(el) => {
                        if (el === null) {
                          editRefs.current.delete(k.id);
                        } else {
                          editRefs.current.set(k.id, el);
                        }
                      }}
                      onClick={() => {
                        if (!guarded) {
                          openForm({ type: "edit", id: k.id });
                        }
                      }}
                    >
                      Edit
                    </button>
                  )}
                </div>
                <div className="opts">
                  {(["gift_ideas", "notes"] as const).map((f) => (
                    <label key={f} className="check">
                      <input
                        type="checkbox"
                        aria-label={`${FIELD_LABEL[f]} for ${k.name}`}
                        aria-disabled={guarded}
                        checked={k[f]}
                        onChange={(e) => void toggle(k, f, e.target.checked)}
                      />
                      {FIELD_LABEL[f]}
                    </label>
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {form !== null && form.type === "add" && (
        <KindForm
          label="New kind"
          submitLabel="Add kind"
          initial={null}
          scheme={scheme}
          disabled={disabled}
          onSessionFailure={onSessionFailure}
          request={addRequest}
          onSaved={(saved) => {
            closeForm({ type: "edit", id: saved.id });
            say(`Added ${saved.name}.`, false);
          }}
          onCancel={() => closeForm({ type: "add" })}
          onDirtyChange={(d) => {
            formDirty.current = d;
          }}
          nameRef={nameRef}
        />
      )}
      <button
        type="button"
        className="secondary kadd"
        ref={addRef}
        aria-disabled={atLimit || disabled ? "true" : undefined}
        aria-describedby={atLimit ? "kd-limit" : undefined}
        onClick={() => {
          if (!atLimit && !disabled) {
            openForm({ type: "add" });
          }
        }}
      >
        + Add a kind
      </button>
      {atLimit && (
        <p className="hint" id="kd-limit">
          {KIND_LIMIT_TEXT}
        </p>
      )}
      <p className={isErr ? "status err" : "status ok"} role="status" data-testid="kinds-status">
        {text}
      </p>
      {deleting !== null && (
        <KindDeleteDialog
          kind={deleting}
          kinds={kinds}
          refetch={refetch}
          kindBusy={kindBusy}
          onSessionFailure={onSessionFailure}
          disabled={disabled}
          onKindDeleted={onKindDeleted}
          onDone={(o) => onDeleteDone(deleting, o)}
          onCancel={() => setDeleting(null)}
        />
      )}
    </section>
  );
}
