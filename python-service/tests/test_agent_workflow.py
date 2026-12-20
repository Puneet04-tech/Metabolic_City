"""Permanent test for the LangGraph agent workflow.

It runs the graph nodes as plain functions, with a fake database. It needs no
MongoDB, no network and no credentials, and it pins the rules the workflow now
depends on: one resource list, one owner for city codes, and an escalation
report that names the rule that fired.

Run it from the repository root:

    python-service/.venv/Scripts/python.exe python-service/tests/test_agent_workflow.py
"""

from __future__ import annotations

import os
import sys
import unittest
import unittest.mock
from datetime import datetime, timedelta, timezone
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

# The service refuses to start without a connection string and must not call a
# hosted model in a test. Set both before the settings object is built.
os.environ.setdefault("MONGO_URI", "mongodb://127.0.0.1:27017")
os.environ.setdefault("MONGODB_DB_NAME", "metabolic_city_agent_test")
os.environ["INTELLIGENCE_EMBEDDING_PROVIDER"] = "local"
os.environ["INTELLIGENCE_BRIEF_PROVIDER"] = "deterministic"

from app import agents  # noqa: E402


class Cursor:
    def __init__(self, documents: list[dict]) -> None:
        self._documents = documents

    def limit(self, count: int) -> "Cursor":
        return Cursor(self._documents[:count])

    def __iter__(self):
        return iter(self._documents)

    def sort(self, *args, **kwargs) -> "Cursor":
        return self


class FakeUsers:
    def __init__(self, documents: list[dict] | None = None) -> None:
        self.documents = list(documents or [])

    def find(self, query=None, projection=None) -> Cursor:
        return Cursor(self.documents)


class FakeDatabase:
    def __init__(self, users: list[dict] | None = None) -> None:
        self.users = FakeUsers(users)
        self.cell_memories = FakeUsers()
        self.agent_runs = FakeUsers()


def _state(**overrides) -> dict:
    state = {
        "runId": "test-run",
        "cell": {"h3Index": "883d914f17fffff", "cityCode": "CITY-MP-BPL"},
        "incident": None,
        "signal": {},
        "retrieval": {},
        "relevantSops": [],
        "assignedCrews": [],
        "actions": [],
        "trace": [],
        "canAct": False,
    }
    state.update(overrides)
    return state


class CityCodeTest(unittest.TestCase):
    def test_both_families_of_a_city_are_listed_once_each(self) -> None:
        variants = agents._city_variants("CITY-IND-BPL8")
        self.assertEqual(variants, ["CITY-MP-BPL", "CITY-IND-BPL8"])

    def test_an_unknown_city_is_used_as_it_is(self) -> None:
        self.assertEqual(agents._city_variants("CITY-XX-NEW"), ["CITY-XX-NEW"])

    def test_no_city_gives_no_filter(self) -> None:
        self.assertEqual(agents._city_variants(None), [])


class ResourceTest(unittest.TestCase):
    def test_a_quiet_cell_earns_only_an_inspection(self) -> None:
        resources = agents._playbook_resources({"compositeRisk": 1.0}, "flood")
        self.assertEqual(resources, ["Municipal Quick Response Inspection Crew"])

    def test_a_critical_cell_gets_a_deduplicated_list(self) -> None:
        cell = {
            "compositeRisk": 9.0,
            "scores": {"climate": 8.0, "mobility": 8.0, "vulnerability": 8.0},
        }
        resources = agents._playbook_resources(cell, "flood")
        self.assertEqual(len(resources), len(set(resources)))
        self.assertIn("SDRF Emergency Rescue Unit", resources)
        self.assertIn("Municipal Dewatering Pump Truck", resources)
        self.assertNotIn("Municipal Quick Response Inspection Crew", resources)

    def test_one_severe_street_alert_does_not_summon_a_rescue_unit(self) -> None:
        cell = {"compositeRisk": 2.0, "scores": {"mobility": 7.0}}
        resources = agents._playbook_resources(cell, "traffic", alert_severity=9.0)
        self.assertNotIn("SDRF Emergency Rescue Unit", resources)
        self.assertIn("Traffic Management & Diverter Crew", resources)


