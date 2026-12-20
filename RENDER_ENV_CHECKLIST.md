# Render Environment Checklist

This checklist covers both Render services:

- `metabolic-city-api` (Node backend + built frontend)
- `metabolic-city-intelligence` (Python FastAPI service)

There are three kinds of values:

1. **Provider credential**: copy from an external dashboard. Examples: MongoDB Atlas, Cloudflare, TomTom.
2. **Project URL or fixed config**: use the exact value given below.
3. **Self-generated secret or code**: create it yourself. No external account is needed.

Do not paste secret values into code or chat. Put values in Render Dashboard -> Service -> Environment.

## 1. Current project URLs

Use these values unless you use a custom domain:

| Name | Value |
| --- | --- |
| Node service URL | `https://metabolic-city.onrender.com` |
| Python service URL | `https://metabolic-city-intelligence.onrender.com` |
| Same-origin API path for frontend build | `/api` |

If a Render service has a different name, open the service page and copy the `https://...onrender.com` URL shown at the top. Put that exact URL in the linked variable.

## 2. Values with no external provider

These values do not come from a website. Create or copy them yourself.

| Variable | What to use |
| --- | --- |
| `JWT_SECRET` | Self-generated long random string. Run `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`. |
| `INTELLIGENCE_ACTION_KEY` | Self-generated random secret. Use the **same value** on both Node and Python services. Command: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. |
| `INGEST_API_KEY` | Self-generated secret for telemetry ingest clients. Use the same value in the caller. |
| `SIGNUP_STAFF_CODE` | Private code you choose. Share only with staff. If empty, staff sign-up is closed. |
| `SIGNUP_FIELD_CREW_CODE` | Optional private code for field crews. Falls back to `SIGNUP_STAFF_CODE`. |
| `VITE_API_URL` | Set `/api` for the single Render service (frontend and backend on the same host). |
| `CORS_ORIGINS` | `https://metabolic-city.onrender.com` |
| `FRONTEND_URL` | `https://metabolic-city.onrender.com` |
| `INTELLIGENCE_SERVICE_URL` | `https://metabolic-city-intelligence.onrender.com` |
| `INTELLIGENCE_BACKEND_URL` | `https://metabolic-city.onrender.com` (must not be localhost) |
| `OSM_USER_AGENT` | Put your own app name and contact email. Example: `MetabolicCity/1.0 (you@example.org)`. No OSM key is needed. |
| `MONGO_URI` | Atlas connection string. Copy the existing working value from local `backend/.env` or `python-service/.env`, or get it from Atlas as shown below. |

Values that are already in local `backend/.env` or `python-service/.env` can be copied straight into Render Dashboard. Do not commit the files.

## 2.1 Email approval loop: exact values to set

This is the minimum set for the 5-agent loop and operator email approval.

### On the Node service (`metabolic-city-api`)

| Variable | Value to set | Notes |
| --- | --- | --- |
| `EMAIL_PROVIDER` | `brevo` | Or `resend`. `render.yaml` already sets `brevo`. |
| `EMAIL_API_KEY` | Your provider API key | Secret. Required to send real mail. |
| `EMAIL_FROM` | Your verified sender email | Example `alerts@your-domain.com`. Required. |
| `EMAIL_FROM_NAME` | `Metabolic City` | Already set in `render.yaml`. |
| `EMAIL_APPROVAL_TTL_MINUTES` | `60` | Already set in `render.yaml`. Minutes the link stays valid. |
| `EMAIL_APPROVAL_BASE_URL` | Leave unset | Optional. Defaults to the Node public URL (`RENDER_EXTERNAL_URL` or `FRONTEND_URL`). Set it only if approval links must use another public URL. |
| `INTELLIGENCE_ACTION_KEY` | Same secret as Python | Already covered in section 2. |

If `EMAIL_API_KEY` or `EMAIL_FROM` is missing in production, no approval email is sent and no incident is dispatched.

### On the Python service (`metabolic-city-intelligence`)

