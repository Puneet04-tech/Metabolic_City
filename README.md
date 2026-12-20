# Metabolic City AI - Urban Intelligence Platform

[![CI](https://github.com/Puneet04-tech/Metabolic_City/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Puneet04-tech/Metabolic_City/actions/workflows/ci.yml)

A software-first urban intelligence command system for municipal operations, field survey management, and real-time incident response. Built for Bhopal, Indore, and Sehore in Madhya Pradesh, India.

**Current implementation:** 18 November 2026 — Cloudflare Workers AI, MongoDB change-stream realtime, live data-quality provenance, reader text sizes and a landing page that describes only what this build actually runs.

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
- **Async Telemetry Ingestion** - O(1) API response with background job processing
- **Citizen QR Code Reporting** - Public QR code reporting system for community engagement
- **H3 Spatiotemporal Intelligence** - Python/FastAPI service for cell memory, multi-resolution rollups, graph analytics, hybrid RAG and LangGraph agent orchestration

## ✅ Current Implementation

What is running today, and where each piece lives. Anything a screen claims can be traced to an entry here.

### Services

| Service | Stack | Entry point | Responsibility |
|---------|-------|-------------|----------------|
| Console | React 18 + Vite | `frontend/` | Operator, field, admin, analytics and intelligence screens behind one sign-in; light/dark themes and three reader text sizes (`default`, `large`, `largest` via `data-text-scale`, scaled in type tokens only) |
| API gateway | Node + Express | `backend/src/server.js` | The only browser-facing door: JWT sessions, role checks, audit logging, idempotency, rate limits, SSE stream, BullMQ jobs, pollers |
| Intelligence | Python + FastAPI | `python-service/app/main.py` (`127.0.0.1:8001`) | Cell memory, multi-resolution H3 rollups, graph analytics, hybrid RAG, data-quality reporting, LangGraph agent workflow. Internal only; the gateway proxies it under `/api/v1/intelligence` |
| Data store | MongoDB | `MONGO_URI` | Gateway collections (cells, telemetry, incidents, tasks, users, audit) plus intelligence collections (`cell_memories`, `knowledge_documents`, `agent_runs`) |
| Realtime | SSE + change streams | `/api/v1/stream/h3`, `/v1/realtime/status` | Gateway pushes cell updates to open consoles; the intelligence service follows the same collections through change streams and falls back to short polling on standalone MongoDB |
| Collectors | Pollers + circuit breaker | `backend/src/services/pollers.js` | Weather, road speed, terrain, OSM and transit fetched on a schedule under a request budget; GTFS realtime stays opt-in |

### Background job ownership

The web service is safe to scale out. A MongoDB lease in `serviceleases` gives the background jobs to one instance only. The leased jobs are weather and GTFS pollers, the data pipeline, escalation checks, alert expiry, and forecast verification and training. Other instances serve HTTP and wait. If the owner stops renewing, another instance takes the lease after the TTL (90 seconds by default, set with `SCHEDULER_LEASE_TTL_MS`) and the old owner stops its timers. This prevents duplicate SMS, emails, provider calls and pipeline writes.

`GET /health/live` checks only that the process is alive. `GET /health` and `/api/health` check MongoDB readiness and include the background job lease state, the pipeline state and the circuit breakers.

### Intelligence service surface

| Endpoint | Returns |
|----------|---------|
| `GET /health` | Service, database and realtime sync state |
| `GET /v1/overview` | Counts and latest snapshot for the intelligence layer |
| `GET /v1/data-quality` | Source counts, freshness, synthetic/simulated flags, weather interpolation method and nearest-station distance |
| `GET /v1/cells/{h3}/memory` | Stored score, incident and resource history for one cell |
| `GET /v1/cells/{h3}/multi-resolution` | The cell aggregated at res 8, 6 and 4 by real parent membership |
| `GET /v1/cells/{h3}/graph` | Neighbour graph, centrality, critical hub, cascade direction |
| `GET /v1/cells/{h3}/retrieve` | Hybrid spatial + semantic + temporal retrieval over incidents and the playbook |
| `GET /v1/cells/{h3}/intelligence` | The combined advisory payload, including `dataQuality` |
| `GET /v1/cells/{h3}/agent-runs` | The last recorded workflow runs for the cell |
| `POST /v1/cells/{h3}/agents`, `POST /v1/incidents/{id}/agents` | Runs the eight-node workflow: detect, risk, context, resources, communication, execution, escalation, learning |
| `GET /v1/critical-hubs` | Cells whose risk can spread to neighbours |
| `POST /v1/knowledge/rebuild`, `GET /v1/knowledge/stats` | Rebuild and inspect the retrieval corpus |

The Python service runs a five-agent loop (Sentinel, Evidence, Planner, Approval, Operations) and records each run in `agent_runs`. The playbook is project-authored, so retrieval answers carry `isOfficial: false`. Field dispatch always requires human approval: for HIGH/CRITICAL events the Approval Agent emails the operator the plan and a one-time link. The operator approves from that link, then the Node backend sets the incident to `DISPATCHED`, assigns the crew and sends SMS and email to the crew. Agents never dispatch, send SMS or change incident status without that approval. The operator console decision flow still works in parallel.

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
- Jest + Supertest for tests

**Intelligence microservice:**
- Python 3.11 + FastAPI (`python-service/app/`), served on `127.0.0.1:8001` and proxied by the Node gateway
- h3, NetworkX, NumPy and PyMongo
- LangGraph five-agent loop (Sentinel, Evidence, Planner, Approval, Operations) recorded in `agent_runs`; the Approval Agent emails the operator a one-time link that dispatches and changes status only after human approval
- Hybrid retrieval: embeddings stored in MongoDB and scored with cosine similarity in the process, blended with spatial and temporal filters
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

**Development:**
- Concurrently at the repository root runs the API and the Vite dev server together
- Jest for the backend, Vitest for the frontend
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
│   │   │                           # RoadSegment, TerrainCell, DeadLetterMessage
│   │   ├── engine/
│   │   │   ├── risk.js             # H3 normalization and deterministic scoring
│   │   │   └── stream.js           # SSE broadcaster
│   │   ├── routes/                 # auth, telemetry, stream, spatialCells, spatialAnalysis, alerts,
│   │   │                           # incidents, field, admin, analytics, intelligence, qr, system
│   │   ├── services/               # pollers and Open-Meteo/TomTom/terrain/transit fetchers, dataPipeline,
│   │   │                           # alertService, escalation, actionSynthesizer, spatialAnalysis,
│   │   │                           # streamManager, cacheService, sourceHealth, requestBudget, sms
│   │   ├── queues/                 # jobQueue.js (BullMQ) and telemetryQueue.js
│   │   ├── workers/telemetryWorker.js
│   │   ├── utils/                  # transactions, dataConsistency, backupAutomation
│   │   └── scripts/                # seedSyntheticTelemetry, purgeSimulatedTelemetry, migrateTrafficProvenance
│   ├── tests/
│   └── package.json
├── python-service/
│   ├── app/
│   │   ├── main.py              # FastAPI routes and internal API
│   │   ├── memory_service.py    # H3 cell memory and predictive patterns
│   │   ├── h3_service.py        # Multi-resolution rollups and graph analytics
│   │   ├── rag_service.py       # Hybrid spatial/semantic/temporal retrieval
│   │   ├── data_quality.py      # Live source counts, freshness and provenance
│   │   ├── agents.py            # LangGraph incident-resolution workflow
│   │   └── realtime.py          # Change-stream sync with polling fallback
│   ├── requirements.txt
│   └── README.md
├── frontend/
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
├── docs/                          # architecture, backend, frontend, features, reports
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

- Node.js 18+
- MongoDB Atlas account (with TLS enabled)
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

3. **Configure environment variables**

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
# Staff registration code. Every staff sign-up (operator, administrator and
# field crew) must supply it. Leave it empty to close staff registration
# entirely. SIGNUP_FIELD_CREW_CODE optionally overrides it for field crews.
SIGNUP_STAFF_CODE=
SIGNUP_FIELD_CREW_CODE=
LOGIN_MAX_FAILURES=8
LOGIN_LOCK_MINUTES=15
# SMS alerts: SMS_PROVIDER=twilio | textbelt | textbee
# textbee free plan: 300 msgs/month (50/day) via your own Android phone.
# textbelt with no TEXTBELT_API_KEY uses the free public key (1 free SMS/day).
SMS_PROVIDER=textbee
TEXTBEE_API_KEY=
TEXTBEE_DEVICE_ID=
TEXTBELT_API_KEY=
TWILIO_ACCOUNT_SID=your-twilio-account-sid
TWILIO_AUTH_TOKEN=your-twilio-auth-token
TWILIO_FROM_NUMBER=your-twilio-phone-number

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

4. **Generate JWT Secret**
```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

5. **Start development servers**
```bash
npm run dev
```

This starts both backend (port 5000) and frontend (port 5173) concurrently.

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
- `npm run lint` - stylelint plus the design-token and colour check (`scripts/check-style.cjs`)

In `python-service/` (use `.venv/Scripts/python.exe` on Windows):

- `python -m unittest discover -s tests -t .` - Python tests, including the offline evaluation checks
- `python -c "from app.evaluation import run_evaluation; import json; print(json.dumps(run_evaluation(), indent=2))"` - Run the deterministic AI evaluation suite (227 cases)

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
POST /api/v1/field/sync
```

Administrator weight endpoints:

```text
GET  /api/v1/admin/weights
POST /api/v1/admin/weights/dry-run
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

#### GET `/health`
System health check with performance metrics and circuit breaker status.

#### GET `/api/health`
API health check with MongoDB, Redis, and service status.

## 🎨 Frontend Routes

- `/` - Public landing page
- `/login` - Sign in (operator, field crew or administrator)
- `/signup` - Create an account for a municipality
- `/role-home` - Redirects a signed-in user to their role's home
- `/operator` - Operator console with H3 map and live telemetry
- `/field` - Field crew task management and offline sync
- `/admin` - Administrative controls and risk weight management
- `/analytics` - Analytics over a selected range: incidents in range, alert mix and audit trail
- `/intelligence` - H3 intelligence: cell memory, multi-resolution rollups, propagation graph, grounded evidence, agent runs and live data quality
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

#### Render (Backend)

Create a **Web Service** using `render.yaml`. Render reads the configuration, runs `npm ci` in `backend/`, starts `npm start`, and checks `/health`.

**Environment Variables to Set in Render Dashboard:**

| Key | Value | Notes |
|-----|-------|-------|
| `NODE_ENV` | `production` | Already set in `render.yaml` |
| `MONGO_URI` | Your MongoDB Atlas connection string | Must include TLS/SSL and auth source |
| `MONGODB_DB_NAME` | `metabolic_city` | Database name |
| `JWT_SECRET` | 32+ character random string | Generate with Node.js crypto |
| `CORS_ORIGINS` | `https://your-vercel-domain.vercel.app` | Update after Vercel deployment |
| `REDIS_ENABLED` | `true` | Required for distributed WebSocket |
| `REDIS_URL` | Your Redis connection URL | e.g., `redis://your-redis-url` |
| `INTELLIGENCE_SERVICE_URL` | Internal Python service URL | e.g., `http://127.0.0.1:8001` |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID | Required only for hosted embeddings/briefs |
| `CLOUDFLARE_API_TOKEN` | Workers AI token | Required only for hosted embeddings/briefs |

**Optional:** Twilio, OpenWeather, GTFS-RT keys and Cloudflare Workers AI credentials. Without Cloudflare credentials the Python service uses deterministic local fallbacks; no OpenAI key is required.

#### Vercel (Frontend)

Create a Vercel project with `frontend/` as the Root Directory. Vercel auto-detects Vite.

**Environment Variable:**

| Key | Value |
|-----|-------|
| `VITE_API_URL` | `https://your-render-service.onrender.com/api` |

### Deployment Checklist

1. ✅ Deploy backend to Render first
2. ✅ Set required environment variables in Render dashboard
3. ✅ Deploy frontend to Vercel
4. ✅ Set `VITE_API_URL` in Vercel dashboard
5. ✅ Update Render's `CORS_ORIGINS` to Vercel URL
6. ✅ Configure Redis for distributed WebSocket
7. ✅ Test health endpoints
8. ✅ Create initial admin and operator accounts
9. ✅ Run synthetic seed in non-production database
10. ✅ Configure monitoring and alerts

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

**Metabolic City AI v2.0.0**  
System Engine - MongoDB Atlas Session Cluster  
Distributed WebSocket - BullMQ Background Processing  
Optimized for Production Deployment  
**Latest Update:** 2026-10-22
