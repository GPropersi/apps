import { useRef, useState } from "react";
import type { Failure, Note } from "./api";
import { failureText } from "./messages";
import { ConfirmPrompt } from "./parts";
import { announce } from "./util";

export const NOTE_MAX = 1000;

export type NoteDraft = { text: string; shared: boolean };
// `{ok: true}` once the request succeeded, a Failure otherwise, null when the click was ignored (a request is in flight).
export type NoteResult = { ok: true } | Failure;

// The saved note, what the textarea and checkbox show, and whether the draft differs from the saved note.
export function noteState(notes: Note[] | undefined, draft: NoteDraft | null) {
  const saved = (notes ?? []).find((n) => n.mine);
  const value: NoteDraft = draft ?? { text: saved?.text ?? "", shared: saved?.shared ?? false };
  const dirty =
    draft !== null &&
    (saved === undefined ? draft.text !== "" : draft.text !== saved.text || draft.shared !== saved.shared);
  return { saved, value, dirty };
}

// "My notes": one note per person per date, private or shared. The draft, the requests and the write counter live in
// Detail; this component only maps a result into its status and focus.
export function NotesSection({
  notes,
  draft,
  kindName,
  kindOn,
  onDraftChange,
  onSave,
  onDelete,
  onDiscard,
  onAskDelete,
  onCancelDelete,
  confirm,
  noteBusy,
  disabled,
  pendingRefresh,
  refreshFailed,
  fail,
}: {
  disabled: boolean;
  notes: Note[] | undefined;
  draft: NoteDraft | null;
  kindName: string;
  kindOn: boolean;
  onDraftChange: (d: NoteDraft) => void;
  onSave: () => Promise<NoteResult | null>;
  onDelete: () => Promise<NoteResult | null>;
  onDiscard: () => void;
  onAskDelete: (el: HTMLElement) => void;
  onCancelDelete: () => void;
  confirm: string | null; // the open confirm's key, or null
  noteBusy: "save" | "delete" | null;
  pendingRefresh: number;
  refreshFailed: boolean;
  fail: (f: Failure) => string | null;
}) {
  const [status, setStatus] = useState("");
  const [err, setErr] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const { saved, value } = noteState(notes, draft);
  const trimmed = value.text.trim();
  const unchanged = saved !== undefined && trimmed === saved.text.trim() && value.shared === saved.shared;
  const reason = trimmed === "" ? "Nothing to save yet." : unchanged ? "No changes to save." : "";
  const others = (notes ?? []).filter((n) => !n.mine);
  const awaiting = notes === undefined && draft === null;
  const failed = refreshFailed || (pendingRefresh === 0 && notes === undefined);
  const busy = noteBusy !== null || disabled; // a request in flight, or a locked/expired session: nothing is sent

  function say(text: string, isErr: boolean) {
    setErr(isErr);
    announce(setStatus, text);
  }

  function change(text: string, shared: boolean) {
    const prev = value.text.length;
    onDraftChange({ text, shared });
    if (text.length === NOTE_MAX && prev < NOTE_MAX) {
      say("Note is at the 1,000 character limit.", false);
    } else {
      setStatus("");
    }
  }

  function show(res: NoteResult | null, okText: string): boolean {
    if (res === null) {
      return false;
    }
    if ("ok" in res) {
      say(okText, false);
      return true;
    }
    const msg = fail(res);
    if (msg === null) {
      return false; // the App banner or the not-found panel already says it
    }
    say(res.kind === "invalid_text" || res.kind === "invalid_shared" ? failureText(res.kind, "note") : msg, true);
    return false;
  }

  async function save() {
    if (busy || reason !== "") {
      return;
    }
    const sharing = value.shared;
    show(await onSave(), sharing ? "Note saved and shared." : "Note saved.");
  }

  async function remove() {
    if (busy) {
      return;
    }
    if (show(await onDelete(), "Note deleted.")) {
      area.current?.focus();
    }
  }

  const heading = (
    <h2 id="nt-h" tabIndex={-1}>
      My notes
    </h2>
  );

  if (awaiting) {
    // Never a clean textarea over a saved note that has not arrived.
    return (
      <section aria-labelledby="nt-h" data-notes="">
        {heading}
        {failed && <p className="hint">Couldn't load your notes.</p>}
      </section>
    );
  }

  return (
    <section aria-labelledby="nt-h" data-notes="">
      {heading}
      {!kindOn && (
        <p className="offnote" role="status">
          Notes are now off for {kindName}. Your unsaved note is kept below until you save or discard it.
        </p>
      )}
      <textarea
        ref={area}
        maxLength={NOTE_MAX}
        rows={5}
        aria-labelledby="nt-h"
        aria-describedby="nt-count"
        placeholder="Add a note. Only you see it unless you share it."
        value={value.text}
        disabled={disabled}
        onChange={(e) => change(e.target.value, value.shared)}
      />
      <p className="counter" id="nt-count">
        {value.text.length.toLocaleString("en-US")} / 1,000
      </p>
      <label className="check">
        <input type="checkbox" checked={value.shared} disabled={disabled} onChange={(e) => change(value.text, e.target.checked)} />
        Share with people who can see this date
      </label>
      <div className="notebar">
        <button
          className="secondary"
          type="button"
          aria-disabled={busy || reason !== "" ? "true" : undefined}
          aria-describedby={reason !== "" ? "nt-why" : undefined}
          onClick={() => void save()}
        >
          Save note
        </button>
        {!kindOn && (
          <button
            className="secondary"
            type="button"
            aria-disabled={busy ? "true" : undefined}
            onClick={() => {
              if (!busy) {
                onDiscard();
              }
            }}
          >
            Discard
          </button>
        )}
        {saved !== undefined && kindOn && (
          <button
            className="secondary"
            type="button"
            data-note-delete=""
            aria-disabled={busy ? "true" : undefined}
            onClick={(e) => {
              if (!busy) {
                onAskDelete(e.currentTarget);
              }
            }}
          >
            Delete note
          </button>
        )}
      </div>
      {reason !== "" && (
        <p className="hint" id="nt-why">
          {reason}
        </p>
      )}
      {confirm !== null && saved !== undefined && kindOn && (
        <ConfirmPrompt
          key={confirm}
          question="Delete your note?"
          confirmLabel="Delete note"
          busy={noteBusy === "delete"}
          gateBusy
          onConfirm={() => void remove()}
          onCancel={onCancelDelete}
        />
      )}
      <p className={err ? "status err" : "status ok"} role="status">
        {status}
      </p>
      {others.length > 0 && (
        <>
          <h3>Notes shared by others</h3>
          <ul className="items">
            {others.map((n) => (
              <li key={n.author_email}>
                <div
                  className="pinfo"
                  role="group"
                  aria-labelledby={`note-a-${n.author_email} note-t-${n.author_email}`}
                >
                  <strong className="meta" id={`note-a-${n.author_email}`}>
                    {n.author_email}
                  </strong>
                  <p className="notetext" id={`note-t-${n.author_email}`}>
                    {n.text}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
