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


def request_approval(
    h3_index: str,
    *,
    run_id: str,
    severity: str,
    effective_risk: float,
    dispatch_message: str,
    recommended_resources: list[str],
    incident_id: str | None = None,
    crew_id: str | None = None,
    category: str | None = None,
) -> dict[str, Any]:
    """Ask the Node backend to email the operator a one-time approval link.

    This only requests human approval. It never dispatches a crew or changes
    incident status; the operator's click in the email does that.
    """
    return _post(
        "approval-request",
        {
            "h3Index": h3_index,
            "incidentId": incident_id,
            "runId": run_id,
            "severity": severity,
            "effectiveRisk": effective_risk,
            "dispatchMessage": dispatch_message,
            "recommendedResources": recommended_resources,
            "crewId": crew_id,
            "category": category,
        },
    )


def probe() -> dict[str, Any]:
    """Check that the backend is reachable and accepts this service's key.

    The key check runs before the action dispatch, so an unknown action is a
    safe probe: 422 means the shared secret matched, 401 means it did not, and
    nothing is created, dispatched or messaged either way.
    """
    url = f"{settings.backend_api_url}/api/v1/internal/agent-action"
    result: dict[str, Any] = {"url": url, "reachable": False, "keyAccepted": False}
    if not settings.action_key:
        result["reason"] = "INTELLIGENCE_ACTION_KEY is not configured"
        return result
    try:
        response = httpx.post(
            url,
            json={"action": "__diagnostic__"},
            headers={"x-intelligence-key": settings.action_key},
            timeout=settings.agent_action_timeout_seconds,
        )
    except Exception as error:
        result["reason"] = f"{type(error).__name__}: {str(error)[:240]}"
        return result
    result["reachable"] = True
    result["statusCode"] = response.status_code
    if response.status_code == 401:
        result["reason"] = (
            "Backend rejected the key: INTELLIGENCE_ACTION_KEY does not match "
            "the backend service's value."
        )
    elif response.status_code == 422:
        result["keyAccepted"] = True
        result["reason"] = "Backend reachable and the shared action key was accepted."
    else:
        result["reason"] = f"Unexpected response ({response.status_code}): {response.text[:200]}"
    return result
