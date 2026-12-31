import type { MarkKind } from "./api";
import { markKey } from "./useMarkToggle";
import { TypeIcon } from "./TypeIcon";

// The "I'm in" button of an option or an idea. Pressed shows a check mark and a heavier border (never colour alone) and is
// exposed as aria-pressed; the check takes no space when unpressed, so the button grows a few pixels when pressed.
export function MarkToggle({
  kind,
  id,
  title,
  pressed,
  busy,
  disabled,
  whoId,
  onToggle,
}: {
  kind: MarkKind;
  id: number;
  title: string;
  pressed: boolean;
  busy: boolean;
  disabled: boolean;
  whoId: string;
  onToggle: (kind: MarkKind, id: number, nextIn: boolean) => void;
}) {
  return (
    <button
      className="secondary markbtn"
      type="button"
      aria-pressed={pressed}
      aria-label={`I'm in: ${title}`}
      aria-describedby={whoId}
      aria-disabled={busy || disabled ? "true" : undefined}
      data-mark={markKey(kind, id)}
      onClick={() => onToggle(kind, id, !pressed)}
    >
      <span className="markcheck" aria-hidden="true">
        <TypeIcon name="check" />
      </span>
      I'm in
    </button>
  );
}
