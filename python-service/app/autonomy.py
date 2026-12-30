from __future__ import annotations

import logging
import threading
from datetime import datetime, timedelta, timezone
from typing import Any

from .agents import AGENT_ROLES, run_workflow
from .common import to_float as _number, utcnow_naive as _utcnow
from .config import settings
from .db import db
from .signals import active_alerts_by_cell

logger = logging.getLogger("metabolic.intelligence.autonomy")

CELL_FIELDS = {
    "h3Index": 1,
    "compositeRisk": 1,
    "forecastRisk": 1,
    "lastUpdated": 1,
    "telemetryStats.lastObservedAt": 1,
}


def _alert_severity(alerts: list[dict[str, Any]] | None) -> float:
    return _number(alerts[0].get("severity")) if alerts else 0.0


def effective_risk(cell: dict[str, Any], alert_severity: float = 0.0) -> float:
    """The strongest live signal: cell average, forecast peak, open alert.

    The composite score is an average, so a single severe road closure does
    not lift it; the alert carries the event severity instead.
    """
    return max(
        _number(cell.get("compositeRisk")),
        _number(cell.get("forecastRisk")),
        _number(alert_severity),
    )


def data_age_minutes(cell: dict[str, Any]) -> float | None:
    """How long ago anything was actually observed in this cell.

    ``telemetryStats.lastObservedAt`` is the last real observation; a cell
    recalculated from old telemetry keeps its old observation time, which is
    exactly the signal the freshness gate needs. ``lastUpdated`` is only a
    fallback for cells written before that field existed.
    """
    observed = (cell.get("telemetryStats") or {}).get("lastObservedAt")
    if not isinstance(observed, datetime):
        observed = cell.get("lastUpdated")
    if not isinstance(observed, datetime):
        return None
    if observed.tzinfo is None:
        observed = observed.replace(tzinfo=timezone.utc)
    return max(0.0, (datetime.now(timezone.utc) - observed).total_seconds() / 60)


