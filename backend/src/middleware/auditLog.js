import { AuditLog } from '../models/AuditLog.js';

export { AuditLog };

/**
 * Audit Logging Middleware
 * Logs all successful authenticated API calls for security and compliance.
 * The model (and its retention index) lives in models/AuditLog.js so there is
 * only one AuditLog schema in the process.
 */
export function auditLogMiddleware(req, res, next) {
  const originalSend = res.send;
  const startTime = Date.now();

  res.send = function (data) {
    const duration = Date.now() - startTime;

    // Only log successful requests (status < 400)
    if (res.statusCode < 400 && req.user) {
      // Determine entity type from path and params
      let entityType = 'api';
      let entityId = null;

      if (req.params.h3Index) {
        entityType = 'cell';
        entityId = req.params.h3Index;
      } else if (req.params.incidentId) {
        entityType = 'incident';
        entityId = req.params.incidentId;
      } else if (req.params.userId) {
        entityType = 'user';
        entityId = req.params.userId;
      } else if (req.path.includes('/analytics')) {
        entityType = 'analytics';
      } else if (req.path.includes('/spatial-cells')) {
        entityType = 'spatialCell';
      } else if (req.path.includes('/telemetry')) {
        entityType = 'telemetry';
      }

      const logData = {
        actorId: req.user._id,
        action: `${req.method} ${req.path}`,
        entityType,
        entityId,
        metadata: {
          method: req.method,
          path: req.path,
          statusCode: res.statusCode,
          duration: `${duration}ms`,
          userEmail: req.user.email,
          userRole: req.user.role,
          body: req.method !== 'GET' ? sanitizeBody(req.body) : undefined,
          ipAddress: req.ip,
          userAgent: req.get('user-agent'),
        },
      };

      // Log asynchronously (don't block response)
      AuditLog.create(logData).catch((err) => {
        console.error('[Audit Log] Failed to create log:', err.message);
      });
    }

    // Return the result: routes use `if (sendValidationError(...)) return;`,
    // which only stops when res.send/res.json hand the response back.
    return originalSend.call(this, data);
  };

  next();
}

/**
 * Sanitize request body to remove sensitive data.
 *
 * Walks nested objects too: a credential inside a nested payload is still a
 * credential, and the audit log is readable by administrators. The
 * registration code is included because it provisions staff accounts.
 */
const SENSITIVE_FIELDS = new Set([
  'password',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'apikey',
  'invitecode',
  'creditcard',
  'authorization',
  'cookie',
]);

function sanitizeBody(body, depth = 0) {
  if (!body || typeof body !== 'object' || depth > 4) return body;
  if (Array.isArray(body)) {
    return body.slice(0, 20).map((item) => sanitizeBody(item, depth + 1));
  }

  const sanitized = {};
  for (const [key, value] of Object.entries(body)) {
    if (SENSITIVE_FIELDS.has(key.toLowerCase().replace(/[_-]/g, ''))) {
      sanitized[key] = '[REDACTED]';
      continue;
    }
    sanitized[key] = sanitizeBody(value, depth + 1);
  }
  return sanitized;
}

/**
 * Get audit logs for a user
 */
export async function getUserAuditLogs(userId, limit = 100) {
  return AuditLog.find({ actorId: userId }).sort({ createdAt: -1 }).limit(limit);
}

/**
 * Get audit logs for a specific action
 */
export async function getActionAuditLogs(action, limit = 100) {
  return AuditLog.find({ action }).sort({ createdAt: -1 }).limit(limit);
}

/**
 * Get recent audit logs (for admin monitoring)
 */
export async function getRecentAuditLogs(hours = 24, limit = 1000) {
  const cutoff = new Date(Date.now() - hours * 60 * 60 * 1000);
  return AuditLog.find({ createdAt: { $gte: cutoff } }).sort({ createdAt: -1 }).limit(limit);
}
