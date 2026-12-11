import { useCallback, useMemo, useRef, useState } from "react";

export interface KindBusy {
  ids: ReadonlySet<number>; // for rendering
  has: (id: number) => boolean; // synchronous, for click guards
  begin: (id: number) => void;
  end: (id: number) => void;
}

// Kind ids with a PATCH (toggle or edit) in flight. It lives in App, not in KindsSettings, so leaving Settings and coming
// back while a request is pending cannot let a second, conflicting PATCH go out for the same kind.
export function useKindBusy(): KindBusy {
  const [ids, setIds] = useState<ReadonlySet<number>>(new Set());
  // Per-id count of requests in flight: an id stays busy until every one of them has ended.
  const counts = useRef(new Map<number, number>());
  const has = useCallback((id: number) => counts.current.has(id), []);
  const begin = useCallback((id: number) => {
    const n = counts.current.get(id) ?? 0;
    counts.current.set(id, n + 1);
    if (n === 0) {
      setIds(new Set(counts.current.keys()));
    }
  }, []);
  const end = useCallback((id: number) => {
    const n = counts.current.get(id);
    if (n === undefined) {
      return;
    }
    if (n > 1) {
      counts.current.set(id, n - 1);
      return;
    }
    counts.current.delete(id);
    setIds(new Set(counts.current.keys()));
  }, []);
  return useMemo(() => ({ ids, has, begin, end }), [ids, has, begin, end]);
}
