import type { KindWithCount } from "./api";

// Client order for one kind: built-ins by id, then customs by lower-cased name (code-unit compare, not localeCompare),
// then id. It approximates the server's `lower(name), id`; a later refetch may reorder rows.
function kindBefore(a: KindWithCount, b: KindWithCount): boolean {
  if (a.built_in !== b.built_in) {
    return a.built_in;
  }
  if (!a.built_in) {
    const an = a.name.toLowerCase();
    const bn = b.name.toLowerCase();
    if (an !== bn) {
      return an < bn;
    }
  }
  return a.id < b.id;
}

// Replaces the kind with the same id, or inserts it, in client order.
export function insertKind(kinds: KindWithCount[], kind: KindWithCount): KindWithCount[] {
  const rest = kinds.filter((k) => k.id !== kind.id);
  const at = rest.findIndex((k) => kindBefore(kind, k));
  return at === -1 ? [...rest, kind] : [...rest.slice(0, at), kind, ...rest.slice(at)];
}
