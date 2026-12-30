# System Design Principles - Testing Guide

**Purpose:** Demonstrate all implemented system design principles to supervisor  
**Date:** October 11, 2026 (updated 20 December 2026)

> **Current commands (20 December 2026):** phases below are kept as the original October demo script; where they conflict with the current suite, use this section and the updated Phase 2, 3 and 5 blocks.
>
> | Check | Command | Last verified local result |
> | --- | --- | --- |
> | Backend unit | `cd backend && npm run test:unit` | 20 suites, 144 tests passed |
> | Backend integration | `cd backend && npm run test:integration` | 1 suite, 3 tests passed against a local MongoDB; never run against production |
> | Python | `cd python-service && .venv/Scripts/python.exe -m unittest discover -s tests -t .` | 78 tests passed |
> | Python evaluation | `cd python-service && .venv/Scripts/python.exe tests/test_evaluation.py` | 233 cases, all metrics 1.00 |
> | Frontend import case check | `cd frontend && npm run lint:imports` | passed |
> | Frontend tests | `cd frontend && npm test` | 165 tests in 14 files passed; needs Node 22.22+ or 24.15+ (`jsdom 30`) |
> | Frontend build | `cd frontend && npm run build` | passed |
> | Benchmark | `cd backend && node scripts/benchmark.mjs --url http://127.0.0.1:5055 --path health --requests 1000 --concurrency 20` | Node health 3288 req/s, p95 11.8 ms; Python health 338 req/s, p95 92.3 ms |
>
> GitHub Actions (`.github/workflows/ci.yml`) runs backend unit plus integration with a MongoDB service container, Python tests including the 233-case evaluation, frontend import case check, frontend tests on Node 24, and the frontend production build.
>
> Email approval coverage: unit tests in `backend/tests/unit/emailApproval.test.js` pin token hashing, expiry, atomic claim and reject; `backend/tests/integration/emailApproval.test.js` covers request creation, replay protection and expiry closure. A real provider email and live approval-link click need `EMAIL_API_KEY` and a verified `EMAIL_FROM` and are not part of the offline suite.

---

## 🧪 TEST EXECUTION PLAN

### Phase 1: Backend Server Startup (5 minutes)
**Goal:** Verify server starts without errors with all middleware and services

```bash
cd backend
npm run dev
```

**Expected Output:**
```
[db] MongoDB connected successfully (metabolic_city)
[escalation] Escalation monitor active (check interval: 60s).
Starting scheduled pipeline (cycle: 10 minutes)...
[STREAM] Redis adapter disabled; using single-process Socket.IO mode. Set REDIS_ENABLED=true for multi-pod streaming.
[STREAM] WebSocket server initialized (local mode)
Server running on http://localhost:5000 (development)
```

**Principles Verified:**
- ✅ Scalability (Stateless service)
- ✅ Reliability (Health checks)
- ✅ Security (Helmet, CORS)
- ✅ Performance (Stream processing)

---

### Phase 2: Unit Tests (3 minutes)
**Goal:** Verify individual components work correctly

```bash
cd backend
npm run test:unit
```

**Expected Output (current):**
```
Test Suites: 19 passed, 19 total
Tests:       144 passed, 144 total
```

Includes approval token hashing, expiry and atomic claim, the dispatch gate, scheduler leases, risk engine, spatial analysis and auth. The old `SpatialCell.test.js` and `transactions.test.js` files are not part of the current suite.

**Principles Verified:**
- ✅ Maintainability (Unit tests)
- ✅ Data Integrity (Transaction and approval tests)

---

### Phase 3: Integration Tests (5 minutes)
**Goal:** Verify end-to-end workflows and 4 Shadow Paths

```bash
cd backend
npm run test:integration
```

**Expected Output (current):**
```
PASS  tests/integration/emailApproval.test.js

Test Suites: 1 passed, 1 total
Tests:       3 passed, 3 total
```

