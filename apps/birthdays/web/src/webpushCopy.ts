import type { NeedsAttentionReason } from "./webpush";
import { failureText } from "./messages";

// User-facing sentences for the This device row. Every module result kind and needs-attention reason maps to one
// sentence through a total switch; an unknown kind falls to the generic failure text (fail closed).

export const WP_TURNED_ON = "Notifications are on for this device.";
export const WP_TURNED_OFF = "Notifications are off for this device.";
export const WP_DISMISSED = "Notifications were not turned on.";
export const WP_NEEDS_TAP = "Tap Turn on once more to finish.";
export const WP_SUBSCRIBE_FAILED = "This browser could not turn on notifications. Try again.";
export const WP_NOT_FOUND = "That device changed. Tap Turn on to try again.";
export const WP_INVALID_ENDPOINT = "This browser's push service is not supported.";
export const WP_RELAY_DISABLED = "Web push is not turned on for this service yet.";
export const WP_RETRY = "Could not reach the notification service. Try again.";
export const WP_DENIED =
  "Notifications are blocked for Dates in this browser. Allow them in your browser settings, then tap Turn on.";
export const WP_SUBSCRIPTION_GONE = "This browser stopped notifications for Dates. Tap Turn on to start them again.";
export const WP_NAME_NOT_SAVED = "Notifications are on, but the name was not saved. Tap Rename to try again.";
export const WP_NAME_SAVED = "Name saved.";
export const WP_TURN_OFF_FAILED = "Turning this device off didn't finish. Tap Turn off to try again.";
export const WP_RECONNECT_FAILED = "Dates couldn't reconnect this device by itself. Tap Turn on to reconnect it.";
export const WP_UNSUBSCRIBE_FAILED = "Could not turn off this browser. Tap Try again to finish.";
export const WP_RECONNECTED = "This device reconnected.";
export const WP_EXPIRED_AFTER_TEST = "This device expired - not used for reminders";
export const WP_TEST_OWN = "Test sent. If it does not arrive, turn this device off and on.";
export const WP_TEST_OTHER = "Test sent. If it does not arrive, check that device or turn it off and on there.";
export const WP_REPLACED = "That device was just replaced. The list below is current.";
export const WP_CHECKING = "Checking this device…";
export const WP_NOT_CHECKED = "This device could not be checked. Try loading the list again.";
export const WP_NOT_AVAILABLE = "Not available in this browser.";
export const WP_IOS_TAB_META = "Not available in a Safari tab.";
export const WP_IDLE_META = "Get reminders as notifications from Dates on this phone or computer.";
export const WP_OTHER_EXPIRED_HINT = "Open Dates on that device and tap Turn on to reconnect it.";
export const WP_DEFAULT_NTFY_OFF = "Default reminders no longer go to ntfy.";

// The "Send a test" button on the date screen (DateTest). Hints that carry a Settings link are split around the link.
export const WP_DATE_TEST_BUTTON = "Send a test";
export const WP_DATE_TEST_ARIA = "Send a test of this reminder to this device";
export const WP_DATE_TEST_SENDING = "Sending…";
export const WP_DATE_TEST_SENDING_ARIA = "Sending…: this device";
export const WP_DATE_TEST_HINT = "Sends this reminder's text and link to this device now.";
export const WP_DATE_TEST_SENT = "Test sent. When it arrives, tap it to check it opens this date.";
export const WP_DATE_TEST_OFF_BEFORE = "Turn on notifications for this device in ";
export const WP_DATE_TEST_OFF_AFTER = " to send a test.";
export const WP_DATE_TEST_BLOCKED_BEFORE =
  "Notifications are blocked for Dates in this browser. Allow them in your browser settings, then turn them on in ";
export const WP_DATE_TEST_BLOCKED_AFTER = ".";
export const WP_DATE_TEST_IOS_BEFORE = "Add Dates to your Home Screen and turn on notifications in ";
export const WP_DATE_TEST_IOS_AFTER = " to send a test.";
export const WP_DATE_TEST_UNSUPPORTED = "This browser can't show notifications, so a test can't be sent here.";
export const WP_DATE_TEST_NOT_CHECKED = "This device could not be checked right now. Reload the page to try again.";
export const WP_DATE_TEST_CHANGED_BASE = "That device was just replaced.";
export const WP_DATE_TEST_CHANGED = "That device was just replaced. Try the test again.";
export const WP_DATE_TEST_GONE = "That device was removed.";
export const WP_DATE_TEST_NOW_OFF = "Turn on notifications for this device in Settings to send another test.";

// The one no-delivery sentence for the default route; `expired` names whose device expired, null when none did.
export function noDeliveryText(expired: "own" | "other" | null): string {
  const lead =
    expired === null
      ? "No device or ntfy topic is set up for the default route."
      : `${expired === "own" ? "This device expired." : "A browser device expired."} Nothing else is set up for the default route.`;
  return `Reminders that use the default route are not being delivered. ${lead} Turn a device on, or turn ntfy back on under "Where each kind goes".`;
}

// Why a This device row needs attention (the line under it).
export function needsAttentionText(reason: NeedsAttentionReason): string {
  switch (reason) {
    case "denied":
      return WP_DENIED;
    case "subscription_gone":
      return WP_SUBSCRIPTION_GONE;
    case "turn_off_failed":
      return WP_TURN_OFF_FAILED;
    case "reconnect_failed":
      return WP_RECONNECT_FAILED;
    default:
      return failureText("generic");
  }
}

// The sentence for a failed Turn on (a `{ ok: false, kind }` result). An empty string means "show nothing" (busy).
export function turnOnFailText(kind: string): string {
  switch (kind) {
    case "busy":
      return "";
    case "dismissed":
      return WP_DISMISSED;
    case "denied":
      return WP_DENIED;
    case "needs_tap":
      return WP_NEEDS_TAP;
    case "subscribe_failed":
      return WP_SUBSCRIBE_FAILED;
    case "not_found":
      return WP_NOT_FOUND;
    case "invalid_endpoint":
      return WP_INVALID_ENDPOINT;
    case "webpush_disabled":
      return WP_RELAY_DISABLED;
    case "webpush_unavailable":
    case "sw_unavailable":
    case "unavailable":
      return WP_RETRY;
    case "destination_changed":
      return WP_REPLACED;
    case "webpush_limit":
    case "too_many_destinations":
    case "invalid_subscription":
    case "not_webpush":
    case "rate_limited":
    case "session_expired":
      return failureText(kind);
    default:
      return failureText("generic");
  }
}

// The sentence for a failed Turn off or unsubscribe retry. An empty string means "show nothing" (busy).
export function turnOffFailText(kind: string): string {
  switch (kind) {
    case "busy":
      return "";
    case "unsubscribe_failed":
      return WP_UNSUBSCRIBE_FAILED;
    case "destination_changed":
      return WP_REPLACED;
    case "unavailable":
    case "delete_failed":
      return `Couldn't turn off this device. ${failureText("unavailable")}`;
    default:
      return `Couldn't turn off this device. ${failureText("generic")}`;
  }
}
