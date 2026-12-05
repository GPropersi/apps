import { useRef } from "react";
import type { KindsInfo } from "./api";

// A refetch after a failure shows "loading" again; keep the failed UI (enabled select, mounted Try again button) so
// focus is not dropped. Cleared once a list arrives.
export function useFailedKindsUi(kindsStatus: KindsInfo["status"]): boolean {
  const failedBefore = useRef(false);
  if (kindsStatus === "failed") {
    failedBefore.current = true;
  } else if (kindsStatus === "ok") {
    failedBefore.current = false;
  }
  return kindsStatus === "failed" || (kindsStatus === "loading" && failedBefore.current);
}

export function KindsFailedAlert({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="alert" role="alert">
      <p>Couldn't load kinds.</p>
      <button className="secondary" type="button" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}
