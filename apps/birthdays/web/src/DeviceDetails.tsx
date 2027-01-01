import type { Destination } from "./api";
import { detailsParts } from "./deviceText";

// The grey details line of a push device: each part stays whole, so a narrow screen wraps between parts.
export function DeviceDetails({ d }: { d: Destination }) {
  const parts = detailsParts(d);
  return (
    <div className="meta">
      {parts.map((p, i) => (
        <span key={p}>
          {i > 0 ? " · " : ""}
          <span className="nw">{p}</span>
        </span>
      ))}
    </div>
  );
}
