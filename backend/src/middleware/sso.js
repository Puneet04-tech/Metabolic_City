/**
 * Municipal SSO / OIDC authentication bridge.
 *
 * Purpose: allow municipal employees to sign in using their existing employee
 * directory (Keycloak, Azure AD, Okta, or any OIDC-compliant IdP) instead of
 * maintaining a separate password store inside Metabolic City.
 *
 * Environment variables:
 *   SSO_ENABLED                 "true" to activate SSO routes
 *   SSO_ISSUER                  OIDC issuer URL (e.g. https://sso.municipality.gov.in)
 *   SSO_CLIENT_ID               Client ID registered with the IdP
 *   SSO_CLIENT_SECRET           Client secret (for confidential clients)
 *   SSO_REDIRECT_URI            Callback URL
 *   SSO_SCOPES                  Space-separated scopes (default: openid profile email)
 *   SSO_JURISDICTION_CLAIM      OIDC claim holding city/jurisdiction (default: jurisdiction)
 *   SSO_ROLE_CLAIM              OIDC claim holding user role (default: roles)
 *   SSO_ROLE_MAP                JSON map of IdP role -> Metabolic City role
 *   SSO_AUTO_REGISTER           "true" to create Metabolic City user on first SSO login
 *   SSO_ALLOW_PASSWORD_FALLBACK "true" to keep password login available alongside SSO
 */

import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';

const SSO_ENABLED = process.env.SSO_ENABLED === 'true';
const SSO_ISSUER = (process.env.SSO_ISSUER || '').replace(/\/+$/, '');
const SSO_CLIENT_ID = process.env.SSO_CLIENT_ID || '';
const SSO_CLIENT_SECRET = process.env.SSO_CLIENT_SECRET || '';
const SSO_REDIRECT_URI = process.env.SSO_REDIRECT_URI || '';
const SSO_SCOPES = process.env.SSO_SCOPES || 'openid profile email';
const SSO_JURISDICTION_CLAIM = process.env.SSO_JURISDICTION_CLAIM || 'jurisdiction';
const SSO_ROLE_CLAIM = process.env.SSO_ROLE_CLAIM || 'roles';
const SSO_AUTO_REGISTER = process.env.SSO_AUTO_REGISTER === 'true';
const SSO_ALLOW_PASSWORD_FALLBACK = process.env.SSO_ALLOW_PASSWORD_FALLBACK !== 'false';

const ROLE_MAP_DEFAULT = {
  officer: 'operator',
  field_agent: 'field_crew',
  admin: 'administrator',
  city_admin: 'administrator',
  ward_officer: 'operator',
};

let roleMap = ROLE_MAP_DEFAULT;
try {
  if (process.env.SSO_ROLE_MAP) {
    roleMap = JSON.parse(process.env.SSO_ROLE_MAP);
  }
} catch {
  // Keep default mapping if env var is malformed.
}

// In-memory PKCE state store. Production deployments must back this with Redis
// so multiple API instances share state.
const pkceStates = new Map();
const PKCE_TTL_MS = 10 * 60 * 1000;

export function setPkce(state, payload) {
  pkceStates.set(state, { ...payload, createdAt: Date.now() });
  if (pkceStates.size > 1000) {
    const now = Date.now();
    for (const [key, value] of pkceStates.entries()) {
      if (now - value.createdAt > PKCE_TTL_MS) pkceStates.delete(key);
    }
  }
}

export function getPkce(state) {
  const entry = pkceStates.get(state);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > PKCE_TTL_MS) {
    pkceStates.delete(state);
    return null;
  }
  return entry;
}

export function deletePkce(state) {
  pkceStates.delete(state);
}

// OIDC discovery document cache.
let discoveryCache = null;
let discoveryFetchedAt = 0;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;

export async function fetchDiscovery() {
  if (discoveryCache && Date.now() - discoveryFetchedAt < DISCOVERY_TTL_MS) {
    return discoveryCache;
  }
  if (!SSO_ISSUER) throw new Error('SSO_ISSUER is not configured.');
  const response = await fetch(`${SSO_ISSUER}/.well-known/openid-configuration`);
  if (!response.ok) {
    throw new Error(`OIDC discovery failed with HTTP ${response.status}.`);
  }
  const document = await response.json();
  if (!document.issuer || !document.jwks_uri) {
    throw new Error('OIDC discovery document is missing issuer or jwks_uri.');
  }
  discoveryCache = document;
  discoveryFetchedAt = Date.now();
  return document;
}

// JWKS cache: kid -> JWK.
const jwksCache = new Map();
let jwksLastFetched = 0;
const JWKS_TTL_MS = 60 * 60 * 1000;

