// Shared test-only helpers. Imported only by *.test.* files, so the production bundle (entered at main.tsx) never includes it.

// Like the server, a detail body for a Notes-on kind carries `notes` (here [] unless the test sets the key, even undefined).
export function withNotes(body: unknown): unknown {
  const d = body as { birthday?: { kind?: { notes?: boolean } }; gifts?: unknown; notes?: unknown } | null;
  if (d !== null && typeof d === "object" && d.birthday?.kind?.notes === true && d.gifts !== undefined && !("notes" in d)) {
    return { ...d, notes: [] };
  }
  return body;
}
