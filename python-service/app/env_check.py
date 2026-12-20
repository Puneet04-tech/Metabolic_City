"""Boolean environment checks for the Python intelligence service.

This module reports only which settings are present or using a default. It
never returns a secret value, URL credential or token. The Node gateway merges
these checks with its own and serves them to the admin UI.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Callable, Mapping
import os

Check = dict[str, Any]


def _clean(value: Any) -> str:
    return str(value).strip() if value is not None else ""


def _is_local_url(value: str) -> bool:
    lowered = value.lower()
    return any(
        host in lowered
        for host in ("://127.0.0.1", "://localhost", "://[::1]", "://0.0.0.0")
    )


def _check(
    env: Mapping[str, str],
    key: str,
    group: str,
    *,
    aliases: list[str] | None = None,
    required: bool = False,
    default: Any = None,
    hint: str = "",
    validate: Callable[[str], bool] | None = None,
) -> Check:
    keys = [key, *(aliases or [])]
    present = any(_clean(env.get(name)) for name in keys)
    value = next((_clean(env.get(name)) for name in keys if _clean(env.get(name))), "")
    has_default = default is not None
    effective = value if present else (str(default) if has_default else "")
    ok = bool(effective) if present or has_default else False
    if validate is not None and effective:
        ok = bool(validate(effective))
    elif validate is not None and not effective:
        ok = False
    return {
        "key": key,
        "aliases": aliases or [],
        "group": group,
        "required": required,
        "ok": ok,
        "present": present,
        "source": "set" if present else "default" if has_default else "missing",
        "hint": hint,
    }


def _not_local_url(value: str) -> bool:
    return not _is_local_url(value)


def build_python_env_checks(env: Mapping[str, str] | None = None) -> list[Check]:
    env = os.environ if env is None else env
    checks: list[Check] = []

    def add(key: str, group: str, **kwargs: Any) -> None:
        checks.append(_check(env, key, group, **kwargs))

    core = "Core & providers"
    add("MONGO_URI", core, required=True, hint="Atlas connection string, shared with Node.")
    add("MONGODB_DB_NAME", core, required=True, default="metabolic_city")
    add(
        "INTELLIGENCE_ENV",
        core,
        required=True,
        hint="Expected production on Render.",
        validate=lambda value: value.lower() == "production",
    )
    add("INTELLIGENCE_EMBEDDING_PROVIDER", core, default="local")
    add("INTELLIGENCE_BRIEF_PROVIDER", core, default="cloudflare")
    add(
        "CLOUDFLARE_ACCOUNT_ID",
        core,
        required=True,
        hint="Needed for Cloudflare Workers AI embeddings and briefs.",
    )
    add(
        "CLOUDFLARE_API_TOKEN",
        core,
        aliases=["CLOUDFLARE_AUTH_TOKEN"],
        required=True,
        hint="Needs Workers AI permission.",
    )
    add("CLOUDFLARE_AI_BASE_URL", core, default="https://api.cloudflare.com/client/v4")
    add("CLOUDFLARE_EMBEDDING_MODEL", core, default="@cf/baai/bge-small-en-v1.5")
    add("CLOUDFLARE_CHAT_MODEL", core, default="@cf/meta/llama-3.3-70b-instruct-fp8-fast")

    agents = "Agent actions"
    add("INTELLIGENCE_AGENT_ACTIONS", agents, default="false", hint="Advisory only; ignored because operator approval is required.")
    add("INTELLIGENCE_AGENT_MIN_SEVERITY", agents, default="HIGH")
    add(
        "INTELLIGENCE_BACKEND_URL",
        agents,
        required=True,
        default="http://127.0.0.1:5000",
        hint="Must be the public Node URL on Render, not localhost.",
        validate=_not_local_url,
    )
    add("INTELLIGENCE_ACTION_KEY", agents, required=True, hint="Must match the Node service value.")
    add("INTELLIGENCE_ACTION_TIMEOUT_MS", agents, default="10000")

    runtime = "Runtime & autonomy"
    add("INTELLIGENCE_MONGO_TIMEOUT_MS", runtime, default="8000", hint="Raise for cold Atlas, for example 30000.")
    add("ALERT_EXPIRY_MINUTES", runtime, default="30", hint="Keep equal to the Node service.")
    add("ESCALATION_TIMEOUT_MINUTES", runtime, default="15")
    add("INTELLIGENCE_REALTIME_ENABLED", runtime, default="true")
    add("INTELLIGENCE_REALTIME_POLL_SECONDS", runtime, default="5")
    add("INTELLIGENCE_REALTIME_RECONCILE_SECONDS", runtime, default="300")
    add("INTELLIGENCE_KNOWLEDGE_REBUILD_ON_START", runtime, default="true")
    add("INTELLIGENCE_EMAIL_APPROVAL_ENABLED", runtime, default="true", hint="Email the plan to the operator for one-click approval.")
    add("INTELLIGENCE_EMAIL_APPROVAL_MIN_SEVERITY", runtime, default="HIGH")
    add("INTELLIGENCE_AUTONOMY_ENABLED", runtime, default="true")
    add("INTELLIGENCE_AUTONOMY_INTERVAL_SECONDS", runtime, default="120")
    add("INTELLIGENCE_AUTONOMY_COOLDOWN_MINUTES", runtime, default="20")
    add("INTELLIGENCE_AUTONOMY_URGENT_RISK", runtime, default="5")
    add("INTELLIGENCE_AUTONOMY_SWEEP_MINUTES", runtime, default="15")
    add("INTELLIGENCE_AUTONOMY_SWEEP_POOL", runtime, default="25")
    add(
        "INTELLIGENCE_EVIDENCE_MAX_AGE_MINUTES",
        runtime,
        aliases=["INTELLIGENCE_AUTONOMY_MAX_DATA_AGE_MINUTES"],
        default="180",
    )
    add("INTELLIGENCE_AUTONOMY_MAX_PER_CYCLE", runtime, default="2")
    add("INTELLIGENCE_AUTONOMY_MAX_PER_HOUR", runtime, default="10")
    add("INTELLIGENCE_AUTONOMY_SCAN_LIMIT", runtime, default="3000")

    openai = "Optional OpenAI fallback"
    add("OPENAI_API_KEY", openai, hint="Only if a provider is set to openai.")
    add("OPENAI_BASE_URL", openai, default="https://api.openai.com/v1")
    add("OPENAI_MODEL", openai, default="gpt-4o-mini")
    add("OPENAI_EMBEDDING_MODEL", openai, default="text-embedding-3-small")
    return checks


def summarize_env_checks(checks: list[Check]) -> dict[str, int]:
    required = [item for item in checks if item.get("required")]
    optional = [item for item in checks if not item.get("required")]
    return {
        "total": len(checks),
        "ok": sum(1 for item in checks if item.get("ok")),
        "requiredTotal": len(required),
        "requiredOk": sum(1 for item in required if item.get("ok")),
        "optionalTotal": len(optional),
        "optionalOk": sum(1 for item in optional if item.get("ok")),
    }


def env_check(env: Mapping[str, str] | None = None) -> dict[str, Any]:
    checks = build_python_env_checks(env)
    return {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "service": "python",
        "checks": checks,
        "summary": summarize_env_checks(checks),
    }