async function fetchJwks(jwksUri) {
  const now = Date.now();
  if (jwksCache.size && now - jwksLastFetched < JWKS_TTL_MS) {
    return jwksCache;
  }
  try {
    const response = await fetch(jwksUri);
    if (!response.ok) throw new Error(`JWKS fetch failed: ${response.status}`);
    const jwks = await response.json();
    jwksCache.clear();
    for (const key of jwks.keys || []) {
      if (key.kty === 'RSA' && key.kid && key.n && key.e) {
        jwksCache.set(key.kid, key);
      }
    }
    jwksLastFetched = now;
    return jwksCache;
  } catch (error) {
    console.error('[SSO] JWKS fetch error:', error.message);
    return jwksCache;
  }
}

/**
 * Verify an OIDC ID token against the provider's JWKS.
 * Returns the decoded payload or throws.
 */
export async function verifyIdToken(idToken) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('Malformed ID token.');

  let header;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch {
    throw new Error('Malformed ID token header.');
  }
  if (header.alg !== 'RS256') throw new Error('Unsupported ID token algorithm.');

  const discovery = await fetchDiscovery();
  const jwks = await fetchJwks(discovery.jwks_uri);
  const jwk = jwks.get(header.kid) || (jwks.size === 1 ? [...jwks.values()][0] : null);
  if (!jwk) throw new Error('No matching JWK found for token.');

  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  return jwt.verify(idToken, publicKey, {
    algorithms: ['RS256'],
    audience: SSO_CLIENT_ID,
    issuer: discovery.issuer,
    clockTolerance: 60,
  });
}

/**
 * Map OIDC claims to a Metabolic City user record.
 * Returns { user, created } where created indicates a new registration.
 */
export async function mapOidcClaimsToUser(claims) {
  const sub = claims.sub;
  const email = String(claims.email || '').toLowerCase().trim();
  const jurisdiction = String(
    claims[SSO_JURISDICTION_CLAIM] || claims.city || claims.cityCode || ''
  ).trim();
  const rawRoles = claims[SSO_ROLE_CLAIM];
  const roles = Array.isArray(rawRoles) ? rawRoles : String(rawRoles || '').split(/[,\s]+/).filter(Boolean);

  if (!sub) throw new Error('OIDC claim missing subject (sub).');
  if (!email) throw new Error('OIDC claim missing email.');
  if (!jurisdiction) throw new Error('OIDC claim missing jurisdiction/city.');

  let role = 'operator';
  for (const r of roles) {
    const mapped = roleMap[r.toLowerCase()];
    if (mapped) {
      role = mapped;
      break;
    }
  }

  // User.findOne normalizes email lookups to the encrypted emailHash.
  let user = await User.findOne({ email });
  if (!user && SSO_AUTO_REGISTER) {
    // SSO accounts have no usable password. Store a random hash so password
    // login cannot match.
    const randomPassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
    user = await User.create({
      name: String(claims.name || email.split('@')[0] || 'SSO User'),
      email,
      cityCode: jurisdiction,
      jurisdiction,
      role,
      organization: claims.organization || 'Municipal Corporation',
      active: true,
      password: randomPassword,
      staffId: String(claims.staffId || claims.employeeId || sub),
    });
    await AuditLog.create({
      actorId: user._id,
      action: 'SSO_AUTO_REGISTER',
      entityType: 'user',
      entityId: user._id.toString(),
      metadata: { ssoSub: sub, email, jurisdiction, role },
    });
    return { user, created: true };
  }

  if (!user) {
    throw new Error('No Metabolic City account found for this SSO identity. Contact your administrator.');
  }

  if (user.jurisdiction !== jurisdiction || user.role !== role) {
    await User.updateOne(user._id, { $set: { jurisdiction, role } });
    user.jurisdiction = jurisdiction;
    user.role = role;
  }

  return { user, created: false };
}

/**
 * Issue Metabolic City JWT session (access + refresh) for an SSO user.
 */
export async function issueMetabolicCitySession(res, user) {
  const { issueSession } = await import('../routes/auth.js');
  return issueSession(res, user);
}

/** SSO middleware: true when SSO is configured and enabled. */
export function ssoEnabled() {
  return SSO_ENABLED && Boolean(SSO_ISSUER && SSO_CLIENT_ID && SSO_REDIRECT_URI);
}

/** SSO config summary (for frontend to decide whether to show SSO button). */
export function getSsoConfig() {
  return {
    enabled: ssoEnabled(),
    issuer: SSO_ISSUER || null,
    redirectUri: SSO_REDIRECT_URI || null,
    autoRegister: SSO_AUTO_REGISTER,
    allowPasswordFallback: SSO_ALLOW_PASSWORD_FALLBACK,
    loginUrl: ssoEnabled() ? '/api/auth/sso/authorize' : null,
  };
}

export default {
  verifyIdToken,
  fetchDiscovery,
  mapOidcClaimsToUser,
  issueMetabolicCitySession,
  ssoEnabled,
  getSsoConfig,
  setPkce,
  getPkce,
  deletePkce,
};
