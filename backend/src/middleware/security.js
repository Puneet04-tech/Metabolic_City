/**
 * Request hardening shared by every API route.
 *
 * Express parses `?status[$ne]=x` into an object, and MongoDB treats such keys
 * as query operators. A handler that copies a query value straight into a
 * filter would then execute it. Rejecting operator-shaped input centrally
 * means a new route cannot reintroduce the hole by forgetting a validator.
 */
const FORBIDDEN_KEY = /^\$|\.|__proto__|constructor|prototype/i;

function containsUnsafeKeys(value, depth = 0) {
  if (depth > 6) return true;
  if (Array.isArray(value)) return value.some((item) => containsUnsafeKeys(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.keys(value).some(
      (key) => FORBIDDEN_KEY.test(key) || containsUnsafeKeys(value[key], depth + 1)
    );
  }
  return false;
}

/** 400 for `?a[$ne]=1`, `?a.b=1` and other operator-shaped query strings. */
export function rejectUnsafeQuery(req, res, next) {
  if (containsUnsafeKeys(req.query)) {
    return res.status(400).json({ message: 'Invalid query parameters.' });
  }
  return next();
}

function stripUnsafeKeys(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return false;
  let removed = false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEY.test(key)) {
      delete value[key];
      removed = true;
      continue;
    }
    const child = value[key];
    if (child && typeof child === 'object' && stripUnsafeKeys(child, depth + 1)) {
      removed = true;
      if (!Array.isArray(child) && Object.keys(child).length === 0) {
        delete value[key];
      }
    }
  }
  return removed;
}

/**
 * Removes `$`-prefixed and prototype keys from JSON bodies. Payloads are
 * written to MongoDB, so a `$set` or `__proto__` key must never survive the
 * trip from JSON to a document.
 */
export function stripUnsafeBodyKeys(req, res, next) {
  stripUnsafeKeys(req.body);
  return next();
}

/**
 * Only absolute http(s) links may be stored as evidence. A stored
 * `javascript:` or `data:` URL would become script execution the moment a
 * console renders it as a link or image.
 */
export function safeUrl(value, maxLength = 500) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().slice(0, maxLength);
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? trimmed : null;
  } catch {
    return null;
  }
}
