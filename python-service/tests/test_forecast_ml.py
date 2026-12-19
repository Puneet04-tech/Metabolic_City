"""Tests for the NumPy neural-network forecast calibration.

These tests need no MongoDB, no network and no credentials. They pin the
feature definition, the forward pass, the validation gate, and the saved
document shape the Node forecast engine reads.

Run from the repository root:

    python-service/.venv/Scripts/python.exe -m unittest discover -s python-service/tests -t python-service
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

os.environ.setdefault("MONGO_URI", "mongodb://127.0.0.1:27017")
os.environ.setdefault("MONGODB_DB_NAME", "metabolic_city_forecast_test")

import numpy as np  # noqa: E402

from app import forecast_ml  # noqa: E402

BASE_TIME = datetime(2026, 11, 1, tzinfo=timezone.utc)


def _snapshots(count: int, build_point) -> list[dict]:
    snapshots = []
    for index in range(count):
        generated = BASE_TIME.timestamp() + index * 600
        snapshots.append(
            {
                "generatedAt": datetime.fromtimestamp(generated, tz=timezone.utc),
                "points": [
                    build_point(index, minutes, generated)
                    for minutes in (60, 120, 180)
                ],
            }
        )
    return snapshots


def _signal_snapshots(count: int = 80) -> list[dict]:
    def point(index: int, minutes: int, generated: float) -> dict:
        base = max(0.0, min(10.0, 2 + ((index * 7) % 70) / 10))
        flood = max(0.0, min(10.0, ((index * 3) % 25) / 3))
        actual = max(
            0.0,
            min(10.0, 0.55 * base + 0.25 * flood + 0.8 + ((index + minutes) % 5) * 0.05),
        )
        return {
            "minutes": minutes,
            "at": datetime.fromtimestamp(generated + minutes * 60, tz=timezone.utc),
            "baseRisk": base,
            "risk": base,
            "floodRisk": flood,
            "alertRisk": 0,
            "mobility": base * 0.5,
            "climate": base * 0.4,
            "actualRisk": actual,
            "verification": "VERIFIED",
        }

    return _snapshots(count, point)


def _matches(document: dict, query: dict | None) -> bool:
    for key, expected in (query or {}).items():
        value = document
        for part in key.split("."):
            if isinstance(value, list):
                value = [item.get(part) if isinstance(item, dict) else None for item in value]
            elif isinstance(value, dict):
                value = value.get(part)
            else:
                value = None
        if isinstance(expected, dict) and "$gte" in expected:
            candidates = value if isinstance(value, list) else [value]
            if not any(item is not None and item >= expected["$gte"] for item in candidates):
                return False
        else:
            candidates = value if isinstance(value, list) else [value]
            if expected not in candidates:
                return False
    return True


class FakeCursor:
    def __init__(self, documents: list[dict]) -> None:
        self._documents = documents

    def sort(self, field: str, direction: int = 1) -> "FakeCursor":
        self._documents = sorted(
            self._documents,
            key=lambda document: document.get(field),
            reverse=direction < 0,
        )
        return self

    def limit(self, count: int) -> "FakeCursor":
        return FakeCursor(self._documents[:count])

    def __iter__(self):
        return iter(self._documents)


class FakeSnapshots:
    def __init__(self, documents: list[dict]) -> None:
        self.documents = documents

    def find(self, query=None, projection=None) -> FakeCursor:
        return FakeCursor([doc for doc in self.documents if _matches(doc, query)])

    def count_documents(self, query=None) -> int:
        return len([doc for doc in self.documents if _matches(doc, query)])


class FakeCalibrations:
    def __init__(self, documents: list[dict] | None = None) -> None:
        self.documents = list(documents or [])

    def insert_one(self, document: dict):
        stored = dict(document)
        stored["_id"] = f"id-{len(self.documents) + 1}"
        self.documents.append(stored)
        return type("Inserted", (), {"inserted_id": stored["_id"]})()

    def update_many(self, query, update):
        for document in self.documents:
            if query.get("_id", {}).get("$ne") == document.get("_id"):
                continue
            if query.get("active") is True and document.get("active") is not True:
                continue
            document.update(update.get("$set", {}))

    def find_one(self, query=None, sort=None, projection=None):
        matches = [
            document
            for document in self.documents
            if all(document.get(key) == value for key, value in (query or {}).items())
        ]
        if not matches:
            return None
        if sort:
            field, direction = sort[0]
            matches.sort(key=lambda item: item.get(field) or 0, reverse=direction < 0)
        return matches[0]

    def count_documents(self, query=None) -> int:
        return len(
            [
                document
                for document in self.documents
                if all(document.get(key) == value for key, value in (query or {}).items())
            ]
        )


class FakeDatabase:
    def __init__(self, snapshots: list[dict], calibrations: list[dict] | None = None) -> None:
        self.forecastsnapshots = FakeSnapshots(snapshots)
        self.forecastcalibrations = FakeCalibrations(calibrations)


class FeatureTest(unittest.TestCase):
    def test_features_match_the_node_definition(self) -> None:
        features = forecast_ml.features_for_point(
            {
                "baseRisk": 7,
                "floodRisk": 5,
                "alertRisk": 3,
                "minutes": 120,
                "mobility": 6,
                "climate": 4,
            }
        )
        self.assertEqual(len(features), len(forecast_ml.FEATURE_NAMES))
        self.assertAlmostEqual(features[0], 1.0)
        self.assertAlmostEqual(features[1], 0.7)
        self.assertAlmostEqual(features[2], 0.5)
        self.assertAlmostEqual(features[3], 0.3)
        self.assertAlmostEqual(features[4], 120 / 180)
        self.assertAlmostEqual(features[5], 0.5)
        for value in features:
            self.assertGreaterEqual(value, 0.0)
            self.assertLessEqual(value, 1.5)

    def test_training_rows_keep_only_verified_finite_points(self) -> None:
        rows = forecast_ml.build_training_rows(
            [
                {
                    "generatedAt": "2026-11-01T00:00:00Z",
                    "points": [
                        {"verification": "PENDING", "baseRisk": 2, "actualRisk": 3},
                        {"verification": "VERIFIED", "baseRisk": 2, "actualRisk": 3},
                        {"verification": "VERIFIED", "baseRisk": 2, "actualRisk": None},
                    ],
                }
            ]
        )
        self.assertEqual(len(rows), 1)
        self.assertAlmostEqual(rows[0]["residual"], 1.0)

    def test_split_keeps_all_points_of_a_snapshot_in_one_window(self) -> None:
        snapshots = _signal_snapshots(80)
        rows = forecast_ml.build_training_rows(snapshots)
        split = forecast_ml.split_rows_by_snapshot(rows)
        self.assertIsNotNone(split)
        train_rows, validation_rows, test_rows = split
        self.assertEqual(len(train_rows) + len(validation_rows) + len(test_rows), len(rows))

        window_by_snapshot: dict[int, str] = {}
        for name, window in (
            ("train", train_rows),
            ("validation", validation_rows),
            ("test", test_rows),
        ):
            for row in window:
                snapshot_id = row["snapshot"]
                if snapshot_id in window_by_snapshot:
                    self.assertEqual(window_by_snapshot[snapshot_id], name)
                else:
                    window_by_snapshot[snapshot_id] = name
        self.assertEqual(len(window_by_snapshot), 80)
        for window in (train_rows, validation_rows, test_rows):
            self.assertTrue(window)

    def test_forward_pass_is_bounded_and_matches_manual_math(self) -> None:
        document = {
            "featureMean": [0.0] * 6,
            "featureStd": [1.0] * 6,
            "layers": [
                {
                    "weights": [[0.0] * 6, [1.0, 0.0, 0.0, 0.0, 0.0, 0.0]]
                    + [[0.0] * 6 for _ in range(4)],
                    "bias": [0.0] * 6,
                },
                {
                    "weights": [[1.0], [0.0], [0.0], [0.0], [0.0], [0.0]],
                    "bias": [0.0],
                },
            ],
            "alpha": 1.0,
        }
        features = [1.0, 0.5, 0.0, 0.0, 0.0, 0.0]
        expected = float(np.tanh(np.tanh(0.5)))
        self.assertAlmostEqual(forecast_ml.forward_from_document(features, document), expected, places=6)
        risk = forecast_ml.apply_calibration({"baseRisk": 4.0, **{}}, {**document, "featureMean": [0.0] * 6})
        self.assertGreaterEqual(risk, 0.0)
        self.assertLessEqual(risk, 10.0)


class TrainingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.result = forecast_ml.train_calibration_from_snapshots(
            _signal_snapshots(80), hidden=(12, 6), seed=42, epochs=160
        )

    def test_it_learns_a_pattern_that_beats_the_base_forecast(self) -> None:
        self.assertTrue(self.result["trained"])
        self.assertEqual(self.result["modelType"], "mlp")
        self.assertEqual(self.result["samples"], 240)
        self.assertLess(self.result["validationMae"], self.result["baselineValidationMae"])
        self.assertGreater(self.result["alpha"], 0)
        self.assertLessEqual(self.result["alpha"], 1)
        self.assertEqual(self.result["loss"], "huber")

    def test_saved_layers_form_a_valid_weight_chain(self) -> None:
        layers = self.result["layers"]
        self.assertEqual(len(layers), 3)
        self.assertEqual(len(layers[0]["weights"]), 6)
        self.assertEqual(len(layers[0]["bias"]), self.result["hiddenUnits"][0])
        self.assertEqual(len(layers[-1]["bias"]), 1)
        self.assertEqual(len(self.result["featureMean"]), 6)
        self.assertEqual(len(self.result["featureStd"]), 6)
        for value in self.result["featureStd"]:
            self.assertGreater(value, 0)

    def test_application_stays_inside_the_risk_scale(self) -> None:
        document = {
            **self.result,
            # The training result has the model fields at top level already.
        }
        for base in (0.0, 2.5, 5.0, 8.0, 10.0):
            risk = forecast_ml.apply_calibration(
                {"baseRisk": base, "floodRisk": 5, "minutes": 120}, document
            )
            self.assertGreaterEqual(risk, 0.0)
            self.assertLessEqual(risk, 10.0)

    def test_too_few_points_are_rejected(self) -> None:
        result = forecast_ml.train_calibration_from_snapshots(_signal_snapshots(3))
        self.assertFalse(result["trained"])
        self.assertEqual(result["reason"], "not-enough-verified-points")

    def test_default_training_uses_fixed_architecture_seed_and_alpha(self) -> None:
        result = forecast_ml.train_calibration_from_snapshots(
            _signal_snapshots(80), epochs=60
        )
        self.assertTrue(result["trained"])
        self.assertEqual(result["hiddenUnits"], [12, 6])
        self.assertEqual(result["loss"], "huber")
        # 240 rows -> 48 test, 48 validation, 144 train; alpha = 144 / (144 + 50).
        self.assertAlmostEqual(result["alpha"], round(144 / 194, 4), places=4)
        self.assertNotIn("candidatesEvaluated", result)

    def test_it_reports_a_separate_test_window_that_beats_base(self) -> None:
        self.assertEqual(self.result["testSampleCount"], 48)
        self.assertLess(self.result["testMae"], self.result["baselineTestMae"])
        self.assertEqual(self.result["snapshotCount"], 80)
        self.assertEqual(self.result["validationWindow"]["points"], 48)
        self.assertEqual(self.result["validationWindow"]["snapshots"], 16)
        self.assertEqual(self.result["testWindow"]["points"], 48)
        self.assertEqual(self.result["testWindow"]["snapshots"], 16)
        self.assertIsNotNone(self.result["testWindow"]["startAt"])
        self.assertIsNotNone(self.result["testWindow"]["endAt"])

    def test_it_rejects_a_window_where_the_base_forecast_is_already_perfect(self) -> None:
        snapshots = _signal_snapshots(80)
        # Keep row order equal to snapshot order so the split is exact.
        for snapshot in snapshots:
            for point in snapshot["points"]:
                point["at"] = snapshot["generatedAt"]
        # The validation window is snapshots 48..63 (rows 144..191).
        for snapshot in snapshots[48:64]:
            for point in snapshot["points"]:
                point["actualRisk"] = point["baseRisk"]
        result = forecast_ml.train_calibration_from_snapshots(
            snapshots, hidden=(12, 6), seed=42, epochs=160
        )
        self.assertFalse(result["trained"])
        self.assertEqual(result["reason"], "validation-window-not-useful")
        self.assertEqual(result["baselineValidationMae"], 0.0)

    def test_it_rejects_a_model_that_fails_the_test_window(self) -> None:
        snapshots = _signal_snapshots(80)
        for snapshot_index, snapshot in enumerate(snapshots):
            for point in snapshot["points"]:
                point["at"] = snapshot["generatedAt"]
                base = point["baseRisk"]
                # Train and validation need a negative correction; the test
                # window needs a positive one, so the model loses there.
                point["actualRisk"] = (
                    max(0.0, base - 0.5) if snapshot_index < 64 else min(10.0, base + 1.0)
                )
        result = forecast_ml.train_calibration_from_snapshots(
            snapshots, hidden=(12, 6), seed=42, epochs=160
        )
        self.assertFalse(result["trained"])
        self.assertEqual(result["reason"], "did-not-beat-base-forecast-on-test")

    def test_a_perfect_base_forecast_is_not_replaced(self) -> None:
        snapshots = _snapshots(
            40,
            lambda index, minutes, generated: {
                "minutes": minutes,
                "baseRisk": 1 + (index % 5) * 0.3,
                "actualRisk": 1 + (index % 5) * 0.3,
                "verification": "VERIFIED",
                "at": datetime.fromtimestamp(generated, tz=timezone.utc),
            },
        )
        result = forecast_ml.train_calibration_from_snapshots(
            snapshots, hidden=(12, 6), seed=42, epochs=80
        )
        self.assertFalse(result["trained"])
        self.assertIn(result["reason"], ("validation-window-not-useful", "did-not-beat-base-forecast"))


class StoreTest(unittest.TestCase):
    def test_train_and_store_activates_a_new_mlp_and_deactivates_old(self) -> None:
        database = FakeDatabase(
            _signal_snapshots(80),
            calibrations=[
                {"_id": "old", "active": True, "modelVersion": "old", "trainedAt": BASE_TIME}
            ],
        )
        with unittest.mock.patch.object(forecast_ml, "db", lambda: database):
            result = forecast_ml.train_and_store(now=datetime(2026, 11, 2, tzinfo=timezone.utc))

        self.assertTrue(result["trained"])
        self.assertIn("-mlp-", result["modelVersion"])
        active = [doc for doc in database.forecastcalibrations.documents if doc.get("active")]
        self.assertEqual(len(active), 1)
        stored = active[0]
        self.assertEqual(stored["modelType"], "mlp")
        self.assertEqual(len(stored["layers"]), 3)
        self.assertNotIn("coefficients", stored)
        self.assertEqual(database.forecastcalibrations.documents[0]["active"], False)

    def test_train_and_store_uses_newest_snapshots_and_widens_when_sparse(self) -> None:
        recent = _signal_snapshots(80)
        # Make all snapshots 60 days old: the 30-day window has 0 rows, so the
        # 90-day fallback must be used.
        old_time = datetime.now(timezone.utc) - timedelta(days=60)
        for index, snapshot in enumerate(recent):
            snapshot["generatedAt"] = old_time + timedelta(seconds=index * 600)
        database = FakeDatabase(recent)
        with unittest.mock.patch.object(forecast_ml, "db", lambda: database):
            result = forecast_ml.train_and_store()
        self.assertTrue(result["trained"])
        self.assertEqual(result["samples"], 240)

    def test_train_and_store_prefers_newest_within_the_limit(self) -> None:
        snapshots = _signal_snapshots(80)
        old = _signal_snapshots(10)
        oldest_time = datetime.now(timezone.utc) - timedelta(days=20)
        for index, snapshot in enumerate(old):
            snapshot["generatedAt"] = oldest_time + timedelta(seconds=index * 10)
        for snapshot in snapshots:
            snapshot["generatedAt"] = datetime.now(timezone.utc) - timedelta(hours=1)
        database = FakeDatabase(old + snapshots)
        with unittest.mock.patch.object(forecast_ml, "TRAINING_SNAPSHOT_LIMIT", 80), unittest.mock.patch.object(
            forecast_ml, "db", lambda: database
        ):
            result = forecast_ml.train_and_store()
        self.assertTrue(result["trained"])
        self.assertEqual(result["samples"], 240)

    def test_train_and_store_rejects_a_second_run_while_training(self) -> None:
        database = FakeDatabase(_signal_snapshots(80))
        with unittest.mock.patch.object(forecast_ml, "db", lambda: database):
            forecast_ml.TRAIN_LOCK.acquire()
            try:
                result = forecast_ml.train_and_store()
            finally:
                forecast_ml.TRAIN_LOCK.release()
        self.assertFalse(result["trained"])
        self.assertEqual(result["reason"], "training-in-progress")

    def test_model_status_reports_the_active_model_without_weights(self) -> None:
        document = {
            "_id": "m1",
            "active": True,
            "modelType": "mlp",
            "modelVersion": "v-mlp",
            "trainedAt": BASE_TIME,
            "hiddenUnits": [12, 6],
            "layers": [{"weights": [], "bias": []}],
            "sampleCount": 240,
            "validationMae": 0.4,
            "baselineValidationMae": 0.9,
            "alpha": 0.7,
        }
        database = FakeDatabase([], calibrations=[document])
        with unittest.mock.patch.object(forecast_ml, "db", lambda: database):
            status = forecast_ml.model_status()
        self.assertTrue(status["active"])
        self.assertEqual(status["modelType"], "mlp")
        self.assertEqual(status["architecture"], "6->12->6->1")
        self.assertFalse(status["gatePassed"])
        self.assertTrue(status["stale"])
        self.assertNotIn("layers", status)


if __name__ == "__main__":
    unittest.main(verbosity=2)
