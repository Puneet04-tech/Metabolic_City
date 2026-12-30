# Metabolic City — Human-in-the-Loop Multi-Agent Urban Intelligence Platform

[![CI](https://github.com/Puneet04-tech/Metabolic_City/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Puneet04-tech/Metabolic_City/actions/workflows/ci.yml)

A software-first urban intelligence command system for municipal operations, field survey management, and real-time incident response. Built for Bhopal, Indore, and Sehore in Madhya Pradesh, India. AI agents are advisory: field dispatch always needs explicit operator approval.

**Current implementation:** 20 December 2026 — five-agent LangGraph loop with email approval, one-time approval tokens stored as SHA-256 hashes, a mandatory operator approval gate, a 233-case offline evaluation suite, a local HTTP latency benchmark, and a green GitHub Actions CI pipeline. Cloudflare Workers AI, MongoDB change-stream realtime, live data-quality provenance, reader text sizes and a landing page that describes only what this build actually runs.

## 🎯 Project Overview

Metabolic City AI is an integrated platform that enables:
- **Municipal Staff Management** - Role-based access for operators, field crews, and administrators
- **Field Survey Operations** - Structured data collection for municipal and public surveys
- **Real-time Incident Response** - GPS-tagged reporting with photo evidence
- **Cross-jurisdiction Data Sharing** - Coordinated operations across municipal boundaries
- **AI-powered Risk Assessment** - Dynamic risk weights and guardrails for urban infrastructure
- **Live H3 Telemetry** - Weather, terrain, TomTom traffic and citizen events mapped to resolution-8 cells; GTFS-RT is opt-in and currently dormant
- **Live Data Quality** - Source counts, freshness, synthetic/simulated flags and interpolation distance exposed at `/v1/data-quality`
- **Distributed WebSocket Streaming** - Multi-pod real-time updates across all connected server instances
- **Async Telemetry Ingestion** - Quick API response with background job processing
- **Citizen QR Code Reporting** - Public QR code reporting system for community engagement
- **H3 Spatiotemporal Intelligence** - Python/FastAPI service for cell memory, multi-resolution rollups, graph analytics, hybrid RAG and LangGraph agent orchestration
- **Human-in-the-Loop Email Approval** - HIGH/CRITICAL plans go to the operator by email; approve dispatches, reject overrides, an optional decision note is recorded, the operator console shows pending approvals, and expired links close the incident
- **Five-Agent LangGraph Workflow** - Sentinel, Evidence, Planner, Approval and Operations; LOW/MODERATE runs branch straight to Operations
- **Explainable Retrieval and Operations Insights** - RAG expands short field wording with domain synonyms; field crews see stale, resolved and average-resolution counts; admin weight dry-runs show band transitions, per-city counts, average movement and largest risk change
- **Offline Evaluation Suite** - 233 deterministic cases for risk bands, resource choice, approval routing, brief safety and retrieval recall@3
- **CI and Latency Benchmark** - GitHub Actions runs backend, Python and frontend checks; a dependency-free script measures local HTTP latency

## ✅ Current Implementation

What is running today, and where each piece lives. Anything a screen claims can be traced to an entry here.

### Services

| Service | Stack | Entry point | Responsibility |
|---------|-------|-------------|----------------|
| Console | React 18 + Vite | `frontend/` | Operator, field, admin, analytics and intelligence screens behind one sign-in; light/dark themes and three reader text sizes (`default`, `large`, `largest` via `data-text-scale`, scaled in type tokens only) |
| API gateway | Node + Express | `backend/src/server.js` | The only browser-facing door: JWT sessions, role checks, audit logging, idempotency, rate limits, SSE stream, BullMQ jobs, pollers |
| Intelligence | Python + FastAPI | `python-service/app/main.py` (`127.0.0.1:8001`) | Cell memory, multi-resolution H3 rollups, graph analytics, hybrid RAG, data-quality reporting, LangGraph agent workflow. Internal only; the gateway proxies it under `/api/v1/intelligence` |
| Data store | MongoDB | `MONGO_URI` | Gateway collections (cells, telemetry, incidents, tasks, users, audit, approval requests) plus intelligence collections (`cell_memories`, `knowledge_documents`, `agent_runs`, `evaluation_runs`) and the scheduler lease (`serviceleases`) |
| Realtime | SSE + change streams | `/api/v1/stream/h3`, `/v1/realtime/status` | Gateway pushes cell updates to open consoles; the intelligence service follows the same collections through change streams and falls back to short polling on standalone MongoDB |
| Collectors | Pollers + circuit breaker | `backend/src/services/pollers.js` | Weather, road speed, terrain, OSM and transit fetched on a schedule under a request budget; GTFS realtime stays opt-in |

### Background job ownership

The web service is safe to scale out. A MongoDB lease in `serviceleases` gives the background jobs to one instance only. The leased jobs are weather and GTFS pollers, the data pipeline, escalation checks, alert expiry, the email approval expiry sweep, and forecast verification and training. Other instances serve HTTP and wait. If the owner stops renewing, another instance takes the lease after the TTL (90 seconds by default, set with `SCHEDULER_LEASE_TTL_MS`) and the old owner stops its timers. This prevents duplicate SMS, emails, provider calls and pipeline writes.

`GET /health/live` checks only that the process is alive. `GET /health` and `/api/health` check MongoDB readiness and include the background job lease state, the pipeline state and the circuit breakers.

### Intelligence service surface

| Endpoint | Returns |
|----------|---------|
| `GET /health` | Service, database, realtime sync, agent list and provider state |
| `GET /v1/realtime/status` | Change-stream sync state and last reconcile time |
| `GET /v1/agent-actions/status` | Whether agent actions are advisory or armed, and the approval channel |
| `GET /v1/overview` | Counts and latest snapshot for the intelligence layer |
| `GET /v1/data-quality` | Source counts, freshness, synthetic/simulated flags, weather interpolation method and nearest-station distance |
| `GET /v1/cells/{h3}/memory` | Stored score, incident and resource history for one cell |
| `GET /v1/cells/{h3}/multi-resolution` | The cell aggregated at res 8, 6 and 4 by real parent membership |
| `GET /v1/cells/{h3}/graph` | Neighbour graph, centrality, critical hub, cascade direction |
| `GET /v1/cells/{h3}/retrieve` | Hybrid retrieval over incidents and the playbook on seven signals |
| `GET /v1/cells/{h3}/intelligence` | The combined advisory payload, including `dataQuality` |
| `GET /v1/cells/{h3}/agent-runs` | The last recorded workflow runs for the cell |
| `POST /v1/cells/{h3}/agents`, `POST /v1/incidents/{id}/agents` | Runs the five-agent workflow: Sentinel, Evidence, Planner, Approval, Operations |
| `GET /v1/critical-hubs` | Cells whose risk can spread to neighbours |
| `POST /v1/knowledge/rebuild`, `GET /v1/knowledge/stats` | Rebuild and inspect the retrieval corpus |
| `GET /v1/evaluation/status`, `POST /v1/evaluation/run` | Latest stored 233-case offline evaluation, or a fresh run |
| `GET /v1/forecast/status`, `POST /v1/forecast/train` | Forecast model diagnostics and training |
| `GET /v1/env-check` | Boolean environment check; never returns secret values |

### Five-agent workflow

The Python service runs a LangGraph graph with five roles in order: **Sentinel** (detect the signal), **Evidence** (retrieve similar incidents and playbooks), **Planner** (risk band, resources, grounded brief), **Approval** (email the operator) and **Operations** (dry-run notification plan and lifecycle update). Each run is recorded in `agent_runs` with per-step traces, `durationMs` and `agentCount`. After the Planner, a conditional edge sends LOW/MODERATE runs straight to Operations and sends HIGH/CRITICAL runs through the Approval Agent. The playbook is project-authored, so retrieval answers carry `isOfficial: false`.

### Human-in-the-loop email approval

1. A HIGH/CRITICAL run reaches the Approval Agent. It calls the Node internal endpoint `POST /api/v1/internal/agent-action` with action `approval-request`, signed with the shared `INTELLIGENCE_ACTION_KEY`.
2. Node creates a `DETECTED` incident when needed, creates one `EmailApproval` record with status `pending`, stores only the SHA-256 hash of a random one-time token, and emails the plan to active operators through Brevo or Resend.
3. The operator opens the emailed link. No login is needed because the token is the credential. The link opens a public HTML page with the plan, effective risk, resources, crew on standby, an optional note for the audit record and two buttons: **Approve and dispatch** and **Reject**. Approval pages send `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`. The token is masked in morgan request logs.
4. The decision uses an atomic claim on the pending request. Approve sets the incident to `DISPATCHED`, assigns the crew and sends an email to the crew. Reject sets the incident to `OVERRIDDEN` and sends nothing. The optional note is stored on the approval and in the audit record. A second use of the link returns 409. The decision endpoint allows 30 attempts per minute per IP.
5. Links expire after `EMAIL_APPROVAL_TTL_MINUTES` (default 60). The link returns 410 after expiry, the open `DETECTED` incident is closed to `OVERRIDDEN`, and the leased background scheduler sweeps pending expired requests.
6. Node refuses internal dispatch actions unless the incident has an approved email approval record. `render.yaml` keeps Python `INTELLIGENCE_AGENT_ACTIONS=false`, so agents stay advisory by policy. The operator console decision flow still works in parallel.
7. Operators see pending HIGH/CRITICAL approvals in the console through `GET /api/v1/approval/requests`. The response hides token hashes and recipient emails and shows the time left; the one-time link stays only in the email.

The full set of environment values for this loop is in `RENDER_ENV_CHECKLIST.md` section 2.1.

### Offline evaluation, CI and benchmarks

- **Evaluation:** `python-service/app/evaluation.py` runs 233 deterministic cases with no network, database or API key: 101 risk band cases, 48 resource-selection scenarios (218 required items), 48 routing cases, 24 brief-guard cases and 12 labelled retrieval cases (including six paraphrases) against a corpus of 9 incidents and 10 playbooks. Current local result: every metric is 1.00 and a single run takes about 15 ms. Retrieval recall is measured at k=3. The endpoint stores runs in `evaluation_runs`. The Node gateway exposes `GET /api/v1/intelligence/evaluation/status` and admin-only `POST /api/v1/intelligence/evaluation/run`.
- **Retrieval scoring:** seven weighted signals (semantic, lexical, spatial, temporal, recency, city, outcome), query expansion with domain synonyms for short field wording, a minimum score floor, per-cell diversification, playbook promotion and a brief guard that rejects an LLM brief which contradicts the computed priority or risk score. Vectors from another embedding model are not compared; they are counted as `modelMismatch` and trigger a rebuild.
- **CI:** `.github/workflows/ci.yml` runs on pushes to `main` and pull requests. Backend job: unit tests plus integration tests against a MongoDB 7 service container. Python job: compile check, unittest discovery and evaluation checks. Frontend job: import case check, Vitest tests on Node 24 and production build. The first CI fix and the Linux import-case fix are recorded in `docs/reports/PORTFOLIO_METRICS.md`.
- **Verified counts:** backend 20 unit suites with 144 tests, 3 integration tests, Python 78 tests, frontend 165 tests in 14 files. Current CI status is green: https://github.com/Puneet04-tech/Metabolic_City/actions/workflows/ci.yml
- **Benchmark:** `backend/scripts/benchmark.mjs` uses built-in `fetch` only. On a local Windows run with empty temporary MongoDB: Node `/health` 3,288 req/s (p95 11.8 ms), Python `/health` 338 req/s (p95 92.3 ms), Python evaluation run 30.6 req/s at concurrency 10 (p95 438 ms). These cover health and evaluation endpoints only, not the full API or LLM calls. Full numbers and commands are in `docs/reports/PORTFOLIO_METRICS.md`.

### Navigation and content

The landing page copy lives in the `CAPABILITIES`, `PROCESS`, `SERVICES`, `ROLES` and `SCORING` constants at the top of `frontend/src/pages/Landing.jsx`. Those constants are the single place to edit marketing text, and they are kept to features that exist in this build — no roadmap items.

## 🏗️ Architecture

### Tech Stack

**Backend:**
- Node.js + Express.js, ES modules
- MongoDB Atlas (with TLS encryption) through Mongoose
- JWT authentication with bcryptjs password hashing
- Socket.IO with the Redis adapter for distributed realtime, plus a raw SSE broadcaster
- BullMQ + Redis for async telemetry processing (`src/workers/telemetryWorker.js`)
- Helmet, CORS, rate limiting and express-validator middleware
- Opossum circuit breaker and a per-service request budget around external APIs
- Human approval service: one-time email tokens stored as SHA-256 hashes, atomic approve/reject claim, optional decision note, expiry sweep, HTML approval page with no-store/no-referrer headers, sanitized pending-approval queue for operators, token masking in logs and a dispatch gate on internal actions (`src/services/emailApproval.js`, `src/routes/approval.js`, `src/models/EmailApproval.js`, `src/models/ServiceLease.js`)
- Single-owner background scheduler lease (`src/services/backgroundScheduler.js`) for pollers, pipeline, escalation, alerts, forecast jobs and approval expiry
- Jest + Supertest for tests; integration tests run against a local test database (`backend/tests/setup.js` forces `metabolic_city_test`)

**Intelligence microservice:**
- Python 3.11 + FastAPI (`python-service/app/`), served on `127.0.0.1:8001` and proxied by the Node gateway
- h3, NetworkX, NumPy and PyMongo
- LangGraph five-agent graph (Sentinel, Evidence, Planner, Approval, Operations) recorded in `agent_runs`; conditional branch after Planner skips Approval for LOW/MODERATE; Approval Agent requests an operator email with a one-time link
- Hybrid retrieval: embeddings stored in MongoDB and scored with cosine similarity in the process, blended with six more signals: lexical, spatial, temporal, recency, city and outcome; short field wording is expanded with domain synonyms before lexical scoring; results are filtered by a minimum score floor and diversified per cell
- Brief guard: an LLM brief that states a different priority or a risk score more than 1.5 away from the computed value is replaced by the grounded deterministic template
- Deterministic offline evaluation suite (`app/evaluation.py`, 233 cases) and stored `evaluation_runs`
- Cloudflare Workers AI embeddings (`@cf/baai/bge-small-en-v1.5`) and briefs (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`)
- Deterministic local hashed vectors and template briefs as the no-account fallback
- MongoDB change streams for realtime memory/retrieval refresh, with polling fallback

**Frontend:**
- React 18 + Vite
- React Router DOM with role-guarded routes
- Leaflet for the cell map and Recharts for analytics charts
- Radix UI primitives, Lucide icons and h3-js for geospatial work
- CSS modules over design tokens (`src/styles/tokens.css`), checked by stylelint
- Vitest + Testing Library + axe-core, with the jsdom test environment
- `npm run lint:imports` checks exact file-name case for every relative import, so a Windows-only import cannot fail Linux CI

**Development:**
- Concurrently at the repository root runs the API and the Vite dev server together
- Jest for the backend (144 unit tests in 20 suites, 3 integration tests), Vitest for the frontend (165 tests)
- Python unittest discovery (78 tests, including the 233-case evaluation suite)
- GitHub Actions CI in `.github/workflows/ci.yml`; frontend tests and build use Node 24 because `jsdom 30` needs Node ^22.22.2, ^24.15.0 or >=26
- ES Modules throughout

### Project Structure

```
Metabolic_City/
├── backend/
│   ├── src/
│   │   ├── config/db.js            # MongoDB connection with retry logic
│   │   ├── middleware/             # auth, auditLog, idempotency, latencyMonitor, circuitBreaker
│   │   ├── models/                 # User, TelemetryEvent, SpatialCell, Incident, Alert, CellLock,
│   │   │                           # ConfigWeights, AuditLog, ForecastSnapshot, ApiUsage, TokenSession,
│   │   │                           # RoadSegment, TerrainCell, DeadLetterMessage, EmailApproval, ServiceLease
│   │   ├── engine/
│   │   │   ├── risk.js             # H3 normalization and deterministic scoring
│   │   │   └── stream.js           # SSE broadcaster
│   │   ├── routes/                 # auth, telemetry, stream, spatialCells, spatialAnalysis, alerts,
│   │   │                           # incidents, field, admin, analytics, intelligence, internal, approval, qr, system
│   │   ├── services/               # pollers and Open-Meteo/TomTom/terrain/transit fetchers, dataPipeline,
│   │   │                           # alertService, escalation, actionSynthesizer, spatialAnalysis, streamManager,
│   │   │                           # cacheService, sourceHealth, requestBudget, sms, email, emailApproval,
│   │   │                           # backgroundScheduler
│   │   ├── queues/                 # jobQueue.js (BullMQ) and telemetryQueue.js
│   │   ├── workers/telemetryWorker.js
│   │   ├── utils/                  # transactions, dataConsistency, backupAutomation
│   │   └── scripts/                # seedSyntheticTelemetry, purgeSimulatedTelemetry, migrateTrafficProvenance
│   ├── scripts/benchmark.mjs       # dependency-free HTTP latency benchmark
│   ├── tests/                      # unit and integration suites (integration uses local MongoDB)
│   └── package.json
├── python-service/
│   ├── app/
│   │   ├── main.py              # FastAPI routes and internal API
│   │   ├── memory_service.py    # H3 cell memory and predictive patterns
│   │   ├── h3_service.py        # Multi-resolution rollups and graph analytics
│   │   ├── rag_service.py       # Seven-signal hybrid retrieval and brief guard
│   │   ├── data_quality.py      # Live source counts, freshness and provenance
│   │   ├── agents.py            # Five-agent LangGraph workflow with conditional branch
│   │   ├── autonomy.py          # Autonomous loop with cooldown and per-hour budget
│   │   ├── backend_client.py    # Calls Node internal approval-request action
│   │   ├── evaluation.py        # 233-case deterministic offline evaluation
│   │   └── realtime.py          # Change-stream sync with polling fallback
│   ├── requirements.txt
│   └── README.md
├── frontend/
│   ├── scripts/check-import-case.mjs # Exact-case check for relative imports
│   ├── src/
│   │   ├── App.jsx                # Routes, frames and role guards
│   │   ├── RequireAuth.jsx        # Route protection component
│   │   ├── api.js                 # API client with session management
│   │   ├── lib/                   # useLiveCells, textScale, theme, fieldOutbox, cells, roles, routes,
│   │   │                          # chartTheme, validation, csv
│   │   ├── components/            # Admin, Analytics, Auth, Field, Operator, Shared, map, session, shell,
│   │   │                          # system, ui
│   │   ├── pages/                 # Landing, SignIn, SignUp, OperatorConsole, FieldTasks, Admin, Analytics,
│   │   │                          # Intelligence, CitizenReport
│   │   └── styles/                # tokens.css and global styles
│   ├── index.html
│   └── package.json
├── .github/workflows/ci.yml       # Backend, Python and frontend CI
├── docs/                          # architecture, backend, frontend, features, reports
│   └── reports/PORTFOLIO_METRICS.md # Verified tests, evaluation, benchmark, CI history
├── wiki/modules/                  # Per-feature notes
├── monitoring/                    # Cloud monitoring policy
├── metabolic_city_documents/      # PRD, TRD, implementation plan, survey blueprint
├── *.xlsx                         # Filled municipal and corridor survey workbooks
├── package.json                   # Root scripts (concurrently)
├── render.yaml                    # Render deployment configuration
└── .env.example                   # Environment template
```

## 🔐 Authentication & Authorization

### User Roles

1. **Operator** (`operator`)
   - Console-based municipal staff
   - Authenticated via Staff ID + Password
   - Manages dispatch operations

2. **Field Crew** (`field_crew`)
   - Mobile field personnel
   - Authenticated via Phone + Password
   - Submits field reports with GPS/photos

3. **Administrator** (`administrator`)
   - System administrators
   - Authenticated via Admin ID + Password
   - Full system access and configuration

### Security Features (7-Layer Defense)

- **Layer 1: HTTP Headers (Helmet.js)** - CSP, HSTS, X-Frame-Options
- **Layer 2: CORS Configuration** - Strict origin allow-list
- **Layer 3: Rate Limiting** - Global API protection
- **Layer 4: JWT Authentication** - Token-based auth with refresh tokens
- **Layer 5: Role-Based Authorization** - Role-specific access control
- **Layer 6: Input Validation** - Express-validator middleware
- **Layer 7: Error Handling** - Centralized error handler with sanitization

### Additional Security

- **Audit Logging** - Comprehensive API call logging
- **Idempotency** - Safe retry of operations
- **Circuit Breakers** - External API failure protection
- **Secrets Management** - Environment variable-based configuration
- **Sanitization** - Sensitive data redaction in logs

## 📊 Survey Data Structure

### Municipal Survey

**File:** `MetabolicCity_AI_Municipal_Survey_FILLED.xlsx`

**Sheets:**
- **Municipal Survey Form** - Staff responses covering:
  - Department (Drainage, Traffic, Water Supply)
  - Communication channels & frequency
  - Operational blind spots
  - Reporting methods & response times
  - Risk assessment & AI guardrails
  - Resolution preferences

- **Municipal Evidence Summary** - Cross-city comparison (Bhopal, Sehore, Ashta)
- **Official Source Register** - Government data sources and references

### Public & Corridor Survey

**File:** `MetabolicCity_AI_Public_and_Corridor_Survey_FILLED.xlsx`

**Sheets:**
- **Public Survey** - Citizen responses including:
  - Transport patterns & delays
  - Flood routing & diversion data
  - Emergency access observations
  - Infrastructure risk assessments
  - Cross-jurisdiction data sharing needs

- **Public Survey Insights** - Aggregated metrics by location
- **Location Summary** - City-specific averages and focus areas

## 🚀 Getting Started

### Prerequisites

- Node.js 20+ for the backend; **Node 24 recommended** for frontend tests and build (`jsdom 30` needs Node ^22.22.2, ^24.15.0 or >=26)
- Python 3.11+ with `pip` for the intelligence service
- MongoDB Atlas account (with TLS enabled) or local MongoDB 7/8 for integration tests
- Git
- Redis 6+ is optional; it is only needed for multi-instance Socket.IO

### Installation

1. **Clone the repository**
```bash
git clone <repository-url>
cd Metabolic_City
```

2. **Install dependencies**
```bash
npm install
npm run build --prefix frontend
cd backend && npm install
```

3. **Set up the Python service**

```bash
cd python-service
python -m venv .venv
# Windows: .venv/Scripts/pip install -r requirements.txt
# macOS/Linux: .venv/bin/pip install -r requirements.txt
cd ..
```

Copy `python-service/.env.example` to `python-service/.env` and set at least `MONGO_URI`, `MONGODB_DB_NAME`, the Cloudflare values (or use `INTELLIGENCE_EMBEDDING_PROVIDER=local` and `INTELLIGENCE_BRIEF_PROVIDER=auto` for the offline fallback) and the approval values below. Keep `INTELLIGENCE_AGENT_ACTIONS=false`; agents must stay advisory.

```env
INTELLIGENCE_AGENT_ACTIONS=false
INTELLIGENCE_EMAIL_APPROVAL_ENABLED=true
INTELLIGENCE_EMAIL_APPROVAL_MIN_SEVERITY=HIGH
INTELLIGENCE_BACKEND_URL=http://127.0.0.1:5000
INTELLIGENCE_ACTION_KEY=<same value as the Node service>
```

4. **Configure environment variables**

Copy `.env.example` to `backend/.env` and configure:

```env
# Server
PORT=5000
NODE_ENV=development

# MongoDB (Required - must use TLS)
MONGO_URI=mongodb+srv://<username>:<password>@<cluster>/metabolic_city?retryWrites=true&w=majority
MONGODB_DB_NAME=metabolic_city
MONGODB_MAX_POOL_SIZE=10
MONGODB_SERVER_SELECTION_TIMEOUT_MS=30000
MONGODB_SOCKET_TIMEOUT_MS=45000
MONGODB_CONNECT_TIMEOUT_MS=20000

# JWT (Required - generate strong secret)
JWT_SECRET=<generate-with: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))">
ACCESS_TOKEN_TTL=15m
REFRESH_TOKEN_TTL=7d

# CORS (Update after deployment)
CORS_ORIGINS=http://localhost:5173,http://localhost:3000

# Rate Limiting
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=300

# Redis (optional, only for distributed Socket.IO)
REDIS_ENABLED=false
REDIS_URL=redis://localhost:6379

# Email alerts: EMAIL_PROVIDER=brevo | resend (HTTPS API; Render free blocks SMTP)
EMAIL_PROVIDER=brevo
EMAIL_API_KEY=
EMAIL_FROM=alerts@your-verified-sender.com
EMAIL_FROM_NAME=Metabolic City
# Operator approval email: link lifetime in minutes and optional public base URL
EMAIL_APPROVAL_TTL_MINUTES=60
EMAIL_APPROVAL_BASE_URL=https://metabolic-city.onrender.com
# Shared secret with the Python service for internal agent actions
INTELLIGENCE_ACTION_KEY=<same value as python-service/.env>
# Staff registration code. Every staff sign-up (operator, administrator and
# field crew) must supply it. Leave it empty to close staff registration
# entirely. SIGNUP_FIELD_CREW_CODE optionally overrides it for field crews.
SIGNUP_STAFF_CODE=
SIGNUP_FIELD_CREW_CODE=
LOGIN_MAX_FAILURES=8
LOGIN_LOCK_MINUTES=15
# Mail only: SMS stays off. Set a gateway name only if you later add SMS.
# SMS_PROVIDER=textbee | textbelt | twilio
SMS_PROVIDER=none

# Optional integrations
OPENWEATHER_API_KEY=your-openweather-key
GTFS_RT_URL=https://your-transit-feed.com/gtfs-rt

# Python intelligence service (internal)
INTELLIGENCE_SERVICE_URL=http://127.0.0.1:8001
INTELLIGENCE_EMBEDDING_PROVIDER=cloudflare
INTELLIGENCE_BRIEF_PROVIDER=cloudflare
CLOUDFLARE_ACCOUNT_ID=your-account-id
CLOUDFLARE_API_TOKEN=your-workers-ai-token
```

5. **Generate JWT Secret**
```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

6. **Start development servers**

Start the Python service (internal, port 8001), then the Node backend and Vite frontend:

```bash
# terminal 1
cd python-service
.venv/Scripts/python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8001

# terminal 2 (repository root)
npm run dev
```

This starts both backend (port 5000) and frontend (port 5173) concurrently. `RENDER_ENV_CHECKLIST.md` lists the complete value set for both services.

### Available Scripts

At the repository root (`package.json` has `dev`, `build` and `start` only):

- `npm run dev` - Start both backend and frontend in development mode
- `npm run build` - Build frontend for production
- `npm start` - Start backend server only

In `backend/`:

- `npm run start` / `npm run dev` - API on its configured port (`node src/server.js`)
- `npm run worker` - Telemetry worker process
- `npm run seed:synthetic` - Seed the permitted survey workbooks as marked calibration telemetry
- `npm run data:purge-simulated` - Remove simulated telemetry before a demo or submission
- `npm test`, `npm run test:unit`, `npm run test:integration`, `npm run test:watch`, `npm run test:coverage` - Jest suites

In `frontend/`:

- `npm run dev` - Vite dev server on `http://localhost:5173`
- `npm run build` - Production bundle
- `npm test` / `npm run test:watch` - Vitest suites
- `npm run lint` - stylelint, the design-token and colour check (`scripts/check-style.cjs`) and the exact-case import check (`scripts/check-import-case.mjs`)
- `npm run lint:imports` - exact-case import check only (catches Linux-only path failures)
- Node 24 is recommended for the frontend; `jsdom 30` requires Node ^22.22.2, ^24.15.0 or >=26

In `python-service/` (use `.venv/Scripts/python.exe` on Windows):

- `python -m unittest discover -s tests -t .` - Python tests, including the offline evaluation checks
- `python -c "from app.evaluation import run_evaluation; import json; print(json.dumps(run_evaluation(), indent=2))"` - Run the deterministic AI evaluation suite (233 cases)

In `backend/` for latency checks:

- `node scripts/benchmark.mjs --url http://127.0.0.1:5055 --path health --requests 1000 --concurrency 20` - HTTP benchmark (local only)

CI runs backend, Python and frontend checks from `.github/workflows/ci.yml`.
Verified metrics, benchmark results and demo steps are in `docs/reports/PORTFOLIO_METRICS.md`.

## 📡 API Endpoints

### Core Telemetry API

#### POST `/api/v1/telemetry/citizen`
Public citizen report ingestion. Requires `latitude`, `longitude`, and an ISO timestamp. Optional fields include `reportText`, `senderId`, and `imageUrls`.

#### POST `/api/v1/telemetry/weather`
Authenticated weather ingestion. Accepts rainfall in `rainMmHr`, visibility, and wind data.

#### POST `/api/v1/telemetry/transit`
Authenticated transit ingestion. Accepts vehicle coordinates, route/vehicle IDs, and delay minutes or seconds.

#### POST `/api/v1/telemetry/ingest`
Async telemetry ingestion endpoint (O(1) response time for high-throughput scenarios).

#### GET `/api/v1/spatial-cells`
Returns current resolution-8 H3 cells and their Mobility, Climate, Vulnerability, and composite risk scores.

#### GET `/api/v1/intelligence/data-quality`
Returns live provenance for the intelligence layer: telemetry counts by source, freshness, synthetic/simulated flags, weather interpolation method and nearest-station distance, and snapshot time.

#### GET `/api/v1/intelligence/cell/:h3Index`
Returns advisory cell intelligence, including `dataQuality` for the selected cell.

#### GET `/api/v1/stream/h3`
Authenticated Server-Sent Events stream. Sends an initial snapshot and cell updates whenever telemetry changes a cell.

#### GET `/api/v1/spatial/multi-resolution/:h3Index`
Multi-resolution risk analysis (street-level res 8, neighborhood res 6, city res 4).

#### GET `/api/v1/spatial/neighbor-aware/:h3Index`
Neighbor-aware risk analysis with cascade detection from neighboring cells.

#### GET `/api/v1/spatial/temporal-pattern/:h3Index`
Temporal-spatial pattern analysis (trends, volatility, seasonality, recommendations).

#### GET `/api/v1/spatial/nearby/:h3Index`
Find nearby cells within specified radius (geospatial search with 2dsphere index).

#### GET `/api/v1/spatial/autocorrelation/:h3Index`
Spatial autocorrelation analysis (Moran's I).

### Critical Response API

Critical cells (`R_c >= 7`) expose action synthesis and operator decision APIs:

```text
GET  /api/v1/incidents/:h3Index/action
POST /api/v1/incidents/:h3Index/lock
POST /api/v1/incidents/:h3Index/decision
GET  /api/v1/incidents
```

Locks are stored in MongoDB with a 60-second TTL and prevent duplicate operator decisions. Action narratives, priorities, recommended resources, and dispatch text are generated by the deterministic municipal playbook from the three risk scores. Operators must claim the cell lock before approving or overriding an alert; every decision is persisted as an incident audit record.

### Field and Administration API

Field crew endpoints:

```text
GET  /api/v1/field/tasks
GET  /api/v1/field/summary     open/stale counts, resolved in 30 days and average resolution time
POST /api/v1/field/sync
```

Administrator weight endpoints:

```text
GET  /api/v1/admin/weights
POST /api/v1/admin/weights/dry-run   preview plus band transitions, city counts and risk movement
PUT  /api/v1/admin/weights
```

### Authentication API

#### POST `/api/auth/signup`
Register a new user account.

#### POST `/api/auth/login`
Authenticate existing user.

#### GET `/api/auth/me`
Get current user profile (requires authentication).

#### POST `/api/auth/logout`
Logout and revoke token (requires authentication).

#### GET `/api/auth/admin/status`
Administrator-only endpoint for system status.

### Health Check

#### GET `/health/live`
Liveness check only; it does not touch the database. `GET /health` and `/api/health` check MongoDB readiness and include scheduler lease, pipeline and circuit breaker state.

#### GET `/api/v1/intelligence/evaluation/status`
Latest stored 233-case offline evaluation, or a fresh run when none is stored.

#### POST `/api/v1/intelligence/evaluation/run`
Admin-only. Runs and stores the offline evaluation (`evaluation_runs`).

#### GET `/api/v1/intelligence/cells/:h3Index/agent-runs`
Recent five-agent workflow runs for a cell.

#### POST `/api/v1/intelligence/cells/:h3Index/agents`
Run the five-agent workflow for a cell (HIGH/CRITICAL runs call the operator approval email path).

### Email Approval API

The approval page is public because the one-time token is the credential.

```text
GET  /api/v1/approval/requests        operator/admin queue of pending and recent approvals (JWT required)
GET  /api/v1/approval/:token          HTML approval page with plan summary and optional note
POST /api/v1/approval/:token/decide   form body decision=approve|reject and optional note
```

Approve sets the incident to `DISPATCHED`, assigns the crew and sends SMS/email to the crew. Reject sets it to `OVERRIDDEN`. An optional note (up to 500 characters) is stored on the approval and in the audit record. A used link returns 409; an expired link returns 410 and closes the open incident. The stored record keeps only the SHA-256 token hash, and the token is masked in request logs. The queue endpoint returns no token hash, raw token, or recipient email address.

### Intelligence API (Node gateway, JWT required)

The gateway proxies the Python service under `/api/v1/intelligence`: `health`, `realtime/status`, `overview`, `data-quality`, `critical-hubs`, `cells/:h3Index/intelligence`, `memory`, `multi-resolution`, `graph`, `retrieve`, `agent-runs`, `POST cells/:h3Index/agents`, `POST incidents/:incidentId/agents`, `knowledge/stats`, admin-only `knowledge/rebuild`, `forecast/status`, `evaluation/status` and admin-only `evaluation/run`. Internal calls from Python use `POST /api/v1/internal/agent-action` with the shared `INTELLIGENCE_ACTION_KEY`.

## 🎨 Frontend Routes

- `/` - Public landing page
- `/login` - Sign in (operator, field crew or administrator)
- `/signup` - Create an account for a municipality
- `/role-home` - Redirects a signed-in user to their role's home
- `/operator` - Operator console with H3 map and live telemetry
- `/field` - Field crew task management and offline sync
- `/admin` - Administrative controls and risk weight management
- `/analytics` - Analytics over a selected range: incidents in range, alert mix and audit trail
- `/intelligence` - H3 intelligence: cell memory, multi-resolution rollups, propagation graph, grounded evidence, five-agent runs with email approval status, and live data quality
- `/field/tasks/:id` - Single field task with its lifecycle stepper
- `/citizen-report` - Citizen QR code reporting interface
- `/unauthorized` - Role guard fallback

## 🔧 Development Workflow

### Adding New Features

1. **Backend:**
   - Add models in `backend/src/models/`
   - Create routes in `backend/src/routes/`
   - Register routes in `backend/src/server.js`
   - Implement services in `backend/src/services/`
   - Add middleware in `backend/src/middleware/`

2. **Frontend:**
   - Add components in `frontend/src/components/`
   - Update routing in `frontend/src/App.jsx`
   - Add API calls in `frontend/src/api.js`
   - Create hooks in `frontend/src/lib/`

### Database Schema

Current schema includes:

**User Model:**
- Basic fields: name, email, cityCode, role, password
- Role-specific fields: staffId (operator), phone (field_crew), adminId (administrator)
- Timestamps: createdAt, updatedAt
- Active status and jurisdiction support

**SpatialCell Model:**
- H3 index, coordinates, risk scores (Mobility, Climate, Vulnerability, composite)
- CityCode field for organizing cells by municipality
- Geospatial 2dsphere index for efficient spatial queries
- History tracking and temporal-spatial correlation

**TelemetryEvent Model:**
- Raw telemetry time-series data
- H3 cell updates and risk scoring
- Dead Letter Queue integration for failed processing

**EmailApproval Model:**
- One record per operator approval request: cell, city, incident, run, proposal summary, crew, recipient emails
- `tokenHash` (SHA-256 only, unique), status (`pending`, `approved`, `rejected`, `expired`, `failed`, `superseded`), `expiresAt`, decision fields and dispatch result
- Expiry index on `h3Index`, `status`, `expiresAt`

**ServiceLease Model:**
- Single-owner background job lease: `key`, `holderId`, `acquiredAt`, `expiresAt` with a TTL index

**Evaluation runs:**
- Stored in `evaluation_runs` with suite version, case counts, metrics, thresholds, pass flag and latency breakdown

## 📝 Project Documentation

Detailed documentation available in `metabolic_city_documents/`:

- **PRD** — Product Requirements Document
- **TRD** — Technical Requirements Document  
- **Implementation Plan** — Deployment roadmap
- **Field Survey Blueprint** — Survey methodology for Bhopal, Sehore, Ashta
- **MongoDB Data Architecture** — Database design specifications
- **Production System Workflow** — Operational architecture

## 🌐 Deployment

### Production Deployment

#### Render (both services, one blueprint)

`render.yaml` defines two Render web services and both auto-deploy from `main`:

| Service | Runtime | Purpose | Live URL |
|---|---|---|---|
| `metabolic-city-intelligence` | Python + FastAPI | Intelligence API, five-agent loop, evaluation | `https://metabolic-city-intelligence.onrender.com` |
| `metabolic-city-api` | Node + Express | API gateway **and** the built React frontend on the same origin | `https://metabolic-city.onrender.com` |

The Node build command builds `frontend/` and installs `backend/`; `VITE_API_URL=/api` makes the SPA call the same host. Health checks use `/health`.

Use **Render Dashboard -> New -> Blueprint** and connect the repo. The Node service does not need a separate Vercel deploy; a Vercel frontend is optional and needs `VITE_API_URL` and `CORS_ORIGINS` updated.

**Key environment values** (full list and exact values: `RENDER_ENV_CHECKLIST.md`):

| Key | Service | Value / notes |
|-----|---------|---------------|
| `MONGO_URI`, `MONGODB_DB_NAME` | Both | Atlas connection string; database `metabolic_city` |
| `JWT_SECRET` | Node | 32+ character random string |
| `CORS_ORIGINS`, `FRONTEND_URL` | Node | `https://metabolic-city.onrender.com` |
| `INTELLIGENCE_SERVICE_URL` | Node | `https://metabolic-city-intelligence.onrender.com` |
| `INTELLIGENCE_BACKEND_URL` | Python | `https://metabolic-city.onrender.com` (must not be localhost) |
| `INTELLIGENCE_ACTION_KEY` | Both | Same self-generated secret on both services |
| `INTELLIGENCE_AGENT_ACTIONS` | Python | `false` in `render.yaml`; agents stay advisory |
| `INTELLIGENCE_EMAIL_APPROVAL_ENABLED` | Python | `true`; HIGH/CRITICAL plans go to operator email |
| `INTELLIGENCE_EMAIL_APPROVAL_MIN_SEVERITY` | Python | `HIGH` |
| `EMAIL_PROVIDER` | Node | `brevo` or `resend` (HTTPS API; Render free blocks SMTP) |
| `EMAIL_API_KEY`, `EMAIL_FROM` | Node | Provider secret and verified sender; required for real mail |
| `EMAIL_APPROVAL_TTL_MINUTES` | Node | `60` |
| `EMAIL_APPROVAL_BASE_URL` | Node | Optional; defaults to the Node public URL |
| `SIGNUP_STAFF_CODE`, `SIGNUP_FIELD_CREW_CODE` | Node | Private staff sign-up codes |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | Python | Workers AI embeddings and briefs; local hashed vectors and template briefs fall back when absent |
| `REDIS_ENABLED` | Node | `false` in `render.yaml`; set `true` with `REDIS_URL` only for multi-instance Socket.IO |
| `SCHEDULER_LEASE_TTL_MS` | Node | Optional; background job lease TTL, default 90000 ms |

**Optional:** Twilio, Textbee/Textbelt, OpenWeather, TomTom and GTFS-RT keys. Without Cloudflare credentials the Python service uses deterministic local fallbacks; no OpenAI key is required.

#### Vercel (optional frontend host)

If you do not use the frontend served by the Node Render service, create a Vercel project with `frontend/` as the Root Directory and set `VITE_API_URL=https://metabolic-city.onrender.com/api`. Then add the Vercel URL to `CORS_ORIGINS` on the Node service.

### Deployment Checklist

1. ✅ Deploy `metabolic-city-intelligence` first, then `metabolic-city-api` from `render.yaml`
2. ✅ Set all required values from `RENDER_ENV_CHECKLIST.md`, including section 2.1 for email approval
3. ✅ Set the same `INTELLIGENCE_ACTION_KEY` on both services; keep `INTELLIGENCE_AGENT_ACTIONS=false`
4. ✅ Configure `EMAIL_API_KEY` and a verified `EMAIL_FROM` sender; without them no approval email is sent and no dispatch happens
5. ✅ Keep `CORS_ORIGINS` and `FRONTEND_URL` equal to the public Node URL
6. ✅ Redis is optional; enable it only for multi-instance Socket.IO
7. ✅ Test `GET /health` on both services, `GET /health/live` and `GET /api/v1/system/env-check`
8. ✅ Create the initial admin and operator accounts with the staff sign-up code
9. ✅ Run the synthetic seed only in a non-production database
10. ✅ Test one HIGH/CRITICAL run: operator gets the email, clicks **Approve and dispatch**, incident becomes `DISPATCHED` and the crew gets the email
11. ✅ Configure monitoring and alerts; remember Render free services sleep while idle

### Running Locally

```bash
cd backend
npm install
npm run seed:synthetic  # for synthetic data (development only)
```

```bash
cd ../frontend
npm install
```

```bash
npm run dev  # Starts both backend and frontend
```

## 🔒 Security Considerations

- **Secrets Management:** All secrets in environment variables, never commit `.env` files
- **Authentication:** JWT with refresh tokens and session management
- **Authorization:** Role-based access control (RBAC)
- **Encryption:** TLS for all database connections
- **CORS:** Strict origin allow-list
- **Rate Limiting:** Global and auth endpoint protection
- **Input Validation:** Express-validator middleware
- **Audit Logging:** Comprehensive API call logging
- **Idempotency:** Safe retry of operations
- **Circuit Breakers:** External API failure protection
- **Error Handling:** Centralized error handler without internal leakage
- **Approval Tokens:** Random one-time token; only its SHA-256 hash is stored, the token is masked in request logs, links expire and replay returns 409
- **Human Approval Gate:** Node internal dispatch refuses incidents without an approved email approval; Python `INTELLIGENCE_AGENT_ACTIONS=false` in `render.yaml`
- **Single Scheduler Owner:** MongoDB lease stops duplicate SMS, email and provider calls across instances
- **Staff Sign-up and Login Controls:** Private staff sign-up codes and login lockout after repeated failures
- **Environment Check:** Boolean checks for both services; secret values are never returned
- **Dependency Management:** Regular security updates

## 🤝 Contributing

1. Follow existing code style and SOLID principles
2. Add appropriate error handling with try-catch blocks
3. Include security validation for all user inputs
4. Test authentication flows thoroughly
5. Document new API endpoints with examples
6. Add unit tests for critical functions
7. Include JSDoc documentation

## 📄 License

[Specify your license here]

## 📞 Support

For technical support or questions:
- Review project documentation in `metabolic_city_documents/`
- Check API endpoint documentation
- Verify environment configuration
- Review the deployment section above, then `render.yaml` and `.env.example`
- Check `python-service/README.md` for the intelligence service contract
- Check `docs/architecture/` for the algorithms, design principles and known limitations

---

**Metabolic City AI**

Human-in-the-Loop Multi-Agent Urban Intelligence Platform

Five-Agent Advisory Loop · Email Approval Gate · Offline Evaluation · Verified CI

**Latest Update:** 2026-12-20