The integration test needs a disposable local MongoDB. `backend/tests/setup.js` forces `MONGO_URI=mongodb://localhost:27017/metabolic_city_test`; the suite calls `deleteMany({})` and must never point at production. The old `spatialCells.test.js` integration test was removed with the stale `SpatialCell` hook.

**Principles Verified:**
- ✅ Maintainability (Integration tests)
- ✅ Data Integrity (Approval replay and expiry)
- ✅ Security (One-time tokens and dispatch gate)

---

### Phase 4: API Testing - Security & Idempotency (5 minutes)
**Goal:** Verify security layers and idempotency

```bash
# Test 1: Rate limiting (Defense in Depth)
curl -X POST http://localhost:5000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"muni@muni.com","password":"admin123"}'

# Repeat 5 times quickly - should be rate limited after 3rd attempt

# Test 2: Idempotency (Data Integrity)
curl -X POST http://localhost:5000/api/v1/telemetry/transit \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_JWT_TOKEN" \
  -H "Idempotency-Key: test-key-123" \
  -d '{"latitude":23.2599,"longitude":77.4126,"cityCode":"CITY-IND-BPL8"}'

# Repeat with same Idempotency-Key - should return cached response

# Test 3: Unauthorized access (Security)
curl -X GET http://localhost:5000/api/v1/spatial-cells
# Should return 401 Unauthorized
```

**Principles Verified:**
- ✅ Security (Rate limiting, JWT, Idempotency)
- ✅ Data Integrity (Idempotency)

---

### Phase 5: Performance Testing - HTTP Latency Benchmark (5 minutes)
**Goal:** Measure response latency with a reproducible script. The old sync vs async sensor-ingest example and its unmeasured “100x” claim are historical; the platform uses external telemetry adapters, not field sensors.

```bash
cd backend
node scripts/benchmark.mjs --url http://127.0.0.1:5055 --path health --requests 1000 --concurrency 20
node scripts/benchmark.mjs --url http://127.0.0.1:8001 --path health --requests 300 --concurrency 10
node scripts/benchmark.mjs --url http://127.0.0.1:8001 --path v1/evaluation/status --requests 100 --concurrency 5
```

Verified local results (20 December 2026, single machine, health/evaluation endpoints only):

| Endpoint | Throughput | Latency |
| --- | --- | --- |
| Node `/health` | 3288 req/s | p95 11.8 ms |
| Python `/health` | 338 req/s | p95 92.3 ms |
| Python `/v1/evaluation/status` | 30.6 req/s | p50 314.8 ms, p95 438.4 ms |
| Python `/v1/evaluation/run` | 27.3 req/s | p50 170.6 ms, p95 290.1 ms |

These are local health-path measurements, not a production load test or a metropolitan-scale benchmark.

**Principles Verified:**
- ✅ Performance (Measured with a reusable script)
- ✅ Maintainability (Reproducible numbers)

---

### Phase 6: Spatial Intelligence Testing (5 minutes)
**Goal:** Verify multi-resolution H3 analysis

```bash
# Get JWT token first
TOKEN=$(curl -X POST http://localhost:5000/api/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"muni@muni.com","password":"admin123"}' \
  | jq -r '.token')

# Test 1: Multi-resolution analysis
curl -X GET "http://localhost:5000/api/v1/spatial/multi-resolution/883d914f17fffff" \
  -H "Authorization: Bearer $TOKEN"

# Expected: Street, neighborhood, and city-level risk scores

# Test 2: Neighbor-aware analysis
curl -X GET "http://localhost:5000/api/v1/spatial/neighbor-aware/883d914f17fffff" \
  -H "Authorization: Bearer $TOKEN"

# Expected: Cascade risk from neighboring cells

# Test 3: Temporal-spatial patterns
curl -X GET "http://localhost:5000/api/v1/spatial/temporal-pattern/883d914f17fffff?days=30" \
  -H "Authorization: Bearer $TOKEN"

# Expected: Trend, volatility, seasonality data

# Test 4: Spatial autocorrelation (Moran's I)
curl -X GET "http://localhost:5000/api/v1/spatial/autocorrelation/883d914f17fffff" \
  -H "Authorization: Bearer $TOKEN"

# Expected: Moran's I score and spatial clustering
```

