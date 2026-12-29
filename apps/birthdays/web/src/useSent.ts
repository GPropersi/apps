import { useCallback, useEffect, useRef, useState } from "react";
import { getSent } from "./api";
import type { Failure, SentBatch } from "./api";

export type SentInfo = {
  status: "loading" | "ok" | "failed";
  rows: SentBatch[];
  failure: Failure | null;
  refetch: () => Promise<void>;
  remove: (id: number) => void;
};

const NONE: SentBatch[] = [];

// The sends this user made that nobody has answered yet, loaded on mount. Same rules as useIncoming: a newer load or a
// remove makes an older in-flight response stale, so it is dropped; a failed load keeps held rows silently, and only an
// empty hook reaches "failed". A session failure stays in `failure` (shown with failureText, no routing to App).
export function useSent(): SentInfo {
  const [held, setHeld] = useState<SentBatch[] | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const heldRef = useRef<SentBatch[] | null>(null);
  const seq = useRef(0);

  const refetch = useCallback(async (): Promise<void> => {
    seq.current += 1;
    const id = seq.current;
    if (heldRef.current === null) {
      setFailure(null);
    }
    const res = await getSent();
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
  return { status, rows: held ?? NONE, failure, refetch, remove };
}
