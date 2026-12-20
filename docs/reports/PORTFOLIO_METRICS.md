# Portfolio Metrics (Verified)

This page lists only results that were run and seen locally. It replaces the
inflated claims in the older October 2026 reports.

## Test results

| Check | Result | How to run |
|---|---|---|
| Backend unit tests | 17 suites, 136 tests passed | `cd backend && npm run test:unit` |
| Backend integration tests (local MongoDB) | 1 suite, 2 tests passed | `cd backend && npm run test:integration` |
| Python tests | 75 tests passed | `cd python-service && .venv/Scripts/python.exe -m unittest discover -s tests -t .` |
| Frontend tests (last run, UI unchanged) | 13 files, 161 tests passed | `cd frontend && npm test -- --run` |
| Frontend build (last run, UI unchanged) | Passed | `cd frontend && npm run build` |

## Offline AI evaluation

Command (from `python-service`):

```bash
.venv/Scripts/python.exe -c "from app.evaluation import run_evaluation; import json; print(json.dumps(run_evaluation(), indent=2))"
```

The suite is deterministic, offline, and needs no API keys. Results from the
local run on 20 December 2026:

| Metric | Cases | Score | Threshold |
|---|---|---|---|
| Risk band accuracy (risk score to severity) | 8 | 1.00 | 1.00 |
| Resource selection recall (playbook to required resources) | 5 required items | 1.00 | 1.00 |
| Agent routing accuracy (HIGH/CRITICAL to Approval Agent) | 4 | 1.00 | 1.00 |
| Brief guard accuracy (conflicting LLM brief is rejected) | 4 | 1.00 | 1.00 |
| Retrieval recall@3 (labelled corpus) | 2 | 1.00 | 1.00 |
| Total evaluation runtime | 22 cases (8 risk, 4 resource, 4 routing, 4 guard, 2 retrieval) | 12-17 ms on local runs | n/a |

These are small fixed test sets. They catch regressions in routing, resource
choice, brief safety, and ranking. They are not a claim of accuracy on real
municipal incidents.

API endpoints:

- `GET /v1/evaluation/status` (Python) and `GET /api/v1/intelligence/evaluation/status` (Node gateway): latest stored run, or a fresh run.
- `POST /v1/evaluation/run` (Python) and `POST /api/v1/intelligence/evaluation/run` (Node gateway, admin only): run and store a result.

Health checks:

- Node: `GET /health` and `GET /health/live` (shows scheduler lease state).
- Python: `GET /health` (shows agent count, providers, RAG and scheduler state).

## Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and on pull requests:

1. Backend unit tests and integration tests against a MongoDB 7 service container.
2. Python tests and the offline evaluation suite.
3. Frontend tests and production build.

Status: the workflow file is added, but it has not run on GitHub yet. The same
commands passed locally as listed above.

## Demo flow for a supervisor (about 4 minutes)

1. Open the Intelligence page and show the five agents in order: Sentinel,
   Evidence, Planner, Approval, Operations.
2. Show that risk is computed by H3 cells and rules, not by an LLM.
3. Trigger one HIGH or CRITICAL cell run. The graph branches to the Approval
   Agent.
4. Open the operator inbox. Show the plan email with a one-time approval link.
5. Click **Approve and dispatch**. The incident becomes `DISPATCHED`, the crew
   gets an SMS/email notification, and the audit trail records who approved.
6. Show that a second click on the link returns 409 (replay blocked).
7. Call `POST /api/v1/intelligence/evaluation/run` as admin and show the
   metrics JSON and stored run.
8. Show the CI workflow file and the test results in this report.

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

## Limits (not verified)

- No real Brevo email delivery or live approval-link click was tested here.
- No load or throughput test was run; do not claim req/s numbers.
- Render free services sleep after inactivity, so the loop and expiry sweep pause while asleep.
- No demo video is recorded; the script above is the shot list.

## Related files

- `python-service/app/evaluation.py`: offline evaluation suite.
- `python-service/tests/test_evaluation.py`: evaluation and graph-branch tests.
- `backend/tests/integration/emailApproval.test.js`: approval E2E test.
- `.github/workflows/ci.yml`: CI pipeline.
- `RENDER_ENV_CHECKLIST.md`: deployment environment values.
