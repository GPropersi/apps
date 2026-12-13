"""The platform's schedule time zone (port of zone.go).

`SCHEDULE_ZONE` is the BACKUP_WINDOW_TZ value and the zone every `schedule:` in app.yaml runs in. An app that decides
"today" in a daily job must use this zone, not the container's UTC. The zone loads from the `tzdata` wheel at import;
the import fails loudly when the data is missing, so startup exits instead of running with the wrong zone.
"""

from zoneinfo import ZoneInfo

SCHEDULE_ZONE_NAME = "America/Los_Angeles"

SCHEDULE_ZONE = ZoneInfo(SCHEDULE_ZONE_NAME)
