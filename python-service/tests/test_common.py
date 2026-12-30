"""Unit tests for common.py helpers — NaN check, datetime handling, UTC aliases."""

import math
from datetime import datetime, timezone

from app.common import to_float, to_datetime, utcnow, utcnow_naive, utcnow_aware


class TestToFloat:
    def test_converts_numeric_strings(self):
        assert to_float("3.14") == 3.14
        assert to_float("42") == 42.0

    def test_returns_default_for_invalid_strings(self):
        assert to_float("not-a-number") == 0.0
        assert to_float("not-a-number", default=99.0) == 99.0

    def test_returns_default_for_none(self):
        assert to_float(None) == 0.0
        assert to_float(None, default=-1.0) == -1.0

    def test_returns_default_for_nan(self):
        # float("nan") != float("nan"), so the old `parsed == parsed` check failed.
        # math.isnan correctly catches it.
        assert to_float(float("nan")) == 0.0
        assert to_float(float("nan"), default=5.5) == 5.5

    def test_handles_infinity(self):
        assert to_float(float("inf")) == float("inf")
        assert to_float(float("-inf")) == float("-inf")


class TestToDatetime:
    def test_accepts_timezone_aware_datetime(self):
        dt = datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
        assert to_datetime(dt) == dt

    def test_adds_utc_to_naive_datetime(self):
        dt = datetime(2026, 1, 1, 12, 0, 0)
        result = to_datetime(dt)
        assert result.tzinfo == timezone.utc
        assert result.replace(tzinfo=None) == dt

    def test_accepts_iso_string_with_z(self):
        result = to_datetime("2026-01-01T12:00:00Z")
        assert result.tzinfo == timezone.utc
        assert result.hour == 12

    def test_accepts_iso_string_without_timezone(self):
        result = to_datetime("2026-01-01T12:00:00")
        assert result.tzinfo == timezone.utc

    def test_returns_none_for_bad_string(self):
        assert to_datetime("not-a-date") is None
        assert to_datetime("") is None

    def test_returns_none_for_non_string_non_datetime(self):
        assert to_datetime(12345) is None
        assert to_datetime(None) is None


class TestUtcNowAliases:
    def test_utcnow_is_timezone_aware(self):
        result = utcnow()
        assert result.tzinfo == timezone.utc

    def test_utcnow_naive_has_no_tzinfo(self):
        result = utcnow_naive()
        assert result.tzinfo is None

    def test_utcnow_aware_equals_utcnow(self):
        assert utcnow_aware() == utcnow()
