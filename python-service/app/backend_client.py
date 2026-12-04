"""Client for the Node backend's internal agent-action endpoint.

The Python service owns the reasoning (LangGraph workflow); the Node backend
owns the operational state (incidents, crews, SMS, Socket.IO broadcasts). This
module is the single write path back, authenticated with the shared
INTELLIGENCE_ACTION_KEY secret rather than a user JWT.
"""

from __future__ import annotations

from typing import Any

import httpx

from .config import settings


def _post(action: str, payload: dict[str, Any]) -> dict[str, Any]:
    if not settings.action_key:
        raise RuntimeError("INTELLIGENCE_ACTION_KEY is not configured")
    response = httpx.post(
        f"{settings.backend_api_url}/api/v1/internal/agent-action",
        json={"action": action, **payload},
        headers={"x-intelligence-key": settings.action_key},
        timeout=settings.agent_action_timeout_seconds,
    )
    if response.status_code >= 400:
        detail = response.text[:300]
        raise RuntimeError(f"backend {action} failed ({response.status_code}): {detail}")
    return response.json()


def dispatch(h3_index: str, crew_id: str | None, message: str | None, run_id: str) -> dict[str, Any]:
    return _post(
        "dispatch",
        {"h3Index": h3_index, "crewId": crew_id, "message": message, "runId": run_id},
    )


def escalate(incident_id: str, run_id: str) -> dict[str, Any]:
    return _post("escalate", {"incidentId": incident_id, "runId": run_id})


def notify(phones: list[str], message: str) -> dict[str, Any]:
    return _post("notify", {"phones": phones, "message": message})
