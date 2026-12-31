import type { RefObject } from "react";
import type { KindWithCount, KindsInfo } from "./api";

export type SelectBarProps = {
  barRef: RefObject<HTMLDivElement | null>;
  retryRef: RefObject<HTMLButtonElement | null>;
  selKindRef: RefObject<HTMLSelectElement | null>;
  selectedCount: number;
  shownCount: number;
  barErr: boolean;
  barErrText: string;
  allSelected: boolean;
  clearAll: () => void;
  selectAll: () => void;
  failedKindsUi: boolean;
  kinds: KindsInfo;
  kindOptions: KindWithCount[];
  targetKind: KindWithCount | undefined;
  setSelKind: (id: number) => void;
  busy: boolean;
  changeKind: () => Promise<void>;
  sendRef: RefObject<HTMLButtonElement | null>;
  openSend: () => void;
};

export function SelectBar({
  barRef,
  retryRef,
  selKindRef,
  selectedCount,
  shownCount,
  barErr,
  barErrText,
  allSelected,
  clearAll,
  selectAll,
  failedKindsUi,
  kinds,
  kindOptions,
  targetKind,
  setSelKind,
  busy,
  changeKind,
  sendRef,
  openSend,
}: SelectBarProps) {
  return (
    <div className="selbar" role="region" aria-label="Actions for selected dates" ref={barRef}>
      <div className="selline">
        <span className={barErr ? "count err" : "count"} aria-hidden={barErr ? "true" : undefined}>
          {barErr ? barErrText : selectedCount === 0 ? "None selected" : `${selectedCount} selected`}
        </span>
        <button
          type="button"
          className="secondary"
          aria-disabled={shownCount === 0 ? "true" : undefined}
          onClick={allSelected ? clearAll : selectAll}
        >
          {allSelected ? "Clear selection" : "Select all shown"}
        </button>
      </div>
      {failedKindsUi ? (
        <div className="selline kindsfail" role="alert">
          <span>Couldn't load kinds.</span>
          <button ref={retryRef} type="button" className="secondary" onClick={kinds.refetch}>
            Try again
          </button>
        </div>
      ) : (
        <div className="selline">
          <select
            id="selkind"
            ref={selKindRef}
            aria-label="New kind"
            disabled={kinds.status === "loading"}
            value={targetKind?.id ?? ""}
            onChange={(e) => setSelKind(Number(e.target.value))}
          >
            {kindOptions.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="primary"
            aria-disabled={selectedCount === 0 || busy || kinds.status !== "ok" ? "true" : undefined}
            onClick={() => void changeKind()}
          >
            Change kind
          </button>
        </div>
      )}
      <div className="selline sendrow">
        <button
          ref={sendRef}
          type="button"
          className="secondary"
          aria-disabled={selectedCount === 0 || busy ? "true" : undefined}
          onClick={openSend}
        >
          Send copies…
        </button>
      </div>
    </div>
  );
}
