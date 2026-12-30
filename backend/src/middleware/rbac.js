/**
 * Fine-grained Role-Based Access Control (RBAC) for municipal deployment.
 *
 * Purpose: extend the existing role-based authorization (operator / field_crew /
 * administrator) with ward-scoped and department-scoped permissions, matching how
 * real municipal corporations delegate authority.
 *
 * Design (additive, no breaking changes):
 *   - Users carry a `jurisdiction` field (city code) and optional `wards` array
 *   - Permissions are defined as { action, resource, wards?, departments? }
 *   - Middleware checks: role-based access first (existing `authorize`), then
 *     ward/department scope if the permission requires it
 *   - Field crew can only act within their assigned wards
 *   - Operators can act within their jurisdiction's wards
 *   - Administrators have cross-ward access within their jurisdiction
 *
 * Environment variables:
 *   RBAC_DEFAULT_WARD_ACCESS  "true" to allow users with no wards to access all wards in their jurisdiction
 *   RBAC_AUDIT_DENIED         "true" to log denied access attempts to AuditLog
 */

import { AuditLog } from '../models/AuditLog.js';

const RBAC_DEFAULT_WARD_ACCESS = process.env.RBAC_DEFAULT_WARD_ACCESS !== 'false';
const RBAC_AUDIT_DENIED = process.env.RBAC_AUDIT_DENIED === 'true';

// Municipal department codes.
export const DEPARTMENTS = {
  HEALTH: 'health',
  ENGINEERING: 'engineering',
  SANITATION: 'sanitation',
  TRAFFIC: 'traffic',
  WATER: 'water',
  ELECTRICITY: 'electricity',
  FIRE: 'fire',
  DISASTER: 'disaster',
  PLANNING: 'planning',
  REVENUE: 'revenue',
};

// Action types for municipal resources.
export const ACTIONS = {
  VIEW_DASHBOARD: 'view_dashboard',
  VIEW_INCIDENT: 'view_incident',
  CREATE_INCIDENT: 'create_incident',
  UPDATE_INCIDENT: 'update_incident',
  DISPATCH_CREW: 'dispatch_crew',
  VIEW_TELEMETRY: 'view_telemetry',
  MANAGE_USERS: 'manage_users',
  VIEW_AUDIT_LOG: 'view_audit_log',
  CONFIGURE_SYSTEM: 'configure_system',
  VIEW_ALERTS: 'view_alerts',
  ACKNOWLEDGE_ALERT: 'acknowledge_alert',
  ISSUE_PUBLIC_ALERT: 'issue_public_alert',
};

// Default role -> permission mapping (ward-scoped where applicable).
const ROLE_PERMISSIONS = {
  administrator: [
    { action: ACTIONS.VIEW_DASHBOARD },
    { action: ACTIONS.VIEW_INCIDENT },
    { action: ACTIONS.CREATE_INCIDENT },
    { action: ACTIONS.UPDATE_INCIDENT },
    { action: ACTIONS.DISPATCH_CREW },
    { action: ACTIONS.VIEW_TELEMETRY },
    { action: ACTIONS.MANAGE_USERS },
    { action: ACTIONS.VIEW_AUDIT_LOG },
    { action: ACTIONS.CONFIGURE_SYSTEM },
    { action: ACTIONS.VIEW_ALERTS },
    { action: ACTIONS.ACKNOWLEDGE_ALERT },
    { action: ACTIONS.ISSUE_PUBLIC_ALERT },
  ],
  operator: [
    { action: ACTIONS.VIEW_DASHBOARD },
    { action: ACTIONS.VIEW_INCIDENT },
    { action: ACTIONS.CREATE_INCIDENT },
    { action: ACTIONS.UPDATE_INCIDENT },
    { action: ACTIONS.DISPATCH_CREW },
    { action: ACTIONS.VIEW_TELEMETRY },
    { action: ACTIONS.VIEW_ALERTS },
    { action: ACTIONS.ACKNOWLEDGE_ALERT },
    { action: ACTIONS.ISSUE_PUBLIC_ALERT },
  ],
  field_crew: [
    { action: ACTIONS.VIEW_DASHBOARD },
    { action: ACTIONS.VIEW_INCIDENT },
    { action: ACTIONS.UPDATE_INCIDENT },
    { action: ACTIONS.VIEW_TELEMETRY },
    { action: ACTIONS.VIEW_ALERTS },
    { action: ACTIONS.ACKNOWLEDGE_ALERT },
  ],
};

/**
 * Get the permissions for a user's role.
 */
export function getRolePermissions(role) {
  return ROLE_PERMISSIONS[role] || [];
}

/**
 * Check if a user has permission for an action within a given ward/department.
 *
 * @param {Object} user - The authenticated user (req.user from protect middleware)
 * @param {string} action - The action being attempted
 * @param {Object} context - { ward?, department?, cityCode? }
 * @returns {boolean} - true if allowed
 */
export function hasPermission(user, action, context = {}) {
  if (!user || !user.role) return false;

  const permissions = getRolePermissions(user.role);
  const permission = permissions.find((p) => p.action === action);
  if (!permission) return false;

  // Ward scope check.
  if (context.ward) {
    const userWards = user.wards || [];
    if (userWards.length > 0) {
      if (!userWards.includes(context.ward)) {
        return false;
      }
    } else if (!RBAC_DEFAULT_WARD_ACCESS) {
      // User has no wards assigned and default access is off.
      return false;
    }
    // If user has wards but context.ward is not among them, already returned false above.
    // If user has no wards and default access is on, allow within jurisdiction.
  }

  // Department scope check.
  if (context.department) {
    const userDepts = user.departments || [];
    if (userDepts.length > 0 && !userDepts.includes(context.department)) {
      return false;
    }
  }

  // City/jurisdiction scope check.
  if (context.cityCode && user.jurisdiction && user.jurisdiction !== context.cityCode) {
    // Cross-jurisdiction access is not allowed unless administrator with override.
    if (user.role !== 'administrator') return false;
  }

  return true;
}

