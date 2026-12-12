import { getCityCodeVariants, isSameCity } from '../services/cityConfig.js';
import { User } from '../models/User.js';

/**
 * One place for the "which municipality may this account see" rule. Every
 * route that scopes incidents, cells, alerts or analytics uses these helpers,
 * so the rule cannot drift between features.
 */

const ADMIN_ROLES = new Set(['admin', 'administrator']);

export function isAdmin(user) {
  return ADMIN_ROLES.has(user?.role);
}

/** Every code that names the user's city, or [] when the account has none. */
export function cityCodesFor(user) {
  if (isAdmin(user) || !user?.cityCode) return null;
  return getCityCodeVariants(user.cityCode);
}

/** Mongo query fragment that limits a collection to the user's city. */
export function cityScope(user) {
  const codes = cityCodesFor(user);
  return codes ? { cityCode: { $in: codes } } : {};
}

/**
 * True when a stored document may be read by this account. A document with no
 * city belongs to nobody in particular and stays visible.
 */
export function inScope(document, user) {
  if (!document?.cityCode) return true;
  if (isAdmin(user)) return true;
  if (!user?.cityCode) return false;
  return isSameCity(document.cityCode, user.cityCode);
}

/**
 * Audit entries name people and decisions. A municipal account sees its own
 * city's actors plus unattributed system entries that are not tied to another
 * city's incident or alert.
 */
export async function auditScope(user) {
  if (isAdmin(user) || !user?.cityCode) return {};
  // User.find is a project wrapper: it resolves to plain objects, so it takes
  // no query builder methods.
  const cityUsers = await User.find({
    cityCode: { $in: getCityCodeVariants(user.cityCode) },
  });
  return {
    $or: [
      { actorId: { $in: cityUsers.map((account) => account._id) } },
      { actorId: null, entityType: { $nin: ['incident', 'alert'] } },
    ],
  };
}
