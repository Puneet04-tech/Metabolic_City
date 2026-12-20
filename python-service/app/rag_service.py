from __future__ import annotations

import hashlib
import logging
import math
import re
from collections import Counter
from datetime import datetime, timezone
from typing import Any

import h3
import httpx
import numpy as np

from .common import canonical_city, to_datetime
from .config import settings
from .db import db, json_safe


logger = logging.getLogger("metabolic.intelligence.rag")
DIMENSIONS = 384
TOKEN_RE = re.compile(r"[a-z0-9]+")

# Words that say nothing about the hazard, so they carry no weight when the
# query is matched against the corpus.
STOPWORDS = frozenset(
    """
    a an the and or but if then than that this these those for with without from
    into over under near within about above below per all any may can just only
    also its it is are was were be been has have had do does did not no of on in
    to by at as we you they their our your his her there here which who whom
    """.split()
)

# How much each signal moves a document up the list. Every value is a share of
# one whole score, so a change to one weight does not silently rescale the rest.
WEIGHTS = {
    "semantic": 0.40,  # vector similarity: does the wording match
    "lexical": 0.15,   # rare-word overlap: does it name the same things
    "spatial": 0.20,   # how close the document's cell is to the query cell
    "temporal": 0.09,  # same season and hour of day
    "recency": 0.06,   # how old the incident is
    "city": 0.05,      # same municipality
    "outcome": 0.05,   # did the past response resolve the incident
}

# Evidence below this score is not shown, because a weak match presented as
# evidence is worse than no match at all.
MIN_SCORE = 0.35


MUNICIPAL_SOPS = [
    {
        "docId": "sop-flood-response-v1",
        "title": "Flood and waterlogging response",
        "category": "flood",
        "text": "For rainfall-driven waterlogging, prioritise cells with low elevation, flat slope and proximity to a mapped watercourse. Dispatch dewatering pumps and a drainage squad. Protect underpasses and arterial roads first. Keep traffic diversions away from the flooded cell. Confirm ponding depth and drain condition on site before closing the incident.",
    },
    {
        "docId": "sop-traffic-incident-v1",
        "title": "Road incident and congestion response",
        "category": "traffic",
        "text": "For a road closure, collision or severe congestion, separate the traffic-management action from the average cell risk. Dispatch a traffic diverter crew and a recovery vehicle. Keep a route open for emergency access. Use the alert severity and the measured travel-time delay, not the composite average alone.",
    },
    {
        "docId": "sop-escalation-v1",
        "title": "Incident escalation protocol",
        "category": "escalation",
        "text": "Escalate when a critical incident is unacknowledged beyond the configured threshold, when a crew reports a deviation, or when the incident crosses a municipal boundary. Notify the administrator and the duty officer. Request backup resources by capability, not by department name. Record the reason and time in the audit trail.",
    },
    {
        "docId": "sop-citizen-report-v1",
        "title": "Citizen report verification",
        "category": "citizen-report",
        "text": "A single citizen report is unverified. Two independent reporters in the same cell corroborate the report. A field crew confirms it on site. Do not dispatch a high-cost resource on a single unverified report unless the alert severity or a live road incident independently supports it.",
    },
    {
        "docId": "sop-field-safety-v1",
        "title": "Field crew safety and evidence",
        "category": "field",
        "text": "Field crews must record arrival, work status, a resolution note and a photo where safe. Do not enter moving water or a live traffic lane without protection. Use the offline queue when connectivity is lost. GPS and photo evidence are attached to the incident record.",
    },
    {
        "docId": "sop-resource-matrix-v1",
        "title": "Municipal resource matrix",
        "category": "resources",
        "text": "Match resources to the dominant hazard. Flood: dewatering pump, drainage squad, suction jetting tanker. Traffic: diverter crew, recovery vehicle, police control. Vulnerability: civil defence relief team and medical first responder. Critical compound hazard: SDRF rescue unit, high-capacity pump and traffic control.",
    },
    {
        "docId": "sop-monsoon-prep-v1",
        "title": "Monsoon preparedness",
        "category": "seasonal",
        "text": "Before monsoon, inspect drains and known waterlogging cells, pre-position pumps, clear culverts and verify emergency contacts. During monsoon, increase monitoring of low-lying cells and cells near watercourses. Reassess the flood screening model against observed ponding after each event.",
    },
    {
        "docId": "sop-data-quality-v1",
        "title": "Data quality and provenance",
        "category": "data-quality",
        "text": "Do not treat an interpolated weather value as a gauge measurement. Do not treat a sampled traffic probe as every road. Do not treat a terrain vulnerability proxy as social vulnerability. Mark modelled, simulated and measured data separately in every operational brief.",
    },
    {
        "docId": "sop-rag-use-v1",
        "title": "Using retrieved incident context",
        "category": "decision-support",
        "text": "Retrieved incidents are evidence, not instructions. Check the cell, season, severity and outcome before reusing a past action. A successful resolution in a different city or season may not transfer. The operator remains accountable for the final decision.",
    },
    {
        "docId": "sop-critical-hub-v1",
        "title": "Cascade and critical-hub response",
        "category": "cascade",
        "text": "A cell with high betweenness centrality can pass disruption to several neighbours. Intervene at the hub before the risk spreads. Inspect the highest-risk neighbour and keep the response route open. Recheck the graph after the intervention.",
    },
]