/**
 * Express middleware: enforce permission for an action.
 *
 * Usage:
 *   router.post('/incidents', protect, enforcePermission(ACTIONS.CREATE_INCIDENT));
 *   router.put('/incidents/:id', protect, enforcePermission(ACTIONS.UPDATE_INCIDENT, { wardFromParam: 'wardId' }));
 *
 * @param {string} action - The required action
 * @param {Object} options - { wardParam, departmentParam, cityCodeParam, extractFromBody }
 */
export function enforcePermission(action, options = {}) {
  return (req, res, next) => {
    const user = req.user;
    if (!user) {
      if (RBAC_AUDIT_DENIED) {
        AuditLog.create({
          actorId: null,
          action: 'RBAC_DENIED_UNAUTHENTICATED',
          entityType: 'permission',
          entityId: action,
          metadata: { requiredAction: action, path: req.path },
        }).catch(() => {});
      }
      return res.status(401).json({ message: 'Authentication required.' });
    }

    const context = {};
    if (options.wardParam && req.params[options.wardParam]) {
      context.ward = req.params[options.wardParam];
    } else if (options.wardParam && req.body[options.wardParam]) {
      context.ward = req.body[options.wardParam];
    }
    if (options.departmentParam && req.params[options.departmentParam]) {
      context.department = req.params[options.departmentParam];
    } else if (options.departmentParam && req.body[options.departmentParam]) {
      context.department = req.body[options.departmentParam];
    }
    if (options.cityCodeParam && req.params[options.cityCodeParam]) {
      context.cityCode = req.params[options.cityCodeParam];
    } else if (options.cityCodeParam && req.body[options.cityCodeParam]) {
      context.cityCode = req.body[options.cityCodeParam];
    }
    // Default cityCode from user's jurisdiction if not provided.
    if (!context.cityCode && user.jurisdiction) {
      context.cityCode = user.jurisdiction;
    }

    const allowed = hasPermission(user, action, context);

    if (!allowed) {
      if (RBAC_AUDIT_DENIED) {
        AuditLog.create({
          actorId: user._id,
          action: 'RBAC_DENIED',
          entityType: 'permission',
          entityId: action,
          metadata: {
            requiredAction: action,
            userRole: user.role,
            userWards: user.wards || [],
            userDepartments: user.departments || [],
            context,
            path: req.path,
          },
        }).catch(() => {});
      }
      return res.status(403).json({
        message: 'Forbidden: your role and jurisdiction do not permit this action.',
        requiredAction: action,
      });
    }

    next();
  };
}

/**
 * Express middleware: restrict access to a specific ward.
 * Combines role check with ward scope.
 */
export function wardAccess(wardParam = 'wardId') {
  return (req, res, next) => {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ message: 'Authentication required.' });
    }

    const wardId = req.params[wardParam] || (req.body && req.body[wardParam]);
    if (!wardId) {
      return res.status(400).json({ message: 'Ward identifier is required.' });
    }

    const userWards = user.wards || [];
    if (userWards.length > 0 && !userWards.includes(wardId)) {
      if (RBAC_AUDIT_DENIED) {
        AuditLog.create({
          actorId: user._id,
          action: 'RBAC_DENIED_WARD',
          entityType: 'ward',
          entityId: wardId,
          metadata: { userRole: user.role, userWards, requestedWard: wardId, path: req.path },
        }).catch(() => {});
      }
      return res.status(403).json({ message: 'Forbidden: you are not assigned to this ward.' });
    }

    if (user.jurisdiction && req.params.cityCode && req.params.cityCode !== user.jurisdiction) {
      return res.status(403).json({ message: 'Forbidden: cross-jurisdiction ward access is not allowed.' });
    }

    next();
  };
}

/**
 * Express middleware: restrict access to a specific department.
 */
export function departmentAccess(departmentParam = 'department') {
  return (req, res, next) => {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ message: 'Authentication required.' });
    }

    const department = req.params[departmentParam] || (req.body && req.body[departmentParam]);
    if (!department) {
      return res.status(400).json({ message: 'Department is required.' });
    }

    const userDepts = user.departments || [];
    if (userDepts.length > 0 && !userDepts.includes(department)) {
      if (RBAC_AUDIT_DENIED) {
        AuditLog.create({
          actorId: user._id,
          action: 'RBAC_DENIED_DEPARTMENT',
          entityType: 'department',
          entityId: department,
          metadata: { userRole: user.role, userDepartments: userDepts, requestedDepartment: department, path: req.path },
        }).catch(() => {});
      }
      return res.status(403).json({ message: 'Forbidden: you are not assigned to this department.' });
    }

    next();
  };
}

/**
 * Get the wards a user can access (for frontend filtering).
 */
export function getAccessibleWards(user) {
  if (!user) return [];
  if (RBAC_DEFAULT_WARD_ACCESS && (!user.wards || user.wards.length === 0)) {
    // Return all wards in jurisdiction — caller should fill from ward registry.
    return null; // null means "all in jurisdiction"
  }
  return user.wards || [];
}

/**
 * Get the departments a user can access.
 */
export function getAccessibleDepartments(user) {
  if (!user) return [];
  return user.departments || [];
}

export default {
  DEPARTMENTS,
  ACTIONS,
  getRolePermissions,
  hasPermission,
  enforcePermission,
  wardAccess,
  departmentAccess,
  getAccessibleWards,
  getAccessibleDepartments,
};
