/**
 * Municipal SSO / OIDC routes.
 *
 * Endpoints (mounted under /api/auth/sso):
 *   GET  /api/auth/sso/config       — returns SSO config for the frontend
 *   GET  /api/auth/sso/authorize    — redirects user to OIDC IdP authorization endpoint
 *   GET  /api/auth/sso/callback     — OIDC callback, validates ID token, issues session
 *   GET  /api/auth/sso/logout       — revokes session and redirects to IdP logout
 *
 * Disabled unless SSO_ENABLED=true and SSO_ISSUER/SSO_CLIENT_ID/SSO_REDIRECT_URI are set.
 */

import express from 'express';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import {
  verifyIdToken,
  fetchDiscovery,
  mapOidcClaimsToUser,
  issueMetabolicCitySession,
  ssoEnabled,
  getSsoConfig,
  setPkce,
  getPkce,
  deletePkce,
} from '../middleware/sso.js';
import { AuditLog } from '../models/AuditLog.js';
import { TokenSession } from '../models/TokenSession.js';
import { verifyToken } from '../middleware/auth.js';

const router = express.Router();

function requireSso(req, res, next) {
  if (!ssoEnabled()) {
    return res.status(503).json({ message: 'SSO is not configured for this deployment.' });
  }
  next();
}

function safeRedirectPath(value, fallback = '/sso-callback') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return fallback;
  return trimmed;
}

// GET /api/auth/sso/config
router.get('/config', (req, res) => {
  return res.json(getSsoConfig());
});

// GET /api/auth/sso/authorize
router.get('/authorize', requireSso, async (req, res) => {
  try {
    const discovery = await fetchDiscovery();
    if (!discovery.authorization_endpoint) {
      return res.status(503).json({ message: 'SSO provider has no authorization endpoint.' });
    }

    const state = crypto.randomBytes(16).toString('hex');
    const nonce = crypto.randomBytes(16).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    setPkce(state, {
      codeVerifier,
      nonce,
      redirectUri: safeRedirectPath(req.query.redirect_uri),
    });

    const params = new URLSearchParams({
      client_id: process.env.SSO_CLIENT_ID,
      redirect_uri: process.env.SSO_REDIRECT_URI,
      response_type: 'code',
      scope: process.env.SSO_SCOPES || 'openid profile email',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      nonce,
    });

    return res.redirect(`${discovery.authorization_endpoint}?${params.toString()}`);
  } catch (error) {
    console.error('[SSO] authorize error:', error.message);
    return res.status(500).json({ message: 'SSO authorization failed.' });
  }
});

// GET /api/auth/sso/callback
router.get('/callback', requireSso, async (req, res) => {
  try {
    const { code, state, error: oidcError } = req.query;

    if (oidcError) {
      return res.redirect(`/login?ssoError=${encodeURIComponent(String(oidcError))}`);
    }
    if (!code || !state) {
      return res.redirect('/login?ssoError=missing_code_or_state');
    }

    const pkce = getPkce(String(state));
    if (!pkce) {
      return res.redirect('/login?ssoError=invalid_or_expired_state');
    }

    const discovery = await fetchDiscovery();
    if (!discovery.token_endpoint) {
      deletePkce(String(state));
      return res.redirect('/login?ssoError=missing_token_endpoint');
    }

    const tokenParams = new URLSearchParams({
      client_id: process.env.SSO_CLIENT_ID,
      client_secret: process.env.SSO_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code: String(code),
      redirect_uri: process.env.SSO_REDIRECT_URI,
      code_verifier: pkce.codeVerifier,
    });

    let tokenResponse;
    try {
      tokenResponse = await fetch(discovery.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenParams.toString(),
      });
    } catch (fetchError) {
      console.error('[SSO] token endpoint fetch error:', fetchError.message);
      deletePkce(String(state));
      return res.redirect('/login?ssoError=token_endpoint_unreachable');
    }

    if (!tokenResponse.ok) {
      console.error('[SSO] token exchange failed:', tokenResponse.status);
      deletePkce(String(state));
      return res.redirect('/login?ssoError=token_exchange_failed');
    }

    const tokens = await tokenResponse.json();
    if (!tokens.id_token) {
      deletePkce(String(state));
      return res.redirect('/login?ssoError=no_id_token');
    }

    let claims;
    try {
      claims = await verifyIdToken(tokens.id_token);
      if (pkce.nonce && claims.nonce && claims.nonce !== pkce.nonce) {
        throw new Error('ID token nonce does not match the authorization request.');
      }
    } catch (verifyError) {
      console.error('[SSO] ID token verification failed:', verifyError.message);
      deletePkce(String(state));
      return res.redirect('/login?ssoError=id_token_invalid');
    }

    let userResult;
    try {
      userResult = await mapOidcClaimsToUser(claims);
    } catch (mapError) {
      console.error('[SSO] user mapping failed:', mapError.message);
      deletePkce(String(state));
      return res.redirect(`/login?ssoError=${encodeURIComponent(mapError.message)}`);
    }

    const { user, created } = userResult;

    try {
      const token = await issueMetabolicCitySession(res, user);

      await AuditLog.create({
        actorId: user._id,
        action: created ? 'SSO_LOGIN_REGISTER' : 'SSO_LOGIN',
        entityType: 'user',
        entityId: user._id.toString(),
        metadata: { ssoSub: claims.sub, jurisdiction: user.jurisdiction, role: user.role },
      });

      deletePkce(String(state));

      const redirectTo = safeRedirectPath(pkce.redirectUri);
      const separator = redirectTo.includes('?') ? '&' : '?';
      return res.redirect(`${redirectTo}${separator}token=${encodeURIComponent(token)}&created=${created}`);
    } catch (sessionError) {
      console.error('[SSO] session issue failed:', sessionError.message);
      deletePkce(String(state));
      return res.redirect('/login?ssoError=session_issue_failed');
    }
  } catch (error) {
    console.error('[SSO] callback unexpected error:', error.message);
    return res.redirect('/login?ssoError=unexpected_error');
  }
});

// GET /api/auth/sso/logout
router.get('/logout', requireSso, async (req, res) => {
  try {
    const refreshCookie = (req.headers.cookie || '').split(';').map((p) => p.trim());
    const refreshValue = refreshCookie.find((p) => p.startsWith('metabolic_city_refresh='));
    if (refreshValue) {
      const refreshToken = decodeURIComponent(refreshValue.slice('metabolic_city_refresh='.length));
      try {
        await verifyToken(refreshToken);
        const decoded = jwt.decode(refreshToken);
        if (decoded?.jti) {
          await TokenSession.updateOne({ jti: decoded.jti }, { $set: { revokedAt: new Date() } });
        }
      } catch {
        // Ignore errors during logout cleanup.
      }
    }

    const discovery = await fetchDiscovery().catch(() => null);
    const logoutEndpoint = discovery?.end_session_endpoint;
    if (!logoutEndpoint) {
      return res.redirect('/login');
    }
    const idpLogout = `${logoutEndpoint}` +
      `?id_token_hint=${encodeURIComponent(req.query.id_token_hint || '')}` +
      `&post_logout_redirect_uri=${encodeURIComponent(process.env.SSO_REDIRECT_URI)}`;

    return res.redirect(idpLogout);
  } catch (error) {
    console.error('[SSO] logout error:', error.message);
    return res.status(500).json({ message: 'SSO logout failed.' });
  }
});

export default router;
