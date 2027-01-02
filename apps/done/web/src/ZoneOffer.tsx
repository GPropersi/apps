// The first-run time zone offer, shared by Today and Settings. Focus is the caller's job. While a save runs the buttons
// stay mounted and focusable (aria-disabled, activation ignored); after a failure the primary button reads Try again.
export type ZoneOfferProps = {
  zone: string;
  // An id for the question text, so a disabled control can point at it with aria-describedby.
  textId?: string;
  saving?: boolean;
  failed?: boolean;
  onAccept: () => void;
  onDecline: () => void;
  onRetry: () => void;
};

export function ZoneOffer({ zone, textId, saving = false, failed = false, onAccept, onDecline, onRetry }: ZoneOfferProps) {
  const busy = saving ? "true" : undefined;
  return (
    <div className="banner offer">
      <p id={textId}>
        Your device is set to <strong>{zone}</strong>. Use it for Done?
      </p>
      {failed && (
        <p className="status err" role="alert">
          Couldn't save your time zone.
        </p>
      )}
      <div className="actions">
        <button
          className="primary"
          type="button"
          aria-disabled={busy}
          onClick={() => {
            if (saving) {
              return;
            }
            if (failed) {
              onRetry();
            } else {
              onAccept();
            }
          }}
        >
          {failed ? "Try again" : `Use ${zone}`}
        </button>
        <button
          className="secondary"
          type="button"
          aria-disabled={busy}
          onClick={() => {
            if (!saving) {
              onDecline();
            }
          }}
        >
          Not now
        </button>
      </div>
    </div>
  );
}
