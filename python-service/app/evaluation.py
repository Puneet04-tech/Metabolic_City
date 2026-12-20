"""Deterministic offline evaluation for the intelligence agents.

It needs no MongoDB, no network and no credentials. It measures five things
on fixed, generated cases:

* risk band accuracy (effective risk -> severity),
* resource selection recall and exact match (playbook -> required resources),
* agent routing accuracy (which severity goes to the Approval Agent),
* brief guard accuracy (a conflicting LLM brief must be rejected),
* retrieval recall@3 on a small labelled corpus.

Run it from the service:

    .venv/Scripts/python.exe -c "from app.evaluation import run_evaluation; import json; print(json.dumps(run_evaluation(), indent=2))"
"""

from __future__ import annotations

import time
import unittest.mock
from datetime import datetime, timedelta, timezone
from typing import Any

import h3

from . import agents
from . import rag_service as rag
from .h3_service import risk_level

SUITE = "metabolic-city-offline-eval-v1"

QUERY_CELL = "883d914f17fffff"
NEIGHBOURS = sorted(cell for cell in h3.grid_disk(QUERY_CELL, 1) if cell != QUERY_CELL)
NEIGHBOUR_CELL = NEIGHBOURS[0]
SECOND_NEIGHBOUR_CELL = NEIGHBOURS[1]
FAR_CELL = "88608b0b13fffff"
BHOPAL = "CITY-MP-BPL"
INDORE = "CITY-MP-IDR"

INSPECTION = "Municipal Quick Response Inspection Crew"
SDRF = "SDRF Emergency Rescue Unit"
HIGH_PUMP = "High-Capacity Dewatering Pump (100 HP)"
POLICE = "Traffic Diversion & Police Control Unit"
PUMP_TRUCK = "Municipal Dewatering Pump Truck"
DRAINAGE = "Nagar Nigam Stormwater Drainage Squad"
TRAFFIC_CREW = "Traffic Management & Diverter Crew"
RECOVERY = "Heavy Road Clearing & Recovery Vehicle"
CIVIL_DEFENSE = "Civil Defense & Slum Relief Team"
MEDICAL = "Emergency Medical First Responder Unit"

SEVERITIES = ["LOW", "MODERATE", "HIGH", "CRITICAL"]
SEVERITY_RANK = {"LOW": 0, "MODERATE": 1, "HIGH": 2, "CRITICAL": 3}
# Specification thresholds, kept independent of h3_service.risk_level.
RISK_CASES = [(index / 10, index) for index in range(101)]


def _expected_risk_band(tenths: int) -> str:
    if tenths < 30:
        return "LOW"
    if tenths < 50:
        return "MODERATE"
    if tenths < 70:
        return "HIGH"
    return "CRITICAL"


RESOURCE_COMPOSITES = [1.0, 4.0, 6.0, 8.5]
RESOURCE_ALERTS = [0.0, 9.0]
RESOURCE_CATEGORIES = ["flood", "traffic", "municipal-hazard"]
RESOURCE_SCORES = [
    {},
    {"climate": 7.0, "mobility": 7.0, "vulnerability": 7.0},
]


def _expected_resources(
    composite: float, alert: float, category: str, scores: dict[str, float]
) -> list[str]:
    if max(composite, alert) < 3:
        return [INSPECTION]
    resources: list[str] = []
    if composite >= 8.5 or (composite >= 6 and alert >= 8.5):
        resources.extend([SDRF, HIGH_PUMP, POLICE])
    if category == "flood" or scores.get("climate", 0.0) >= 7:
        resources.extend([PUMP_TRUCK, DRAINAGE])
    if category == "traffic" or scores.get("mobility", 0.0) >= 7:
        resources.extend([TRAFFIC_CREW, RECOVERY])
    if scores.get("vulnerability", 0.0) >= 7:
        resources.extend([CIVIL_DEFENSE, MEDICAL])
    return resources or [INSPECTION]


RESOURCE_CASES = [
    {
        "name": f"c{composite}-a{alert}-{category}-s{scores_index}",
        "cell": {"compositeRisk": composite, "scores": scores},
        "category": category,
        "alert": alert,
        "expected": _expected_resources(composite, alert, category, scores),
    }
    for composite in RESOURCE_COMPOSITES
    for alert in RESOURCE_ALERTS
    for category in RESOURCE_CATEGORIES
    for scores_index, scores in enumerate(RESOURCE_SCORES)
]

