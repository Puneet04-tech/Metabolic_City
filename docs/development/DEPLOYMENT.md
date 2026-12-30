# Production Deployment

This project deploys without Docker. The current blueprint is `render.yaml`.

## Services

| Service | Runtime | Purpose |
| --- | --- | --- |
| `metabolic-city-intelligence` | Python + FastAPI | Intelligence API, five-agent loop, offline evaluation |
| `metabolic-city-api` | Node + Express | API gateway and the built React frontend on the same origin |
| Database | MongoDB Atlas | Shared data store for both services |

Deploy the Python service first, then the Node service. Both auto-deploy from `main`.

In Render: create a **Blueprint** from the repository and let it read `render.yaml`. The Node build command builds `frontend/` and installs `backend/`; `VITE_API_URL=/api` makes the SPA call the same host. The Node service does not need a separate Vercel project. A Vercel frontend is optional and needs `VITE_API_URL` and `CORS_ORIGINS` updated.

## Required values

The full list with exact values is in `RENDER_ENV_CHECKLIST.md`. Minimum set:

```text
# Both services
MONGO_URI=mongodb+srv://<username>:<password>@<cluster>/metabolic_city?retryWrites=true&w=majority
MONGODB_DB_NAME=metabolic_city

# Node service
JWT_SECRET=<32+ random chars>
CORS_ORIGINS=https://metabolic-city.onrender.com
FRONTEND_URL=https://metabolic-city.onrender.com
INTELLIGENCE_SERVICE_URL=https://metabolic-city-intelligence.onrender.com
VITE_API_URL=/api
SIGNUP_STAFF_CODE=<private staff code>

# Shared by both services (same value)
INTELLIGENCE_ACTION_KEY=<random secret>

# Python service
INTELLIGENCE_BACKEND_URL=https://metabolic-city.onrender.com
INTELLIGENCE_AGENT_ACTIONS=false
INTELLIGENCE_EMAIL_APPROVAL_ENABLED=true
INTELLIGENCE_EMAIL_APPROVAL_MIN_SEVERITY=HIGH
INTELLIGENCE_EMBEDDING_PROVIDER=cloudflare
INTELLIGENCE_BRIEF_PROVIDER=cloudflare
CLOUDFLARE_ACCOUNT_ID=<cloudflare account id>
CLOUDFLARE_API_TOKEN=<workers ai token>
```

## Email approval

For the HIGH/CRITICAL operator approval loop, also set on the Node service:

```text
EMAIL_PROVIDER=brevo
EMAIL_API_KEY=<provider key>
EMAIL_FROM=<verified sender>
EMAIL_FROM_NAME=Metabolic City
EMAIL_APPROVAL_TTL_MINUTES=60
EMAIL_APPROVAL_BASE_URL=          # optional; defaults to the Node public URL
```

`EMAIL_PROVIDER` can be `brevo` or `resend` (HTTPS API; Render free blocks outbound SMTP). If `EMAIL_API_KEY` or `EMAIL_FROM` is missing in production, no approval email is sent and no incident is dispatched.

## Optional values

```text
REDIS_ENABLED=false               # true with REDIS_URL only for multi-instance Socket.IO
OPENWEATHER_API_KEY=
TOMTOM_API_KEY=
TOMTOM_SERVICE_KEY=
SMS_PROVIDER=none                 # mail only; set a gateway only if you enable SMS
GTFS_RT_URL=
```

Without Cloudflare credentials the Python service uses deterministic local hashed vectors and template briefs. No OpenAI key is required. Redis is optional: keep `REDIS_ENABLED=false` unless a Redis 5+ service is configured and you need BullMQ ingestion or multi-instance Socket.IO fan-out.

Render terminates HTTPS before forwarding to Node. The backend trusts one proxy hop, emits HSTS in production, and refuses non-TLS MongoDB connections.

## Monitoring

Render should alert on elevated HTTP 5xx responses, restart loops, and sustained memory/CPU pressure. The repository includes `monitoring/cloud-monitoring-policy.yaml` as a reference for a five-minute 1% 5xx alert; Cloud Run-specific metrics do not apply to Render. Render free services sleep while idle, so the autonomous loop and approval expiry sweep pause until the next request wakes the service.

## Deployment checklist

1. Deploy `metabolic-city-intelligence` first, then `metabolic-city-api` from Render Blueprint.
2. Fill all required values from `RENDER_ENV_CHECKLIST.md`, including section 2.1 for the email approval loop.
3. Set the same `INTELLIGENCE_ACTION_KEY` on both services; keep `INTELLIGENCE_AGENT_ACTIONS=false`.
4. Configure `EMAIL_API_KEY` and a verified `EMAIL_FROM` sender; test one approval email.
5. Confirm Atlas network access allows Render outbound connections.
6. Check `GET /health` on both services, `GET /health/live`, and admin-only `GET /api/v1/system/env-check`.
7. Create one operator, field crew, and administrator account with the staff sign-up code.
8. Run the synthetic seed only in a non-production database.
9. Test telemetry ingestion, SSE, one HIGH/CRITICAL run and the approval link, field sync, admin weight dry-run, and `POST /api/v1/intelligence/evaluation/run` as admin.
10. Configure Render alerts and an email/pager notification channel.

## Application routes

```text
/operator     H3 map console, live stream, critical action drawer
/field        Offline-capable field task console and status sync
/admin        Risk weights, dry-run, municipal users and environment check
/analytics    Incident history and audit trail for operators/admins
/intelligence H3 intelligence, evidence, five-agent runs and email approval status
```

The frontend uses OpenStreetMap tiles without a map token. Replace the tile provider only if your deployment requires a different tile service or usage policy.
