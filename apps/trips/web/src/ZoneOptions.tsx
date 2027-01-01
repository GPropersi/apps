import type { ZoneLists } from "./zones";

// The two option groups of a time zone select; an option's value is the IANA id.
export function ZoneOptions({ zones }: { zones: ZoneLists }) {
  return (
    <>
      <optgroup label="Common time zones">
        {zones.common.map((z) => (
          <option key={z.id} value={z.id}>
            {z.label}
          </option>
        ))}
      </optgroup>
      {zones.other.length > 0 && (
        <optgroup label="All time zones">
          {zones.other.map((z) => (
            <option key={z.id} value={z.id}>
              {z.label}
            </option>
          ))}
        </optgroup>
      )}
    </>
  );
}
