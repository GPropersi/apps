import type { ColorScheme } from "./api";
import { TINT_NAMES } from "./colors";

interface Props {
  value: number;
  onChange: (tint: number) => void;
  name: string;
  scheme: ColorScheme;
}

// Six named colours (the name is shown, so colour is never the only cue). Names follow the scheme; the value is the index.
export function TintPicker({ value, onChange, name, scheme }: Props) {
  const names = TINT_NAMES[scheme];
  return (
    <div className="swatches" role="radiogroup" aria-label="Colour">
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
            <span className={`sw tint${i}`} aria-hidden="true">
              {i === value ? "✓" : ""}
            </span>
            {label}
          </span>
        </label>
      ))}
    </div>
  );
}