ROUTING_CASES = [
    {
        "severity": severity,
        "enabled": enabled,
        "min_severity": min_severity,
        "expected": (
            "approval_agent"
            if enabled
            and str(severity or "LOW").upper()
            in (
                SEVERITIES[SEVERITIES.index(min_severity):]
                if min_severity in SEVERITIES
                else ["HIGH", "CRITICAL"]
            )
            else "operations_agent"
        ),
    }
    for enabled in (True, False)
    for min_severity in ("MODERATE", "HIGH", "CRITICAL", "unknown")
    for severity in ("LOW", "MODERATE", "HIGH", "CRITICAL", None, "high")
]

BRIEF_GUARD_CASES: list[dict[str, Any]] = []
for _actual in SEVERITIES:
    for _stated in SEVERITIES:
        BRIEF_GUARD_CASES.append(
            {
                "name": f"priority-{_actual}-{_stated}",
                "text": f"Priority: {_stated}. Deploy the inspection crew.",
                "severity": _actual,
                "risk": None,
                "expected": "priority-mismatch" if _stated != _actual else None,
            }
        )
for _actual_risk in (4.0, 8.0):
    for _stated_risk in (
        _actual_risk,
        _actual_risk + 1.0,
        _actual_risk + 2.0,
        _actual_risk - 3.0,
    ):
        BRIEF_GUARD_CASES.append(
            {
                "name": f"risk-{_actual_risk}-{_stated_risk}",
                "text": (
                    f"Priority: {'HIGH' if _actual_risk == 4.0 else 'CRITICAL'}. "
                    f"Risk {_stated_risk}/10. Deploy the crew."
                ),
                "severity": "HIGH" if _actual_risk == 4.0 else "CRITICAL",
                "risk": _actual_risk,
                "expected": (
                    "risk-mismatch" if abs(_stated_risk - _actual_risk) > 1.5 else None
                ),
            }
        )

RETRIEVAL_CASES = [
    {
        "name": "flood-on-same-cell",
        "query": "flood waterlogging rainfall underpass",
        "expected": "incident-same-cell-flood",
    },
    {
        "name": "traffic-on-neighbour-cell",
        "query": "road closure collision recovery vehicle diverter",
        "expected": "incident-traffic-neighbour",
    },
    {
        "name": "traffic-on-same-cell",
        "query": "flyover truck collision lanes congestion diversion",
        "expected": "incident-traffic-same",
    },
    {
        "name": "garbage-report",
        "query": "garbage dumping school sanitation waste",
        "expected": "incident-garbage",
    },
    {
        "name": "transformer-outage",
        "query": "transformer failure power outage hospital electricity",
        "expected": "incident-transformer",
    },
    {
        "name": "fallen-tree",
        "query": "fallen tree storm blocked road cutting",
        "expected": "incident-fallen-tree",
    },
    {
        "name": "flood-puddle-paraphrase",
        "query": "deep puddle after rain near the underpass",
        "expected": "incident-same-cell-flood",
    },
    {
        "name": "flood-standing-water-paraphrase",
        "query": "flooded low-lying street with standing water",
        "expected": "incident-same-cell-flood",
    },
    {
        "name": "traffic-gridlock-paraphrase",
        "query": "gridlock and vehicles stuck near the flyover",
        "expected": "incident-traffic-same",
    },
    {
        "name": "garbage-trash-paraphrase",
        "query": "trash dumping near the school",
        "expected": "incident-garbage",
    },
    {
        "name": "power-blackout-paraphrase",
        "query": "blackout at the district hospital",
        "expected": "incident-transformer",
    },
    {
        "name": "tree-branch-paraphrase",
        "query": "branch and debris blocking the main road after storm",
        "expected": "incident-fallen-tree",
    },
]


class _FakeCursor:
    def __init__(self, documents: list[dict]) -> None:
        self._documents = documents

    def limit(self, count: int) -> "_FakeCursor":
        return _FakeCursor(self._documents[:count])

    def __iter__(self):
        return iter(self._documents)


