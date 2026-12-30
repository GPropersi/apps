// What the date screen knows about THIS device, read-only: it never calls reconcile, turnOn, turnOff or forgetRow and
// never registers, removes or re-subscribes anything (Settings stays the only mutating path). It does not use
// `webPush.snapshot()`, which only reconcile and the turn operations fill, so it stays `unknown` on a date opened first.

import { useEffect, useState } from "react";
import type { Destination } from "./api";
import type { RoutingInfo } from "./useRouting";
import type { SubscriptionSnapshot, WebPush } from "./webpush";
import type { DeviceReader, SubscriptionReader } from "./webpush-dates";

export type ThisDeviceState =
  | { s: "checking" }
  | { s: "check_failed" }
  | { s: "on"; rowId: number }
  | { s: "off" }
  | { s: "blocked" }
  | { s: "ios_tab" }
  | { s: "unsupported" };

// `forDests` is the routing.dests array the state was last derived from (null before the first derivation).
export type ThisDevice = { state: ThisDeviceState; forDests: Destination[] | null };

type Derived = { dests: Destination[]; state: ThisDeviceState };

function derive(
  dests: Destination[],
  record: ReturnType<DeviceReader["read"]>,
  sub: SubscriptionSnapshot,
  permission: ReturnType<SubscriptionReader["permission"]>,
): ThisDeviceState {
  if (record !== null && record.turnOffPending !== true && sub.s === "subscribed" && sub.fingerprint === record.fingerprint) {
    const row = dests.find((d) => d.kind === "webpush" && d.id === record.rowId);
    if (row !== undefined && row.fingerprint === record.fingerprint && row.expired !== true && !row.stale) {
      return { s: "on", rowId: row.id };
    }
  }
  return permission === "denied" ? { s: "blocked" } : { s: "off" };
}

export function useThisDevice(
  webPush: WebPush | null,
  deviceReader: DeviceReader | null,
  subscriptionReader: SubscriptionReader | null,
  routing: Pick<RoutingInfo, "dests" | "destsStatus">,
): ThisDevice {
  const { dests, destsStatus } = routing;
  const [derived, setDerived] = useState<Derived | null>(null);
  const ready = webPush !== null && deviceReader !== null && subscriptionReader !== null;
  const support = webPush === null ? "supported" : webPush.support();
  const settled = ready && support === "supported" && dests !== null && destsStatus !== "loading";

  useEffect(() => {
    if (!settled || deviceReader === null || subscriptionReader === null) {
      return;
    }
    let alive = true;
    void subscriptionReader
      .read()
      .then((sub): ThisDeviceState => derive(dests, deviceReader.read(), sub, subscriptionReader.permission()))
      .catch((): ThisDeviceState => ({ s: "off" }))
      .then((state) => {
        if (alive) {
          setDerived({ dests, state });
        }
      });
    return () => {
      alive = false;
    };
  }, [settled, dests, deviceReader, subscriptionReader]);

  if (!ready) {
    return { state: { s: "off" }, forDests: dests };
  }
  if (support !== "supported") {
    return { state: { s: support }, forDests: dests };
  }
  if (dests === null) {
    return { state: destsStatus === "failed" ? { s: "check_failed" } : { s: "checking" }, forDests: null };
  }
  if (!settled || derived === null || derived.dests !== dests) {
    return { state: { s: "checking" }, forDests: derived === null ? null : derived.dests };
  }
  return { state: derived.state, forDests: dests };
}
