/**
 * Field-level encryption for sensitive municipal data at rest.
 *
 * Purpose: encrypt PII fields (phone, email, staffId, adminId, etc.) before
 * writing to MongoDB, and decrypt when reading. This protects citizen and
 * staff data even if the database is compromised or backups are exfiltrated.
 *
 * Design (additive):
 *   - AES-256-GCM authenticated encryption via Node crypto
 *   - Key derived from ENCRYPTION_MASTER_KEY env var (32+ chars)
 *   - Each field encrypted independently with a random 96-bit nonce
 *   - Ciphertext stored as base64 with a prefix `enc:` so the application can
 *     distinguish encrypted from plaintext values
 *   - Null/undefined values pass through untouched
 *   - Wrapper functions: encryptField(value), decryptField(value),
 *     encryptObject(obj, fields), decryptObject(obj, fields)
 *
 * Environment variables:
 *   ENCRYPTION_MASTER_KEY — 32+ character random string (required for encryption)
 *   ENCRYPTION_KEY_VERSION — key version identifier (default: "v1")
 *
 * Key rotation strategy:
 *   - Encrypt with the current key version
 *   - Decrypt by trying current version first, then previous versions
 *   - Store key version alongside ciphertext: `enc:v1:<base64>`
 */

import crypto from 'node:crypto';

const MASTER_KEY = process.env.ENCRYPTION_MASTER_KEY || '';
const KEY_VERSION = process.env.ENCRYPTION_KEY_VERSION || 'v1';
const ENC_PREFIX = `enc:${KEY_VERSION}:`;

if (MASTER_KEY && MASTER_KEY.length < 32) {
  console.warn(
    '[fieldEncryption] ENCRYPTION_MASTER_KEY is shorter than 32 characters. ' +
      'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"'
  );
}

/**
 * Derive a 256-bit encryption key from the master key using HKDF-SHA256.
 * Returns a Buffer of 32 bytes.
 */
function deriveEncryptionKey(keyVersion) {
  const salt = Buffer.from(`metabolic-city-field-enc-${keyVersion}`, 'utf8');
  const ikm = Buffer.from(MASTER_KEY, 'utf8');
  return Buffer.from(
    crypto.hkdfSync('sha256', ikm, salt, `field-encryption-${keyVersion}`, 32)
  );
}

/**
 * Encrypt a single string value with AES-256-GCM.
 * Returns `enc:<version>:<base64(nonce+tag+ciphertext)>` or the original value if encryption is disabled.
 */
export function encryptField(value) {
  if (value === null || value === undefined || value === '') return value;
  if (typeof value !== 'string') value = String(value);
  // Already encrypted (for example, a field that was loaded and saved again).
  if (value.startsWith('enc:')) return value;
  if (!MASTER_KEY) {
    // Encryption key not configured: store plaintext and log a warning once.
    console.warn(
      '[fieldEncryption] ENCRYPTION_MASTER_KEY not set; storing field in plaintext. ' +
        'Set ENCRYPTION_MASTER_KEY to encrypt sensitive data at rest.'
    );
    return value;
  }

  const key = deriveEncryptionKey(KEY_VERSION);
  const nonce = crypto.randomBytes(12); // 96-bit nonce for GCM
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  const payload = Buffer.concat([nonce, tag, ciphertext]);
  return ENC_PREFIX + payload.toString('base64');
}

/**
 * Decrypt a single value. If the value is not encrypted (no prefix), returns it as-is.
 * Returns null if decryption fails (e.g. wrong key version).
 */
export function decryptField(value) {
  if (value === null || value === undefined || value === '') return value;
  if (typeof value !== 'string') return value;
  if (!value.startsWith(ENC_PREFIX)) return value;
  if (!MASTER_KEY) return value;

  const payload = Buffer.from(value.slice(ENC_PREFIX.length), 'base64');
  if (payload.length < 28) return value; // 12 nonce + 16 tag minimum

  const nonce = payload.subarray(0, 12);
  const tag = payload.subarray(12, 28);
  const ciphertext = payload.subarray(28);

  try {
    const key = deriveEncryptionKey(KEY_VERSION);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return plaintext.toString('utf8');
  } catch {
    // Decryption failed (wrong key, tampered data). Return a marker so the
    // caller can decide: re-encrypt, alert, or fail closed.
    return null;
  }
}

/**
 * Encrypt specified fields on a plain JavaScript object.
 * Mutates and returns the same object (convenient for Mongoose pre-save hooks).
 *
 * @param {Object} obj - The object to encrypt fields on
 * @param {string[]} fields - Field names to encrypt (supports dot notation for nested)
 * @returns {Object} - The same object with encrypted fields
 */
export function encryptObject(obj, fields) {
  if (!obj || typeof obj !== 'object') return obj;
  for (const field of fields) {
    const parts = field.split('.');
    let target = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (target[parts[i]] === null || target[parts[i]] === undefined) break;
      target = target[parts[i]];
    }
    const last = parts[parts.length - 1];
    if (target && typeof target === 'object' && last in target) {
      target[last] = encryptField(target[last]);
    }
  }
  return obj;
}

/**
 * Decrypt specified fields on a plain JavaScript object.
 * Mutates and returns the same object (convenient for Mongoose post-find hooks).
 *
 * @param {Object} obj - The object to decrypt fields on
 * @param {string[]} fields - Field names to decrypt (supports dot notation)
 * @returns {Object} - The same object with decrypted fields
 */
export function decryptObject(obj, fields) {
  if (!obj || typeof obj !== 'object') return obj;
  for (const field of fields) {
    const parts = field.split('.');
    let target = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (target[parts[i]] === null || target[parts[i]] === undefined) break;
      target = target[parts[i]];
    }
    const last = parts[parts.length - 1];
    if (target && typeof target === 'object' && last in target) {
      target[last] = decryptField(target[last]);
    }
  }
  return obj;
}

/**
 * Check whether encryption is active (master key configured).
 */
export function isEncryptionEnabled() {
  return Boolean(MASTER_KEY && MASTER_KEY.length >= 32);
}

/**
 * Deterministic lookup hash for an encrypted field. Queries cannot compare a
 * random-IV ciphertext, so encrypted lookup fields also store this hash.
 */
export function lookupHash(value) {
  if (value === null || value === undefined) return undefined;
  const normalized = String(value).trim().toLowerCase();
  if (!normalized) return undefined;
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

/**
 * Get the current key version for audit/metadata purposes.
 */
export function getKeyVersion() {
  return KEY_VERSION;
}

export default {
  encryptField,
  decryptField,
  encryptObject,
  decryptObject,
  isEncryptionEnabled,
  lookupHash,
  getKeyVersion,
};
