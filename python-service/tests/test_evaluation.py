"""Permanent test for the deterministic offline evaluation suite."""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

os.environ.setdefault("MONGO_URI", "mongodb://127.0.0.1:27017")
os.environ.setdefault("MONGODB_DB_NAME", "metabolic_city_eval_test")
os.environ["INTELLIGENCE_EMBEDDING_PROVIDER"] = "local"

from app.evaluation import run_evaluation  # noqa: E402


class EvaluationTest(unittest.TestCase):
    def test_every_metric_passes_its_threshold(self) -> None:
        result = run_evaluation()
        self.assertTrue(result["passed"], result["failedChecks"])
        self.assertEqual(result["failedChecks"], [])
        self.assertEqual(result["suite"], "metabolic-city-offline-eval-v1")
        self.assertGreaterEqual(result["caseCount"], 200)
        for name, minimum in result["thresholds"].items():
            self.assertGreaterEqual(result["metrics"][name], minimum, name)
        self.assertIsInstance(result["latencyMs"]["totalMs"], float)
        self.assertGreater(result["latencyMs"]["totalMs"], 0.0)
        self.assertEqual(result["cases"]["risk"], 101)
        self.assertEqual(result["cases"]["resource"], 48)
        self.assertEqual(result["cases"]["routing"], 48)
        self.assertEqual(result["cases"]["briefGuard"], 24)
        self.assertEqual(result["cases"]["retrieval"], 12)

    def test_the_brief_guard_rejects_a_conflicting_llm_brief(self) -> None:
        result = run_evaluation()
        self.assertEqual(result["metrics"]["briefGuardAccuracy"], 1.0)

    def test_routing_sends_only_high_and_critical_to_email_approval(self) -> None:
        result = run_evaluation()
        self.assertEqual(result["metrics"]["routingAccuracy"], 1.0)

    def test_the_agent_graph_has_a_real_branch_after_planning(self) -> None:
        from app import agents

        edges = {(edge.source, edge.target) for edge in agents.incident_graph.get_graph().edges}
        self.assertIn(("planner_agent", "approval_agent"), edges)
        self.assertIn(("planner_agent", "operations_agent"), edges)
        self.assertEqual(
            [role["id"] for role in agents.AGENT_ROLES],
            ["sentinel", "evidence", "planner", "approval", "operations"],
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