class AgentAutonomy:
    """Run the agent workflow without waiting for an operator click.

    Two triggers share one worker, so the service never runs two LangGraph
    workflows at once:

    * ``urgent-risk`` - a cell whose effective risk (cell average, forecast
      peak, or an open alert) crosses the configured threshold. An open 9/10
      alert is urgent even when the cell average is 1.5;
    * ``routine-sweep`` - the highest-risk cells on a rotating cursor, so cell
      memory, retrieval evidence and learning samples keep moving quietly.

    Only live evidence counts: an alert must be OPEN/ACKNOWLEDGED and seen
    inside the evidence window, and the cell must have been observed inside it.
    A cell whose stored alert has since been resolved or expired is skipped
    rather than opened as a CRITICAL run. A per-cell cooldown and an hourly
    budget bound the work.

    Every run walks the five agents: Sentinel, Evidence, Planner, Approval and
    Operations. For HIGH or CRITICAL events the Approval Agent emails the
    operator a one-time link with the dispatch plan. The operator approves from
    that link without going to a site or console. Only then does the Node
    backend change status to DISPATCHED, assign the crew and notify the crew.
    The loop then reads the new status on its next pass.
    """

    def __init__(self) -> None:
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self._lock = threading.Lock()
        self.started_at: datetime | None = None
        self.last_cycle_at: datetime | None = None
        self.last_run_at: datetime | None = None
        self.last_error: str | None = None
        self.last_candidates: list[dict[str, Any]] = []
        self.last_skipped = {"stale": 0, "noData": 0}
        self.total_runs = 0
        self.sweep_cursor = 0
        self._run_times: list[datetime] = []
        self._last_sweep_at: datetime | None = None

    # ---- lifecycle -----------------------------------------------------

    def start(self) -> None:
        if not settings.autonomy_enabled or (
            self._thread and self._thread.is_alive()
        ):
            return
        self._stop.clear()
        self.started_at = datetime.now(timezone.utc)
        self._thread = threading.Thread(
            target=self._loop, name="intelligence-autonomy", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=3)

    def status(self) -> dict[str, Any]:
        with self._lock:
            cutoff = datetime.now(timezone.utc) - timedelta(hours=1)
            recent = [stamp for stamp in self._run_times if stamp >= cutoff]
            return {
                "enabled": settings.autonomy_enabled,
                "running": bool(
                    self._thread and self._thread.is_alive() and not self._stop.is_set()
                ),
                "intervalSeconds": settings.autonomy_interval_seconds,
                "cooldownMinutes": settings.autonomy_cooldown_minutes,
                "urgentRiskThreshold": settings.autonomy_urgent_risk,
                "evidenceMaxAgeMinutes": settings.evidence_max_age_minutes,
                "sweepMinutes": settings.autonomy_sweep_minutes,
                "sweepPool": settings.autonomy_sweep_pool,
                "maxPerCycle": settings.autonomy_max_per_cycle,
                "maxPerHour": settings.autonomy_max_per_hour,
                "runsLastHour": len(recent),
                "totalRuns": self.total_runs,
                "startedAt": self.started_at.isoformat() if self.started_at else None,
                "lastCycleAt": self.last_cycle_at.isoformat() if self.last_cycle_at else None,
                "lastRunAt": self.last_run_at.isoformat() if self.last_run_at else None,
                "lastCandidates": self.last_candidates,
                "lastSkipped": self.last_skipped,
                "lastError": self.last_error,
                "approvalChannel": "email",
                "agents": AGENT_ROLES,
            }

    # ---- decision loop -------------------------------------------------

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                self._cycle()
            except RuntimeError as error:
                # Provider-related errors (e.g., Cloudflare/OpenAI quota exceeded)
                # should be logged and retried later, not crash the loop.
                self._record_error(error)
            except Exception as error:
                # Unexpected errors are logged but the loop continues running.
                self._record_error(error)
            self._stop.wait(settings.autonomy_interval_seconds)

    def _record_error(self, error: Exception) -> None:
        with self._lock:
            self.last_error = f"{type(error).__name__}: {str(error)[:240]}"
        logger.warning("Autonomous agent cycle failed: %s: %s", type(error).__name__, error)

    def _budget_left(self) -> int:
        cutoff = datetime.now(timezone.utc) - timedelta(hours=1)
        with self._lock:
            self._run_times = [stamp for stamp in self._run_times if stamp >= cutoff]
            used = len(self._run_times)
        return max(0, settings.autonomy_max_per_hour - used)

    def _cooled_down(self, h3_index: str) -> bool:
        """No run for this cell, operator or autonomous, inside the cooldown."""
        since = _utcnow() - timedelta(minutes=settings.autonomy_cooldown_minutes)
        return (
            db().agent_runs.find_one(
                {"h3Index": h3_index, "createdAt": {"$gte": since}}, {"_id": 1}
            )
            is None
        )

    def _accept(self, cell: dict[str, Any]) -> tuple[float | None, str | None]:
        """Return ``(ageMinutes, skipReason)`` for the freshness gate."""
        age = data_age_minutes(cell)
        if age is None:
            return None, "noData"
        if age > settings.evidence_max_age_minutes:
            return age, "stale"
        return age, None

    def _sweep_due(self) -> bool:
        if not self._last_sweep_at:
            return True
        elapsed = datetime.now(timezone.utc) - self._last_sweep_at
        return elapsed >= timedelta(minutes=settings.autonomy_sweep_minutes)

    def _ranked_cells(
        self, alerts_by_cell: dict[str, list[dict[str, Any]]]
    ) -> list[dict[str, Any]]:
        cells = list(
            db().spatialcells.find({}, CELL_FIELDS).limit(settings.autonomy_scan_limit)
        )
        return sorted(
            (cell for cell in cells if cell.get("h3Index")),
            key=lambda cell: effective_risk(
                cell, _alert_severity(alerts_by_cell.get(cell["h3Index"]))
            ),
            reverse=True,
        )

    def _cycle(self) -> None:
        self.last_cycle_at = datetime.now(timezone.utc)
        candidates: list[dict[str, Any]] = []
        skipped: set[tuple[str, str]] = set()
        try:
            budget = min(self._budget_left(), settings.autonomy_max_per_cycle)
            if budget <= 0:
                return
            alerts_by_cell = active_alerts_by_cell()
            ranked = self._ranked_cells(alerts_by_cell)
            runs = 0

            # Urgent cells first: effective risk above the threshold, where a
            # live alert counts at its own severity.
            for cell in ranked:
                severity = _alert_severity(alerts_by_cell.get(cell["h3Index"]))
                if runs >= budget or effective_risk(cell, severity) < settings.autonomy_urgent_risk:
                    break
                age, skip = self._accept(cell)
                if skip:
                    skipped.add((skip, cell["h3Index"]))
                    continue
                if not self._cooled_down(cell["h3Index"]):
                    continue
                candidates.append(
                    {
                        "h3Index": cell["h3Index"],
                        "effectiveRisk": round(effective_risk(cell, severity), 2),
                        "alertSeverity": round(severity, 2),
                        "dataAgeMinutes": round(age or 0),
                        "reason": "urgent-risk",
                    }
                )
                if self._run(cell["h3Index"], "urgent-risk"):
                    runs += 1

            if runs == 0 and self._sweep_due():
                runs += self._sweep(
                    ranked, alerts_by_cell, budget, candidates, skipped
                )
        finally:
            with self._lock:
                self.last_candidates = candidates[:10]
                self.last_skipped = {
                    "stale": sum(1 for reason, _ in skipped if reason == "stale"),
                    "noData": sum(1 for reason, _ in skipped if reason == "noData"),
                }

    def _sweep(
        self,
        ranked: list[dict[str, Any]],
        alerts_by_cell: dict[str, list[dict[str, Any]]],
        budget: int,
        candidates: list[dict[str, Any]],
        skipped: set[tuple[str, str]],
    ) -> int:
        self._last_sweep_at = datetime.now(timezone.utc)
        pool = ranked[: max(1, settings.autonomy_sweep_pool)]
        runs = 0
        for _ in range(len(pool)):
            if runs >= budget:
                break
            cell = pool[self.sweep_cursor % len(pool)]
            self.sweep_cursor = (self.sweep_cursor + 1) % len(pool)
            age, skip = self._accept(cell)
            if skip:
                skipped.add((skip, cell["h3Index"]))
                continue
            if not self._cooled_down(cell["h3Index"]):
                continue
            severity = _alert_severity(alerts_by_cell.get(cell["h3Index"]))
            candidates.append(
                {
                    "h3Index": cell["h3Index"],
                    "effectiveRisk": round(effective_risk(cell, severity), 2),
                    "alertSeverity": round(severity, 2),
                    "dataAgeMinutes": round(age or 0),
                    "reason": "routine-sweep",
                }
            )
            if self._run(cell["h3Index"], "routine-sweep"):
                runs += 1
        return runs

    def _run(self, h3_index: str, reason: str) -> bool:
        try:
            result = run_workflow(h3_index, trigger="autonomous", reason=reason)
        except Exception as error:
            self._record_error(error)
            return False
        now = datetime.now(timezone.utc)
        with self._lock:
            self._run_times.append(now)
            self.total_runs += 1
            self.last_run_at = now
        logger.info(
            "Autonomous 5-agent run %s on %s (%s, %s/%s, email approval %s).",
            result.get("runId"),
            h3_index,
            reason,
            result.get("severity"),
            result.get("urgency"),
            (result.get("approval") or {}).get("status"),
        )
        return True


_autonomy = AgentAutonomy()


def start_autonomy() -> None:
    _autonomy.start()


def stop_autonomy() -> None:
    _autonomy.stop()


def autonomy_status() -> dict[str, Any]:
    return _autonomy.status()
