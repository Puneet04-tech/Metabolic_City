from __future__ import annotations

import os
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import load_dotenv


SERVICE_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = SERVICE_ROOT.parent

# The Node backend already owns the real configuration. Reuse it so the
# microservice reads the same MongoDB database and never needs a duplicated
# credential file. A service-local .env still wins when one is present.
for candidate in (SERVICE_ROOT / ".env", REPO_ROOT / "backend" / ".env"):
    if candidate.exists():
        load_dotenv(candidate, override=False)


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


def _mongo_host(uri: str) -> str:
    """Return only the hostname, never a credential, for diagnostics."""
    try:
        parsed = urlsplit(uri.replace("mongodb+srv://", "https://", 1).replace("mongodb://", "http://", 1))
        host = parsed.hostname or "unknown"
        # A multi-host URI can put a comma in the netloc; urlsplit still gives
        # us the first hostname, which is enough for a status label.
        return host
    except ValueError:
        return "unknown"


class Settings:
    def __init__(self) -> None:
        self.mongo_uri = os.getenv("MONGO_URI", "").strip()
        if not self.mongo_uri:
            raise RuntimeError(
                "MONGO_URI is required. Put the real MongoDB connection string in "
                "python-service/.env or backend/.env; do not rely on a localhost default."
            )
        if not self.mongo_uri.startswith(("mongodb://", "mongodb+srv://")):
            raise RuntimeError("MONGO_URI must be a mongodb:// or mongodb+srv:// connection string.")

        self.db_name = os.getenv("MONGODB_DB_NAME", "metabolic_city").strip()
        if not self.db_name:
            raise RuntimeError("MONGODB_DB_NAME is required.")

        self.environment = (
            os.getenv("INTELLIGENCE_ENV") or os.getenv("NODE_ENV") or "development"
        ).strip().lower()
        self.is_production = self.environment == "production"
        self.mongo_host = _mongo_host(self.mongo_uri)
        self.mongo_is_local = self.mongo_host in {"127.0.0.1", "localhost", "::1"}

        if self.is_production and self.mongo_is_local:
            raise RuntimeError(
                "MONGO_URI points at localhost while INTELLIGENCE_ENV/NODE_ENV is production. "
                "Set the real MongoDB connection string in the environment."
            )

        self.host = os.getenv("INTELLIGENCE_HOST", "127.0.0.1")
        self.port = int(os.getenv("INTELLIGENCE_PORT", "8001"))
        self.service_name = "metabolic-city-intelligence"
        self.version = "1.2.0"
        self.openai_api_key = os.getenv("OPENAI_API_KEY", "").strip()
        self.openai_base_url = os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1")
        self.openai_model = os.getenv("OPENAI_MODEL", "gpt-4o-mini")
        self.embedding_model = os.getenv("OPENAI_EMBEDDING_MODEL", "text-embedding-3-small")
        self.embedding_provider = os.getenv("INTELLIGENCE_EMBEDDING_PROVIDER", "local").strip().lower()
        self.brief_provider = os.getenv("INTELLIGENCE_BRIEF_PROVIDER", "cloudflare").strip().lower()
        self.cloudflare_account_id = os.getenv("CLOUDFLARE_ACCOUNT_ID", "").strip()
        self.cloudflare_api_token = (
            os.getenv("CLOUDFLARE_API_TOKEN") or os.getenv("CLOUDFLARE_AUTH_TOKEN") or ""
        ).strip()
        self.cloudflare_ai_base_url = os.getenv(
            "CLOUDFLARE_AI_BASE_URL", "https://api.cloudflare.com/client/v4"
        ).rstrip("/")
        self.cloudflare_embedding_model = os.getenv(
            "CLOUDFLARE_EMBEDDING_MODEL", "@cf/baai/bge-small-en-v1.5"
        ).strip()
        self.cloudflare_chat_model = os.getenv(
            "CLOUDFLARE_CHAT_MODEL", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"
        ).strip()

        # Human approval policy: agents are advisory only. The PRD requires
        # operator approval before any field dispatch, SMS or incident status
        # change. The old INTELLIGENCE_AGENT_ACTIONS switch is recorded for
        # diagnostics but never enables automatic actions.
        self.backend_api_url = os.getenv(
            "INTELLIGENCE_BACKEND_URL", "http://127.0.0.1:5000"
        ).rstrip("/")
        self.action_key = os.getenv("INTELLIGENCE_ACTION_KEY", "").strip()
        self.agent_actions_requested = _env_bool("INTELLIGENCE_AGENT_ACTIONS", False)
        self.agent_actions_enabled = False
        self.agent_min_severity = (
            os.getenv("INTELLIGENCE_AGENT_MIN_SEVERITY", "HIGH").strip().upper()
        )
        # Email approval: the Approval Agent sends the plan to the operator by
        # email. The operator approves from the email link. Only then does the
        # Node backend dispatch, change status and notify the crew.
        self.email_approval_enabled = _env_bool("INTELLIGENCE_EMAIL_APPROVAL_ENABLED", True)
        self.email_approval_min_severity = (
            os.getenv("INTELLIGENCE_EMAIL_APPROVAL_MIN_SEVERITY", "HIGH").strip().upper()
        )
        self.backend_is_local = urlsplit(self.backend_api_url).hostname in {
            "127.0.0.1",
            "localhost",
            "::1",
        }
        self.agent_action_timeout_seconds = max(
            1, int(os.getenv("INTELLIGENCE_ACTION_TIMEOUT_MS", "10000")) / 1000
        )
        self.escalation_minutes = int(os.getenv("ESCALATION_TIMEOUT_MINUTES", "15"))
        self.mongodb_timeout_ms = int(os.getenv("INTELLIGENCE_MONGO_TIMEOUT_MS", "8000"))

        # Realtime sync keeps cell memory and incident retrieval documents
        # current without making every browser request wait for a full rebuild.
        self.realtime_enabled = _env_bool("INTELLIGENCE_REALTIME_ENABLED", True)
        self.realtime_poll_seconds = max(2, int(os.getenv("INTELLIGENCE_REALTIME_POLL_SECONDS", "5")))
        self.realtime_reconcile_seconds = max(
            60, int(os.getenv("INTELLIGENCE_REALTIME_RECONCILE_SECONDS", "300"))
        )
        self.knowledge_rebuild_on_start = _env_bool("INTELLIGENCE_KNOWLEDGE_REBUILD_ON_START", True)

        # Autonomous agents: the workflow runs on live state instead of waiting
        # for an operator to press a button. Bounded by a cooldown and a budget
        # so it cannot flood agent_runs or spend provider credits.
        self.autonomy_enabled = _env_bool("INTELLIGENCE_AUTONOMY_ENABLED", True)
        self.autonomy_interval_seconds = max(
            30, int(os.getenv("INTELLIGENCE_AUTONOMY_INTERVAL_SECONDS", "120"))
        )
        self.autonomy_cooldown_minutes = max(
            1, int(os.getenv("INTELLIGENCE_AUTONOMY_COOLDOWN_MINUTES", "20"))
        )
        self.autonomy_urgent_risk = float(os.getenv("INTELLIGENCE_AUTONOMY_URGENT_RISK", "5"))
        self.autonomy_sweep_minutes = max(
            1, int(os.getenv("INTELLIGENCE_AUTONOMY_SWEEP_MINUTES", "15"))
        )
        # Freshness window for cell telemetry. Active alerts use the Node
        # alert monitor's own expiry window below, which is much shorter.
        # The older autonomy-only name is still accepted.
        self.evidence_max_age_minutes = max(
            1,
            int(
                os.getenv("INTELLIGENCE_EVIDENCE_MAX_AGE_MINUTES")
                or os.getenv("INTELLIGENCE_AUTONOMY_MAX_DATA_AGE_MINUTES")
                or "180"
            ),
        )
        # The Node alert monitor expires an alert after ALERT_EXPIRY_MINUTES
        # without fresh evidence. Python mirrors that window so a zombie OPEN
        # record cannot drive a run.
        self.alert_max_age_minutes = max(5, int(os.getenv("ALERT_EXPIRY_MINUTES", "30")))
        self.autonomy_sweep_pool = max(
            1, int(os.getenv("INTELLIGENCE_AUTONOMY_SWEEP_POOL", "25"))
        )
        self.autonomy_max_per_cycle = max(
            0, min(20, int(os.getenv("INTELLIGENCE_AUTONOMY_MAX_PER_CYCLE", "2")))
        )
        self.autonomy_max_per_hour = max(
            0, min(100, int(os.getenv("INTELLIGENCE_AUTONOMY_MAX_PER_HOUR", "10")))
        )
        self.autonomy_scan_limit = max(
            100, min(5000, int(os.getenv("INTELLIGENCE_AUTONOMY_SCAN_LIMIT", "3000")))
        )

    @property
    def mongo_mode(self) -> str:
        if self.mongo_is_local:
            return "local"
        if "mongodb+srv://" in self.mongo_uri or "mongodb.net" in self.mongo_host:
            return "atlas"
        return "remote"

    @property
    def email_approval_severities(self) -> list[str]:
        """Severities that send an email approval request to the operator."""
        ladder = ["LOW", "MODERATE", "HIGH", "CRITICAL"]
        if self.email_approval_min_severity in ladder:
            return ladder[ladder.index(self.email_approval_min_severity):]
        return ["HIGH", "CRITICAL"]

    @property
    def action_severities(self) -> list[str]:
        """Severities allowed to commit real backend actions."""
        ladder = ["LOW", "MODERATE", "HIGH", "CRITICAL"]
        if self.agent_min_severity in ladder:
            return ladder[ladder.index(self.agent_min_severity):]
        return ["HIGH", "CRITICAL"]

    @property
    def backend_origin(self) -> str:
        """Scheme and host only: the action URL is diagnosable, its path is not needed."""
        parts = urlsplit(self.backend_api_url)
        return f"{parts.scheme}://{parts.netloc}" if parts.scheme and parts.netloc else self.backend_api_url

    def agent_actions_status(self) -> dict:
        """Report the advisory-only policy without ever printing the key."""
        problems: list[str] = []
        if self.agent_actions_requested:
            problems.append(
                "INTELLIGENCE_AGENT_ACTIONS is ignored: field dispatch requires operator approval."
            )
        if self.is_production and self.backend_is_local:
            problems.append(
                "INTELLIGENCE_BACKEND_URL points at localhost, which the deployed "
                "service cannot reach. Set it to the backend's public URL."
            )
        return {
            "armed": False,
            "configured": False,
            "requested": self.agent_actions_requested,
            "mode": "advisory",
            "minSeverity": self.agent_min_severity,
            "severities": self.action_severities,
            "backend": self.backend_origin,
            "actionKeyConfigured": bool(self.action_key),
            "missing": [],
            "problems": problems,
            "emailApproval": {
                "enabled": self.email_approval_enabled,
                "minSeverity": self.email_approval_min_severity,
                "severities": self.email_approval_severities,
                "channel": "email",
                "oneTimeLink": True,
            },
            "detail": (
                "Five agents run the loop and send the plan to the operator by "
                "email. Field dispatch, SMS and incident status changes run only "
                "after the operator approves from the email link."
            ),
        }

    @property
    def cloudflare_ready(self) -> bool:
        return bool(self.cloudflare_account_id and self.cloudflare_api_token)

    @property
    def embedding_provider_name(self) -> str:
        if self.embedding_provider == "cloudflare" and self.cloudflare_ready:
            return "cloudflare-workers-ai"
        if self.embedding_provider == "openai" and self.openai_api_key:
            return "openai"
        return "local-hashed"

    @property
    def brief_provider_name(self) -> str:
        if self.brief_provider in {"auto", "cloudflare"} and self.cloudflare_ready:
            return "cloudflare-workers-ai"
        if self.brief_provider == "openai" and self.openai_api_key:
            return "openai"
        return "deterministic-template"


settings = Settings()