def current_season() -> str:
    month = datetime.now(timezone.utc).month
    if 6 <= month <= 9:
        return "monsoon"
    if month in (10, 11):
        return "post-monsoon"
    if month in (12, 1, 2):
        return "winter"
    return "summer"


def _tokens(text: str) -> list[str]:
    words = TOKEN_RE.findall((text or "").lower())
    unigrams = words
    bigrams = [f"{words[index]}_{words[index + 1]}" for index in range(len(words) - 1)]
    return unigrams + bigrams


def local_embedding(text: str) -> list[float]:
    """A deterministic hashed embedding that works with no external account.

    It is not a transformer embedding. It is a lexical vector with signed
    hashing, which makes local semantic retrieval reproducible and lets the
    service run in a demo or an air-gapped environment. Set the embedding
    provider to Cloudflare or OpenAI when credentials are available.
    """
    vector = np.zeros(DIMENSIONS, dtype=np.float32)
    counts: dict[str, int] = {}
    for token in _tokens(text):
        counts[token] = counts.get(token, 0) + 1
    for token, count in counts.items():
        digest = hashlib.blake2b(token.encode("utf-8"), digest_size=8).digest()
        bucket = int.from_bytes(digest[:4], "little") % DIMENSIONS
        sign = 1.0 if digest[4] & 1 else -1.0
        vector[bucket] += sign * (1.0 + math.log(count))
    norm = float(np.linalg.norm(vector))
    if norm:
        vector /= norm
    return [round(float(value), 6) for value in vector]


def _cloudflare_run(model: str, payload: dict[str, Any], timeout: float) -> Any:
    if not settings.cloudflare_ready:
        raise RuntimeError("Cloudflare Workers AI credentials are not configured.")
    url = (
        f"{settings.cloudflare_ai_base_url}/accounts/{settings.cloudflare_account_id}"
        f"/ai/run/{model}"
    )
    response = httpx.post(
        url,
        headers={"Authorization": f"Bearer {settings.cloudflare_api_token}"},
        json=payload,
        timeout=timeout,
    )
    response.raise_for_status()
    body = response.json()
    if not body.get("success", True):
        errors = body.get("errors") or []
        raise RuntimeError(f"Workers AI rejected the request: {str(errors)[:200]}")
    return body.get("result")


def cloudflare_embedding(text: str) -> list[float]:
    """Call Workers AI with the 384-dimension BGE small embedding model."""
    result = _cloudflare_run(
        settings.cloudflare_embedding_model,
        {"text": [text[:8000]]},
        timeout=20,
    )
    data = result.get("data") if isinstance(result, dict) else result
    if not data or not isinstance(data[0], (list, tuple)):
        raise ValueError("Unexpected Workers AI embedding response shape.")
    vector = [float(value) for value in data[0]]
    if len(vector) != DIMENSIONS:
        raise ValueError(
            f"Workers AI returned {len(vector)} dimensions; this collection expects {DIMENSIONS}. "
            "Use @cf/baai/bge-small-en-v1.5 or rebuild the collection for another model."
        )
    norm = float(np.linalg.norm(vector))
    if norm:
        vector = [value / norm for value in vector]
    return [round(value, 6) for value in vector]


