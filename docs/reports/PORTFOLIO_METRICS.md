# Portfolio Metrics (Verified)

This page lists only results that were run and seen. It replaces the inflated
claims in the older October 2026 reports.

## Test results

| Check | Result | How to run |
|---|---|---|
| Backend unit tests | 19 suites, 142 tests passed | `cd backend && npm run test:unit` |
| Backend integration tests (local MongoDB) | 1 suite, 3 tests passed | `cd backend && npm run test:integration` |
| Python tests | 78 tests passed | `cd python-service && .venv/Scripts/python.exe -m unittest discover -s tests -t .` |
| Frontend tests | 14 files, 165 tests passed | `cd frontend && npm test` |
| Frontend build | Passed | `cd frontend && npm run build` |

## Upgrade pass (20 December 2026)

- Email approval: optional operator note (stored on the approval and audit log), public pages send `no-store`/`no-referrer`/`noindex`, decision POST is rate limited to 30 per minute per IP, and `GET /api/v1/approval/requests` gives operators a sanitized queue with time left. The operator console shows a pending-approvals card. Integration tests cover approve, reject with note, replay blocking and expiry; frontend tests cover the pending-approvals card.
- Admin weights: dry-run now returns band transitions, changed-cell count, average movement, largest increase/decrease and per-city counts. The admin preview uses these summary fields. Unit tests cover the summary helper.
- Retrieval: short field wording is expanded with domain synonyms before lexical scoring; `queryExpansion` reports the added terms. Three new RAG unit tests cover expansion, and the offline evaluation includes six paraphrased retrieval queries.
- Field tasks: `GET /api/v1/field/summary` returns open and stale counts, resolved tasks in 30 days and average resolution time; the field board shows this strip when the endpoint is available. Unit tests cover the summary helper and a frontend test covers the summary strip.
- CI: Python job now also runs `python -m compileall -q app` before tests.
- Spatial roll-ups: neighbourhood and city levels use the shared `classifyRiskLevel` and active admin threshold, not a fixed threshold.

## Offline AI evaluation

Command (from `python-service`):

```bash
.venv/Scripts/python.exe -c "from app.evaluation import run_evaluation; import json; print(json.dumps(run_evaluation(), indent=2))"
```

The suite is deterministic, offline, and needs no API keys. It generates 233
cases from fixed specifications. Results from the local run on 20 December 2026:

| Metric | Cases | Score | Threshold |
|---|---|---|---|
| Risk band accuracy (risk score 0.0 to 10.0 to severity) | 101 | 1.00 | 1.00 |
| Resource selection recall (playbook to required resources) | 48 scenarios, 218 required items | 1.00 | 1.00 |
| Resource exact match (full list equals expected list) | 48 | 1.00 | 1.00 |
| Agent routing accuracy (threshold, enabled flag, severity) | 48 | 1.00 | 1.00 |
| Brief guard accuracy (conflicting priority or risk is rejected) | 24 | 1.00 | 1.00 |
| Retrieval recall@3 (labelled corpus of 9 incidents and 10 SOPs, including six paraphrases) | 12 | 1.00 | 1.00 |
| Total evaluation runtime, single run | 233 cases | about 15 ms | n/a |

These are fixed generated tests. They catch regressions in routing, resource
choice, brief safety, and ranking. They are not a claim of accuracy on real
municipal incidents.

API endpoints:

- `GET /v1/evaluation/status` (Python) and `GET /api/v1/intelligence/evaluation/status` (Node gateway): latest stored run, or a fresh run.
- `POST /v1/evaluation/run` (Python) and `POST /api/v1/intelligence/evaluation/run` (Node gateway, admin only): run and store a result.

## Latency benchmark (local)

Tool: `backend/scripts/benchmark.mjs` (built-in `fetch`, no extra package).
Services ran on `127.0.0.1` with a temporary local MongoDB (empty database) on a
Windows laptop. Results from 20 December 2026:

| Target | Requests / concurrency | Errors | Req/s | p50 | p95 | p99 |
|---|---|---|---|---|---|---|
| Node `GET /health` | 1000 / 20 | 0 | 3288 | 5.2 ms | 11.8 ms | 20.9 ms |
| Python `GET /health` | 1000 / 20 | 0 | 338 | 54.4 ms | 92.3 ms | 116.3 ms |
| Python `GET /v1/evaluation/status` (fresh offline evaluation run, 227 cases at measurement time) | 100 / 10 | 0 | 30.6 | 314.8 ms | 438.4 ms | 475.0 ms |
| Python `POST /v1/evaluation/run` (run plus DB store) | 50 / 5 | 0 | 27.3 | 170.6 ms | 290.1 ms | 301.8 ms |

How to repeat:

