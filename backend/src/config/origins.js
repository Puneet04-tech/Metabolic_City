/**
 * Single source of truth for browser origins allowed to call this service.
 *
 * CORS_ORIGINS is the operator-supplied allow-list. The other variables are
 * filled in by the hosting platform (Render exposes RENDER_EXTERNAL_URL) or by
 * our own deploy config, so a single-service deploy (backend + built frontend
 * on one host) never rejects its own frontend just because the dashboard list
 * was not updated. Both are needed: the SPA is served from this host, and new
 * Render URLs/custom domains would otherwise 403 the app's own assets.
 */

const rawOrigins = [
  process.env.CORS_ORIGINS,
  process.env.FRONTEND_URL,
  process.env.RENDER_EXTERNAL_URL,
  process.env.PUBLIC_URL,
]
  .filter(Boolean)
  .join(',')
  .split(',')
  .map((origin) => origin.trim().replace(/\/+$/, '').toLowerCase())
  .filter(Boolean);

export const allowedOrigins = [...new Set(rawOrigins)];

/**
 * True when the origin is on the allow-list, or when there is no origin at all
 * (curl, health checks, server-to-server calls never send one).
 */
export function isAllowedOrigin(origin) {
  if (!origin) return true;
  return allowedOrigins.includes(origin.trim().replace(/\/+$/, '').toLowerCase());
}

/**
 * True when the origin belongs to the host that received the request.
 * Compares host only, because behind Render/Cloudflare the forwarded protocol
 * can differ from the browser's, which would break a full-origin comparison.
 */
export function sameHost(origin, host) {
  if (!origin || !host) return false;
  try {
    return new URL(origin).host.toLowerCase() === String(host).toLowerCase();
  } catch {
    return false;
  }
}

/**
 * The emailed approval page is a plain HTML form opened from a mail client.
 * Some browsers send a null Origin for that POST when a privacy proxy or old
 * browser hides the sender. The one-time token in the URL is the credential,
 * so only that form post may use a null Origin.
 */
export function isApprovalFormPost(method, requestPath) {
  if (String(method).toUpperCase() !== 'POST') return false;
  return /^\/api\/v1\/approval\/[^/]+\/decide\/?$/.test(String(requestPath || ''));
}