def embedding_with_provider(text: str) -> tuple[list[float], str]:
    """The vector, and the provider that actually produced it.

    A provider outage must not take retrieval down, so the local hashed vector
    is the fallback. Returning the provider keeps every stored document honest
    about which model its vector came from, and lets the query report the same.
    """
    provider = settings.embedding_provider_name
    if provider == "cloudflare-workers-ai":
        try:
            return cloudflare_embedding(text), provider
        except Exception as error:
            logger.warning("Cloudflare embedding failed (%s); using local hashed vector.", type(error).__name__)
    if provider == "openai":
        try:
            response = httpx.post(
                f"{settings.openai_base_url.rstrip('/')}/embeddings",
                headers={"Authorization": f"Bearer {settings.openai_api_key}"},
                json={"model": settings.embedding_model, "input": text[:8000]},
                timeout=15,
            )
            response.raise_for_status()
            return response.json()["data"][0]["embedding"], provider
        except Exception as error:
            logger.warning("OpenAI embedding failed (%s); using local hashed vector.", type(error).__name__)
    return local_embedding(text), "local-hashed"


def embedding(text: str) -> list[float]:
    return embedding_with_provider(text)[0]


def _cosine(left: list[float], right: list[float]) -> float:
    if not left or not right:
        return 0.0
    # Vectors from two different models are not comparable. Truncating the
    # longer one would return a number that looks like a similarity, so refuse
    # the comparison instead.
    if len(left) != len(right):
        return 0.0
    a = np.asarray(left, dtype=np.float32)
    b = np.asarray(right, dtype=np.float32)
    denominator = float(np.linalg.norm(a) * np.linalg.norm(b))
    return float(np.dot(a, b) / denominator) if denominator else 0.0


def _incident_document(incident: dict[str, Any]) -> dict[str, Any]:
    action = incident.get("action") or {}
    detected = incident.get("detectedAt") or incident.get("createdAt")
    # The date can arrive as a datetime from MongoDB or as an ISO string from
    # an API payload. Read both, so the season and hour are correct either way.
    detected_at = to_datetime(detected)
    month = 1
    hour = 12
    if detected_at:
        month = detected_at.month
        hour = detected_at.hour
    season = (
        "monsoon" if 6 <= month <= 9 else "post-monsoon" if month in (10, 11) else "winter" if month in (12, 1, 2) else "summer"
    )
    text = " ".join(
        str(part or "")
        for part in (
            incident.get("h3Index"),
            incident.get("status"),
            action.get("priority"),
            action.get("actionNarrative"),
            action.get("dispatchText"),
            " ".join(action.get("recommendedResources") or []),
            incident.get("resolutionNote"),
        )
    )
    return {
        "docId": f"incident-{incident.get('_id')}",
        "sourceType": "historical_incident",
        "title": f"{str(action.get('priority') or 'Municipal').title()} incident in {incident.get('h3Index')}",
        "text": text,
        "h3Index": incident.get("h3Index"),
        "cityCode": incident.get("cityCode"),
        "season": season,
        "hour": hour,
        "outcome": "resolved" if incident.get("status") == "RESOLVED" else "open",
        "success": incident.get("status") == "RESOLVED",
        "metadata": {
            "status": incident.get("status"),
            "riskScore": incident.get("riskScore"),
            "priority": action.get("priority"),
            "resources": action.get("recommendedResources") or [],
            "detectedAt": json_safe(detected),
        },
    }


def _sop_document(sop: dict[str, Any]) -> dict[str, Any]:
    return {
        **sop,
        "sourceType": "municipal_playbook",
        "h3Index": None,
        "cityCode": None,
        "season": "all",
        "hour": None,
        "outcome": "guidance",
        "success": None,
        "isOfficial": False,
        "source": "Metabolic City municipal playbook template",
        "metadata": {"category": sop.get("category"), "isOfficial": False},
    }