class _FakeCollection:
    def __init__(self, documents: list[dict] | None = None) -> None:
        self.documents = list(documents or [])

    def find(self, query=None, projection=None) -> _FakeCursor:
        return _FakeCursor(list(self.documents))

    def find_one(self, query=None, projection=None):
        for document in self.documents:
            if all(document.get(key) == value for key, value in (query or {}).items()):
                return dict(document)
        return None

    def count_documents(self, query=None) -> int:
        return len(self.documents)


class _FakeDatabase:
    def __init__(self, documents: list[dict], cells: list[dict]) -> None:
        self.knowledge_documents = _FakeCollection(documents)
        self.spatialcells = _FakeCollection(cells)

    def __getitem__(self, name: str) -> _FakeCollection:
        return getattr(self, name)


def _incident_document(
    doc_id: str, cell: str, city: str, text: str, days_old: int
) -> dict:
    detected = datetime.now(timezone.utc) - timedelta(days=days_old)
    document = rag._incident_document(
        {
            "_id": doc_id,
            "h3Index": cell,
            "cityCode": city,
            "status": "RESOLVED",
            "detectedAt": detected,
            "riskScore": 8.0,
            "action": {
                "priority": "HIGH",
                "actionNarrative": text,
                "dispatchText": text,
                "recommendedResources": ["dewatering pump", "drainage squad"],
            },
            "resolutionNote": "Resolved with no injury. " + text,
        }
    )
    embedding = rag.local_embedding(f"{document['title']}\n{document['text']}")
    document["embedding"] = embedding
    document["embeddingProvider"] = "local-hashed"
    document["embeddingDimensions"] = len(embedding)
    return document


def _corpus() -> list[dict]:
    flood_text = (
        "Waterlogging after heavy rainfall in a low-lying cell near an underpass. "
        "Dewatering pump and drainage squad dispatched. Ponding depth measured on site."
    )
    documents = [
        _incident_document("same-cell-flood", QUERY_CELL, BHOPAL, flood_text, 10),
        _incident_document("neighbour-flood", NEIGHBOUR_CELL, BHOPAL, flood_text, 20),
        _incident_document("other-city-flood", FAR_CELL, INDORE, flood_text, 15),
        _incident_document("old-flood", QUERY_CELL, BHOPAL, flood_text, 1460),
        _incident_document(
            "traffic-neighbour",
            NEIGHBOUR_CELL,
            BHOPAL,
            "Road closure after a collision. Diverter crew and recovery vehicle dispatched.",
            5,
        ),
        _incident_document(
            "traffic-same",
            QUERY_CELL,
            BHOPAL,
            "Traffic diversion near the flyover after a truck collision blocked two lanes. "
            "Diverter crew managed congestion.",
            8,
        ),
        _incident_document(
            "garbage",
            NEIGHBOUR_CELL,
            BHOPAL,
            "Citizen reported garbage dumping near a school. Sanitation team cleared the "
            "waste and disinfected the spot.",
            12,
        ),
        _incident_document(
            "transformer",
            SECOND_NEIGHBOUR_CELL,
            BHOPAL,
            "Transformer failure caused a power outage near the district hospital. "
            "Electricity crew restored supply.",
            30,
        ),
        _incident_document(
            "fallen-tree",
            QUERY_CELL,
            BHOPAL,
            "Fallen tree blocked the main road after a storm. Tree cutting crew cleared "
            "the route and restored traffic.",
            6,
        ),
    ]
    documents.extend(rag._sop_document(sop) for sop in rag.MUNICIPAL_SOPS)
    for document in documents:
        if "embedding" not in document:
            embedding = rag.local_embedding(f"{document['title']}\n{document['text']}")
            document["embedding"] = embedding
            document["embeddingProvider"] = "local-hashed"
            document["embeddingDimensions"] = len(embedding)
    return documents


def _evaluate_retrieval() -> tuple[float, list[dict[str, Any]]]:
    database = _FakeDatabase(
        _corpus(), [{"h3Index": QUERY_CELL, "cityCode": BHOPAL}]
    )
    details: list[dict[str, Any]] = []
    hits = 0
    with unittest.mock.patch.object(rag, "db", lambda: database), unittest.mock.patch.object(
        rag,
        "embedding_with_provider",
        lambda text: (rag.local_embedding(text), "local-hashed"),
    ):
        for case in RETRIEVAL_CASES:
            response = rag.retrieve(QUERY_CELL, case["query"], k=3)
            top3 = [item["docId"] for item in response["results"]]
            hit = case["expected"] in top3
            hits += 1 if hit else 0
            details.append(
                {"case": case["name"], "expected": case["expected"], "hit": hit, "top3": top3}
            )
    return hits / len(RETRIEVAL_CASES), details


