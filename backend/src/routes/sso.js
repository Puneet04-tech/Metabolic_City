/**
 * Municipal SSO / OIDC routes.
 *
 * Endpoints (all additive, mounted under /api/auth/sso):
 *   GET  /api/auth/sso/config       — returns SSO config for frontend (enabled, issuer, etc.)
 *   GET  /api/auth/sso/authorize    — redirects user to OIDC IdP authorization endpoint
 *   GET  /api/auth/sso/callback     — OIDC callback, validates ID token, issues Metabolic City JWT
 *   GET  /api/auth/sso/logout       — logs out user and redirects to IdP end-session endpoint
 *
 * Disabled unless SSO_ENABLED=true and SSO_ISSUER/SSO_CLIENT_ID/SSO_REDIRECT_URI are set.
 */

import express from 'express';
import crypto from 'node:crypto';
import {
  verifyIdToken,
  mapOidcClaimsToUser,
  issueMetabolicCitySession,
  ssoEnabled,
  getSsoConfig,
  setPkce,
  getPkce,
  deletePkce,
} from '../middleware/sso.js';
import { AuditLog } from '../models/AuditLog.js';

const router = express.Router();

// Guard: if SSO is not configured, all routes return 503.
function requireSso(req, res, next) {
  if (!ssoEnabled()) {
    return res.status(503).json({ message: 'SSO is not configured for this deployment.' });
  }
  next();
}

const CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes for authorization codes
const authCodes = new Map();

// GET /api/auth/sso/config
router.get('/config', (req, res) => {
  return res.json(getSsoConfig());
});

// GET /api/auth/sso/authorize
router.get('/authorize', requireSso, async (req, res) => {
  try {
    const state = crypto.randomBytes(16).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    setPkce(state, {
      codeVerifier,
      nonce: crypto.randomBytes(16).toString('hex'),
      redirectUri: req.query.redirect_uri || '/dashboard',
    });

    const params = new URLSearchParams({
      client_id: process.env.SSO_CLIENT_ID,
      redirect_uri: process.env.SSO_REDIRECT_URI,
      response_type: 'code',
      scope: process.env.SSO_SCOPES || 'openid profile email',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      nonce: crypto.randomBytes(16).toString('hex'),
    });

    const authorizeUrl = `${process.env.SSO_ISSUER}/protocol/openid-connect/auth?${params.toString()}`;
    return res.redirect(authorizeUrl);
  } catch (error) {
    console.error('[SSO] authorize error:', error.message);
    return res.status(500).json({ message: 'SSO authorization failed.' });
  }
});

// GET /api/auth/sso/callback
router.get('/callback', requireSso, async (req, res) => {
  try {
    const { code, state, error: oidcError, error_description: oidcErrorDesc } = req.query;

    if (oidcError) {
      console.error('[SSO] IdP error:', oidcError, oidcErrorDesc);
      return res.redirect(`/sso-error?error=${encodeURIComponent(oidcError || 'idp_error')}`);
    }

    if (!code || !state) {
      return res.redirect('/sso-error?error=missing_code_or_state');
    }

    const pkce = getPkce(state);
    if (!pkce) {
      return res.redirect('/sso-error?error=invalid_or_expired_state');
    }

    // Exchange authorization code for tokens at the IdP token endpoint.
    const tokenParams = new URLSearchParams({
      client_id: process.env.SSO_CLIENT_ID,
      client_secret: process.env.SSO_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code,
      redirect_uri: process.env.SSO_REDIRECT_URI,
      code_verifier: pkce.codeVerifier,
    });

    let tokenResponse;
    try {
      tokenResponse = await fetch(`${process.env.SSO_ISSUER}/protocol/openid-connect/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenParams.toString(),
      });
    } catch (fetchError) {
      console.error('[SSO] token endpoint fetch error:', fetchError.message);
      return res.redirect('/sso-error?error=token_endpoint_unreachable');
    }

    if (!tokenResponse.ok) {
      const errorBody = await tokenResponse.text().catch(() => '');
      console.error('[SSO] token exchange failed:', tokenResponse.status, errorBody);
      return res.redirect('/sso-error?error=token_exchange_failed');
    }

    const tokens = await tokenResponse.json();
    const idToken = tokens.id_token;
    if (!idToken) {
      return res.redirect('/sso-error?error=no_id_token');
    }

    // Verify ID token signature and claims.
    let claims;
    try {
      claims = await verifyIdToken(idToken);
    } catch (verifyError) {
      console.error('[SSO] ID token verification failed:', verifyError.message);
      return res.redirect('/sso-error?error=id_token_invalid');
    }

    // Map OIDC claims to a Metabolic City user.
    let userResult;
    try {
      userResult = await mapOidcClaimsToUser(claims);
    } catch (mapError) {
      console.error('[SSO] user mapping failed:', mapError.message);
      return res.redirect(`/sso-error?error=${encodeURIComponent(mapError.message)}`);
    }

    const { user, created } = userResult;

    // Issue Metabolic City JWT session (access + refresh cookie).
    try {
      const token = await issueMetabolicCitySession(res, user);

      await AuditLog.create({
        actorId: user._id,
        action: created ? 'SSO_LOGIN_REGISTER' : 'SSO_LOGIN',
        entityType: 'user',
        entityId: user._id.toString(),
        metadata: { ssoSub: claims.sub, email: user.email, jurisdiction: user.jurisdiction, role: user.role },
      });

      deletePkce(state);

      const redirectTo = pkce.redirectUri || '/dashboard';
      const tokenParam = encodeURIComponent(token);
      return res.redirect(`${redirectTo}?token=${tokenParam}&created=${created}`);
    } catch (sessionError) {
      console.error('[SSO] session issue failed:', sessionError.message);
      return res.redirect('/sso-error?error=session_issue_failed');
    }
  } catch (error) {
    console.error('[SSO] callback unexpected error:', error.message);
    return res.redirect('/sso-error?error=unexpected_error');
  }
});

// GET /api/auth/sso/logout
router.get('/logout', requireSso, async (req, res) => {
  try {
    // Revoke the Metabolic City refresh session if a cookie is present.
    const refreshCookie = (req.headers.cookie || '').split(';').map((p) => p.trim());
    const refreshValue = refreshCookie.find((p) => p.startsWith('metabolic_city_refresh='));
    if (refreshValue) {
      const refreshToken = decodeURIComponent(refreshValue.slice('metabolic_city_refresh='.length));
      try {
        const { verifyToken } = await import('../middleware/auth.js');
        await verifyToken(refreshToken);
        const { default: jwt } = await import('jsonwebtoken');
        const decoded = jwt.decode(refreshToken);
        if (decoded?.jti) {
          await TokenSession.updateOne({ jti: decoded.jti }, { $set: { revokedAt: new Date() } });
        }
      } catch {
        // Ignore errors during logout cleanup.
      }
    }

    const idpLogout = `${process.env.SSO_ISSUER}/protocol/openid-connect/logout` +
      `?id_token_hint=${encodeURIComponent(req.query.id_token_hint || '')}` +
      `&post_logout_redirect_uri=${encodeURIComponent(process.env.SSO_REDIRECT_URI)}`;

    return res.redirect(idpLogout);
  } catch (error) {
    console.error('[SSO] logout error:', error.message);
    return res.status(500).json({ message: 'SSO logout failed.' });
  }
});

export default router;