def _text_hash(text: str) -> str:
    return hashlib.blake2b(text.encode("utf-8"), digest_size=16).hexdigest()


def _persist_document(document: dict[str, Any], force: bool = False) -> tuple[str, bool]:
    """Store one document and its vector; return (docId, embedded_now).

    A rebuild re-embeds only the documents whose text or model changed.
    Calling the provider for every document on every start burns the free
    quota, and a quota failure mid-rebuild leaves the corpus half updated.
    """
    text = f"{document.get('title', '')}\n{document.get('text', '')}"
    digest = _text_hash(text)
    stored = db().knowledge_documents.find_one(
        {"docId": document["docId"]},
        {"textHash": 1, "embeddingProvider": 1},
    )
    unchanged = (
        not force
        and bool(stored)
        and stored.get("textHash") == digest
        and stored.get("embeddingProvider") == settings.embedding_provider_name
    )
    document["textHash"] = digest
    document["updatedAt"] = datetime.now(timezone.utc)
    if unchanged:
        # The text and the model both match, so the stored vector still fits.
        db().knowledge_documents.update_one({"docId": document["docId"]}, {"$set": document})
        return document["docId"], False

    vector, provider = embedding_with_provider(text)
    document["embedding"] = vector
    document["embeddingProvider"] = provider
    document["embeddingDimensions"] = len(vector)
    db().knowledge_documents.update_one(
        {"docId": document["docId"]},
        {"$set": document, "$setOnInsert": {"createdAt": datetime.now(timezone.utc)}},
        upsert=True,
    )
    return document["docId"], True


def upsert_incident_knowledge(incident: dict[str, Any]) -> str | None:
    """Refresh one retrieval document without rebuilding the whole corpus."""
    if not incident or not incident.get("_id"):
        return None
    return _persist_document(_incident_document(incident))[0]


def delete_incident_knowledge(incident_id: Any) -> int:
    if incident_id is None:
        return 0
    result = db().knowledge_documents.delete_one({"docId": f"incident-{incident_id}"})
    return int(result.deleted_count)


def rebuild_knowledge(force: bool = False) -> dict[str, Any]:
    """Rebuild the corpus, re-embedding only what changed unless forced."""
    documents: list[dict[str, Any]] = []
    for incident in db().incidents.find({}).limit(1000):
        documents.append(_incident_document(incident))
    for sop in MUNICIPAL_SOPS:
        documents.append(_sop_document(sop))

    embedded = 0
    for document in documents:
        _, embedded_now = _persist_document(document, force=force)
        embedded += 1 if embedded_now else 0

    # Remove stale incident documents that no longer exist.
    current_ids = [document["docId"] for document in documents]
    db().knowledge_documents.delete_many({"docId": {"$nin": current_ids}})
    return {
        "documents": len(documents),
        "incidents": sum(1 for document in documents if document["sourceType"] == "historical_incident"),
        "sops": sum(1 for document in documents if document["sourceType"] == "municipal_playbook"),
        "embedded": embedded,
        "reused": len(documents) - embedded,
        "embeddingProvider": settings.embedding_provider_name,
        "isOfficialSop": False,
    }


def _spatial_score(query_h3: str, document_h3: str | None) -> float:
    if not document_h3:
        return 0.45
    if query_h3 == document_h3:
        return 1.0
    try:
        distance = h3.grid_distance(query_h3, document_h3)
    except Exception:
        return 0.1
    if distance <= 1:
        return 0.85
    if distance <= 2:
        return 0.65
    if distance <= 4:
        return 0.35
    try:
        if h3.cell_to_parent(query_h3, 6) == h3.cell_to_parent(document_h3, 6):
            return 0.25
    except Exception:
        pass
    return 0.05


def _temporal_score(document: dict[str, Any]) -> float:
    season = document.get("season")
    if season == "all":
        return 0.5
    score = 0.7 if season == current_season() else 0.2
    hour = document.get("hour")
    if hour is not None:
        current = datetime.now(timezone.utc).hour
        difference = min((current - int(hour)) % 24, (int(hour) - current) % 24)
        score += 0.3 if difference <= 2 else 0.15 if difference <= 5 else 0.0
    return min(1.0, score)


