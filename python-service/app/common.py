"""Small value helpers shared by the intelligence modules.

Each of these was copied into several modules. Keeping one copy means a fix
here reaches every caller, and the modules no longer drift apart.
"""

from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any


# The two code families that name the same municipality.
CITY_FAMILIES = {
    "CITY-MP-BPL": ("CITY-MP-BPL", "CITY-IND-BPL8"),
    "CITY-MP-IDR": ("CITY-MP-IDR", "CITY-IND-INR6"),
    "CITY-MP-SHR": ("CITY-MP-SHR", "CITY-IND-SHR4"),
    "CITY-MP-AST": ("CITY-MP-AST", "CITY-IND-AST4"),
}


def canonical_city(city: str | None) -> str:
    """The code that names the municipality, so both families compare equal."""
    if not city:
        return ""
    for canonical, variants in CITY_FAMILIES.items():
        if city in variants:
            return canonical
    return city


def to_float(value: Any, default: float = 0.0) -> float:
    """A float, or the default when the value is missing or not a number."""
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    if math.isnan(parsed):
        return default
    return parsed


def to_datetime(value: Any) -> datetime | None:
    """A timezone-aware UTC datetime from a datetime or an ISO string."""
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if isinstance(value, str):
        try:
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return None


def utcnow() -> datetime:
    """The current time, timezone-aware, in UTC."""
    return datetime.now(timezone.utc)


def utcnow_naive() -> datetime:
    """Naive UTC, matching the tz_aware=False Mongo client."""
    return utcnow().replace(tzinfo=None)


def utcnow_aware() -> datetime:
    """Timezone-aware UTC datetime (alias for utcnow())."""
    return utcnow()


def iso_or_none(value: datetime | None) -> str | None:
    """The ISO text of a time, or None when there is no time."""
    return value.isoformat() if value else None
