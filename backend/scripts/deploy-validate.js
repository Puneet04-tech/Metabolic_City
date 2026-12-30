/**
 * Pre-deployment environment validation for Metabolic City municipal deployment.
 *
 * Purpose: verify that all production-required environment variables are present
 * and well-formed before deploying. Exits non-zero on any failure so CI/CD or
 * deployment tooling can block a bad deploy.
 *
 * Usage:
 *   node scripts/deploy-validate.js
 *
 * Environment variables read: MONGO_URI, NODE_ENV, JWT_SECRET, CORS_ORIGINS,
 * ENCRYPTION_MASTER_KEY, SSO_*, MFA_*, IMD_*, BACKUP_RETENTION_DAYS, etc.
 *
 * No npm dependencies — pure Node.js only.
 */

import { createHash } from 'node:crypto';
import { URL } from 'node:url';

let failures = 0;
let warnings = 0;

function fail(message) {
  console.error(`[FAIL] ${message}`);
  failures++;
}

function warn(message) {
  console.warn(`[WARN] ${message}`);
  warnings++;
}

function pass(message) {
  console.log(`[OK]   ${message}`);
}

function required(name, value, options = {}) {
  const { minLength } = options;
  if (!value || String(value).trim() === '') {
    fail(`Required env var ${name} is missing or empty.`);
    return false;
  }
  if (minLength && String(value).trim().length < minLength) {
    fail(`Required env var ${name} is too short (min ${minLength} chars).`);
    return false;
    }
  pass(`${name} is set.`);
  return true;
}

function optional(name, value) {
  if (!value || String(value).trim() === '') {
    pass(`${name} not set (optional).`);
    return false;
  }
  pass(`${name} is set.`);
  return true;
}

function isValidUri(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'mongodb:' || url.protocol === 'mongodb+srv:';
  } catch {
    return false;
  }
}

