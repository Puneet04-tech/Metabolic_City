/**
 * Boolean environment checks for both Render services.
 *
 * This module reports only whether a setting is present or using a default.
 * It never returns a secret value, token or connection string. The admin UI
 * uses this list to show True/False for every expected env var.
 */

const clean = (value) => (value === undefined || value === null ? '' : String(value).trim());

const isLocalUrl = (value) => {
  const lowered = String(value).toLowerCase();
  return ['://127.0.0.1', '://localhost', '://[::1]', '://0.0.0.0'].some((host) =>
    lowered.includes(host)
  );
};

function makeCheck(env, key, group, options = {}) {
  const {
    aliases = [],
    required = false,
    defaultValue = null,
    hint = '',
    validate = null,
  } = options;
  const keys = [key, ...aliases];
  const presentValue = keys.map((name) => clean(env[name])).find(Boolean) || '';
  const present = Boolean(presentValue);
  const hasDefault = defaultValue !== null && defaultValue !== undefined;
  const effective = present ? presentValue : hasDefault ? String(defaultValue) : '';
  let ok = present || hasDefault;
  if (validate) ok = Boolean(effective) && Boolean(validate(effective));
  return {
    key,
    aliases,
    group,
    required,
    ok,
    present,
    source: present ? 'set' : hasDefault ? 'default' : 'missing',
    hint,
  };
}

export function buildNodeEnvChecks(env = process.env) {
  const checks = [];
  const add = (key, group, options) => checks.push(makeCheck(env, key, group, options));

  const core = 'Core & URLs';
  add('NODE_ENV', core, {
    required: true,
    hint: 'Expected production on Render.',
    validate: (value) => value.toLowerCase() === 'production',
  });
  add('PORT', core, { required: true, defaultValue: '5000' });
  add('MONGO_URI', core, { required: true, hint: 'Atlas connection string.' });
  add('MONGODB_DB_NAME', core, { required: true, defaultValue: 'metabolic_city' });
  add('JWT_SECRET', core, { required: true });
  add('ACCESS_TOKEN_TTL', core, { defaultValue: '15m' });
  add('REFRESH_TOKEN_TTL', core, { defaultValue: '7d' });
  add('VITE_API_URL', core, { defaultValue: '/api' });
  add('CORS_ORIGINS', core, { required: true, hint: 'Live browser origin.' });
  add('FRONTEND_URL', core, { required: true, hint: 'Live browser URL.' });
  add('INTELLIGENCE_SERVICE_URL', core, {
    required: true,
    hint: 'Public Python service URL.',
  });
  add('INTELLIGENCE_TIMEOUT_MS', core, { defaultValue: '20000' });

  const auth = 'Auth & messaging';
  add('SIGNUP_STAFF_CODE', auth, { required: true, hint: 'Sign-up is closed if empty.' });
  add('SIGNUP_FIELD_CREW_CODE', auth);
  add('LOGIN_MAX_FAILURES', auth, { defaultValue: '8' });
  add('LOGIN_LOCK_MINUTES', auth, { defaultValue: '15' });
  add('SMS_PROVIDER', auth, { hint: 'none for mail only, or textbee, textbelt, twilio.' });
  add('TEXTBEE_API_KEY', auth);
  add('TEXTBEE_DEVICE_ID', auth);
  add('TEXTBELT_API_KEY', auth);
  add('TWILIO_ACCOUNT_SID', auth);
  add('TWILIO_AUTH_TOKEN', auth);
  add('TWILIO_FROM_NUMBER', auth);
  add('EMAIL_PROVIDER', auth, { hint: 'brevo or resend.' });
  add('EMAIL_API_KEY', auth, { aliases: ['BREVO_API_KEY', 'RESEND_API_KEY'] });
  add('EMAIL_FROM', auth);
  add('EMAIL_FROM_NAME', auth, { defaultValue: 'Metabolic City' });
  add('EMAIL_APPROVAL_TTL_MINUTES', auth, {
    defaultValue: '60',
    hint: 'Minutes an email approval link stays valid.',
  });
  add('EMAIL_APPROVAL_BASE_URL', auth, {
    hint: 'Optional base URL for approval links. Defaults to the Node public URL.',
  });

  const providers = 'Weather, traffic & transit';
  add('WEATHER_API_PROVIDER', providers, { defaultValue: 'openmeteo' });
  add('OPENMETEO_BASE_URL', providers, { defaultValue: 'https://api.open-meteo.com/v1' });
  add('OPENMETEO_API_KEY', providers);
  add('WEATHER_SYNTHETIC_FALLBACK_ENABLED', providers, { defaultValue: 'false' });
  add('OPENWEATHERMAP_API_KEY', providers, { aliases: ['OPENWEATHER_API_KEY'] });
  add('OPENWEATHER_POINTS', providers);
  add('WEATHERAPI_KEY', providers);
  add('TOMTOM_API_KEY', providers, { aliases: ['TOMTOM_SERVICE_KEY'] });
  add('TOMTOM_FLOW_MONTHLY_LIMIT', providers, { defaultValue: '20000' });
  add('TOMTOM_INCIDENT_MONTHLY_LIMIT', providers, { defaultValue: '2500' });
  add('OPENMETEO_MONTHLY_LIMIT', providers, { defaultValue: '8000' });
  add('TRAFFIC_PROBES_PER_CITY', providers, { defaultValue: '20' });
  add('TRAFFIC_POLL_MINUTES', providers, { defaultValue: '30' });
  add('TRANSIT_SIMULATION_ENABLED', providers, { defaultValue: 'false' });
  add('GTFS_RT_URL', providers, { hint: 'Optional. GTFS realtime is opt-in.' });
  add('OSM_USER_AGENT', providers, {
    defaultValue: 'MetabolicCity/1.0 (urban risk operations; set OSM_USER_AGENT)',
    hint: 'No key needed. Use your app name and contact email.',
  });
  add('OSM_NETWORK_RADIUS_DEG', providers, { defaultValue: '0.08' });
  add('OSM_NETWORK_REFRESH_DAYS', providers, { defaultValue: '30' });

  const pipeline = 'Pipeline & risk';
  add('PIPELINE_ENABLED', pipeline, { defaultValue: 'true' });
  add('PIPELINE_CYCLE_MINUTES', pipeline, { defaultValue: '10' });
  add('PRIMARY_CITY', pipeline, { defaultValue: 'bhopal' });
  add('CITIES', pipeline, { defaultValue: 'bhopal,sehore,ashta' });
  add('BHOPAL_LAT', pipeline, { defaultValue: '23.2599' });
  add('BHOPAL_LON', pipeline, { defaultValue: '77.4126' });
  add('INDORE_LAT', pipeline, { defaultValue: '22.7196' });
  add('INDORE_LON', pipeline, { defaultValue: '75.8577' });
  add('SEHORE_LAT', pipeline, { defaultValue: '23.2080' });
  add('SEHORE_LON', pipeline, { defaultValue: '77.0816' });
  add('H3_RESOLUTION', pipeline, { defaultValue: '8' });
  add('WEIGHT_MOBILITY', pipeline, { defaultValue: '0.4' });
  add('WEIGHT_CLIMATE', pipeline, { defaultValue: '0.3' });
  add('WEIGHT_VULNERABILITY', pipeline, { defaultValue: '0.3' });
  add('DEFAULT_RISK_THRESHOLD', pipeline, { defaultValue: '7.0' });
  add('RATE_LIMIT_WINDOW_MS', pipeline, { defaultValue: '60000' });
  add('RATE_LIMIT_MAX', pipeline, { defaultValue: '300' });
  add('INGEST_API_KEY', pipeline, { hint: 'Needed for external telemetry ingest.' });

  const forecast = 'Forecast';
  add('FORECAST_ML_ENABLED', forecast, { defaultValue: 'true' });
  add('FORECAST_ML_TIMEOUT_MS', forecast, { defaultValue: '60000' });
  add('FORECAST_TRAIN_INTERVAL_MS', forecast, { defaultValue: '21600000' });
  add('FORECAST_VERIFY_INTERVAL_MS', forecast, { defaultValue: '300000' });
  add('FORECAST_MODEL_VERSION', forecast, { defaultValue: 'hybrid-trend-weather-flood-v2' });

  const security = 'Security & operations';
  add('INTELLIGENCE_ACTION_KEY', security, {
    required: true,
    hint: 'Must match the Python service value.',
  });
  add('ALERT_EXPIRY_MINUTES', security, { defaultValue: '30' });
  add('ESCALATION_TIMEOUT_MINUTES', security, { defaultValue: '15' });
  add('REDIS_ENABLED', security, { defaultValue: 'false' });
  add('REDIS_URL', security, { hint: 'Only when REDIS_ENABLED is true.' });
  add('SCHEDULER_LEASE_TTL_MS', security, { defaultValue: '90000' });
  add('ALLOW_SYNTHETIC_SEED', security, { defaultValue: 'false' });
  add('PUBLIC_URL', security, { hint: 'Optional extra browser origin.' });

  return checks;
}

