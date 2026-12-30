"""Unit tests for config.py autonomy upper bounds."""

import os
from unittest.mock import patch

from app.config import Settings


class TestAutonomyUpperBounds:
    def test_autonomy_max_per_cycle_capped_at_20(self):
        with patch.dict(os.environ, {"INTELLIGENCE_AUTONOMY_MAX_PER_CYCLE": "9999"}):
            s = Settings()
            assert s.autonomy_max_per_cycle <= 20

    def test_autonomy_max_per_hour_capped_at_100(self):
        with patch.dict(os.environ, {"INTELLIGENCE_AUTONOMY_MAX_PER_HOUR": "99999"}):
            s = Settings()
            assert s.autonomy_max_per_hour <= 100

    def test_autonomy_scan_limit_capped_at_5000(self):
        with patch.dict(os.environ, {"INTELLIGENCE_AUTONOMY_SCAN_LIMIT": "999999"}):
            s = Settings()
            assert s.autonomy_scan_limit <= 5000

    def test_autonomy_max_per_cycle_default(self):
        with patch.dict(os.environ, {}, clear=True):
            # Remove any env that might be set
            for k in list(os.environ.keys()):
                if k.startswith("INTELLIGENCE_"):
                    del os.environ[k]
            # Need MONGO_URI for Settings to load
            os.environ["MONGO_URI"] = "mongodb://localhost:27017/metabolic_city_test"
            try:
                s = Settings()
                assert s.autonomy_max_per_cycle == 2  # default
            finally:
                # Restore - not critical for test
                pass

    def test_autonomy_max_per_hour_default(self):
        with patch.dict(os.environ, {"MONGO_URI": "mongodb://localhost:27017/metabolic_city_test"}):
            s = Settings()
            assert s.autonomy_max_per_hour == 10  # default

    def test_autonomy_scan_limit_default(self):
        with patch.dict(os.environ, {"MONGO_URI": "mongodb://localhost:27017/metabolic_city_test"}):
            s = Settings()
            assert s.autonomy_scan_limit == 3000  # default
