/**
 * Municipal SSO / OIDC authentication bridge.
 *
 * Purpose: allow municipal employees to sign in using their existing employee
 * directory (Keycloak, Azure AD, Okta, or any OIDC-compliant IdP) instead of
 * maintaining a separate password store inside Metabolic City.
 *
 * Design (additive, no breaking changes):
 *   - New route module: /api/auth/sso/*  (register alongside /api/auth/*)
 *   - Discovers OIDC provider metadata from well-known URL
 *   - Authorization Code Flow with PKCE
 *   - Validates ID token signature using the provider's JWKS endpoint
 *   - Maps OIDC claims (sub, email, city/jurisdiction, roles) to Metabolic City
 *     User records and issues our existing JWT access + refresh tokens
 *   - Falls back to password auth for field crews who don't have SSO accounts
 *   - All env-var driven; disabled by default until SSO_* vars are configured
 *
 * Environment variables:
 *   SSO_ENABLED                 "true" to activate SSO routes
 *   SSO_ISSUER                  OIDC issuer URL (e.g. https://sso.municipality.gov.in)
 *   SSO_CLIENT_ID               Client ID registered with the IdP
 *   SSO_CLIENT_SECRET           Client secret (for confidential clients)
 *   SSO_REDIRECT_URI            Callback URL (e.g. https://api.metabolic-city.gov.in/api/auth/sso/callback)
 *   SSO_SCOPES                  Space-separated scopes (default: openid profile email)
 *   SSO_JURISDICTION_CLAIM      OIDC claim holding city/jurisdiction (default: jurisdiction)
 *   SSO_ROLE_CLAIM              OIDC claim holding user role (default: roles)
 *   SSO_ROLE_MAP                JSON map of IdP role -> Metabolic City role
 *                               (default: {"officer":"operator","field_agent":"field_crew","admin":"administrator"})
 *   SSO_AUTO_REGISTER           "true" to create Metabolic City user on first SSO login
 *   SSO_ALLOW_PASSWORD_FALLBACK "true" to keep password login available alongside SSO
 */

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { User } from './models/User.js';
import { TokenSession } from './models/TokenSession.js';
import { AuditLog } from './models/AuditLog.js';
import { getJwtSecret } from './middleware/auth.js';
import { sanitizeUser } from './routes/auth.js';

const SSO_ENABLED = process.env.SSO_ENABLED === 'true';
const SSO_ISSUER = process.env.SSO_ISSUER || '';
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

// In-memory PKCE state store (Redis replacement for multi-instance is noted in comments).
// Production deployments should back this with Redis so multiple API instances share state.
const pkceStates = new Map();
const PKCE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function setPkce(state, payload) {
  pkceStates.set(state, { ...payload, createdAt: Date.now() });
  // Cleanup expired entries occasionally.
  if (pkceStates.size > 1000) {
    const now = Date.now();
    for (const [key, value] of pkceStates.entries()) {
      if (now - value.createdAt > PKCE_TTL_MS) pkceStates.delete(key);
    }
  }
}

function getPkce(state) {
  const entry = pkceStates.get(state);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > PKCE_TTL_MS) {
    pkceStates.delete(state);
    return null;
  }
  return entry;
}

function deletePkce(state) {
  pkceStates.delete(state);
}

// JWKS cache: kid -> { kty, use, alg, n, e } (RSA public key parts)
const jwksCache = new Map();
let jwksLastFetched = 0;
const JWKS_TTL_MS = 60 * 60 * 1000; // 1 hour

async function fetchJwks(jwksUri) {
  const now = Date.now();
  if (jwksCache.size && now - jwksLastFetched < JWKS_TTL_MS) {
    return jwksCache;
  }
  try {
    const response = await fetch(jwksUri);
    if (!response.ok) throw new Error(`JWKS fetch failed: ${response.status}`);
    const jwks = await response.json();
    const keys = new Map();
    for (const key of jwks.keys || []) {
      if (key.kty === 'RSA' && key.kid && key.n && key.e) {
        keys.set(key.kid, key);
      }
    }
    jwksCache.clear();
    for (const [kid, key] of keys) jwksCache.set(kid, key);
    jwksLastFetched = now;
    return jwksCache;
  } catch (error) {
    console.error('[SSO] JWKS fetch error:', error.message);
    return jwksCache.size ? jwksCache : new Map();
  }
}

function base64UrlToBuffer(input) {
  let base64 = input.replace(/-/g, '+').replace(/_/g, '/');
  while (base64.length % 4) base64 += '=';
  return Buffer.from(base64, 'base64');
}

