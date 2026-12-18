from __future__ import annotations

import time
import uuid
from datetime import datetime, timezone
from typing import Any, TypedDict

from langgraph.graph import END, StateGraph

from .backend_client import dispatch as backend_dispatch, escalate as backend_escalate
from .common import CITY_FAMILIES, canonical_city, to_datetime as _dt, to_float as _number
from .config import settings
from .db import db, json_safe
from .h3_service import cell_document, graph_analysis, now_iso, risk_level
from .memory_service import build_memory
from .rag_service import build_brief, retrieve
from .signals import signal as live_signal


# Where the persisted incident status sits in the response cycle.
STAGE_BY_STATUS = {
    "DETECTED": "awaiting-approval",
    "APPROVED": "awaiting-crew",
    "DISPATCHED": "crew-assigned",
    "ACKNOWLEDGED": "crew-accepted",
    "ARRIVED": "on-site",
    "RESOLVED": "closed",
    "ESCALATED": "escalated",
    "OVERRIDDEN": "operator-override",
    "DRY_RUN": "advisory-only",
}

# A crew's own history beats the default, so a cell with no history is the
# only case that falls back to these minutes.
BASE_RESOLUTION_MINUTES = {"CRITICAL": 90, "HIGH": 150, "MODERATE": 240, "LOW": 360}

# An incident open for this many escalation windows counts as a deviation.
DEVIATION_WINDOWS = 2


class IncidentState(TypedDict, total=False):
    runId: str
    h3Index: str
    startedAt: str
    cell: dict[str, Any]
    incident: dict[str, Any] | None
    memory: dict[str, Any]
    signal: dict[str, Any]
    category: str
    severity: str
    urgency: str
    riskAssessment: dict[str, Any]
    graph: dict[str, Any]
    retrieval: dict[str, Any]
    recommendedResources: list[str]
    similarIncidents: list[dict[str, Any]]
    relevantSops: list[dict[str, Any]]
    assignedCrews: list[dict[str, Any]]
    estimatedResolutionMinutes: int | None
    dispatchMessage: str
    brief: dict[str, Any]
    notifications: list[dict[str, Any]]
    progress: dict[str, Any]
    escalation: dict[str, Any]
    learning: dict[str, Any]
    trace: list[dict[str, Any]]
    canAct: bool
    actions: list[dict[str, Any]]