export function summarizeEnvChecks(checks) {
  const required = checks.filter((item) => item.required);
  const optional = checks.filter((item) => !item.required);
  return {
    total: checks.length,
    ok: checks.filter((item) => item.ok).length,
    requiredTotal: required.length,
    requiredOk: required.filter((item) => item.ok).length,
    optionalTotal: optional.length,
    optionalOk: optional.filter((item) => item.ok).length,
  };
}

async function fetchPythonChecks() {
  const baseUrl = clean(process.env.INTELLIGENCE_SERVICE_URL).replace(/\/+$/, '');
  if (!baseUrl) {
    return {
      reachable: false,
      error: 'INTELLIGENCE_SERVICE_URL is not set.',
      checks: [],
    };
  }
  try {
    const timeoutMs = Math.min(
      15000,
      Math.max(1000, Number(process.env.INTELLIGENCE_TIMEOUT_MS) || 10000)
    );
    const response = await fetch(`${baseUrl}/v1/env-check`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return {
        reachable: false,
        error: `Python service returned HTTP ${response.status}. Deploy the latest Python service.`,
        checks: [],
      };
    }
    const payload = await response.json();
    const checks = Array.isArray(payload?.checks) ? payload.checks : [];
    return {
      reachable: true,
      error: null,
      checks: checks.map((item) => ({ ...item, service: 'python' })),
    };
  } catch (error) {
    return {
      reachable: false,
      error: `Python service could not be reached (${error.name || 'Error'}).`,
      checks: [],
    };
  }
}

export async function getEnvCheck() {
  const nodeChecks = buildNodeEnvChecks(process.env).map((item) => ({
    ...item,
    service: 'node',
  }));
  const python = await fetchPythonChecks();
  const checks = [...nodeChecks, ...python.checks];
  const summary = summarizeEnvChecks(checks);
  return {
    generatedAt: new Date().toISOString(),
    checks,
    summary: {
      ...summary,
      // A missing Python reply means required checks were not checked at all,
      // so the combined result is incomplete until both services answer.
      complete: python.reachable && summary.requiredOk === summary.requiredTotal,
    },
    python: {
      reachable: python.reachable,
      error: python.error,
    },
  };
}