```bash
cd backend
node scripts/benchmark.mjs --url http://127.0.0.1:5055 --path health --requests 1000 --concurrency 20
node scripts/benchmark.mjs --url http://127.0.0.1:8011 --path v1/evaluation/status --requests 100 --concurrency 10
```

Limits: these are health and evaluation endpoints only. They do not measure
login, database-heavy incident routes, external LLM calls, or a large dataset.
Do not compare these numbers with production traffic.

## Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and on pull requests:

1. Backend unit tests and integration tests against a MongoDB 7 service container (Node 20).
2. Python tests and the offline evaluation suite.
3. Frontend import case check, tests on Node 24, and production build. Node 24 is required because `jsdom 30` needs Node 22.22+ or 24.15+.

Run history:

- Run 1 (`11da50b`): backend and Python jobs passed. Frontend tests failed because CI used Node 20, which `jsdom 30` does not support. Fixed by moving the frontend job to Node 24.
- Run 2 (`6cd4519`): backend and Python jobs passed again. Frontend tests loaded two test files as 0 tests because Windows had hidden wrong-case imports (`components/field/...` and `components/admin/...` instead of `Field` and `Admin`). Fixed the import paths and added `npm run lint:imports`, which scans all relative imports for exact case on any operating system.
- Run 3 (`23ef0c5`): all three jobs passed in 53 seconds. Backend, Python and frontend checks are green: https://github.com/Puneet04-tech/Metabolic_City/actions/runs/50598826251

## Demo flow for a supervisor (about 4 minutes)

1. Open the Intelligence page and show the five agents in order: Sentinel,
   Evidence, Planner, Approval, Operations.
2. Show that risk is computed by H3 cells and rules, not by an LLM.
3. Trigger one HIGH or CRITICAL cell run. The graph branches to the Approval
   Agent. A LOW or MODERATE run skips it.
4. Open the operator inbox. Show the plan email with a one-time approval link.
5. Click **Approve and dispatch**. The incident becomes `DISPATCHED`, the crew
   gets an SMS/email notification, and the audit trail records who approved.
6. Show that a second click on the link returns 409 (replay blocked).
7. Call `POST /api/v1/intelligence/evaluation/run` as admin and show the
   metrics JSON and stored run.
8. Show the green CI run and the benchmark table in this report.

## What failed and what I fixed

| Failure found | Fix |
|---|---|
| `SpatialCell.create()` threw `next is not a function` under Mongoose 9, so cell validation failed | Moved the GeoJSON location hook to `pre('validate')` and removed the old callback style. The integration test now creates a cell through the model. |
| Old `spatialCells.test.js` imported the wrong path and tested removed sensor-ingest routes | Removed the stale test; the current integration suite covers the approval flow end to end. |
| Approval links could appear in request logs | Masked the approval token in morgan URL logs with `redactApprovalUrl`. |
| Expired approval links left the incident in `DETECTED` | Expiry sweep now closes the open incident to `OVERRIDDEN`; the token endpoint also closes it on read. |
| Python service could dispatch without a human if `INTELLIGENCE_AGENT_ACTIONS=true` | Node dispatch gate accepts only incidents with an approved email approval; `render.yaml` keeps Python actions off. |
| Two service instances could run duplicate background jobs | Added a MongoDB single-owner lease (`ServiceLease`) and exposed it on `/health/live`. |
| An LLM brief could state a lower priority or wrong risk score | Brief guard rejects the text and uses the grounded deterministic template. |
| Vectors from different embedding models were compared as if equal | Mismatched models drop the semantic score, are counted in `modelMismatch`, and trigger a rebuild. |
| First CI run failed in the frontend job on Node 20 | `jsdom 30` requires Node 22.22+ or 24.15+. The frontend CI job now uses Node 24. |
| Second CI run loaded two frontend test files as 0 tests on Linux | Wrong-case imports (`field`, `admin`) worked on Windows but not on Linux. Fixed the paths and added `npm run lint:imports` to CI so this cannot return unnoticed. |
| Benchmark script failed when Git Bash converted `/health` to a Windows path | The script now accepts a path without the leading slash and normalizes it. |

## Limits (not verified)

- No real Brevo email delivery or live approval-link click was tested here.
- Benchmarks cover only `/health` and evaluation endpoints. They are not a full API load test.
- Render free services sleep after inactivity, so the loop and expiry sweep pause while asleep.
- No demo video is recorded; the script above is the shot list.

## Related files

- `python-service/app/evaluation.py`: offline evaluation suite.
- `python-service/tests/test_evaluation.py`: evaluation and graph-branch tests.
- `backend/scripts/benchmark.mjs`: HTTP latency benchmark.
- `backend/tests/integration/emailApproval.test.js`: approval E2E test.
- `.github/workflows/ci.yml`: CI pipeline.
- `RENDER_ENV_CHECKLIST.md`: deployment environment values.
