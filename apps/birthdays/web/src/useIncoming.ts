import { useCallback, useEffect, useRef, useState } from "react";
import { getIncoming } from "./api";
import type { Failure, IncomingBatch } from "./api";

export type IncomingInfo = {
  status: "loading" | "ok" | "failed";
  batches: IncomingBatch[];
  failure: Failure | null;
  refetch: () => Promise<void>;
  remove: (id: number) => void;
};

const NONE: IncomingBatch[] = [];

// The dates other people sent this user, loaded on mount. A newer load or a remove makes an older in-flight response
// stale, so it is dropped. A failed load keeps held data silently; only an empty hook reaches "failed". A session
// failure stays in `failure` (no routing to App: this surface shows it with failureText).
export function useIncoming(): IncomingInfo {
  const [held, setHeld] = useState<IncomingBatch[] | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const heldRef = useRef<IncomingBatch[] | null>(null);
  const seq = useRef(0);

  const refetch = useCallback(async (): Promise<void> => {
    seq.current += 1;
    const id = seq.current;
    if (heldRef.current === null) {
      setFailure(null);
    }
    const res = await getIncoming();
    if (id !== seq.current) {
      return;
    }
    if (res.kind === "ok") {
      heldRef.current = res.data;
      setHeld(res.data);
      setFailure(null);
    } else if (heldRef.current === null) {
      setFailure(res);
    }
  }, []);

  const remove = useCallback((id: number) => {
    seq.current += 1;
    if (heldRef.current !== null) {
      heldRef.current = heldRef.current.filter((b) => b.id !== id);
      setHeld(heldRef.current);
    }
  }, []);

  useEffect(() => {
    void refetch();
    return () => {
      seq.current += 1;
    };
  }, [refetch]);

  const status = held !== null ? "ok" : failure !== null ? "failed" : "loading";
  return { status, batches: held ?? NONE, failure, refetch, remove };
}
