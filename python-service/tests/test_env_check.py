"""Tests for boolean environment checks (no secret values, no database)."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

SERVICE_ROOT = Path(__file__).resolve().parents[1]
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

from app.env_check import env_check  # noqa: E402


class EnvCheckTest(unittest.TestCase):
    def test_it_reports_set_default_and_missing_without_values(self) -> None:
        result = env_check(
            {
                "MONGO_URI": "mongodb+srv://user:super-secret@example.net/db",
                "INTELLIGENCE_ENV": "production",
                "INTELLIGENCE_BACKEND_URL": "https://metabolic-city.onrender.com",
                "INTELLIGENCE_ACTION_KEY": "action-secret-value",
                "CLOUDFLARE_ACCOUNT_ID": "account-secret",
                "CLOUDFLARE_API_TOKEN": "token-secret",
            }
        )
        serialized = json.dumps(result)
        self.assertNotIn("super-secret", serialized)
        self.assertNotIn("action-secret-value", serialized)
        self.assertNotIn("token-secret", serialized)

        checks = {item["key"]: item for item in result["checks"]}
        self.assertEqual(checks["MONGO_URI"]["source"], "set")
        self.assertTrue(checks["MONGO_URI"]["ok"])

        self.assertEqual(checks["MONGODB_DB_NAME"]["source"], "default")
        self.assertTrue(checks["MONGODB_DB_NAME"]["ok"])

        self.assertEqual(checks["OPENAI_API_KEY"]["source"], "missing")
        self.assertFalse(checks["OPENAI_API_KEY"]["ok"])
        self.assertFalse(checks["OPENAI_API_KEY"]["required"])

    def test_it_fails_required_checks_when_missing_or_local(self) -> None:
        result = env_check(
            {
                "INTELLIGENCE_ENV": "development",
                "INTELLIGENCE_BACKEND_URL": "http://127.0.0.1:5000",
            }
        )
        checks = {item["key"]: item for item in result["checks"]}
        self.assertFalse(checks["MONGO_URI"]["ok"])
        self.assertTrue(checks["MONGO_URI"]["required"])
        self.assertFalse(checks["INTELLIGENCE_ENV"]["ok"])
        self.assertFalse(checks["INTELLIGENCE_BACKEND_URL"]["ok"])
        self.assertFalse(checks["INTELLIGENCE_ACTION_KEY"]["ok"])
        self.assertLess(
            result["summary"]["requiredOk"], result["summary"]["requiredTotal"]
        )

    def test_accepts_the_legacy_autonomy_age_alias(self) -> None:
        result = env_check({"INTELLIGENCE_AUTONOMY_MAX_DATA_AGE_MINUTES": "240"})
        check = next(
            item
            for item in result["checks"]
            if item["key"] == "INTELLIGENCE_EVIDENCE_MAX_AGE_MINUTES"
        )
        self.assertEqual(check["source"], "set")
        self.assertTrue(check["ok"])
        self.assertIn("INTELLIGENCE_AUTONOMY_MAX_DATA_AGE_MINUTES", check["aliases"])

    def test_all_required_checks_pass_with_production_values(self) -> None:
        result = env_check(
            {
                "MONGO_URI": "mongodb://example",
                "INTELLIGENCE_ENV": "production",
                "CLOUDFLARE_ACCOUNT_ID": "account",
                "CLOUDFLARE_AUTH_TOKEN": "token",
                "INTELLIGENCE_BACKEND_URL": "https://metabolic-city.onrender.com",
                "INTELLIGENCE_ACTION_KEY": "key",
            }
        )
        summary = result["summary"]
        self.assertEqual(summary["requiredOk"], summary["requiredTotal"])
        self.assertEqual(
            summary["total"], summary["requiredTotal"] + summary["optionalTotal"]
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
