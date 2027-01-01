import type { ColorScheme } from "./api";
import { TINT_NAMES } from "./colors";

interface Props {
  value: number;
  onChange: (tint: number) => void;
  name: string;
  scheme: ColorScheme;
  /** A form error on the group: set on the radiogroup element, because the radio role has no aria-invalid. */
  invalid?: boolean;
  describedBy?: string;
}

// Six named colours (the name is shown, so colour is never the only cue). Names follow the scheme; the value is the index.
export function TintPicker({ value, onChange, name, scheme, invalid, describedBy }: Props) {
  const names = TINT_NAMES[scheme];
  return (
    <div
      className="swatches"
      role="radiogroup"
      aria-label="Colour"
      aria-invalid={invalid ? "true" : undefined}
      aria-describedby={describedBy}
    >
      {names.map((label, i) => (
        <label key={i} className={i === value ? "on" : undefined}>
          <input
            type="radio"
            name={name}
            value={i}
            checked={i === value}
            onChange={() => onChange(i)}
          />
          <span>
            <span className={`sw c${i}`} aria-hidden="true">
              {i === value ? "✓" : ""}
            </span>
            {label}
          </span>
        </label>
      ))}
    </div>
  );
}
