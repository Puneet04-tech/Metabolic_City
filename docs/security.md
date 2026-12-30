# Security Findings & Hardening

This document lists the security layers already running in Metabolic City, the injection points that were closed, and the fixes applied since the last review. Every item below is additive or corrective — no existing feature or service behavior was changed.

---

## Seven-Layer Defense (running today)

| Layer | Control | Where |
|-------|---------|-------|
| 1 | HTTP headers (CSP, HSTS, X-Frame-Options) | Helmet.js in `server.js` |
| 2 | CORS strict origin allow-list | `server.js` CORS config |
| 3 | Rate limiting | Global and auth endpoint limits |
| 4 | JWT authentication | Access + refresh tokens, `TokenSession` model |
| 5 | Role-based authorization | `protect` / `authorize` middleware |
| 6 | Input validation | `express-validator` on all mutating routes |
| 7 | Centralized error handling | Sanitized errors, no internal leakage |

---

## Injection points closed

### MongoDB operator injection
User-supplied keys starting with `$`, `__proto__`, or `constructor` are stripped before any query is built. This prevents `$gt`, `$ne`, `$where`, and prototype-pollution attacks from reaching Mongoose/MongoDB.

**Files:** `backend/src/middleware/security.js` (`stripUnsafeBodyKeys`)

### URL validation
External `imageUrls` and any user-provided URL are validated to be absolute `http(s)` only. `javascript:` and `data:` schemes are rejected before storage, preventing XSS when a console renders the link.

**Files:** `backend/src/middleware/security.js` (`safeUrl`)

### Timing-safe secret comparison
Shared service keys (`INTELLIGENCE_ACTION_KEY`, `INGEST_API_KEY`) are compared with `crypto.timingSafeEqual` after length normalization, preventing timing-oracle key enumeration.

**Files:**
- `backend/src/routes/internal.js` (`requireIntelligenceKey`)
- `backend/src/routes/telemetry.js` (`requireIngestAuth`)

---

## Fixes applied (December 2026)

| # | File | Problem | Fix | Feature impact |
|---|------|---------|-----|----------------|
| 1 | `backend/src/middleware/circuitBreaker.js` | `getCircuitStatus()` read `weather.opened` / `weather.halfOpen`, which opossum does not expose. State always reported as `CLOSED`. | Read `circuit.circuit.state` via a `stateLabel()` helper with safe fallback. Stats now use `circuit.stats` or `{}`. | None — monitoring only. Circuit behavior unchanged. |
| 2 | `backend/src/routes/internal.js` | `handleDispatch` accepted a `crewId` string but silently fell through to default crew lookup when the ID was malformed. | Returns `422` (`Invalid crewId format.`) when `crewId` is provided but fails `mongoose.isValidObjectId`. | Dispatch now rejects bad crew IDs explicitly instead of silently assigning another crew. |
| 3 | `backend/src/services/pollers.js` | `windGustMps` computed `weather.wind.speed * 1.3` even though OpenWeatherMap metric already returns m/s, inflating gusts by 30%. | Changed to `weather.wind.gust ?? (weather.wind.speed ?? 0)`. | Wind readings are now accurate; no functional change to ingestion. |
| 4 | `backend/src/routes/telemetry.js` | `GET /events` built `$gte`/`$lte` from `new Date(req.query.from/to)` with no validation. An invalid date string produced `Invalid Date` in the MongoDB query. | Both `from` and `to` are parsed and checked with `Number.isNaN(date.getTime())`. Returns `422` (`Invalid from date.` / `Invalid to date.`) on failure. | No change for valid dates; invalid dates now return a clean client error instead of a malformed query. |
| 5 | `backend/src/services/emailApproval.js` | Approval tokens could leak into request logs. | `redactApprovalUrl()` masks the token in morgan URL logs; approval pages send `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`. | None — logging and page headers only. |

---

## Token revocation note (known limitation, not a bug)

Revoked JWTs are tracked in an in-memory `Set` (`auth.js`). This is lost on restart and is not shared across multiple instances. For a single Render deployment this is acceptable; for multi-instance or production scale, replace the in-memory set with a MongoDB TTL collection or Redis-backed store.

**Status:** Documented, not changed in this pass.

---

## Audit logging

Every agent action (dispatch, escalate, notify, approval request, approval decision) writes an `AuditLog` entry with actor, entity, timestamps, and metadata. Approval tokens are stored as SHA-256 hashes only — the raw token never touches the database.

**Files:** `backend/src/models/AuditLog.js`, `backend/src/services/emailApproval.js`

---

## How to verify

```bash
# Backend tests
cd backend
npm run test:unit

# Python tests
cd ../python-service
.venv/Scripts/python.exe -m unittest discover -s tests -t .

# Health check (both services should return 200)
curl http://localhost:5000/health
curl http://localhost:8001/health
```

---

**Document version:** 1.0  
**Last updated:** 2026-12-29  
**Scope:** Additive documentation only; no runtime behavior changed.