| Variable | Value to set | Notes |
| --- | --- | --- |
| `INTELLIGENCE_ACTION_KEY` | Same secret as Node | Required. Use the same value on both services. |
| `INTELLIGENCE_BACKEND_URL` | `https://metabolic-city.onrender.com` | Required. Must not be localhost. |
| `INTELLIGENCE_EMAIL_APPROVAL_ENABLED` | `true` | Already set in `render.yaml`. |
| `INTELLIGENCE_EMAIL_APPROVAL_MIN_SEVERITY` | `HIGH` | Already set in `render.yaml`. |
| `INTELLIGENCE_AGENT_ACTIONS` | `false` | Keep false. Agents wait for the operator email approval. |

### What happens after you set these

1. The Python loop runs every `INTELLIGENCE_AUTONOMY_INTERVAL_SECONDS` (default `120`).
2. For a HIGH or CRITICAL cell, the Approval Agent calls Node and Node emails the operator the plan with a one-time link.
3. The operator opens the link, clicks **Approve and dispatch**, and Node sets the incident to `DISPATCHED`, assigns the crew, and sends SMS and email to the crew.
4. The operator needs no login and no site visit.

## 3. Node service: `metabolic-city-api`

### Core and URLs

| Variable | Where to get it | Value on Render |
| --- | --- | --- |
| `NODE_ENV` | Fixed config | `production` |
| `PORT` | Fixed config | `5000` |
| `MONGO_URI` | MongoDB Atlas -> your cluster -> Connect -> Drivers -> copy the `mongodb+srv://...` string. Use a database user and password. | Same database as Python service. Secret. |
| `MONGODB_DB_NAME` | Fixed config | `metabolic_city` |
| `JWT_SECRET` | Self-generated (see section 2) | Secret |
| `ACCESS_TOKEN_TTL` | Fixed config | `15m` |
| `REFRESH_TOKEN_TTL` | Fixed config | `7d` |
| `VITE_API_URL` | Fixed config for same-host deploy | `/api` |
| `CORS_ORIGINS` | Your live Node URL | `https://metabolic-city.onrender.com` |
| `FRONTEND_URL` | Your live Node URL | `https://metabolic-city.onrender.com` |
| `INTELLIGENCE_SERVICE_URL` | Your live Python service URL | `https://metabolic-city-intelligence.onrender.com` |
| `INTELLIGENCE_TIMEOUT_MS` | Fixed config | `10000` |

### Sign-up, login, SMS and email

