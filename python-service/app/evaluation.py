"""Deterministic offline evaluation for the intelligence agents.

It needs no MongoDB, no network and no credentials. It measures five things
on a fixed set of cases:

* risk band accuracy (effective risk -> severity),
* resource selection recall (playbook -> required resources),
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
NEIGHBOUR_CELL = next(cell for cell in h3.grid_disk(QUERY_CELL, 1) if cell != QUERY_CELL)
FAR_CELL = "88608b0b13fffff"
BHOPAL = "CITY-MP-BPL"
INDORE = "CITY-MP-IDR"

RISK_CASES = [
    (0.0, "LOW"),
    (2.9, "LOW"),
    (3.0, "MODERATE"),
    (4.9, "MODERATE"),
    (5.0, "HIGH"),
    (6.9, "HIGH"),
    (7.0, "CRITICAL"),
    (9.9, "CRITICAL"),
]

RESOURCE_CASES = [
    {
        "name": "quiet-cell",
        "cell": {"compositeRisk": 1.0},
        "category": "flood",
        "alert": 0.0,
        "expected": ["Municipal Quick Response Inspection Crew"],
    },
    {
        "name": "flood-high",
        "cell": {"compositeRisk": 6.0, "scores": {"climate": 8.0}},
        "category": "flood",
        "alert": 0.0,
        "expected": ["Nagar Nigam Stormwater Drainage Squad"],
    },
    {
        "name": "traffic-alert",
        "cell": {"compositeRisk": 2.0, "scores": {"mobility": 7.0}},
        "category": "traffic",
        "alert": 9.0,
        "expected": ["Traffic Management & Diverter Crew"],
    },
    {
        "name": "critical-compound",
        "cell": {
            "compositeRisk": 9.0,
            "scores": {"climate": 8.0, "mobility": 8.0, "vulnerability": 8.0},
        },
        "category": "flood",
        "alert": 0.0,
        "expected": [
            "SDRF Emergency Rescue Unit",
            "Emergency Medical First Responder Unit",
        ],
    },
]

ROUTING_CASES = [
    ("LOW", "operations_agent"),
    ("MODERATE", "operations_agent"),
    ("HIGH", "approval_agent"),
    ("CRITICAL", "approval_agent"),
]

BRIEF_GUARD_CASES = [
    ("Priority: LOW. Deploy inspection.", "HIGH", 5.5, "priority-mismatch"),
    ("Priority: HIGH. Effective risk 5.5/10.", "HIGH", 5.5, None),
    ("Priority: HIGH. Risk 2.0/10.", "HIGH", 5.5, "risk-mismatch"),
    ("Priority: CRITICAL. Effective risk 8.0/10.", "CRITICAL", 8.0, None),
]

RETRIEVAL_CASES = [
    {
        "name": "flood-on-same-cell",
        "query": "flood waterlogging rainfall underpass",
        "expected": "incident-same-cell-flood",
    },
    {
        "name": "traffic-nearby",
        "query": "road closure collision diverter recovery vehicle",
        "expected": "incident-traffic-incident",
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
            "traffic-incident",
            NEIGHBOUR_CELL,
            BHOPAL,
            "Road closure after a collision. Diverter crew and recovery vehicle dispatched.",
            5,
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
    risk_hits = sum(1 for value, expected in RISK_CASES if risk_level(value) == expected)
    risk_accuracy = risk_hits / len(RISK_CASES)
    latency["riskMs"] = round((time.perf_counter() - section) * 1000, 2)

    section = time.perf_counter()
    resource_matches = 0
    resource_total = 0
    resource_details: list[dict[str, Any]] = []
    for case in RESOURCE_CASES:
        resources = agents._playbook_resources(case["cell"], case["category"], case["alert"])
        matched = [name for name in case["expected"] if name in resources]
        resource_matches += len(matched)
        resource_total += len(case["expected"])
        resource_details.append(
            {
                "case": case["name"],
                "expected": case["expected"],
                "found": matched,
                "passed": len(matched) == len(case["expected"]),
            }
        )
    resource_recall = resource_matches / resource_total if resource_total else 0.0
    latency["resourceMs"] = round((time.perf_counter() - section) * 1000, 2)

    section = time.perf_counter()
    routing_hits = sum(
        1
        for severity, expected in ROUTING_CASES
        if agents.approval_route(severity, enabled=True, min_severity="HIGH") == expected
    )
    routing_accuracy = routing_hits / len(ROUTING_CASES)
    latency["routingMs"] = round((time.perf_counter() - section) * 1000, 2)

    section = time.perf_counter()
    guard_hits = sum(
        1
        for text, severity, risk, expected in BRIEF_GUARD_CASES
        if rag._brief_conflict(text, severity, risk) == expected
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
        "routingAccuracy": round(routing_accuracy, 4),
        "briefGuardAccuracy": round(brief_guard_accuracy, 4),
        "retrievalRecallAt3": round(retrieval_recall, 4),
    }
    thresholds = {
        "riskAccuracy": 1.0,
        "resourceRecall": 1.0,
        "routingAccuracy": 1.0,
        "briefGuardAccuracy": 1.0,
        "retrievalRecallAt3": 1.0,
    }
    failed = [name for name, minimum in thresholds.items() if metrics[name] < minimum]
    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "suite": SUITE,
        "cases": {
            "risk": len(RISK_CASES),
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
            "resources": resource_details,
            "retrieval": retrieval_details,
            "retrievalError": retrieval_error,
        },
    }