# Domain words a short field report may use instead of the wording stored in
# past incidents. Expansion only runs when a trigger word is present, so a
# normal query does not pick up unrelated traffic or flood vocabulary.
SYNONYM_GROUPS: list[tuple[frozenset[str], frozenset[str]]] = [
    (
        frozenset({"puddle", "puddles", "ponding", "waterlogging", "flood", "flooding", "inundation"}),
        frozenset({"rain", "rainfall", "drain", "drainage", "underpass", "pump", "dewatering"}),
    ),
    (
        frozenset({"jam", "gridlock", "congestion", "collision", "accident", "closure"}),
        frozenset({"traffic", "closure", "collision", "diversion", "recovery", "vehicle", "lane"}),
    ),
    (
        frozenset({"trash", "litter", "dumping", "garbage"}),
        frozenset({"garbage", "dumping", "sanitation", "waste"}),
    ),
    (
        frozenset({"blackout", "outage", "electricity"}),
        frozenset({"power", "outage", "electricity", "transformer"}),
    ),
    (
        frozenset({"branch", "storm"}),
        frozenset({"fallen", "tree", "blocked", "cutting"}),
    ),
]


def _expand_query_terms(terms: set[str]) -> tuple[set[str], list[str]]:
    """Add domain synonyms for a matching trigger word."""
    expanded = set(terms)
    for triggers, additions in SYNONYM_GROUPS:
        if terms & triggers:
            expanded.update(additions)
    return expanded, sorted(expanded - terms)


def _unigrams(text: str) -> set[str]:
    """The content words of a text, without stopwords."""
    return {token for token in TOKEN_RE.findall((text or "").lower()) if token not in STOPWORDS}


def _idf(documents: list[dict[str, Any]]) -> dict[str, float]:
    """How rare each word is across the corpus.

    A word that appears in every document says nothing about which document is
    relevant, so it earns a low weight. A word in two documents is a signal.
    """
    frequency: Counter[str] = Counter()
    for document in documents:
        frequency.update(_unigrams(document.get("title")) | _unigrams(document.get("text")))
    total = max(1, len(documents))
    return {term: math.log(1 + total / (1 + count)) for term, count in frequency.items()}


def _lexical_score(
    query_terms: set[str], document_terms: set[str], idf: dict[str, float]
) -> float:
    """The share of the query's rare words that the document contains."""
    if not query_terms or not document_terms:
        return 0.0
    total = sum(idf.get(term, 0.0) for term in query_terms) or float(len(query_terms))
    matched = sum(idf.get(term, 0.0) for term in query_terms & document_terms)
    return min(1.0, matched / total)


def _city_score(query_city: str | None, document_city: str | None) -> float:
    """Same municipality scores highest; another one is still usable evidence."""
    if not query_city or not document_city:
        return 0.5
    return 1.0 if canonical_city(query_city) == canonical_city(document_city) else 0.2


def _recency_score(document: dict[str, Any]) -> float:
    """Older incidents are weaker evidence for what to do now."""
    detected = to_datetime((document.get("metadata") or {}).get("detectedAt"))
    if not detected:
        return 0.5
    age_days = (datetime.now(timezone.utc) - detected).days
    if age_days <= 90:
        return 1.0
    if age_days <= 365:
        return 0.7
    if age_days <= 730:
        return 0.4
    return 0.2


def _snippet(text: str, query_terms: set[str], width: int = 280) -> str:
    """The part of the text that holds the query words, not just its start."""
    body = (text or "").strip()
    if len(body) <= width:
        return body
    lowered = body.lower()
    position = -1
    for term in sorted(query_terms, key=len, reverse=True):
        found = lowered.find(term)
        if found != -1:
            position = found
            break
    if position == -1:
        return body[:width] + "…"
    start = max(0, position - 80)
    end = min(len(body), start + width)
    return ("…" if start else "") + body[start:end].strip() + ("…" if end < len(body) else "")


