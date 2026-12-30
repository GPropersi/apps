// A props-driven member picker: suggests as you type, never blocks typing or submitting a full address. The host owns
// the form and submit button. A search starts only from the input's own change handler (typing); every close path
// bumps a sequence counter, clears the debounce timer and discards the held results, so a late response can never
// reopen the list or announce.
import { useEffect, useRef, useState } from "react";
import type { ChangeEvent, KeyboardEvent, Ref } from "react";
import type { ApiResult, Failure } from "./api";

const DEBOUNCE_MS = 200;
const MIN_CHARS = 2;
const NO_MATCH = "No matching members. You can still type a full email address.";

export type ComboboxProps = {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  search: (q: string) => Promise<ApiResult<string[]>>;
  disabled?: boolean;
  inputRef?: Ref<HTMLInputElement>;
  describedBy?: string;
  invalid?: boolean;
  onSessionFailure?: (f: Failure) => void;
  announce: (msg: string) => void;
  // Called on every way the suggestion list closes (selection, Escape, blur, Tab, a short query, disabled, a failed
  // search), so a host can forget the announcement it kept for the list.
  onClose?: () => void;
};

export function Combobox(props: ComboboxProps) {
  const { id, label, value, disabled, inputRef, describedBy, invalid } = props;
  const [results, setResults] = useState<string[] | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [hint, setHint] = useState(false);

  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(false);
  const lastReported = useRef(value);
  const lastAnnounced = useRef<number | null>(null);
  // Latest props for the async paths, so a stale closure never calls an old host callback.
  const latest = useRef(props);
  latest.current = props;

  function clearTimer() {
    if (timer.current !== null) {
      clearTimeout(timer.current);
      timer.current = null;
    }
  }

  // Every close path: cancel anything pending or in flight, drop the list, the highlight, the hint and the count.
  function closeAll() {
    seq.current += 1;
    clearTimer();
    lastAnnounced.current = null;
    setResults(null);
    setHighlight(null);
    setHint(false);
    latest.current.onClose?.();
  }

  const closeRef = useRef(closeAll);
  closeRef.current = closeAll;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      seq.current += 1;
      clearTimer();
    };
  }, []);

  useEffect(() => {
    if (disabled) {
      closeRef.current();
    }
  }, [disabled]);

  // A value the input did not report itself (the host cleared or replaced it): cancel and close, never search.
  useEffect(() => {
    if (value !== lastReported.current) {
      lastReported.current = value;
      closeRef.current();
    }
  }, [value]);

  useEffect(() => {
    if (highlight === null || results === null) {
      return;
    }
    const idx = results.indexOf(highlight);
    document.getElementById(`${id}-opt-${idx}`)?.scrollIntoView?.({ block: "nearest" });
  }, [highlight, results, id]);

  async function run(mySeq: number, q: string) {
    const res = await latest.current.search(q);
    if (!alive.current || seq.current !== mySeq) {
      return;
    }
    if (res.kind === "ok") {
      const list = res.data;
      const n = list.length;
      setResults(n === 0 ? null : list);
      setHint(n === 0);
      setHighlight((h) => (h !== null && list.includes(h) ? h : null));
      if (lastAnnounced.current !== n) {
        lastAnnounced.current = n;
        latest.current.announce(n === 0 ? NO_MATCH : `${n} suggestions available`);
      }
      return;
    }
    closeAll();
    if (res.kind === "session_expired" || res.kind === "unauthenticated") {
      latest.current.onSessionFailure?.(res);
    }
    // Any other failure kind: the list just closes, silently.
  }

  function handleChange(e: ChangeEvent<HTMLInputElement>) {
    const v = e.target.value;
    lastReported.current = v;
    props.onChange(v);
    clearTimer();
    seq.current += 1;
    setHighlight(null);
    setHint(false);
    const q = v.trim();
    if (q.length < MIN_CHARS) {
      closeAll();
      return;
    }
    const mySeq = seq.current;
    timer.current = setTimeout(() => {
      timer.current = null;
      void run(mySeq, q);
    }, DEBOUNCE_MS);
  }

  function select(email: string) {
    lastReported.current = email;
    props.onChange(email);
    closeAll();
  }

  // ArrowDown/Enter may pick an option from the previous query's list while a newer search is in flight. This is
  // accepted: every suggestion is a valid member email.
  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    const open = results !== null && results.length > 0;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (!open) {
        return;
      }
      e.preventDefault();
      const cur = highlight === null ? -1 : results.indexOf(highlight);
      const last = results.length - 1;
      let next: number;
      if (e.key === "ArrowDown") {
        next = cur >= last ? 0 : cur + 1;
      } else {
        next = cur <= 0 ? last : cur - 1;
      }
      setHighlight(results[next] ?? null);
    } else if (e.key === "Enter") {
      if (open && highlight !== null && results.includes(highlight)) {
        e.preventDefault();
        select(highlight);
      } else {
        closeAll();
      }
    } else if (e.key === "Escape") {
      if (open) {
        e.preventDefault();
        e.stopPropagation();
        closeAll();
      } else if (hint) {
        // The hint is the only thing showing: it is a layer too, so this Escape dismisses it and goes no further (an
        // enclosing dialog stays open). The announced count is forgotten.
        e.preventDefault();
        e.stopPropagation();
        setHint(false);
        lastAnnounced.current = null;
        latest.current.onClose?.();
      }
    } else if (e.key === "Tab") {
      closeAll();
    }
  }

  const open = results !== null && results.length > 0;
  const listId = `${id}-listbox`;
  const hintId = `${id}-hint`;
  const described = [describedBy, hint ? hintId : ""].filter(Boolean).join(" ") || undefined;
  const activeIdx = open && highlight !== null ? results.indexOf(highlight) : -1;

  return (
    <div className="combobox">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        ref={inputRef}
        type="email"
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeIdx >= 0 ? `${id}-opt-${activeIdx}` : undefined}
        aria-describedby={described}
        aria-invalid={invalid ? true : undefined}
        value={value}
        disabled={disabled}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        onBlur={closeAll}
      />
      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Suggested members"
          className="combobox-list"
          onMouseDown={(e) => e.preventDefault()}
        >
          {results.map((email, i) => (
            <li
              key={email}
              id={`${id}-opt-${i}`}
              role="option"
              aria-selected={highlight === email ? "true" : "false"}
              className="combobox-option"
              onClick={() => select(email)}
            >
              {email}
            </li>
          ))}
        </ul>
      )}
      {hint && (
        <p id={hintId} className="hint">
          {NO_MATCH}
        </p>
      )}
    </div>
  );
}
