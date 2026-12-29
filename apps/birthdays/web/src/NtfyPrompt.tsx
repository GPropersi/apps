import type { KeyboardEvent } from "react";

const FLAG_PREFIX = "dates-webpush-ntfy-prompt:";

// The once-per-device-and-account flag. Every access is guarded: an unreadable storage counts as set (never nag).
export function promptFlagKey(tag: string): string {
  return FLAG_PREFIX + tag;
}

export function promptFlagSet(tag: string | null): boolean {
  if (tag === null) {
    return true;
  }
  try {
    return window.localStorage.getItem(promptFlagKey(tag)) !== null;
  } catch {
    return true;
  }
}

export function setPromptFlag(tag: string | null): void {
  if (tag === null) {
    return;
  }
  try {
    window.localStorage.setItem(promptFlagKey(tag), "1");
  } catch {
    // Unwritable storage: the prompt may show again; nothing else depends on the flag.
  }
}

export function clearPromptFlag(tag: string | null): void {
  if (tag === null) {
    return;
  }
  try {
    window.localStorage.removeItem(promptFlagKey(tag));
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}

// "Also stop sending to the ntfy app?" after a Turn on. A question, not a danger confirm. The owner decides when it
// opens and closes; Escape keeps both (only while focus is inside, and never reaches an open Remove confirm).
export function NtfyPrompt({
  busy,
  err,
  onStop,
  onKeep,
}: {
  busy: boolean;
  err: string;
  onStop: () => void;
  onKeep: () => void;
}) {
  return (
    <div
      className="alert confirm ntfyprompt"
      role="group"
      aria-labelledby="ntfyprompt-h"
      data-testid="ntfy-prompt"
      onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          if (!busy) {
            onKeep();
          }
        }
      }}
    >
      <h3 id="ntfyprompt-h" tabIndex={-1}>
        Also stop sending to the ntfy app?
      </h3>
      <p className="hint">
        Reminders now reach this device directly. If ntfy is on this phone too, you'd get each reminder twice. You can change this
        later under "Where each kind goes".
      </p>
      <div className="row">
        <button
          className="primary"
          type="button"
          data-trigger="ntfy-prompt-stop"
          aria-disabled={busy ? "true" : undefined}
          aria-busy={busy ? "true" : undefined}
          onClick={() => {
            if (!busy) {
              onStop();
            }
          }}
        >
          {busy ? "Stopping…" : "Stop sending to ntfy"}
        </button>
        <button
          className="secondary"
          type="button"
          data-trigger="ntfy-prompt-keep"
          aria-disabled={busy ? "true" : undefined}
          onClick={() => {
            if (!busy) {
              onKeep();
            }
          }}
        >
          Keep both
        </button>
      </div>
      <p className="status err" role="status" data-testid="ntfy-prompt-err">
        {err}
      </p>
    </div>
  );
}