def _promote_playbook(
    results: list[dict[str, Any]],
    scored: list[dict[str, Any]],
    min_score: float,
) -> list[dict[str, Any]]:
    """Keep one playbook in the evidence, without dropping stronger evidence.

    A playbook has no cell or city, so it loses the spatial and city signals
    and starts below incidents. It earns a place when it clears the floor and
    is at least half the best result. It takes the last slot only when it is
    at least as strong as the result it replaces.
    """
    playbook = next(
        (
            item
            for item in scored
            if item["sourceType"] == "municipal_playbook"
            and item["score"] >= min_score
            and results
            and item["score"] >= 0.5 * results[0]["score"]
        ),
        None,
    )
    if playbook and playbook["score"] >= results[-1]["score"]:
        results[-1] = playbook
    return results


def _diversify(scored: list[dict[str, Any]], limit: int) -> list[dict[str, Any]]:
    """Keep the best evidence, not six copies of one incident.

    Two documents from the same cell are allowed, because one place can flood
    in two different ways. A third adds nothing the first two did not say.
    """
    selected: list[dict[str, Any]] = []
    per_cell: dict[str, int] = {}
    for item in scored:
        cell = item.get("h3Index")
        if cell and per_cell.get(cell, 0) >= 2:
            continue
        selected.append(item)
        if cell:
            per_cell[cell] = per_cell.get(cell, 0) + 1
        if len(selected) >= limit:
            break
    return selected


def retrieve(
    h3_index: str,
    query: str | None = None,
    k: int = 6,
    *,
    city_code: str | None = None,
    min_score: float = MIN_SCORE,
) -> dict[str, Any]:
    """The evidence for one cell, ranked on seven signals, then diversified.

    Each signal answers a different question: does the wording match (vector),
    does it name the same things (lexical), is it near this cell (spatial), is
    it the same season and hour (temporal), is it current (recency), is it in
    this municipality (city), and did that response work (outcome).
    """
    if db().knowledge_documents.count_documents({}) == 0:
        rebuild_knowledge()
    if city_code is None:
        cell = db().spatialcells.find_one({"h3Index": h3_index}, {"cityCode": 1})
        city_code = (cell or {}).get("cityCode")

    query_text = query or f"municipal risk incident in cell {h3_index}"
    query_vector, query_provider = embedding_with_provider(query_text)
    base_terms = _unigrams(query_text)
    query_terms, expanded_terms = _expand_query_terms(base_terms)
    documents = list(db().knowledge_documents.find({}).limit(1000))
    idf = _idf(documents)

    scored = []
    excluded = 0
    mismatched = 0
    for document in documents:
        stored = document.get("embedding") or []
        # A vector of another size cannot be compared at all: skip it and say
        # so, instead of silently returning a number that means nothing.
        if stored and len(stored) != len(query_vector):
            excluded += 1
            continue
        document_terms = _unigrams(document.get("text")) | _unigrams(document.get("title"))
        # Two 384-dimension vectors from two different models are still not
        # comparable. Keep the document on its other six signals, drop the
        # semantic one, and let the caller see that a rebuild is due.
        different_model = bool(stored) and bool(document.get("embeddingProvider")) and (
            document.get("embeddingProvider") != query_provider
        )
        if different_model:
            mismatched += 1
        semantic = 0.0 if different_model else max(0.0, _cosine(query_vector, stored))
        lexical = _lexical_score(query_terms, document_terms, idf)
        spatial = _spatial_score(h3_index, document.get("h3Index"))
        temporal = _temporal_score(document)
        recency = _recency_score(document)
        city = _city_score(city_code, document.get("cityCode"))
        outcome = 1.0 if document.get("success") else 0.55 if document.get("success") is False else 0.5
        score = (
            semantic * WEIGHTS["semantic"]
            + lexical * WEIGHTS["lexical"]
            + spatial * WEIGHTS["spatial"]
            + temporal * WEIGHTS["temporal"]
            + recency * WEIGHTS["recency"]
            + city * WEIGHTS["city"]
            + outcome * WEIGHTS["outcome"]
        )
        scored.append(
            {
                "docId": document.get("docId"),
                "sourceType": document.get("sourceType"),
                "title": document.get("title"),
                "text": document.get("text"),
                "snippet": _snippet(document.get("text") or "", query_terms),
                "h3Index": document.get("h3Index"),
                "cityCode": document.get("cityCode"),
                "season": document.get("season"),
                "outcome": document.get("outcome"),
                "isOfficial": document.get("isOfficial"),
                "source": document.get("source"),
                "metadata": document.get("metadata") or {},
                "score": round(score, 4),
                "semanticScore": round(semantic, 4),
                "lexicalScore": round(lexical, 4),
                "spatialScore": round(spatial, 4),
                "temporalScore": round(temporal, 4),
                "recencyScore": round(recency, 4),
                "cityScore": round(city, 4),
            }
        )
    scored.sort(key=lambda item: item["score"], reverse=True)
    limit = max(1, min(k, 12))
    strong = [item for item in scored if item["score"] >= min_score]
    results = _diversify(strong, limit)
    weak = False
    if not results:
        # Nothing cleared the bar. Show the best few, marked as a weak match,
        # so the screen can say so instead of showing nothing at all.
        results = _diversify(scored, min(3, limit))
        weak = True
    elif not any(item["sourceType"] == "municipal_playbook" for item in results):
        _promote_playbook(results, scored, min_score)
    return {
        "h3Index": h3_index,
        "query": query_text,
        "cityCode": city_code,
        "season": current_season(),
        "results": results,
        "incidents": [item for item in results if item["sourceType"] == "historical_incident"],
        "sops": [item for item in results if item["sourceType"] == "municipal_playbook"],
        "method": (
            "hybrid retrieval: vector + lexical with query expansion + spatial + "
            "temporal + recency + city + outcome, then diversified"
        ),
        "queryExpansion": expanded_terms,
        "weights": WEIGHTS,
        "minScore": min_score,
        "weakMatch": weak,
        "excluded": excluded,
        "modelMismatch": mismatched,
        "corpus": len(documents),
        "embeddingProvider": query_provider,
    }