async function main() {
  console.log('=== Metabolic City pre-deployment validation ===\n');
  console.log(`Node version: ${process.version}`);
  console.log(`NODE_ENV: ${process.env.NODE_ENV || '(unset)'}\n`);

  const isProd = process.env.NODE_ENV === 'production';

  // --- Core infrastructure ---
  console.log('--- Core infrastructure ---');
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri || !isValidUri(mongoUri)) {
    fail('MONGO_URI/MONGODB_URI must be a valid mongodb:// or mongodb+srv:// connection string.');
  } else {
    pass('MONGO_URI is a valid MongoDB connection string.');
    if (isProd && !/tls=true|ssl=true/i.test(mongoUri)) {
      warn('MONGO_URI in production should include TLS (tls=true or ssl=true).');
    }
  }

  required('MONGODB_DB_NAME', process.env.MONGODB_DB_NAME || 'metabolic_city');
  required('JWT_SECRET', process.env.JWT_SECRET, { minLength: 32 });
  required('PORT', process.env.PORT || '5000');

  // --- CORS / frontend ---
  console.log('\n--- CORS & frontend ---');
  const corsOrigins = process.env.CORS_ORIGINS;
  if (!corsOrigins) {
    fail('CORS_ORIGINS is required (comma-separated allowed browser origins).');
  } else if (corsOrigins.includes('*')) {
    fail('CORS_ORIGINS must not contain wildcard "*" in production.');
  } else {
    pass('CORS_ORIGINS is configured without wildcards.');
  }
  optional('FRONTEND_URL', process.env.FRONTEND_URL);
  optional('PUBLIC_URL', process.env.PUBLIC_URL);

  // --- Intelligence service ---
  console.log('\n--- Intelligence service ---');
  required('INTELLIGENCE_SERVICE_URL', process.env.INTELLIGENCE_SERVICE_URL);
  optional('INTELLIGENCE_ACTION_KEY', process.env.INTELLIGENCE_ACTION_KEY);
  optional('INTELLIGENCE_TIMEOUT_MS', process.env.INTELLIGENCE_TIMEOUT_MS || '20000');

  // --- Auth / MFA ---
  console.log('\n--- Authentication & MFA ---');
  optional('ACCESS_TOKEN_TTL', process.env.ACCESS_TOKEN_TTL || '15m');
  optional('REFRESH_TOKEN_TTL', process.env.REFRESH_TOKEN_TTL || '7d');
  optional('SIGNUP_STAFF_CODE', process.env.SIGNUP_STAFF_CODE);
  optional('SIGNUP_FIELD_CREW_CODE', process.env.SIGNUP_FIELD_CREW_CODE);
  optional('LOGIN_MAX_FAILURES', process.env.LOGIN_MAX_FAILURES || '8');
  optional('LOGIN_LOCK_MINUTES', process.env.LOGIN_LOCK_MINUTES || '15');

  // MFA TOTP
  optional('MFA_REQUIRED_ROLES', process.env.MFA_REQUIRED_ROLES || 'administrator,operator');
  optional('MFA_ISSUER', process.env.MFA_ISSUER || 'Metabolic City');

  // --- SSO / OIDC ---
  console.log('\n--- SSO / OIDC (municipal) ---');
  const ssoEnabled = process.env.SSO_ENABLED === 'true';
  if (ssoEnabled) {
    required('SSO_ISSUER', process.env.SSO_ISSUER);
    required('SSO_CLIENT_ID', process.env.SSO_CLIENT_ID);
    required('SSO_CLIENT_SECRET', process.env.SSO_CLIENT_SECRET);
    required('SSO_REDIRECT_URI', process.env.SSO_REDIRECT_URI);
    optional('SSO_SCOPES', process.env.SSO_SCOPES || 'openid profile email');
    optional('SSO_ALLOW_PASSWORD_FALLBACK', process.env.SSO_ALLOW_PASSWORD_FALLBACK || 'true');
  } else {
    pass('SSO is disabled (SSO_ENABLED != true). Password auth remains available.');
  }

  // --- Field encryption ---
  console.log('\n--- Field-level encryption ---');
  optional('ENCRYPTION_MASTER_KEY', process.env.ENCRYPTION_MASTER_KEY);
  optional('ENCRYPTION_KEY_VERSION', process.env.ENCRYPTION_KEY_VERSION || 'v1');
  if (!process.env.ENCRYPTION_MASTER_KEY && isProd) {
    warn('ENCRYPTION_MASTER_KEY not set in production — user PII fields will NOT be encrypted at rest.');
  }

  // --- Weather (IMD) ---
  console.log('\n--- IMD weather feed ---');
  const imdEnabled = process.env.IMD_ENABLED !== 'false';
  if (imdEnabled) {
    optional('IMD_API_BASE_URL', process.env.IMD_API_BASE_URL);
    optional('IMD_API_KEY', process.env.IMD_API_KEY);
    optional('IMD_TIMEOUT_MS', process.env.IMD_TIMEOUT_MS || '15000');
    optional('IMD_MONTHLY_LIMIT', process.env.IMD_MONTHLY_LIMIT || '10000');
    optional('IMD_FALLBACK_TO_OPENMETEO', process.env.IMD_FALLBACK_TO_OPENMETEO || 'true');
  } else {
    pass('IMD weather feed is disabled.');
  }

  // --- Backup & retention ---
  console.log('\n--- Backup & retention ---');
  optional('BACKUP_RETENTION_DAYS', process.env.BACKUP_RETENTION_DAYS || '30');
  optional('TELEMETRY_RETENTION_DAYS', process.env.TELEMETRY_RETENTION_DAYS || '90');
  optional('INCIDENT_RETENTION_DAYS', process.env.INCIDENT_RETENTION_DAYS || '730');
  optional('AUDIT_LOG_RETENTION_DAYS', process.env.AUDIT_LOG_RETENTION_DAYS || '1095');

  // --- Rate limiting ---
  console.log('\n--- Rate limiting ---');
  optional('RATE_LIMIT_WINDOW_MS', process.env.RATE_LIMIT_WINDOW_MS || '60000');
  optional('RATE_LIMIT_MAX', process.env.RATE_LIMIT_MAX || '300');

  // --- Pipeline ---
  console.log('\n--- Pipeline & risk ---');
  optional('PIPELINE_ENABLED', process.env.PIPELINE_ENABLED || 'true');
  optional('PIPELINE_CYCLE_MINUTES', process.env.PIPELINE_CYCLE_MINUTES || '10');
  optional('PRIMARY_CITY', process.env.PRIMARY_CITY || 'bhopal');
  optional('CITIES', process.env.CITIES || 'bhopal,indore,sehore');
  optional('H3_RESOLUTION', process.env.H3_RESOLUTION || '8');
  optional('DEFAULT_RISK_THRESHOLD', process.env.DEFAULT_RISK_THRESHOLD || '7.0');

  // --- Scheduler ---
  console.log('\n--- Scheduler ---');
  optional('SCHEDULER_LEASE_TTL_MS', process.env.SCHEDULER_LEASE_TTL_MS || '90000');

  // --- Email (operator approval) ---
  console.log('\n--- Email / operator approval ---');
  optional('EMAIL_PROVIDER', process.env.EMAIL_PROVIDER);
  optional('EMAIL_API_KEY', process.env.EMAIL_API_KEY);
  optional('EMAIL_FROM', process.env.EMAIL_FROM);
  optional('EMAIL_APPROVAL_TTL_MINUTES', process.env.EMAIL_APPROVAL_TTL_MINUTES || '60');

  // --- Summary ---
  console.log('\n=== Validation summary ===');
  console.log(`Passed: ${process.env.NODE_ENV ? 'checks complete' : 'N/A'}`);
  console.log(`Failures: ${failures}`);
  console.log(`Warnings: ${warnings}`);

  if (failures > 0) {
    console.error('\nPre-deployment validation FAILED. Fix the failures above before deploying.');
    process.exit(1);
  }

  if (warnings > 0) {
    console.warn('\nPre-deployment validation passed with warnings. Review warnings before deploying.');
  } else {
    console.log('\nPre-deployment validation PASSED. Ready to deploy.');
  }
}

main().catch((error) => {
  console.error(`Validation script error: ${error.message}`);
  process.exit(1);
});