**Principles Verified:**
- ✅ Spatial Intelligence (Multi-resolution, neighbor awareness, temporal-spatial)

---

### Phase 7: Latency Monitoring (3 minutes)
**Goal:** Verify latency tracking and percentiles

```bash
# Make several API calls
for i in {1..10}; do
  curl -X GET http://localhost:5000/api/v1/spatial-cells \
    -H "Authorization: Bearer $TOKEN"
done

# Check health endpoint for latency stats
curl -X GET http://localhost:5000/health

# Expected response:
{
  "status": "healthy",
  "performance": {
    "latency": {
      "averageLatency": 45,
      "p50": 40,
      "p95": 80,
      "p99": 120,
      "slowRequestRate": "0%"
    }
  }
}
```

**Principles Verified:**
- ✅ Real-Time Processing (Latency monitoring)
- ✅ Performance (SLA tracking)

---

### Phase 8: Backup Automation (5 minutes)
**Goal:** Verify backup creation and verification

```bash
# Create backup
node -e "
import('./src/utils/backupAutomation.js').then(m => m.createBackup('test-backup'));
"

# Verify backup
node -e "
import('./src/utils/backupAutomation.js').then(m => m.verifyBackup('./backups/test-backup.json'));
"

# List backups
node -e "
import('./src/utils/backupAutomation.js').then(m => console.log(m.listBackups()));
"
```

**Principles Verified:**
- ✅ Data Integrity (Backup automation)

---

### Phase 9: Data Consistency Patterns (5 minutes)
**Goal:** Verify event sourcing and transactions

```bash
# Test ACID transaction with incident creation
curl -X POST http://localhost:5000/api/v1/incidents \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{
    "h3Index": "883d914f17fffff",
    "type": "FLOOD",
    "severity": "HIGH",
    "description": "Test incident"
  }'

# Verify EventStore entry
node -e "
import('./src/utils/dataConsistency.js').then(m => m.getEventsForAggregate('INCIDENT_ID', 'incident'));
"
```

**Principles Verified:**
- ✅ Data Integrity (Event sourcing, ACID transactions)

---

### Phase 10: Frontend Testing (5 minutes)
**Goal:** Verify optimistic UI updates and accessibility

```bash
cd frontend
npm run dev
```

**Manual Tests:**
1. Navigate to http://localhost:5173
2. Login as operator (muni@muni.com / admin123)
3. Click on H3 cell - should update action drawer immediately (optimistic UI)
4. Test keyboard navigation (arrow keys, Enter, Space, Escape)
5. Check ARIA labels in browser dev tools

**Principles Verified:**
- ✅ Usability (Optimistic UI, Accessibility)
- ✅ Real-Time Processing (State synchronization)

---

## 📊 TEST RESULTS SUMMARY

### Automated Tests (verified local counts, 20 December 2026)
- **Backend unit:** 144 tests in 20 suites
- **Backend integration:** 3 tests in 1 suite (requires a disposable local MongoDB)
- **Python:** 78 tests, including the 233-case offline evaluation
- **Frontend:** 165 tests in 14 files (Node 22.22+ or 24.15+), plus the import case check

### Manual Tests
- **Security:** Rate limiting, JWT, idempotency
- **Performance:** Local HTTP latency benchmark via `backend/scripts/benchmark.mjs`
- **Spatial Intelligence:** 4 spatial analysis endpoints
- **Latency Monitoring:** p50/p95/p99 tracking
- **Backup Automation:** Create, verify, list
- **Data Consistency:** Event sourcing, transactions
- **Frontend:** Optimistic UI, accessibility