_SEVERITY_RANK = {"low": 0, "moderate": 1, "medium": 1, "high": 2, "critical": 3}
_PRIORITY_RE = re.compile(
    r"priority[^A-Za-z0-9]{0,12}(critical|high|moderate|medium|low)", re.IGNORECASE
)
_STATED_RISK_RE = re.compile(r"risk[^0-9]{0,18}([0-9]+(?:\.[0-9]+)?)\s*/\s*10", re.IGNORECASE)


def _brief_conflict(
    text: str, severity: str | None, effective_risk: float | None
) -> str | None:
    """Reject a brief that contradicts the computed decision state.

    A model shown only the averaged cell risk can label a 9/10 alert as
    "priority: LOW". The agent workflow must not publish a brief that argues
    with its own assessment.
    """
    body = text or ""
    priority = _PRIORITY_RE.search(body)
    if priority and severity:
        stated = _SEVERITY_RANK.get(priority.group(1).lower())
        actual = _SEVERITY_RANK.get(str(severity).lower())
        if stated is not None and actual is not None and stated != actual:
            return "priority-mismatch"
    if effective_risk is not None:
        stated_risk = _STATED_RISK_RE.search(body)
        if stated_risk:
            try:
                value: float | None = float(stated_risk.group(1))
            except ValueError:
                value = None
            if value is not None and abs(value - float(effective_risk)) > 1.5:
                return "risk-mismatch"
    return None


def _accept_brief(
    text: str,
    provider: str,
    fallback: str,
    severity: str | None,
    effective_risk: float | None,
) -> dict[str, Any]:
    conflict = _brief_conflict(text, severity, effective_risk)
    if conflict:
        logger.warning("Discarded %s brief (%s); using the grounded template.", provider, conflict)
        return {
            "text": fallback,
            "provider": "deterministic-template",
            "grounded": True,
            "guard": conflict,
        }
    return {"text": text, "provider": provider, "grounded": True}