def _trace(state: IncidentState, node: str, summary: str, started: float, detail: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    entry = {
        "node": node,
        "status": "complete",
        "at": now_iso(),
        "durationMs": round((time.perf_counter() - started) * 1000, 1),
        "summary": summary,
    }
    if detail:
        entry["detail"] = detail
    return [*(state.get("trace") or []), entry]


def _action_severities() -> set[str]:
    """Severities allowed to take real backend actions."""
    return set(settings.action_severities)


def _can_act(state: IncidentState) -> bool:
    return bool(state.get("canAct")) and settings.agent_actions_enabled


def _incident_category(
    cell: dict[str, Any],
    incident: dict[str, Any] | None,
    live_alerts: list[dict[str, Any]],
) -> str:
    text = " ".join(
        str(part or "")
        for part in (
            (cell.get("context") or {}).get("streets"),
            (cell.get("context") or {}).get("waterway"),
            [alert.get("title") for alert in live_alerts],
            ((incident or {}).get("action") or {}).get("actionNarrative") if incident else "",
        )
    ).lower()
    if any(word in text for word in ("flood", "water", "drain", "rain", "ponding", "nallah")):
        return "flood"
    if any(word in text for word in ("traffic", "road", "closure", "congestion", "diversion")):
        return "traffic"
    if any(word in text for word in ("medical", "injury", "health")):
        return "medical"
    return "municipal-hazard"


def detect_incident(state: IncidentState) -> IncidentState:
    started = time.perf_counter()
    cell = state.get("cell") or {}
    incident = state.get("incident")
    category = _incident_category(
        cell, incident, (state.get("signal") or {}).get("alerts") or []
    )
    return {
        **state,
        "category": category,
        "trace": _trace(
            state,
            "detect_incident",
            f"Detected {category} context in {cell.get('h3Index')}.",
            started,
            {"incidentId": (incident or {}).get("_id"), "status": (incident or {}).get("status", "dry-run")},
        ),
    }


def risk_assessment(state: IncidentState) -> IncidentState:
    started = time.perf_counter()
    cell = state.get("cell") or {}
    scores = cell.get("scores") or {}
    signal_state = state.get("signal") or live_signal(cell)
    current = _number(cell.get("compositeRisk"))
    # Live alert severity, not cell.alertScore: the stored score outlives the
    # alert that produced it, so it can only describe a hazard that is over.
    alert = _number(signal_state.get("alertSeverity"))
    forecast_document = cell.get("forecast") or {}
    forecast_peak = _number(cell.get("forecastRisk"))
    if not forecast_peak:
        # Older cells may only carry the point series; a peak at minute zero
        # must still count, which a truthiness check on peakMinutes lost.
        forecast_peak = max(
            (_number(point.get("risk")) for point in forecast_document.get("points") or []),
            default=0.0,
        )
    effective = max(current, alert, forecast_peak)
    severity = risk_level(effective)
    forecast_points = forecast_document.get("points") or []
    rising = bool(forecast_points) and _number(forecast_points[-1].get("risk")) > current + 0.5
    urgency = "immediate" if severity == "CRITICAL" else "urgent" if severity == "HIGH" or rising else "scheduled" if severity == "MODERATE" else "monitor"
    graph = graph_analysis(cell.get("h3Index", ""), rings=2)
    assessment = {
        "currentRisk": round(current, 2),
        "alertRisk": round(alert, 2),
        "recordedAlertRisk": round(_number(cell.get("alertScore")), 2),
        "staleAlerts": bool(signal_state.get("staleAlerts")),
        "activeAlerts": signal_state.get("alerts") or [],
        "basis": signal_state.get("basis"),
        "forecastRisk": round(forecast_peak, 2),
        "effectiveRisk": round(effective, 2),
        "scores": {
            "mobility": round(_number(scores.get("mobility")), 2),
            "climate": round(_number(scores.get("climate")), 2),
            "vulnerability": round(_number(scores.get("vulnerability")), 2),
        },
        "rising": rising,
        "cascadeDelta": graph.get("cascadeDelta", 0),
        "cascadeDirection": graph.get("cascadeDirection", "stable"),
        "criticalHub": graph.get("criticalHub"),
        "method": "deterministic risk assessment over the cell average, live alerts and forecast",
    }
    return {
        **state,
        "severity": severity,
        "urgency": urgency,
        "riskAssessment": assessment,
        "graph": graph,
        "trace": _trace(
            state,
            "risk_assessment",
            f"{severity} severity, {urgency} urgency, cascade {assessment['cascadeDirection']}.",
            started,
            assessment,
        ),
    }


def context_retrieval(state: IncidentState) -> IncidentState:
    started = time.perf_counter()
    cell = state.get("cell") or {}
    context = cell.get("context") or {}
    alerts = (state.get("signal") or {}).get("alerts") or []
    # Real words only: a numeric risk in the text becomes single-digit tokens
    # that match nothing, while the severity word is evidence the corpus uses.
    query = " ".join(
        str(part or "")
        for part in (
            state.get("severity"),
            state.get("category"),
            context.get("waterway"),
            " ".join(context.get("streets") or []),
            " ".join(str(alert.get("title") or "") for alert in alerts[:3]),
        )
    )
    retrieval = retrieve(
        cell.get("h3Index", ""),
        query=query,
        k=6,
        # The cell document is already loaded, so do not read it again.
        city_code=cell.get("cityCode"),
    )
    return {
        **state,
        "retrieval": retrieval,
        "similarIncidents": retrieval.get("incidents", []),
        "relevantSops": retrieval.get("sops", []),
        "trace": _trace(
            state,
            "context_retrieval",
            f"Retrieved {len(retrieval.get('results', []))} evidence documents on seven signals.",
            started,
            {
                "query": retrieval.get("query"),
                "results": len(retrieval.get("results", [])),
                "weakMatch": retrieval.get("weakMatch"),
            },
        ),
    }


def _city_variants(city: str | None) -> list[str]:
    """Every code that names this municipality, once each, canonical first."""
    if not city:
        return []
    canonical = canonical_city(city)
    family = CITY_FAMILIES.get(canonical)
    if not family:
        return [city]
    return [canonical, *(code for code in family if code != canonical)]


def _playbook_resources(
    cell: dict[str, Any], category: str, alert_severity: float = 0.0
) -> list[str]:
    resources: list[str] = []
    composite = _number(cell.get("compositeRisk"))
    alert = _number(alert_severity)
    forecast = _number(cell.get("forecastRisk"))
    if not forecast:
        forecast = max(
            (_number(point.get("risk")) for point in (cell.get("forecast") or {}).get("points") or []),
            default=0.0,
        )
    # Severity follows the strongest live signal, so a 9/10 road-closure alert
    # in an otherwise quiet cell still earns a real response instead of the
    # inspection crew meant for a quiet cell.
    effective = max(composite, alert, forecast)
    scores = cell.get("scores") or {}
    if effective < 3:
        # A low cell with no separate alert does not justify a field
        # deployment. Inspection is the proportionate response.
        return ["Municipal Quick Response Inspection Crew"]
    # The compound-hazard branch stays keyed to the averaged cell risk: one
    # severe road alert must not summon a flood rescue unit.
    if composite >= 8.5 or (composite >= 6 and alert >= 8.5):
        resources.extend(["SDRF Emergency Rescue Unit", "High-Capacity Dewatering Pump (100 HP)", "Traffic Diversion & Police Control Unit"])
    if category == "flood" or _number(scores.get("climate")) >= 7:
        resources.extend(["Municipal Dewatering Pump Truck", "Nagar Nigam Stormwater Drainage Squad"])
    if category == "traffic" or _number(scores.get("mobility")) >= 7:
        resources.extend(["Traffic Management & Diverter Crew", "Heavy Road Clearing & Recovery Vehicle"])
    if _number(scores.get("vulnerability")) >= 7:
        resources.extend(["Civil Defense & Slum Relief Team", "Emergency Medical First Responder Unit"])
    if not resources:
        resources.append("Municipal Quick Response Inspection Crew")
    seen = set()
    return [resource for resource in resources if not (resource in seen or seen.add(resource))]


def resource_allocation(state: IncidentState) -> IncidentState:
    started = time.perf_counter()
    cell = state.get("cell") or {}
    city = cell.get("cityCode")
    city_variants = _city_variants(city)
    resources = _playbook_resources(
        cell,
        state.get("category", "municipal-hazard"),
        _number((state.get("signal") or {}).get("alertSeverity")),
    )
    crews = list(
        db()
        .users.find(
            {"role": "field_crew", "active": True, **(({"cityCode": {"$in": city_variants}}) if city_variants else {})},
            {"name": 1, "role": 1, "cityCode": 1, "staffId": 1},
        )
        .limit(5)
    )
    if not crews:
        crews = list(db().users.find({"role": "field_crew", "active": True}, {"name": 1, "role": 1, "cityCode": 1, "staffId": 1}).limit(3))
    assigned = [
        {
            "id": str(crew.get("_id")),
            "name": crew.get("name"),
            "staffId": crew.get("staffId"),
            "cityCode": crew.get("cityCode"),
            "match": "same-city" if crew.get("cityCode") in city_variants else "cross-city backup",
        }
        for crew in crews[:2]
    ]
    memory = state.get("memory") or {}
    # A history value can be missing, zero or text; only a positive number is
    # a useful estimate, and round() on text would break the whole run.
    historical = _number((memory.get("personality") or {}).get("averageResolutionMinutes"))
    base = BASE_RESOLUTION_MINUTES.get(state.get("severity", "LOW"), 240)
    estimated = round(historical) if assigned and historical > 0 else base
    return {
        **state,
        "recommendedResources": resources,
        "assignedCrews": assigned,
        "estimatedResolutionMinutes": estimated,
        "trace": _trace(
            state,
            "resource_allocation",
            f"Prepared {len(resources)} resource types and {len(assigned)} crew options; estimated {estimated} minutes.",
            started,
            {"resources": resources, "crews": assigned},
        ),
    }


def communication(state: IncidentState) -> IncidentState:
    started = time.perf_counter()
    cell = state.get("cell") or {}
    alert_severity = _number((state.get("signal") or {}).get("alertSeverity"))
    # One owner for the resource list: the allocation node. Computing it again
    # here could pick a different list from the one the trace reported.
    resources = state.get("recommendedResources") or []
    sops = state.get("relevantSops") or []
    effective = (state.get("riskAssessment") or {}).get("effectiveRisk", _number(cell.get("compositeRisk")))
    action_word = "Monitor; inspect" if state.get("severity") == "LOW" else "Deploy"
    recorded_alert = _number((state.get("riskAssessment") or {}).get("recordedAlertRisk"))
    stale_note = (
        f" The cell records a {recorded_alert:.1f}/10 alert that is no longer active; "
        "re-observe the cell before committing resources."
        if (state.get("signal") or {}).get("staleAlerts")
        else ""
    )
    dispatch = (
        f"[METABOLIC CITY {state.get('severity')}] H3 {cell.get('h3Index')} | "
        f"Effective risk {_number(effective):.1f}/10 (cell {_number(cell.get('compositeRisk')):.1f}, "
        f"active alert {alert_severity:.1f}) | {state.get('category')} | "
        f"{action_word}: {', '.join(resources[:3]) or 'field inspection'}. "
        + ("Agent authorized to dispatch." if state.get("canAct") else "Operator confirmation required.")
    )
    fallback = (
        f"{state.get('severity')} priority in {cell.get('h3Index')}. "
        f"The effective risk is {_number(effective):.1f}/10: cell composite "
        f"{_number(cell.get('compositeRisk')):.1f}, strongest active alert {alert_severity:.1f}. "
        f"Recommended resources: {', '.join(resources) or 'field inspection'}. "
        f"Reference: {sops[0]['title'] if sops else 'municipal playbook'}."
        f"{stale_note} "
        "Verify the site before committing the dispatch; this brief is decision support, not a field measurement."
    )
    brief = build_brief(
        cell,
        state.get("retrieval") or {},
        fallback,
        severity=state.get("severity"),
        urgency=state.get("urgency"),
        effective_risk=_number(effective),
        resources=resources,
        alerts=(state.get("signal") or {}).get("alerts") or [],
        stale_alerts=bool((state.get("signal") or {}).get("staleAlerts")),
        recorded_alert_risk=recorded_alert,
    )
    return {
        **state,
        "dispatchMessage": dispatch,
        "brief": brief,
        "notifications": [
            {"channel": "operator", "status": "queued-in-advisory", "message": "Incident brief attached to the cell."},
            {
                "channel": "field-crew",
                "status": "agent-dispatch" if state.get("canAct") else "not-sent",
                "message": (
                    "Dispatch SMS sent by the backend when the execution agent commits the assignment."
                    if state.get("canAct")
                    else f"{len(state.get('assignedCrews') or [])} crew options prepared; dispatch remains an operator action."
                ),
            },
            {"channel": "emergency-services", "status": "not-sent", "message": "Only a critical operator-approved incident should page emergency services."},
        ],
        "trace": _trace(
            state,
            "communication",
            "Generated a grounded dispatch brief and a dry-run notification plan.",
            started,
            {"briefProvider": brief.get("provider"), "dispatch": dispatch},
        ),
    }


def execution(state: IncidentState) -> IncidentState:
    started = time.perf_counter()
    incident = state.get("incident") or {}
    cell = state.get("cell") or {}
    status = str(incident.get("status") or "DRY_RUN").upper()
    stage = STAGE_BY_STATUS.get(status, "unknown")
    detected = _dt(incident.get("detectedAt"))
    elapsed = round((datetime.now(timezone.utc) - detected).total_seconds() / 60) if detected else None
    deviation = status == "ESCALATED" or (
        elapsed is not None
        and elapsed > settings.escalation_minutes * DEVIATION_WINDOWS
        and status not in ("RESOLVED", "OVERRIDDEN")
    )
    progress = {
        "status": status,
        "stage": stage,
        "elapsedMinutes": elapsed,
        "deviationDetected": deviation,
        "resolved": status == "RESOLVED",
        "note": "The execution agent reads the persisted incident; it does not move crews or change status.",
    }

    actions = list(state.get("actions") or [])
    # Autonomous mode: the agent commits the dispatch itself through the
    # backend's internal action endpoint. Advisory mode only describes it.
    if (
        _can_act(state)
        and state.get("severity") in _action_severities()
        and status in ("", "DETECTED", "DRY_RUN", "APPROVED")
    ):
        crew = (state.get("assignedCrews") or [{}])[0] or {}
        try:
            result = backend_dispatch(
                cell.get("h3Index", ""),
                crew.get("id"),
                state.get("dispatchMessage"),
                state.get("runId", ""),
            )
            dispatched_incident = result.get("incident") or {}
            actions.append({
                "type": "dispatch",
                "ok": True,
                "dispatched": result.get("dispatched"),
                "reason": result.get("reason"),
                "incidentId": dispatched_incident.get("_id"),
                "status": dispatched_incident.get("status"),
                "crewId": (result.get("crew") or {}).get("id"),
                "sms": result.get("sms"),
                "email": result.get("email"),
            })
            progress.update({
                "status": dispatched_incident.get("status") or status,
                "stage": "crew-assigned" if result.get("dispatched") else stage,
                "executedBy": "agent",
                "note": "Agent dispatched the incident through the backend action API.",
            })
            # Keep the state's incident in sync so the escalation node can
            # act on the incident the agent just created or updated.
            if dispatched_incident.get("_id"):
                state = {
                    **state,
                    "incident": {
                        **incident,
                        "_id": dispatched_incident.get("_id"),
                        "status": dispatched_incident.get("status"),
                        "detectedAt": dispatched_incident.get("detectedAt") or incident.get("detectedAt"),
                    },
                }
        except Exception as error:
            actions.append({"type": "dispatch", "ok": False, "error": str(error)[:240]})
            progress["note"] = f"Agent dispatch attempted but failed: {str(error)[:160]}"

    return {
        **state,
        "progress": progress,
        "actions": actions,
        "trace": _trace(
            state,
            "execution",
            f"Incident is {stage}; deviation {'detected' if deviation else 'not detected'}.",
            started,
            {**progress, "actions": actions},
        ),
    }


def escalation(state: IncidentState) -> IncidentState:
    started = time.perf_counter()
    progress = state.get("progress") or {}
    elapsed = progress.get("elapsedMinutes")
    threshold = settings.escalation_minutes
    should_escalate = (
        not progress.get("resolved")
        and state.get("severity") in ("CRITICAL", "HIGH")
        and ((elapsed is not None and elapsed >= threshold) or progress.get("deviationDetected") or progress.get("stage") == "escalated")
    )
    actions = list(state.get("actions") or [])
    executed = False
    if should_escalate and _can_act(state) and (state.get("incident") or {}).get("_id"):
        try:
            result = backend_escalate(str(state["incident"]["_id"]), state.get("runId", ""))
            actions.append({
                "type": "escalate",
                "ok": True,
                "escalated": result.get("escalated"),
                "reason": result.get("reason"),
            })
            executed = bool(result.get("escalated"))
        except Exception as error:
            actions.append({"type": "escalate", "ok": False, "error": str(error)[:240]})
    # The reason must name the rule that fired. A deviation or a status that is
    # already escalated can recommend escalation with no elapsed time at all.
    if not should_escalate:
        reason, triggered_by = "No escalation threshold crossed", None
    elif elapsed is not None and elapsed >= threshold:
        reason, triggered_by = f"Unacknowledged for {elapsed} minutes", "age"
    elif progress.get("deviationDetected"):
        reason, triggered_by = "Execution deviation detected", "deviation"
    else:
        reason, triggered_by = "Incident is already escalated", "status"
    result = {
        "recommended": should_escalate,
        "thresholdMinutes": threshold,
        "reason": reason,
        "triggeredBy": triggered_by,
        "action": "notify-administrator-and-request-backup" if should_escalate else "continue-monitoring",
        "executed": executed,
        "note": (
            "Agent escalated the incident through the backend action API."
            if executed
            else "Advisory only. The Node escalation monitor owns the persisted escalation state."
        ),
    }
    return {
        **state,
        "escalation": result,
        "actions": actions,
        "trace": _trace(
            state,
            "escalation",
            "Escalation recommended." if should_escalate else "No escalation recommended.",
            started,
            result,
        ),
    }


def learning(state: IncidentState) -> IncidentState:
    started = time.perf_counter()
    cell = state.get("cell") or {}
    incident = state.get("incident") or {}
    memory = state.get("memory") or {}
    sample = {
        "runId": state.get("runId"),
        "h3Index": cell.get("h3Index"),
        "incidentId": incident.get("_id"),
        "category": state.get("category"),
        "severity": state.get("severity"),
        "resolved": (state.get("progress") or {}).get("resolved", False),
        "resolutionMinutes": (state.get("progress") or {}).get("elapsedMinutes"),
        "outcome": "resolved" if (state.get("progress") or {}).get("resolved") else "open",
        "createdAt": datetime.now(timezone.utc),
    }
    db().cell_memories.update_one(
        {"h3Index": cell.get("h3Index")},
        {
            "$push": {"learningSamples": {"$each": [sample], "$slice": -100}},
            "$set": {"lastAgentRunAt": datetime.now(timezone.utc)},
            "$inc": {"agentRunCount": 1},
        },
        upsert=True,
    )
    result = {
        "cellMemoryUpdated": True,
        "sampleRecorded": True,
        "modelRetraining": "deferred-offline",
        "reason": "Online learning stores the outcome sample; retraining a predictive model is an offline batch job, not a request-time action.",
        "personalityBefore": (memory.get("personality") or {}).get("label"),
    }
    return {
        **state,
        "learning": result,
        "trace": _trace(
            state,
            "learning",
            "Stored the outcome sample in cell memory; model retraining is scheduled offline.",
            started,
            result,
        ),
    }


workflow = StateGraph(IncidentState)
workflow.add_node("detect_incident", detect_incident)
workflow.add_node("risk_assessment", risk_assessment)
workflow.add_node("context_retrieval", context_retrieval)
workflow.add_node("resource_allocation", resource_allocation)
workflow.add_node("communication", communication)
workflow.add_node("execution", execution)
workflow.add_node("escalation_agent", escalation)
workflow.add_node("learning_agent", learning)
workflow.set_entry_point("detect_incident")
workflow.add_edge("detect_incident", "risk_assessment")
workflow.add_edge("risk_assessment", "context_retrieval")
workflow.add_edge("context_retrieval", "resource_allocation")
workflow.add_edge("resource_allocation", "communication")
workflow.add_edge("communication", "execution")
workflow.add_edge("execution", "escalation_agent")
workflow.add_edge("escalation_agent", "learning_agent")
workflow.add_edge("learning_agent", END)
incident_graph = workflow.compile()


def run_workflow(
    h3_index: str,
    incident_id: str | None = None,
    *,
    trigger: str = "operator",
    reason: str | None = None,
    act: bool = False,
) -> dict[str, Any]:
    cell = cell_document(h3_index)
    if not cell:
        raise ValueError("cell-not-found")
    incident = None
    if incident_id:
        from bson import ObjectId

        try:
            incident = db().incidents.find_one({"_id": ObjectId(incident_id)})
        except Exception:
            incident = None
    if not incident:
        incident = db().incidents.find_one({"h3Index": h3_index}, sort=[("detectedAt", -1)])
    incident = json_safe(incident) if incident else None
    memory = build_memory(h3_index)
    signal_state = live_signal(cell)
    run_id = str(uuid.uuid4())
    # Autonomous sweeps may commit real actions; operator-triggered runs stay
    # advisory unless the caller explicitly passes act=true.
    can_act = settings.agent_actions_enabled and (trigger == "autonomous" or act)
    initial: IncidentState = {
        "runId": run_id,
        "h3Index": h3_index,
        "startedAt": now_iso(),
        "cell": json_safe(cell),
        "incident": incident,
        "memory": memory,
        "signal": signal_state,
        "trace": [],
        "canAct": can_act,
        "actions": [],
    }
    result = incident_graph.invoke(initial)
    run = {
        "runId": run_id,
        "h3Index": h3_index,
        "incidentId": (incident or {}).get("_id"),
        "category": result.get("category"),
        "severity": result.get("severity"),
        "urgency": result.get("urgency"),
        "riskAssessment": result.get("riskAssessment"),
        "signal": result.get("signal"),
        "assignedCrews": result.get("assignedCrews"),
        "estimatedResolutionMinutes": result.get("estimatedResolutionMinutes"),
        "dispatchMessage": result.get("dispatchMessage"),
        "brief": result.get("brief"),
        "notifications": result.get("notifications"),
        "progress": result.get("progress"),
        "escalation": result.get("escalation"),
        "learning": result.get("learning"),
        "evidence": {
            "similarIncidents": result.get("similarIncidents"),
            "relevantSops": result.get("relevantSops"),
        },
        "trace": result.get("trace"),
        "completedAt": now_iso(),
        "trigger": trigger,
        "reason": reason,
        "mode": "autonomous" if can_act else "advisory",
        "dryRun": not can_act,
        "actions": result.get("actions") or [],
    }
    db().agent_runs.insert_one({**json_safe(run), "createdAt": datetime.now(timezone.utc)})
    return json_safe(run)


def latest_runs(h3_index: str, limit: int = 5) -> list[dict[str, Any]]:
    return [json_safe(run) for run in db().agent_runs.find({"h3Index": h3_index}).sort("createdAt", -1).limit(limit)]