def run_evaluation() -> dict[str, Any]:
    started = time.perf_counter()
    latency: dict[str, float] = {}

    section = time.perf_counter()
    risk_hits = sum(
        1
        for value, tenths in RISK_CASES
        if risk_level(value) == _expected_risk_band(tenths)
    )
    risk_accuracy = risk_hits / len(RISK_CASES)
    latency["riskMs"] = round((time.perf_counter() - section) * 1000, 2)

    section = time.perf_counter()
    resource_matches = 0
    resource_total = 0
    resource_exact = 0
    resource_details: list[dict[str, Any]] = []
    for case in RESOURCE_CASES:
        resources = agents._playbook_resources(
            case["cell"], case["category"], case["alert"]
        )
        matched = [name for name in case["expected"] if name in resources]
        exact = resources == case["expected"]
        resource_matches += len(matched)
        resource_total += len(case["expected"])
        resource_exact += 1 if exact else 0
        if not exact:
            resource_details.append(
                {
                    "case": case["name"],
                    "expected": case["expected"],
                    "actual": resources,
                }
            )
    resource_recall = resource_matches / resource_total if resource_total else 0.0
    resource_exact_accuracy = resource_exact / len(RESOURCE_CASES)
    latency["resourceMs"] = round((time.perf_counter() - section) * 1000, 2)

    section = time.perf_counter()
    routing_hits = sum(
        1
        for case in ROUTING_CASES
        if agents.approval_route(
            case["severity"],
            enabled=case["enabled"],
            min_severity=case["min_severity"],
        )
        == case["expected"]
    )
    routing_accuracy = routing_hits / len(ROUTING_CASES)
    latency["routingMs"] = round((time.perf_counter() - section) * 1000, 2)

    section = time.perf_counter()
    guard_hits = sum(
        1
        for case in BRIEF_GUARD_CASES
        if rag._brief_conflict(case["text"], case["severity"], case["risk"])
        == case["expected"]
    )
    brief_guard_accuracy = guard_hits / len(BRIEF_GUARD_CASES)
    latency["briefGuardMs"] = round((time.perf_counter() - section) * 1000, 2)

    section = time.perf_counter()
    try:
        retrieval_recall, retrieval_details = _evaluate_retrieval()
        retrieval_error = None
    except Exception as error:  # an evaluation failure is a metric, not a crash
        retrieval_recall, retrieval_details = 0.0, []
        retrieval_error = f"{type(error).__name__}: {str(error)[:200]}"
    latency["retrievalMs"] = round((time.perf_counter() - section) * 1000, 2)

    latency["totalMs"] = round((time.perf_counter() - started) * 1000, 2)
    metrics = {
        "riskAccuracy": round(risk_accuracy, 4),
        "resourceRecall": round(resource_recall, 4),
        "resourceExactAccuracy": round(resource_exact_accuracy, 4),
        "routingAccuracy": round(routing_accuracy, 4),
        "briefGuardAccuracy": round(brief_guard_accuracy, 4),
        "retrievalRecallAt3": round(retrieval_recall, 4),
    }
    thresholds = {name: 1.0 for name in metrics}
    failed = [name for name, minimum in thresholds.items() if metrics[name] < minimum]
    case_count = (
        len(RISK_CASES)
        + len(RESOURCE_CASES)
        + len(ROUTING_CASES)
        + len(BRIEF_GUARD_CASES)
        + len(RETRIEVAL_CASES)
    )
    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": SUITE,
        "caseCount": case_count,
        "cases": {
            "risk": len(RISK_CASES),
            "resource": len(RESOURCE_CASES),
            "resourceRequiredItems": resource_total,
            "routing": len(ROUTING_CASES),
            "briefGuard": len(BRIEF_GUARD_CASES),
            "retrieval": len(RETRIEVAL_CASES),
        },
        "metrics": metrics,
        "thresholds": thresholds,
        "passed": not failed,
        "failedChecks": failed,
        "latencyMs": latency,
        "details": {
            "resourceMismatches": resource_details,
            "retrieval": retrieval_details,
            "retrievalError": retrieval_error,
        },
    }
