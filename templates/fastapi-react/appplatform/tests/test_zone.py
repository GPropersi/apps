import importlib
import sys
import zoneinfo
from datetime import datetime, timezone

import pytest

from appplatform import zone


def test_schedule_zone_is_pacific_with_dst():
    loc = zone.SCHEDULE_ZONE
    assert loc.key == "America/Los_Angeles"
    summer = datetime(2026, 7, 1, 12, 0, tzinfo=timezone.utc).astimezone(loc).utcoffset()
    winter = datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc).astimezone(loc).utcoffset()
    assert summer is not None and winter is not None
    assert summer.total_seconds() == -7 * 3600
    assert winter.total_seconds() == -8 * 3600
    # 05:00 UTC on Nov 17 is still Nov 16 in Los Angeles: the day a daily job must pick.
    day = datetime(2026, 11, 17, 5, 0, tzinfo=timezone.utc).astimezone(loc).strftime("%Y-%m-%d")
    assert day == "2026-11-16"


def test_zone_name_constant():
    assert zone.SCHEDULE_ZONE_NAME == "America/Los_Angeles"


def test_import_fails_loudly_without_tzdata(monkeypatch):
    saved_zone_module = sys.modules.get("appplatform.zone")
    try:
        # No filesystem zone search path, and the tzdata wheel (and its submodules) cannot be imported.
        zoneinfo.reset_tzpath(to=[])
        zoneinfo.ZoneInfo.clear_cache()
        for name in [m for m in sys.modules if m == "tzdata" or m.startswith("tzdata.")]:
            monkeypatch.delitem(sys.modules, name)
        monkeypatch.setitem(sys.modules, "tzdata", None)
        monkeypatch.delitem(sys.modules, "appplatform.zone")
        with pytest.raises(zoneinfo.ZoneInfoNotFoundError):
            importlib.import_module("appplatform.zone")
    finally:
        monkeypatch.undo()
        zoneinfo.reset_tzpath()
        zoneinfo.ZoneInfo.clear_cache()
        if saved_zone_module is not None:
            sys.modules["appplatform.zone"] = saved_zone_module
    # With the environment restored the module imports again.
    assert importlib.import_module("appplatform.zone").SCHEDULE_ZONE.key == "America/Los_Angeles"