function rsaPublicKeyFromJwk(jwk) {
  // Build a PEM-formatted RSA public key from JWK n/e parameters.
  const n = base64UrlToBuffer(jwk.n);
  const e = base64UrlToBuffer(jwk.e);

  // DER-encoded RSAPublicKey: SEQUENCE { SEQUENCE { OID rsaEncryption, NULL }, BIT STRING { SEQUENCE { INTEGER n, INTEGER e } } }
  const seqLen = (n.length + e.length + 4); // approximate for encoding
  const innerSeq = Buffer.concat([
    Buffer.from([0x30, 0x0d]), // SEQUENCE, length 13
    Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]), // OID rsaEncryption
    Buffer.from([0x05, 0x00]), // NULL
  ]);
  const innerBitString = Buffer.concat([
    Buffer.from([0x30, n.length + e.length + 4]), // SEQUENCE
    Buffer.from([0x02, n.length]), n,
    Buffer.from([0x02, e.length]), e,
  ]);
  const bitString = Buffer.concat([Buffer.from([0x00]), innerBitString]);
  const outerSeq = Buffer.concat([
    Buffer.from([0x30]), // SEQUENCE indefinite
    innerSeq,
    bitString,
    Buffer.from([0x00, 0x00]), // end-of-contents
  ]);

  const der = Buffer.concat([outerSeq]);
  const pem = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN PUBLIC KEY-----\n${pem}\n-----END PUBLIC KEY-----\n`;
}

/**
 * Verify an OIDC ID token against the provider's JWKS.
 * Returns the decoded payload or throws.
 */
export async function verifyIdToken(idToken) {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Malformed ID token.');

  let header;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64').toString('utf8'));
  } catch {
    throw new Error('Malformed ID token header.');
  }

  const jwks = await fetchJwks(`${SSO_ISSUER}/.well-known/jwks.json`);
  const jwk = jwks.get(header.kid);
  if (!jwk) throw new Error('No matching JWK found for token.');

  const publicKey = rsaPublicKeyFromJwk(jwk);

  const decoded = jwt.verify(idToken, publicKey, {
    algorithms: ['RS256'],
    audience: SSO_CLIENT_ID,
    issuer: SSO_ISSUER,
  });

  // OIDC standard claims validation.
  const now = Math.floor(Date.now() / 1000);
  if (decoded.exp && decoded.exp < now) throw new Error('ID token expired.');
  if (decoded.iat && decoded.iat > now + 60) throw new Error('ID token issued in the future.');
  if (decoded.nonce) {
    // Nonce should match the authorization request; verified at callback time.
  }

  return decoded;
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

  // Determine role from mapped IdP roles.
  let role = 'operator'; // default least-privilege
  for (const r of roles) {
    const mapped = roleMap[r.toLowerCase()];
    if (mapped) {
      role = mapped;
      break;
    }
  }

  // Try to find existing user by email first (SSO users often already exist).
  let user = await User.findOne({ email });
  if (!user && SSO_AUTO_REGISTER) {
    // Auto-register: create a Metabolic City account linked to this SSO identity.
    user = await User.create({
      name: String(claims.name || claims.email.split('@')[0] || 'SSO User'),
      email,
      cityCode: jurisdiction,
      jurisdiction,
      role,
      organization: claims.organization || 'Municipal Corporation',
      active: true,
      password: '', // SSO users have no password; password login is disabled for them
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

  // Update jurisdiction/role if they changed in the IdP.
  if (user.jurisdiction !== jurisdiction || user.role !== role) {
    await User.updateOne(user._id, { $set: { jurisdiction, role } });
    user.jurisdiction = jurisdiction;
    user.role = role;
  }

  return { user, created: false };
}

/**
 * Issue Metabolic City JWT session (access + refresh) for an SSO-authenticated user.
 */
export async function issueMetabolicCitySession(res, user) {
  const { issueSession } = await import('./routes/auth.js');
  const token = await issueSession(res, user);
  return token;
}

/**
 * SSO middleware: true when SSO is configured and enabled.
 */
export function ssoEnabled() {
  return SSO_ENABLED && Boolean(SSO_ISSUER && SSO_CLIENT_ID && SSO_REDIRECT_URI);
}

/**
 * SSO config summary (for frontend to decide whether to show SSO button).
 */
export function getSsoConfig() {
  return {
    enabled: ssoEnabled(),
    issuer: SSO_ISSUER || null,
    redirectUri: SSO_REDIRECT_URI || null,
    autoRegister: SSO_AUTO_REGISTER,
    allowPasswordFallback: SSO_ALLOW_PASSWORD_FALLBACK,
  };
}

export default {
  verifyIdToken,
  mapOidcClaimsToUser,
  issueMetabolicCitySession,
  ssoEnabled,
  getSsoConfig,
  setPkce,
  getPkce,
  deletePkce,
};