class AllocationTest(unittest.TestCase):
    def setUp(self) -> None:
        self.patch = unittest.mock.patch.object(
            agents, "db", lambda: FakeDatabase(users=[])
        )
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def test_the_resource_list_is_stored_for_the_next_node(self) -> None:
        result = agents.resource_allocation(
            _state(severity="HIGH", category="flood", memory={})
        )
        self.assertTrue(result["recommendedResources"])
        self.assertEqual(result["assignedCrews"], [])
        self.assertEqual(result["estimatedResolutionMinutes"], 150)

    def test_a_bad_history_value_does_not_break_the_estimate(self) -> None:
        result = agents.resource_allocation(
            _state(
                severity="MODERATE",
                category="flood",
                memory={"personality": {"averageResolutionMinutes": "unknown"}},
            )
        )
        self.assertEqual(result["estimatedResolutionMinutes"], 240)


class CommunicationTest(unittest.TestCase):
    def test_the_dispatch_uses_the_allocated_resources(self) -> None:
        result = agents.communication(
            _state(
                severity="HIGH",
                urgency="urgent",
                category="traffic",
                recommendedResources=["Traffic Management & Diverter Crew"],
                riskAssessment={"effectiveRisk": 7.5, "recordedAlertRisk": 0.0},
                cell={"h3Index": "883d914f17fffff", "compositeRisk": 7.5},
            )
        )
        self.assertIn("Traffic Management & Diverter Crew", result["dispatchMessage"])
        self.assertIn("Operator confirmation required.", result["dispatchMessage"])
        crew_note = next(
            item for item in result["notifications"] if item["channel"] == "field-crew"
        )
        self.assertEqual(crew_note["status"], "not-sent")


class EscalationTest(unittest.TestCase):
    def escalate(self, progress: dict, severity: str = "HIGH") -> dict:
        return agents.escalation(
            _state(severity=severity, progress=progress)
        )["escalation"]

    def test_an_old_incident_is_escalated_for_its_age(self) -> None:
        result = self.escalate({"resolved": False, "elapsedMinutes": 120})
        self.assertTrue(result["recommended"])
        self.assertEqual(result["triggeredBy"], "age")
        self.assertIn("120 minutes", result["reason"])

    def test_a_deviation_is_escalated_and_named(self) -> None:
        result = self.escalate(
            {"resolved": False, "elapsedMinutes": None, "deviationDetected": True}
        )
        self.assertTrue(result["recommended"])
        self.assertEqual(result["triggeredBy"], "deviation")
        self.assertEqual(result["reason"], "Execution deviation detected")

    def test_a_status_that_is_already_escalated_is_named(self) -> None:
        result = self.escalate(
            {
                "resolved": False,
                "elapsedMinutes": None,
                "deviationDetected": False,
                "stage": "escalated",
            }
        )
        self.assertTrue(result["recommended"])
        self.assertEqual(result["triggeredBy"], "status")

    def test_a_fresh_incident_is_not_escalated(self) -> None:
        result = self.escalate({"resolved": False, "elapsedMinutes": 2})
        self.assertFalse(result["recommended"])
        self.assertIsNone(result["triggeredBy"])
        self.assertEqual(result["reason"], "No escalation threshold crossed")

    def test_a_low_severity_incident_is_not_escalated(self) -> None:
        result = self.escalate({"resolved": False, "elapsedMinutes": 600}, severity="LOW")
        self.assertFalse(result["recommended"])


class HumanApprovalPolicyTest(unittest.TestCase):
    def test_agents_never_act_even_when_a_caller_asks(self) -> None:
        self.assertFalse(agents._can_act(_state(canAct=True)))

    def test_a_high_severity_execution_stays_advisory(self) -> None:
        result = agents.execution(
            _state(
                canAct=True,
                severity="CRITICAL",
                incident={
                    "_id": "incident-approved",
                    "status": "APPROVED",
                    "detectedAt": datetime.now(timezone.utc).replace(tzinfo=None),
                },
                assignedCrews=[{"id": "crew-1"}],
            )
        )
        self.assertEqual(result["actions"], [])
        self.assertIn("operator approval", result["progress"]["note"].lower())

    def test_escalation_is_only_a_recommendation(self) -> None:
        result = agents.escalation(
            _state(
                canAct=True,
                severity="CRITICAL",
                progress={"resolved": False, "elapsedMinutes": 120},
            )
        )
        self.assertTrue(result["escalation"]["recommended"])
        self.assertFalse(result["escalation"]["executed"])
        self.assertEqual(result["actions"], [])


