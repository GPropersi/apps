import type { Birthday, Settings } from "./api";
import { shortDate } from "./dates";
import { noDestination, plural } from "./format";
import { DestinationNotice } from "./parts";
import { affectedKinds } from "./routing";
import type { RoutingInfo } from "./useRouting";

const MAX_LISTED = 3;

// Which kinds' reminders reach no one (a deliberate mute never counts). While routing loads nothing shows; when it
// failed to load, today's counter-based notice stands in so a real problem is never hidden.
function RouteBanner({
  list,
  settings,
  routingInfo,
  today,
}: {
  list: Birthday[] | null;
  settings: Settings | null;
  routingInfo: RoutingInfo;
  today: string;
}) {
  if (list === null) {
    return null;
  }
  if (routingInfo.status === "failed") {
    const dest = noDestination(settings);
    if (dest === null || !list.some((b) => b.reminder_offsets.length > 0)) {
      return null;
    }
    return (
      <div className="banner">
        <DestinationNotice kind={dest} />
      </div>
    );
  }
  const { routing, dests } = routingInfo;
  if (routingInfo.status !== "ok" || routing === null || dests === null || settings === null) {
    return null;
  }
  const affected = affectedKinds(list, routing, dests, settings.ntfy, today, settings.default_ntfy);
  if (affected.length === 0) {
    return null;
  }
  const more = affected.length - MAX_LISTED;
  return (
    <div className="banner" data-testid="route-banner">
      <p>Some reminders have nowhere to go:</p>
      <ul>
        {affected.slice(0, MAX_LISTED).map((k) => (
          <li key={k.kindId}>
            {k.name}: {plural(k.count, "date")}, next {shortDate(k.next)}
          </li>
        ))}
      </ul>
      {affected.some((k) => k.stale) && <p>Your reminder destinations stopped working, so reminders can't be sent.</p>}
      <a href="#/settings">{more > 0 ? `and ${more} more in Settings` : "Fix in Settings"}</a>
    </div>
  );
}

// The one banner on the Dates list: the aggregated "nowhere to go" one.
export function ReminderBanners({
  list,
  settings,
  routingInfo,
  today,
}: {
  list: Birthday[] | null;
  settings: Settings | null;
  routingInfo: RoutingInfo;
  today: string;
}) {
  return <RouteBanner list={list} settings={settings} routingInfo={routingInfo} today={today} />;
}