def build_brief(
    cell: dict[str, Any],
    retrieval: dict[str, Any],
    fallback: str,
    *,
    severity: str | None = None,
    urgency: str | None = None,
    effective_risk: float | None = None,
    resources: list[str] | None = None,
    alerts: list[dict[str, Any]] | None = None,
    stale_alerts: bool = False,
    recorded_alert_risk: float | None = None,
) -> dict[str, Any]:
    """Optionally let Cloudflare or OpenAI rewrite the evidence.

    The deterministic fallback is the default and always available. The
    computed decision state is sent as authoritative facts, and a brief that
    contradicts it is replaced by the grounded template.
    """
    provider = settings.brief_provider_name
    if provider == "deterministic-template":
        return {"text": fallback, "provider": "deterministic-template", "grounded": True}
    context = "\n".join(
        f"- [{item['sourceType']}] {item['title']}: {item['snippet']}" for item in retrieval.get("results", [])[:5]
    )
    alert_titles = ", ".join(
        str(alert.get("title") or "alert") for alert in (alerts or [])[:3]
    ) or "none"
    live_alert = max(
        (float(alert.get("severity") or 0) for alert in (alerts or [])), default=0.0
    )
    effective_text = f"{float(effective_risk):.1f}" if effective_risk is not None else "unknown"
    prompt = (
        "You are a municipal incident decision-support assistant. Use only the evidence below. "
        "Do not invent sensor readings. Separate measured facts from model outputs. "
        "Write a concise action brief with priority, resources and one caution.\n"
        "The computed decision state is authoritative: state the same priority as its severity, "
        "and when you quote a risk score quote the effective risk.\n\n"
        f"Computed decision state:\n"
        f"- Severity: {severity or 'unknown'}\n"
        f"- Urgency: {urgency or 'unknown'}\n"
        f"- Effective risk: {effective_text}/10 (strongest of cell composite {cell.get('compositeRisk')}, "
        f"live alert {live_alert:.1f}, forecast {cell.get('forecastRisk')})\n"
        f"- Active alerts: {alert_titles}\n"
        f"- Recorded cell alert: {float(recorded_alert_risk or 0):.1f}/10 "
        f"({'closed; it is not a live hazard' if stale_alerts else 'matches the live alert state'})\n"
        f"- Recommended resources: {', '.join(resources or []) or 'inspection crew'}\n\n"
        f"Cell: {cell.get('h3Index')}\nScores: {cell.get('scores')}\n"
        f"Evidence:\n{context}\n\nFallback brief:\n{fallback}"
    )
    if provider == "cloudflare-workers-ai":
        try:
            result = _cloudflare_run(
                settings.cloudflare_chat_model,
                {
                    "messages": [
                        {
                            "role": "system",
                            "content": (
                                "Be terse, operational and evidence-bound. Never state a lower "
                                "priority than the computed severity."
                            ),
                        },
                        {"role": "user", "content": prompt},
                    ],
                    "temperature": 0.1,
                    "max_tokens": 700,
                },
                timeout=30,
            )
            text = result.get("response") if isinstance(result, dict) else result
            if not text:
                raise ValueError("Workers AI returned an empty brief.")
            return _accept_brief(
                str(text).strip(), "cloudflare-workers-ai", fallback, severity, effective_risk
            )
        except Exception as error:
            return {
                "text": fallback,
                "provider": "deterministic-template",
                "grounded": True,
                "error": type(error).__name__,
            }
    if provider == "openai":
        try:
            response = httpx.post(
                f"{settings.openai_base_url.rstrip('/')}/chat/completions",
                headers={"Authorization": f"Bearer {settings.openai_api_key}"},
                json={
                    "model": settings.openai_model,
                    "temperature": 0.1,
                    "messages": [
                        {
                            "role": "system",
                            "content": (
                                "Be terse, operational and evidence-bound. Never state a lower "
                                "priority than the computed severity."
                            ),
                        },
                        {"role": "user", "content": prompt},
                    ],
                },
                timeout=20,
            )
            response.raise_for_status()
            text = response.json()["choices"][0]["message"]["content"].strip()
            return _accept_brief(text, "openai", fallback, severity, effective_risk)
        except Exception as error:
            return {
                "text": fallback,
                "provider": "deterministic-template",
                "grounded": True,
                "error": type(error).__name__,
            }
    return {"text": fallback, "provider": "deterministic-template", "grounded": True}