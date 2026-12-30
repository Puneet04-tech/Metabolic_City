# Municipal Production Readiness

This document lists what is built, what is checked automatically, and what a city team must verify before go-live. It is a gate list, not a claim that every item is complete on every deployment.

## 1. Product safety boundary

- The system is software-only urban intelligence. No hardware sensors are required.
- H3 risk scoring is deterministic. Weights are configurable by an administrator and every change is audited.
- Python agents are advisory. They can request an email approval, but they cannot dispatch a crew.
- Only an operator click on the one-time email approval link, or an authorized operator console action, changes an incident to `DISPATCHED`.
- Rejected or expired approvals close the incident as `OVERRIDDEN` and send nothing to the crew.
- SMS is disabled by policy. Mail runs through Brevo.

## 2. Automated checks in CI

`ci.yml` runs on every push and pull request:

- Backend unit tests: 25 suites, 169 tests.
- Backend integration tests against a local MongoDB service: PII encryption at rest, MFA secret encryption, login lookup, email approval dispatch, rejection without dispatch, replay protection, and audit rows.
- Python unit and evaluation tests: deterministic agent evaluation suite (risk band, resource recall, routing, brief guard, retrieval).
- Frontend import check, tests, and production build.

`ci-observability.yml` runs the backend unit/integration tests and `npm run eval:advisory`, then uploads `backend/reports/advisory-eval-report.json`.

Advisory evaluation metrics must stay at 100%:

- risk band accuracy,
- playbook resource recall,
- playbook resource exact match,
- escalation scenario accuracy,
- operator-confirmation safety invariant.

Run locally from `backend/`:

```bash
npm run test:unit
npm run test:integration   # needs MongoDB on 127.0.0.1:27017
npm run eval:advisory
npm run deploy:validate    # with production env values loaded
npm run ops:healthcheck    # against the deployed URLs
```

## 3. Load and latency check

Run from `backend/` against a staging or production URL:

```bash
npm run ops:load-test -- --url https://metabolic-city.onrender.com --path /health --requests 500 --concurrency 20
```

Record the result with release evidence:

- zero 5xx responses and zero network errors,
- p95 under 500 ms for `/health` and read-only operator routes,
- p95 under 1500 ms for cell list and approval queue routes,
- no rate-limit failures from normal operator use.

The benchmark script exits non-zero when any request fails.

## 4. Deployment gates for a city

Complete every item before go-live:

1. **Environment validation**: run `npm run deploy:validate` with production values. Fix every `[FAIL]`. Review every `[WARN]`.
2. **Database and indexes**: run `npm run db:init-indexes` against the city database. Confirm unique indexes exist on `emailHash`, `staffIdHash`, `phoneHash`, and `adminIdHash`.
3. **Encryption**: set `ENCRYPTION_MASTER_KEY` (32+ random characters) and store it in the municipal secret manager. Confirm new user and MFA records start with `enc:` in MongoDB. Keep the key for backup restore.
4. **SSO**: if a city identity provider is used, set the `SSO_*` values, test login, callback, role mapping, and logout with a real test account. If not used, keep SSO disabled and show that state to the admin.
5. **MFA**: enroll at least two operator accounts. Verify one TOTP login and one backup-code login.
6. **Mail**: verify Brevo sender domain, operator approval email, crew dispatch email, and expired-link page with a test incident.
7. **Ward mapping**: import the city ward boundaries with `POST /api/v1/admin/wards/import`. Spot-check three known addresses and three ward codes.
8. **Backup**: enable managed Atlas backups or a host cron with `mongodump` and `npm run data:backup`. Run one restore into a scratch database with `npm run data:restore` and confirm record counts. Record the drill date and result.
9. **Retention**: schedule `npm run data:retention` (daily or weekly) and confirm archived rows exist before deletion.
10. **Monitoring**: monitor `/health` and `/health/live`, Render logs, `/api/v1/system/status`, source health, queue mode, and circuit breaker state. Set an alert for any 503 or repeated scheduler lease failure.
11. **Access review**: remove demo accounts, set unique passwords, verify `CORS_ORIGINS` and `FRONTEND_URL` use the city domain, and confirm `SIGNUP_STAFF_CODE` is known only to authorized staff.
12. **Pilot acceptance**: run one full drill with the city control room: alert, operator approval email, dispatch, crew acknowledgement, arrival, resolution, and audit export.

## 5. Security and data protection checklist

- Citizen and staff PII are encrypted at rest on new writes. Legacy plaintext rows remain readable through lookup hashes or plaintext fallback until migrated.
- Do not use real citizen data in demos. Use synthetic data with `ALLOW_SYNTHETIC_SEED=true` only in non-production environments.
- Logs must not contain approval tokens. The approval URL redactor masks the token.
- Export only the minimum audit fields needed for a review. Keep exports inside approved city storage.
- Report vulnerabilities using the process in [SECURITY.md](../../SECURITY.md).

## 6. Incident response for operators

| Symptom | First action |
| --- | --- |
| Approval email not received | Check Brevo status, `/api/v1/system/env-check`, and the approval queue. Resend only through the agent flow; do not create a second open incident for the same cell. |
| Incident stays `DETECTED` | Confirm the operator clicked approve. Expired links close as `OVERRIDDEN`. Check `EmailApproval` status and `AuditLog`. |
| `/health` returns 503 | Check MongoDB Atlas connectivity and IP allowlist. Render restarts the process when `/health/live` fails. |
| Crew did not get dispatch mail | Check crew account email and active flag, Brevo delivery logs, and the approval decision page email status. |
| Weather or traffic feed stale | Check `/api/v1/system/status` source health and circuit breaker state. Do not enable synthetic fallback in production. |
| Database restore needed | Stop writes, open a maintenance window, restore with `npm run data:restore` into a scratch database first, verify counts, then restore production. |

## 7. Honest limits

- This repository now has automated evidence for the core safety path, model contracts, and build quality.
- A municipal deployment still needs city-owned infrastructure setup, a real IdP test if SSO is enabled, a restore drill, a security review, and a signed pilot acceptance record.
- "S-tier" is a review judgement. Keep claims tied to the evidence in CI reports and the pilot record.