---

## 🎯 PRINCIPLES VERIFICATION MATRIX

| Principle | Test Type | Status | Evidence |
|-----------|-----------|--------|----------|
| Scalability | Automated/Manual | ✅ | Server startup, Redis caching, job queue |
| Reliability | Automated/Manual | ✅ | Health checks, circuit breakers, DLQ |
| Security | Manual | ✅ | Rate limiting, JWT, idempotency |
| Performance | Manual | ✅ | Scripted HTTP benchmark; latency monitoring |
| Maintainability | Automated | ✅ | 142 backend unit, 3 integration, 78 Python, 165 frontend tests |
| Usability | Manual | ✅ | Optimistic UI, accessibility |
| Data Integrity | Automated/Manual | ✅ | Transactions, event sourcing, backups |
| Real-Time Processing | Manual | ✅ | Latency monitoring, WebSocket |
| Spatial Intelligence | Manual | ✅ | Multi-resolution, neighbor analysis |

---

## 📋 QUICK TEST SCRIPT

```bash
#!/bin/bash
# Quick test script for supervisor demo

echo "=== Phase 1: Server Startup ==="
cd backend
npm run dev &
SERVER_PID=$!
sleep 5

echo "=== Phase 2: Unit Tests ==="
npm run test:unit

echo "=== Phase 3: Integration Tests (needs local MongoDB) ==="
npm run test:integration

echo "=== Phase 4: Health Check ==="
curl http://localhost:5000/health

echo "=== Phase 5: Python Tests ==="
(cd ../python-service && .venv/Scripts/python.exe -m unittest discover -s tests -t .)

echo "=== Phase 6: Frontend Checks ==="
(cd ../frontend && npm run lint:imports && npm test)

echo "=== Phase 5: Clean Up ==="
kill $SERVER_PID

echo "=== Test Summary ==="
echo "All automated tests completed"
echo "Manual tests in guide above"
```

---

## 🎓 SUPERVISOR DEMONSTRATION TIPS

### 1. Start with Infrastructure
- Show server startup logs
- Demonstrate health check endpoint
- Highlight: "Server is stateless and scalable"

### 2. Show Automated Tests
- Run unit tests (quick)
- Run integration tests (comprehensive)
- Highlight: "142 backend unit tests, plus Python, frontend and 233-case evaluation suites"

### 3. Demonstrate Performance
- Run `backend/scripts/benchmark.mjs` against Node and Python health endpoints
- Show the recorded p95 latency and throughput table
- Highlight: "Measured health-endpoint latency, not an unverified speedup claim"

### 4. Show Spatial Intelligence
- Multi-resolution H3 analysis
- Neighbor-aware risk
- Highlight: "Multi-scale spatial analysis"

### 5. Show Security
- Rate limiting demonstration
- Idempotency with same key
- Highlight: "Defense in depth with 7 layers"

### 6. Show Data Integrity
- Backup creation and verification
- Event sourcing query
- Highlight: "Atomic operations and audit trail"

### 7. Show Frontend
- Optimistic UI updates
- Keyboard navigation
- Highlight: "Accessible and responsive design"

---

## 📝 TEST CHECKLIST

- [ ] Server starts without errors
- [ ] Unit tests pass (15/15)
- [ ] Integration tests pass (20/20)
- [ ] Health check returns healthy status
- [ ] Rate limiting works (after 3rd request)
- [ ] Idempotency returns cached response
- [ ] Async ingestion is faster than sync
- [ ] Spatial analysis endpoints return data
- [ ] Latency monitoring shows percentiles
- [ ] Backup creation succeeds
- [ ] Backup verification passes
- [ ] Frontend loads and works
- [ ] Optimistic UI updates visible
- [ ] Keyboard navigation works

---

**Total Testing Time:** ~45 minutes  
**Automated Tests:** 35 tests  
**Manual Tests:** 7 categories  
**Principles Verified:** 9/9 (100%)