class ApprovalAgentTest(unittest.TestCase):
    def approval_state(self, **overrides) -> dict:
        state = _state(
            runId="run-1",
            severity="HIGH",
            category="flood",
            dispatchMessage="[METABOLIC CITY HIGH] Send the pump truck.",
            recommendedResources=["Municipal Dewatering Pump Truck"],
            riskAssessment={"effectiveRisk": 7.5},
            assignedCrews=[{"id": "crew-1"}],
            incident=None,
            notifications=[],
        )
        state.update(overrides)
        return state

    def test_five_agents_run_the_whole_loop(self) -> None:
        self.assertEqual(len(agents.AGENT_ROLES), 5)
        self.assertEqual(
            [role["id"] for role in agents.AGENT_ROLES],
            ["sentinel", "evidence", "planner", "approval", "operations"],
        )

    def test_high_severity_emails_the_operator_and_never_dispatches(self) -> None:
        with unittest.mock.patch.object(agents.settings, "action_key", "test-key"), \
             unittest.mock.patch.object(agents.settings, "email_approval_enabled", True), \
             unittest.mock.patch.object(agents.settings, "email_approval_min_severity", "HIGH"), \
             unittest.mock.patch.object(
                 agents,
                 "request_approval",
                 return_value={
                     "emailed": True,
                     "approvalId": "approval-1",
                     "incidentId": "incident-1",
                     "operators": 1,
                     "expiresAt": "2026-01-01T13:00:00Z",
                 },
             ) as request:
            result = agents.approval_agent(self.approval_state())
        self.assertEqual(result["approval"]["status"], "email-sent")
        self.assertEqual(result["approval"]["incidentId"], "incident-1")
        self.assertEqual(result["actions"], [])
        request.assert_called_once()
        note = next(
            item for item in result["notifications"] if item["channel"] == "operator-email"
        )
        self.assertEqual(note["status"], "sent")
        self.assertIn("Nothing is dispatched", result["approval"]["note"])

    def test_low_severity_does_not_ask_for_approval(self) -> None:
        with unittest.mock.patch.object(agents, "request_approval") as request:
            result = agents.approval_agent(self.approval_state(severity="LOW"))
        self.assertEqual(result["approval"]["status"], "not-required")
        request.assert_not_called()

    def test_an_incident_already_dispatched_does_not_email_again(self) -> None:
        with unittest.mock.patch.object(agents, "request_approval") as request:
            result = agents.approval_agent(
                self.approval_state(incident={"_id": "i1", "status": "DISPATCHED"})
            )
        self.assertEqual(result["approval"]["status"], "not-required")
        self.assertIn("already DISPATCHED", result["approval"]["reason"])
        request.assert_not_called()

    def test_a_backend_error_keeps_the_run_safe(self) -> None:
        with unittest.mock.patch.object(agents.settings, "action_key", "test-key"), \
             unittest.mock.patch.object(agents.settings, "email_approval_enabled", True), \
             unittest.mock.patch.object(agents.settings, "email_approval_min_severity", "HIGH"), \
             unittest.mock.patch.object(
                 agents, "request_approval", side_effect=RuntimeError("backend down")
             ):
            result = agents.approval_agent(self.approval_state())
        self.assertEqual(result["approval"]["status"], "failed")
        self.assertEqual(result["actions"], [])


class ExecutionTest(unittest.TestCase):
    def test_a_fresh_dry_run_has_no_deviation(self) -> None:
        result = agents.execution(
            _state(
                severity="LOW",
                incident={
                    "_id": "incident-1",
                    "status": "DRY_RUN",
                    "detectedAt": datetime.now(timezone.utc).replace(tzinfo=None),
                },
            )
        )
        self.assertEqual(result["progress"]["stage"], "advisory-only")
        self.assertFalse(result["progress"]["deviationDetected"])

    def test_an_old_unanswered_incident_is_a_deviation(self) -> None:
        old = (datetime.now(timezone.utc) - timedelta(minutes=600)).replace(tzinfo=None)
        result = agents.execution(
            _state(
                severity="HIGH",
                incident={"_id": "incident-2", "status": "DETECTED", "detectedAt": old},
            )
        )
        self.assertTrue(result["progress"]["deviationDetected"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
