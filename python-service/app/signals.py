from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from .config import settings
from .db import db

# The Node alert service owns the lifecycle (OPEN -> ACKNOWLEDGED ->
# RESOLVED/EXPIRED). Only these statuses describe a hazard still happening.
ACTIVE_STATUSES = ("OPEN", "ACKNOWLEDGED")

FIELDS = {
    "h3Index": 1,
    "title": 1,
    "severity": 1,
    "status": 1,
    "category": 1,
    "lastSeenAt": 1,
}


def _number(value: Any, default: float = 0.0) -> float:
    try:
        parsed = float(value)
        return parsed if parsed == parsed else default
    except (TypeError, ValueError):
        return default


def _utcnow() -> datetime:
    """Naive UTC, matching the tz_aware=False Mongo client."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _alert_since() -> datetime:
    """Match the Node alert monitor's expiry window."""
    return _utcnow() - timedelta(minutes=settings.alert_max_age_minutes)


def _shape(document: dict[str, Any]) -> dict[str, Any]:
    seen = document.get("lastSeenAt")
    return {
        "h3Index": document.get("h3Index"),
        "title": document.get("title"),
        "severity": round(_number(document.get("severity")), 2),
        "status": document.get("status"),
        "category": document.get("category"),
        "lastSeenAt": seen.isoformat() if isinstance(seen, datetime) else None,
    }


def active_alerts(h3_index: str, limit: int = 5) -> list[dict[str, Any]]:
    """Alerts for one cell that are still open and still being observed."""
    documents = (
        db()
        .alerts.find(
            {
                "h3Index": h3_index,
                "status": {"$in": list(ACTIVE_STATUSES)},
                "lastSeenAt": {"$gte": _alert_since()},
            },
            FIELDS,
        )
        .sort([("severity", -1), ("lastSeenAt", -1)])
        .limit(limit)
    )
    return [_shape(document) for document in documents]


def active_alerts_by_cell(limit: int = 500) -> dict[str, list[dict[str, Any]]]:
    """The same query for every cell at once, for the scheduler."""
    grouped: dict[str, list[dict[str, Any]]] = {}
    documents = (
        db()
        .alerts.find(
            {
                "status": {"$in": list(ACTIVE_STATUSES)},
                "lastSeenAt": {"$gte": _alert_since()},
            },
            FIELDS,
        )
        .sort([("severity", -1), ("lastSeenAt", -1)])
        .limit(limit)
    )
    for document in documents:
        h3_index = document.get("h3Index")
        if h3_index:
            grouped.setdefault(h3_index, []).append(_shape(document))
    return grouped


def signal(
    cell: dict[str, Any], alerts: list[dict[str, Any]] | None = None
) -> dict[str, Any]:
    """The operational picture: the cell average plus the alerts that are live.

    The composite score is a weighted average over the whole cell, so one
    severe road closure rarely lifts it past 3. An open alert carries its own
    severity (up to 9) and is the event an agent should act on. A high
    ``alertScore`` left over from an expired alert is recorded as stale, not
    treated as live.
    """
    live = alerts if alerts is not None else active_alerts(cell.get("h3Index") or "")
    composite = _number(cell.get("compositeRisk"))
    forecast = _number(cell.get("forecastRisk"))
    alert_severity = live[0]["severity"] if live else 0.0
    effective = max(composite, forecast, alert_severity)
    if alert_severity > 0 and alert_severity >= max(composite, forecast):
        basis = "alert"
    elif forecast > composite:
        basis = "forecast"
    elif composite > 0:
        basis = "composite"
    else:
        basis = "none"
    return {
        "effectiveRisk": round(effective, 2),
        "alertSeverity": round(alert_severity, 2),
        "alertLevel": (
            "CRITICAL" if alert_severity >= 7 else "WARNING" if alert_severity >= 5 else None
        ),
        "recordedAlertRisk": round(_number(cell.get("alertScore")), 2),
        # The cell snapshot still advertises a hazard whose alert has closed.
        "staleAlerts": bool(_number(cell.get("alertScore")) >= 5 and not live),
        "alerts": live,
        "basis": basis,
        "source": "alerts collection (active status, inside the evidence window)",
    }


def _age_minutes(value: Any) -> float | None:
    if not isinstance(value, datetime):
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return round(max(0.0, (datetime.now(timezone.utc) - value).total_seconds() / 60), 1)


def evidence_summary() -> dict[str, Any]:
    """Why the agents can or cannot act right now.

    This is the honest answer to an idle intelligence layer: no live alerts
    and no fresh cell means there is nothing to act on, not that the agents
    are broken.
    """
    cell_since = _utcnow() - timedelta(minutes=settings.evidence_max_age_minutes)
    active = db().alerts.count_documents(
        {
            "status": {"$in": list(ACTIVE_STATUSES)},
            "lastSeenAt": {"$gte": _alert_since()},
        }
    )
    fresh_cells = db().spatialcells.count_documents({"lastUpdated": {"$gte": cell_since}})
    newest_cell = db().spatialcells.find_one(
        {}, sort=[("lastUpdated", -1)], projection={"lastUpdated": 1}
    )
    newest_alert = db().alerts.find_one(
        {"status": {"$in": list(ACTIVE_STATUSES)}},
        sort=[("lastSeenAt", -1)],
        projection={"lastSeenAt": 1},
    )
    observation_age = _age_minutes((newest_cell or {}).get("lastUpdated"))
    standby = fresh_cells == 0 and active == 0
    return {
        "standby": standby,
        "reason": (
            "no cell updated and no live alert; agents wait for evidence "
            "instead of acting on a stale snapshot"
            if standby
            else f"{active} active alert(s) and {fresh_cells} fresh cell(s) available"
        ),
        "activeAlerts": active,
        "freshCells": fresh_cells,
        "freshestObservationAgeMinutes": observation_age,
        "freshestActiveAlertAgeMinutes": _age_minutes((newest_alert or {}).get("lastSeenAt")),
        "maxEvidenceAgeMinutes": settings.evidence_max_age_minutes,
        "maxAlertAgeMinutes": settings.alert_max_age_minutes,
    }
