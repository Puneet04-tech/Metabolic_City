/**
 * TOTP (Time-Based One-Time Password) service per RFC 6238.
 *
 * Pure Node.js crypto implementation — no external dependencies.
 *
 * Functions:
 *   generateSecret() — base32 secret key
 *   generateUri(user, issuer) — otpauth:// URI for QR code enrollment
 *   generateToken(secret) — current 6-digit OTP
 *   verifyToken(secret, token, window) — verify OTP within time step window
 *   generateBackupCodes(count) — single-use backup codes
 *   hashBackupCode(code) — SHA-256 hash of a backup code for storage
 *   compareBackupCode(code, hash) — timing-safe compare
 */

import crypto from 'node:crypto';

// Base32 alphabet (RFC 4648).
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function toBase32(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function fromBase32(input) {
  let bits = 0;
  let value = 0;
  const output = [];
  for (const char of input.toUpperCase()) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) continue;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;

export function generateSecret() {
  const random = crypto.randomBytes(20);
  return toBase32(random);
}

function getCounter(time = Date.now()) {
  return Math.floor(time / 1000 / TOTP_STEP_SECONDS);
}

export function generateToken(secret, time = Date.now()) {
  const key = fromBase32(secret);
  const counter = getCounter(time);
  const counterBuffer = Buffer.alloc(8);
  for (let i = 7; i >= 0; i--) {
    counterBuffer[i] = counter & 0xff;
    counter = counter / 256;
  }

  const hmac = crypto.createHmac('sha1', key).update(counterBuffer).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const otp = (binary % 10 ** TOTP_DIGITS).toString().padStart(TOTP_DIGITS, '0');
  return otp;
}

export function verifyToken(secret, token, window = 1) {
  if (!secret || !token) return false;
  const current = getCounter();
  for (let offset = -window; offset <= window; offset++) {
    const expected = generateToken(secret, (current + offset) * TOTP_STEP_SECONDS * 1000);
    if (expected === token) return true;
  }
  return false;
}

export function generateUri(secret, user, issuer = 'Metabolic City Municipal') {
  const encodedUser = encodeURIComponent(user);
  const encodedSecret = encodeURIComponent(secret);
  return `otpauth://totp/${issuer}:${encodedUser}?secret=${encodedSecret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function generateBackupCodes(count = 8) {
  const codes = [];
  for (let i = 0; i < count; i++) {
    codes.push(crypto.randomBytes(4).toString('hex').toUpperCase());
  }
  return codes;
}

export function hashBackupCode(code) {
  return crypto.createHash('sha256').update(code).digest('hex');
}

export function compareBackupCode(code, hash) {
  const computed = hashBackupCode(code);
  return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(hash));
}

export default {
  generateSecret,
  generateToken,
  verifyToken,
  generateUri,
  generateBackupCodes,
  hashBackupCode,
  compareBackupCode,
};
