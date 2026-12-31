import { APP_NAME } from "./appName";
import { failureText } from "./messages";
import type { NeedsAttentionReason } from "./webpush";

// User-facing sentences for the This device row. Every module result kind and needs-attention reason maps to one
// sentence through a total switch; an unknown kind falls to the generic failure text (fail closed). The app's own name
// comes from appName.ts, so a scaffolded app speaks in its own name.

export const WP_TURNED_ON = "Notifications are on for this device.";
export const WP_TURNED_OFF = "Notifications are off for this device.";
export const WP_DISMISSED = "Notifications were not turned on.";
export const WP_NEEDS_TAP = "Tap Turn on once more to finish.";
export const WP_SUBSCRIBE_FAILED = "This browser could not turn on notifications. Try again.";
export const WP_NOT_FOUND = "That device changed. Tap Turn on to try again.";
export const WP_INVALID_ENDPOINT = "This browser's push service is not supported.";
export const WP_RELAY_DISABLED = "Web push is not turned on for this service yet.";
export const WP_RETRY = "Could not reach the notification service. Try again.";
export const WP_DENIED = `Notifications are blocked for ${APP_NAME} in this browser. Allow them in your browser settings, then tap Turn on.`;
export const WP_SUBSCRIPTION_GONE = `This browser stopped notifications for ${APP_NAME}. Tap Turn on to start them again.`;
export const WP_TURN_OFF_FAILED = "Turning this device off didn't finish. Tap Turn off to try again.";
export const WP_RECONNECT_FAILED = `${APP_NAME} couldn't reconnect this device by itself. Tap Turn on to reconnect it.`;
export const WP_UNSUBSCRIBE_FAILED = "Could not turn off this browser. Tap Try again to finish.";
export const WP_RECONNECTED = "This device reconnected.";
export const WP_EXPIRED_AFTER_TEST = "This device expired and is not used.";
export const WP_TEST_OWN = "Test sent. If it does not arrive, turn this device off and on.";
export const WP_TEST_OTHER = "Test sent. If it does not arrive, check that device or turn it off and on there.";
export const WP_REPLACED = "That device was just replaced. The list below is current.";
export const WP_CHECKING = "Checking this device…";
export const WP_NOT_CHECKED = "This device could not be checked. Try loading the list again.";
export const WP_NOT_AVAILABLE = "Not available in this browser.";
export const WP_IOS_TAB_META = "Not available in a Safari tab.";
export const WP_IDLE_META = `Get notifications from ${APP_NAME} on this phone or computer.`;
export const WP_OTHER_EXPIRED_HINT = `Open ${APP_NAME} on that device and tap Turn on to reconnect it.`;

// The expired own row: the meta line, the suffix on another device's row, and the own row's status line (the full
// sentence only where Turn on is shown, the short one when the relay hides it).
export const WP_EXPIRED_META = "This device · expired, not used";
export const WP_EXPIRED_SUFFIX = " · expired, not used";
export const WP_EXPIRED_STATUS = "This device expired and is not used. Tap Turn on to reconnect it.";
export const WP_EXPIRED_STATUS_NO_TURN_ON = "This device expired and is not used.";

// The iOS Safari-tab panel.
export const WP_IOS_HEADING = `Add ${APP_NAME} to your Home Screen first`;
export const WP_IOS_HINT = "iPhone only shows notifications for web apps on the Home Screen (iOS 16.4 or later).";
export const WP_IOS_STEP_SHARE = "Tap the Share button.";
export const WP_IOS_STEP_ADD_BEFORE = "Choose ";
export const WP_IOS_STEP_ADD_BOLD = "Add to Home Screen";
export const WP_IOS_STEP_ADD_AFTER = ".";
export const WP_IOS_STEP_OPEN = `Open ${APP_NAME} from the Home Screen and come back here.`;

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