| Variable | Where to get it | Value on Render |
| --- | --- | --- |
| `SIGNUP_STAFF_CODE` | Self-chosen private code | Set it, or staff sign-up stays closed. |
| `SIGNUP_FIELD_CREW_CODE` | Self-chosen private code | Optional. |
| `LOGIN_MAX_FAILURES` | Fixed config | `8` |
| `LOGIN_LOCK_MINUTES` | Fixed config | `15` |
| `SMS_PROVIDER` | Choose provider | `textbee`, `textbelt` or `twilio` |
| `TEXTBEE_API_KEY` | [app.textbee.dev](https://app.textbee.dev) -> sign in -> connect an Android phone with the helper app -> copy the API key from the dashboard. | Secret. Needed for textbee SMS. |
| `TEXTBEE_DEVICE_ID` | Same textbee dashboard -> device details. | Needed only if the account has more than one device. |
| `TEXTBEE_BASE_URL` | Provider default | Optional. Leave unset; code default is `https://api.textbee.dev/api/v1`. |
| `TEXTBELT_API_KEY` | [textbelt.com](https://textbelt.com) -> create paid key if you want more than the free public quota. | Optional. Leave empty to use the free public key `textbelt` (one free SMS per day). |
| `TWILIO_ACCOUNT_SID` | [console.twilio.com](https://console.twilio.com) -> Account Info. | Only if `SMS_PROVIDER=twilio`. |
| `TWILIO_AUTH_TOKEN` | Twilio Console -> Account Info -> Auth Token. | Secret. Only for Twilio. |
| `TWILIO_FROM_NUMBER` | Twilio Console -> Phone Numbers -> buy/select a number. | Format `+91...`. Only for Twilio. |
| `EMAIL_PROVIDER` | Choose provider | `brevo` or `resend`. |
| `EMAIL_API_KEY` | Brevo: [app.brevo.com](https://app.brevo.com) -> SMTP & API -> API Keys -> create key. Resend: [resend.com](https://resend.com) -> API Keys -> create key. | Secret. Works for the selected provider. |
| `BREVO_API_KEY` | Brevo dashboard -> API Keys. | Alternative to `EMAIL_API_KEY` for Brevo. |
| `RESEND_API_KEY` | Resend dashboard -> API Keys. | Alternative to `EMAIL_API_KEY` for Resend. |
| `EMAIL_FROM` | Brevo -> Senders & Domains -> add and verify sender; Resend -> Domains -> verify domain/sender. | Verified sender email address. |
| `EMAIL_FROM_NAME` | Fixed config | `Metabolic City` |
| `EMAIL_APPROVAL_TTL_MINUTES` | Fixed config | `60`. Minutes the operator's one-time approval link stays valid. |
| `EMAIL_APPROVAL_BASE_URL` | Optional | Base URL for approval links. Default is the Node public URL. |

### Weather, traffic, terrain, transit and pipeline

| Variable | Where to get it | Value on Render |
| --- | --- | --- |
| `WEATHER_API_PROVIDER` | Fixed config | `openmeteo` |
| `OPENMETEO_BASE_URL` | Public free API. No key is needed. | `https://api.open-meteo.com/v1` |
| `OPENMETEO_API_KEY` | Only if using a paid Open-Meteo plan from [open-meteo.com](https://open-meteo.com). | Optional. Leave unset for the free endpoint. |
| `WEATHER_CACHE_TTL_MINUTES` | Fixed config | Optional. Code default is used. |
| `WEATHER_SYNTHETIC_FALLBACK_ENABLED` | Fixed config | `false` |
| `WEATHER_POLL_INTERVAL_MS` | Fixed config | Optional. Code default is used. |
| `WEATHER_COVERAGE_RING` | Fixed config | Optional. Code default is used. |
| `OPENWEATHERMAP_API_KEY` | [openweathermap.org](https://openweathermap.org) -> sign up -> My API Keys -> copy key. | Secret. Optional provider. |
| `OPENWEATHER_API_KEY` | Alternative name read by poller code. | Optional. Use one name, not both. |
| `OPENWEATHER_POINTS` | Choose station points yourself as `lat,lon;lat,lon`. Example for Bhopal, Sehore, Ashta: `23.2599,77.4126;23.2032,77.0844;23.0175,76.7221`. | Optional. Needed only if using OpenWeatherMap points. |
| `WEATHERAPI_KEY` | [weatherapi.com](https://www.weatherapi.com) -> sign up -> Dashboard -> API key. | Secret. Optional provider. |
| `TOMTOM_API_KEY` | [developer.tomtom.com](https://developer.tomtom.com) -> sign up -> Dashboard -> Keys -> create key with Traffic API access. | Secret. Optional traffic. |
| `TOMTOM_SERVICE_KEY` | Same TomTom dashboard. Code accepts either key name. | Optional. Set one or both. |
| `TOMTOM_FLOW_MONTHLY_LIMIT` | Fixed budget | `20000` |
| `TOMTOM_INCIDENT_MONTHLY_LIMIT` | Fixed budget | `2500` |
| `TOMTOM_DAILY_LIMIT` | Older optional name | Not required. Code uses monthly limits. |
| `TRAFFIC_PROBES_PER_CITY` | Fixed config | `20` |
| `TRAFFIC_POLL_MINUTES` | Fixed config | `240` |
| `OPENMETEO_MONTHLY_LIMIT` | Fixed budget | `8000` |
| `OPENMETEO_RETRIES` | Fixed config | Optional. Default `2`. |
| `OPENMETEO_TIMEOUT_MS` | Fixed config | Optional. Default `10000`. |
| `TRANSIT_SIMULATION_ENABLED` | Fixed config | `false` |
| `GTFS_RT_URL` | Your city transit agency or open-data portal gives the GTFS Realtime URL. | Optional. No key if the feed is public. GTFS is opt-in. |
| `TRANSIT_POLL_INTERVAL_MS` | Fixed config | Optional. |
| `OSM_USER_AGENT` | Self-chosen app name and contact email. No key or signup. | Example `MetabolicCity/1.0 (you@example.org)` |
| `OSM_NETWORK_RADIUS_DEG` | Fixed config | `0.08` |
| `OSM_NETWORK_REFRESH_DAYS` | Fixed config | `30` |
| `PIPELINE_ENABLED` | Fixed config | `true` |
| `PIPELINE_CYCLE_MINUTES` | Fixed config | `240` |
| `PRIMARY_CITY` | Fixed config | `bhopal` |
| `CITIES` | Fixed config | `bhopal,indore,sehore` |
| `BHOPAL_LAT`, `BHOPAL_LON` | Fixed city coordinates | `23.2599`, `77.4126` |
| `INDORE_LAT`, `INDORE_LON` | Fixed city coordinates | `22.7196`, `75.8577` |
| `SEHORE_LAT`, `SEHORE_LON` | Fixed city coordinates | `23.2080`, `77.0816` |

### Risk, limits, ingestion and forecast

| Variable | Where to get it | Value on Render |
| --- | --- | --- |
| `H3_RESOLUTION` | Fixed config | `8` |
| `WEIGHT_MOBILITY` | Fixed default; admins can change weights in the app | `0.4` |
| `WEIGHT_CLIMATE` | Fixed default | `0.3` |
| `WEIGHT_VULNERABILITY` | Fixed default | `0.3` |
| `DEFAULT_RISK_THRESHOLD` | Fixed default | `7.0` |
| `RATE_LIMIT_WINDOW_MS` | Fixed config | `60000` |
| `RATE_LIMIT_MAX` | Fixed config | `300` |
| `INGEST_API_KEY` | Self-generated random secret (see section 2) | Secret. Caller sends this key to `/api/v1/telemetry/ingest`. |
| `FORECAST_ML_ENABLED` | Fixed config | `true` (default). Use `false` to disable Python training. |
| `FORECAST_ML_TIMEOUT_MS` | Fixed config | `60000` |
| `FORECAST_TRAIN_INTERVAL_MS` | Fixed config | `21600000` (6 hours) |
| `FORECAST_VERIFY_INTERVAL_MS` | Fixed config | `300000` (5 minutes) |
| `FORECAST_MODEL_VERSION` | Fixed config | `hybrid-trend-weather-flood-v2` |

### Alerts, escalation, MongoDB and Redis

| Variable | Where to get it | Value on Render |
| --- | --- | --- |
| `ALERT_EXPIRY_MINUTES` | Fixed config; keep equal on Python service | `30` |
| `ALERT_MONITOR_INTERVAL_MS` | Fixed config | Optional. |
| `ALERT_ALL_CLEAR_GRACE_MINUTES` | Fixed config | Optional. |
| `ESCALATION_TIMEOUT_MINUTES` | Fixed config | `15` |
| `ESCALATION_CHECK_INTERVAL_MS` | Fixed config | Optional. |
| `FIELD_TASK_STALE_HOURS` | Fixed config | Optional. |
| `MONGODB_MAX_POOL_SIZE` | Fixed config | Optional. |
| `MONGODB_SERVER_SELECTION_TIMEOUT_MS` | Fixed config | Optional. |
| `MONGODB_SOCKET_TIMEOUT_MS` | Fixed config | Optional. |
| `MONGODB_CONNECT_TIMEOUT_MS` | Fixed config | Optional. |
| `MONGODB_MAX_IDLE_TIME_MS` | Fixed config | Optional. |
| `MONGODB_WAIT_QUEUE_TIMEOUT_MS` | Fixed config | Optional. |
| `REDIS_ENABLED` | Fixed config | `false` for one server. Set `true` only if you create Redis. |
| `REDIS_URL` | Render Redis/Key Value service -> Connect -> Internal URL, or Upstash/Redis provider dashboard. | Only when `REDIS_ENABLED=true`. |
| `REDIS_HOST`, `REDIS_PORT` | Same Redis provider connection details. | Only alternative to `REDIS_URL`. |
| `PUBLIC_URL` | Your own extra browser origin, if any. | Optional. |
| `FRONTEND_DIST` | Render build path | Optional. Default is `../frontend/dist`. |
| `ALLOW_SYNTHETIC_SEED` | Fixed config | `false` in production. |
| `BACKUP_DIR`, `BACKUP_RETENTION_DAYS`, `BACKUP_SCHEDULE` | Fixed config / local disk path | Optional. Not needed for normal Render web service. |
| `INTELLIGENCE_ACTION_KEY` | Self-generated secret (section 2) | Must be **same value** as Python service. |

## 4. Python service: `metabolic-city-intelligence`

### Core and provider keys

| Variable | Where to get it | Value on Render |
| --- | --- | --- |
| `MONGO_URI` | Atlas -> cluster -> Connect -> Drivers -> copy string. Or copy working value from local `.env`. | Same database as Node. Secret. |
| `MONGODB_DB_NAME` | Fixed config | `metabolic_city` |
| `INTELLIGENCE_ENV` | Fixed config | `production` |
| `INTELLIGENCE_EMBEDDING_PROVIDER` | Choose provider. `cloudflare` uses Workers AI. `local` needs no account. | `cloudflare` or `local` |
| `INTELLIGENCE_BRIEF_PROVIDER` | Choose provider | `cloudflare` or `local` |
| `CLOUDFLARE_ACCOUNT_ID` | [dash.cloudflare.com](https://dash.cloudflare.com) -> Workers & Pages -> Workers AI. Copy Account ID from the dashboard/sidebar or URL. | Secret-ish. Needed for Cloudflare Workers AI. |
| `CLOUDFLARE_API_TOKEN` | Cloudflare -> My Profile -> API Tokens -> Create Token -> Workers AI template (Workers AI Read/Edit), or custom token with Workers AI permission. | Secret. |
| `CLOUDFLARE_AI_BASE_URL` | Provider default | `https://api.cloudflare.com/client/v4` |
| `CLOUDFLARE_EMBEDDING_MODEL` | Provider default | `@cf/baai/bge-small-en-v1.5` |
| `CLOUDFLARE_CHAT_MODEL` | Provider default | `@cf/meta/llama-3.3-70b-instruct-fp8-fast` |

### Agent actions and backend link

| Variable | Where to get it | Value on Render |
| --- | --- | --- |
| `INTELLIGENCE_AGENT_ACTIONS` | Fixed config | `false`. Agents never dispatch on their own; dispatch waits for email approval. |
| `INTELLIGENCE_AGENT_MIN_SEVERITY` | Fixed config | `HIGH` |
| `INTELLIGENCE_EMAIL_APPROVAL_ENABLED` | Fixed config | `true`. Approval Agent emails the operator a one-time link. |
| `INTELLIGENCE_EMAIL_APPROVAL_MIN_SEVERITY` | Fixed config | `HIGH` |
| `INTELLIGENCE_BACKEND_URL` | Your live Node service URL | `https://metabolic-city.onrender.com` |
| `INTELLIGENCE_ACTION_KEY` | Self-generated secret (section 2) | Must be **same value** as Node service. |
| `INTELLIGENCE_ACTION_TIMEOUT_MS` | Fixed config | `10000` |

### Runtime, realtime, autonomy and freshness

| Variable | Where to get it | Value on Render |
| --- | --- | --- |
| `INTELLIGENCE_MONGO_TIMEOUT_MS` | Fixed config. Raise if Atlas is cold or slow. | `30000` or `60000` |
| `ALERT_EXPIRY_MINUTES` | Fixed config; keep equal to Node | `30` |
| `ESCALATION_TIMEOUT_MINUTES` | Fixed config | `15` |
| `INTELLIGENCE_REALTIME_ENABLED` | Fixed config | `true` |
| `INTELLIGENCE_REALTIME_POLL_SECONDS` | Fixed config | `5` |
| `INTELLIGENCE_REALTIME_RECONCILE_SECONDS` | Fixed config | `300` |
| `INTELLIGENCE_KNOWLEDGE_REBUILD_ON_START` | Fixed config | `true` |
| `INTELLIGENCE_AUTONOMY_ENABLED` | Fixed config | `true` |
| `INTELLIGENCE_AUTONOMY_INTERVAL_SECONDS` | Fixed config | `120` |
| `INTELLIGENCE_AUTONOMY_COOLDOWN_MINUTES` | Fixed config | `20` |
| `INTELLIGENCE_AUTONOMY_URGENT_RISK` | Fixed config | `5` |
| `INTELLIGENCE_AUTONOMY_SWEEP_MINUTES` | Fixed config | `15` |
| `INTELLIGENCE_AUTONOMY_SWEEP_POOL` | Fixed config | `25` |
| `INTELLIGENCE_EVIDENCE_MAX_AGE_MINUTES` | Fixed config | `180` |
| `INTELLIGENCE_AUTONOMY_MAX_PER_CYCLE` | Fixed config | `2` |
| `INTELLIGENCE_AUTONOMY_MAX_PER_HOUR` | Fixed config | `10` |
| `INTELLIGENCE_AUTONOMY_SCAN_LIMIT` | Fixed config | `3000` |

### Optional OpenAI fallback

Get keys from [platform.openai.com](https://platform.openai.com) -> API Keys. Use only if you set a provider to `openai`.

| Variable | Value on Render |
| --- | --- |
| `OPENAI_API_KEY` | Secret. Optional. |
| `OPENAI_BASE_URL` | Default `https://api.openai.com/v1` |
| `OPENAI_MODEL` | Default `gpt-4o-mini` |
| `OPENAI_EMBEDDING_MODEL` | Default `text-embedding-3-small` |

### Do not set on Render

- `INTELLIGENCE_HOST` and `INTELLIGENCE_PORT` are local development values. Render starts uvicorn with `--host 0.0.0.0 --port $PORT`.
- Render automatically provides `PORT` and `RENDER_EXTERNAL_URL`. You do not need to add them manually.

## 5. Where to find existing values quickly

You already have working local config files:

- `backend/.env` has the Atlas URI, JWT secret, provider keys and local backend settings.
- `python-service/.env` has the Atlas URI and Cloudflare settings.
- `frontend/.env` has the local `VITE_API_URL`.

Copy the needed values from these files into Render Dashboard -> Environment. Never commit `.env` files. Keep `INTELLIGENCE_ACTION_KEY` identical on both Render services.

## 6. After changing Render environment

1. Save environment changes on both services.
2. Render Dashboard -> Manual Deploy -> Deploy latest commit for both services.
3. Wait for both deployments to show Live.
4. Check:
   - `https://metabolic-city.onrender.com/health` returns HTTP 200 and `mongodb: ready`.
   - `https://metabolic-city-intelligence.onrender.com/health` returns HTTP 200 and has `forecastModel`.
   - Sign-up shows the staff registration code field and accepts `SIGNUP_STAFF_CODE`.
   - Forecast panel shows validation and test MAE fields.
   - Admin can trigger `POST /api/v1/system/forecast-train`.
   - Python `/health` shows `agents.count: 5` and `agentActions.emailApproval.enabled: true`.
   - Node `/api/v1/system/env-check` (admin) shows green for `EMAIL_PROVIDER`, `EMAIL_API_KEY`, `EMAIL_FROM`, `EMAIL_APPROVAL_TTL_MINUTES`, `INTELLIGENCE_EMAIL_APPROVAL_ENABLED` and `INTELLIGENCE_EMAIL_APPROVAL_MIN_SEVERITY`.
   - A HIGH/CRITICAL cell sends an operator email with an approval link. Clicking **Approve and dispatch** changes the incident status to `DISPATCHED`.
5. If the panel is still old, hard refresh or use a private window to clear cached assets.
