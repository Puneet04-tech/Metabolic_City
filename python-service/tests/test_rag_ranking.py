"""Permanent regression test for the hybrid retrieval ranking.

The first check of this ranking was a throwaway script, so a later edit to a
weight or a signal could reorder the evidence and nobody would notice. This
test pins the behaviour on a small in-memory corpus. It needs no MongoDB, no
network and no credentials.

Run it from the repository root:

    python-service/.venv/Scripts/python.exe python-service/tests/test_rag_ranking.py

or with discovery:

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

# The service refuses to start without a connection string, but this test never
# opens a connection: every database call goes to the fake below.
os.environ.setdefault("MONGO_URI", "mongodb://127.0.0.1:27017")
os.environ.setdefault("MONGODB_DB_NAME", "metabolic_city_rag_test")
# Pin the local hashed vector so the test never calls a hosted provider.
os.environ["INTELLIGENCE_EMBEDDING_PROVIDER"] = "local"

import h3  # noqa: E402

from app import rag_service as rag  # noqa: E402


QUERY_CELL = "883d914f17fffff"
NEIGHBOUR_CELL = next(
    cell for cell in h3.grid_disk(QUERY_CELL, 1) if cell != QUERY_CELL
)
FAR_CELL = "88608b0b13fffff"

BHOPAL = "CITY-MP-BPL"
INDORE = "CITY-MP-IDR"


class FakeCursor:
    def __init__(self, documents: list[dict]) -> None:
        self._documents = documents

    def limit(self, count: int) -> "FakeCursor":
        return FakeCursor(self._documents[:count])

    def __iter__(self):
        return iter(self._documents)


class FakeCollection:
    def __init__(self, documents: list[dict] | None = None) -> None:
        self.documents = list(documents or [])
        self.writes: list[tuple[str, dict]] = []

    def find(self, query=None, projection=None) -> FakeCursor:
        return FakeCursor(list(self.documents))

    def find_one(self, query=None, projection=None):
        for document in self.documents:
            if all(document.get(key) == value for key, value in (query or {}).items()):
                return dict(document)
        return None

    def count_documents(self, query=None) -> int:
        return len(self.documents)

    def update_one(self, query, update, upsert=False):
        self.writes.append(("update_one", update))
        raise AssertionError("The retrieval test must not write to the corpus.")

    def delete_many(self, query):
        self.writes.append(("delete_many", query))
        raise AssertionError("The retrieval test must not write to the corpus.")

    def delete_one(self, query):
        self.writes.append(("delete_one", query))
        raise AssertionError("The retrieval test must not write to the corpus.")


class FakeWritableCollection(FakeCollection):
    """A collection that accepts updates, for the persist test."""

    def update_one(self, query, update, upsert=False):
        self.writes.append(("update_one", update))
        for index, document in enumerate(self.documents):
            if all(document.get(key) == value for key, value in (query or {}).items()):
                merged = dict(document)
                merged.update(update.get("$set", {}))
                self.documents[index] = merged
                return
        if upsert:
            merged = dict(update.get("$setOnInsert", {}))
            merged.update(update.get("$set", {}))
            merged.update(query or {})
            self.documents.append(merged)


class FakeDatabase:
    def __init__(self, documents: list[dict], cells: list[dict]) -> None:
        self.knowledge_documents = FakeCollection(documents)
        self.spatialcells = FakeCollection(cells)
        self.incidents = FakeCollection()

    def __getitem__(self, name: str) -> FakeCollection:
        return getattr(self, name)


def _flood_text() -> str:
    return (
        "Waterlogging after heavy rainfall in a low-lying cell near an underpass. "
        "Dewatering pump and drainage squad dispatched. Ponding depth measured on site."
    )


def _incident_document(
    doc_id: str,
    cell: str,
    city: str,
    text: str,
    days_old: int,
    status: str = "RESOLVED",
) -> dict:
    detected = datetime.now(timezone.utc) - timedelta(days=days_old)
    document = rag._incident_document(
        {
            "_id": doc_id,
            "h3Index": cell,
            "cityCode": city,
            "status": status,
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
    documents = [
        _incident_document("same-cell-flood", QUERY_CELL, BHOPAL, _flood_text(), 10),
        _incident_document("neighbour-flood", NEIGHBOUR_CELL, BHOPAL, _flood_text(), 20),
        _incident_document("other-city-flood", FAR_CELL, INDORE, _flood_text(), 15),
        _incident_document("old-flood", QUERY_CELL, BHOPAL, _flood_text(), 1460),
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


def _database(documents: list[dict]) -> FakeDatabase:
    return FakeDatabase(documents, [{"h3Index": QUERY_CELL, "cityCode": BHOPAL}])


class RetrievalRankingTest(unittest.TestCase):
    def setUp(self) -> None:
        self.documents = _corpus()
        self.database = _database(self.documents)
        self.patch = unittest.mock.patch.object(rag, "db", lambda: self.database)
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def retrieve(self, **kwargs) -> dict:
        return rag.retrieve(QUERY_CELL, "flood waterlogging rainfall underpass", **kwargs)

    def test_same_cell_flood_incident_ranks_first(self) -> None:
        response = self.retrieve(k=6)
        self.assertEqual(response["results"][0]["docId"], "incident-same-cell-flood")

    def test_scores_are_sorted_and_inside_the_unit_range(self) -> None:
        results = self.retrieve()["results"]
        self.assertTrue(results)
        scores = [item["score"] for item in results]
        self.assertEqual(scores, sorted(scores, reverse=True))
        for item in results:
            for key in ("score", "semanticScore", "lexicalScore", "spatialScore"):
                self.assertGreaterEqual(item[key], 0.0)
                self.assertLessEqual(item[key], 1.0)

    def test_same_cell_scores_full_spatial_and_other_city_scores_low(self) -> None:
        results = self.retrieve()["results"]
        same_cell = next(item for item in results if item["docId"] == "incident-same-cell-flood")
        self.assertEqual(same_cell["spatialScore"], 1.0)
        self.assertEqual(same_cell["cityScore"], 1.0)
        other_city = next(item for item in results if item["docId"] == "incident-other-city-flood")
        self.assertLess(other_city["cityScore"], same_cell["cityScore"])
        self.assertLess(other_city["score"], same_cell["score"])

    def test_recent_incident_outscores_the_four_year_old_one(self) -> None:
        results = self.retrieve()["results"]
        by_id = {item["docId"]: item for item in results}
        self.assertGreater(
            by_id["incident-same-cell-flood"]["recencyScore"],
            by_id["incident-old-flood"]["recencyScore"],
        )
        self.assertGreater(
            by_id["incident-same-cell-flood"]["score"], by_id["incident-old-flood"]["score"]
        )

    def test_a_matching_playbook_is_kept_in_the_evidence(self) -> None:
        response = self.retrieve()
        sops = [item for item in response["results"] if item["sourceType"] == "municipal_playbook"]
        self.assertTrue(sops, "A flood query must keep one municipal playbook.")
        self.assertEqual(response["sops"], sops)
        self.assertTrue(all(item["isOfficial"] is False for item in sops))

    def test_no_cell_repeats_more_than_twice(self) -> None:
        per_cell: dict[str, int] = {}
        for item in self.retrieve()["results"]:
            if not item["h3Index"]:
                continue
            per_cell[item["h3Index"]] = per_cell.get(item["h3Index"], 0) + 1
            self.assertLessEqual(per_cell[item["h3Index"]], 2)

    def test_corpus_size_and_weights_are_reported(self) -> None:
        response = self.retrieve()
        self.assertEqual(response["corpus"], len(self.documents))
        self.assertAlmostEqual(sum(response["weights"].values()), 1.0, places=6)
        self.assertEqual(response["minScore"], rag.MIN_SCORE)
        self.assertFalse(response["weakMatch"])
        self.assertEqual(response["excluded"], 0)
        self.assertEqual(response["modelMismatch"], 0)

    def test_the_city_is_read_from_the_cell_when_the_caller_omits_it(self) -> None:
        response = self.retrieve()
        self.assertEqual(response["cityCode"], BHOPAL)

    def test_a_high_floor_marks_the_answer_as_a_weak_match(self) -> None:
        response = self.retrieve(min_score=0.99)
        self.assertTrue(response["weakMatch"])
        self.assertLessEqual(len(response["results"]), 3)

    def test_a_vector_of_another_size_is_excluded_and_counted(self) -> None:
        self.database.knowledge_documents.documents.append(
            {
                "docId": "bad-vector",
                "sourceType": "historical_incident",
                "title": "Flood with a wrong vector",
                "text": _flood_text(),
                "h3Index": QUERY_CELL,
                "cityCode": BHOPAL,
                "season": rag.current_season(),
                "hour": datetime.now(timezone.utc).hour,
                "outcome": "resolved",
                "success": True,
                "metadata": {},
                "embedding": [0.5] * 128,
                "embeddingProvider": "local-hashed",
            }
        )
        response = self.retrieve()
        self.assertEqual(response["excluded"], 1)
        self.assertNotIn("bad-vector", [item["docId"] for item in response["results"]])

    def test_incident_document_reads_season_and_hour_from_an_iso_date(self) -> None:
        document = rag._incident_document(
            {
                "_id": "iso",
                "h3Index": QUERY_CELL,
                "cityCode": BHOPAL,
                "status": "RESOLVED",
                "detectedAt": "2026-07-15T14:30:00Z",
                "action": {},
            }
        )
        self.assertEqual(document["season"], "monsoon")
        self.assertEqual(document["hour"], 14)

    def test_playbook_does_not_replace_a_stronger_incident(self) -> None:
        results = [
            {"docId": "incident-1", "sourceType": "historical_incident", "score": 0.9},
            {"docId": "incident-2", "sourceType": "historical_incident", "score": 0.8},
        ]
        scored = results + [
            {"docId": "sop", "sourceType": "municipal_playbook", "score": 0.55}
        ]
        kept = rag._promote_playbook(list(results), scored, rag.MIN_SCORE)
        self.assertEqual([item["docId"] for item in kept], ["incident-1", "incident-2"])

    def test_playbook_replaces_the_weakest_result_when_it_is_stronger(self) -> None:
        results = [
            {"docId": "incident-1", "sourceType": "historical_incident", "score": 0.9},
            {"docId": "incident-2", "sourceType": "historical_incident", "score": 0.4},
        ]
        scored = results + [
            {"docId": "sop", "sourceType": "municipal_playbook", "score": 0.6}
        ]
        kept = rag._promote_playbook(list(results), scored, rag.MIN_SCORE)
        self.assertEqual([item["docId"] for item in kept], ["incident-1", "sop"])

    def test_playbook_below_the_floor_is_not_promoted(self) -> None:
        results = [
            {"docId": "incident-1", "sourceType": "historical_incident", "score": 0.9},
            {"docId": "incident-2", "sourceType": "historical_incident", "score": 0.3},
        ]
        scored = results + [
            {"docId": "sop", "sourceType": "municipal_playbook", "score": 0.2}
        ]
        kept = rag._promote_playbook(list(results), scored, rag.MIN_SCORE)
        self.assertEqual([item["docId"] for item in kept], ["incident-1", "incident-2"])

    def test_a_vector_from_another_model_loses_its_semantic_signal(self) -> None:
        document = self.documents[0]
        document["embeddingProvider"] = "openai"
        response = self.retrieve()
        self.assertEqual(response["modelMismatch"], 1)
        scored = next(item for item in response["results"] if item["docId"] == document["docId"])
        self.assertEqual(scored["semanticScore"], 0.0)

    def test_query_expansion_adds_flood_wording_for_a_puddle_report(self) -> None:
        response = rag.retrieve(QUERY_CELL, "puddle on the street", k=3)
        self.assertIn("underpass", response["queryExpansion"])
        self.assertIn("drainage", response["queryExpansion"])
        self.assertEqual(response["results"][0]["docId"], "incident-same-cell-flood")

    def test_query_expansion_is_silent_without_a_trigger_word(self) -> None:
        expanded, added = rag._expand_query_terms({"municipal", "risk"})
        self.assertEqual(added, [])
        self.assertEqual(expanded, {"municipal", "risk"})

    def test_query_expansion_handles_power_and_garbage_paraphrases(self) -> None:
        _, power_added = rag._expand_query_terms({"blackout"})
        _, waste_added = rag._expand_query_terms({"trash"})
        self.assertIn("transformer", power_added)
        self.assertIn("sanitation", waste_added)


class PersistDocumentTest(unittest.TestCase):
    def setUp(self) -> None:
        self.collection = FakeWritableCollection()
        self.patch = unittest.mock.patch.object(
            rag, "db", lambda: type("Db", (), {"knowledge_documents": self.collection})()
        )
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.document = {
            "docId": "doc-1",
            "title": "Flood response",
            "text": "Dewatering pump and drainage squad.",
        }

    def test_first_persist_embeds_and_stores_the_provider(self) -> None:
        _, embedded = rag._persist_document(dict(self.document))
        self.assertTrue(embedded)
        stored = self.collection.documents[0]
        self.assertEqual(stored["embeddingProvider"], "local-hashed")
        self.assertEqual(stored["embeddingDimensions"], rag.DIMENSIONS)
        self.assertIn("textHash", stored)

    def test_unchanged_text_and_model_reuses_the_stored_vector(self) -> None:
        rag._persist_document(dict(self.document))
        _, embedded = rag._persist_document(dict(self.document))
        self.assertFalse(embedded)
        self.assertEqual(len(self.collection.documents), 1)

    def test_changed_text_embeds_again(self) -> None:
        rag._persist_document(dict(self.document))
        changed = {**self.document, "text": "Road closure after a collision."}
        _, embedded = rag._persist_document(changed)
        self.assertTrue(embedded)
        self.assertEqual(len(self.collection.documents), 1)

    def test_force_embeds_again(self) -> None:
        rag._persist_document(dict(self.document))
        _, embedded = rag._persist_document(dict(self.document), force=True)
        self.assertTrue(embedded)


class SignalUnitTest(unittest.TestCase):
    def test_cosine_refuses_two_different_vector_sizes(self) -> None:
        self.assertEqual(rag._cosine([1.0, 0.0], [1.0, 0.0, 0.0]), 0.0)

    def test_identical_vectors_score_one(self) -> None:
        self.assertAlmostEqual(rag._cosine([0.6, 0.8], [0.6, 0.8]), 1.0, places=6)

    def test_diversify_keeps_at_most_two_documents_per_cell(self) -> None:
        scored = [
            {"docId": "a", "h3Index": "cell-1", "score": 0.9},
            {"docId": "b", "h3Index": "cell-1", "score": 0.8},
            {"docId": "c", "h3Index": "cell-1", "score": 0.7},
            {"docId": "d", "h3Index": "cell-2", "score": 0.6},
        ]
        kept = rag._diversify(scored, 3)
        self.assertEqual([item["docId"] for item in kept], ["a", "b", "d"])

    def test_spatial_score_falls_with_distance(self) -> None:
        near = rag._spatial_score(QUERY_CELL, NEIGHBOUR_CELL)
        far = rag._spatial_score(QUERY_CELL, FAR_CELL)
        self.assertGreater(near, far)
        self.assertEqual(rag._spatial_score(QUERY_CELL, QUERY_CELL), 1.0)

    def test_lexical_score_rewards_the_rare_query_words(self) -> None:
        idf = {"waterlogging": 2.0, "pump": 2.0, "city": 0.1}
        query = {"waterlogging", "pump"}
        matching = rag._lexical_score(query, {"waterlogging", "pump"}, idf)
        partial = rag._lexical_score(query, {"waterlogging"}, idf)
        self.assertGreater(matching, partial)
        self.assertEqual(matching, 1.0)

    def test_snippet_shows_the_query_words_not_just_the_start(self) -> None:
        text = ("filler " * 200) + "waterlogging at the underpass " + ("filler " * 200)
        snippet = rag._snippet(text, {"waterlogging"}, width=120)
        self.assertIn("waterlogging", snippet)
        self.assertLessEqual(len(snippet), 200)


if __name__ == "__main__":
    unittest.main(verbosity=2)
