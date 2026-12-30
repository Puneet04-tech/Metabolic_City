/**
 * MFA device model — TOTP (RFC 6238) enrollment for municipal staff.
 *
 * Stores the TOTP secret, backup codes, and enrollment state per user.
 * Used to enforce multi-factor authentication for administrator and
 * dispatch-sensitive roles (operator who can dispatch crews).
 *
 * Fields:
 *   userId        — reference to User (unique)
 *   secret        — base32-encoded TOTP secret (encrypted at rest)
 *   enabled       — whether MFA is actively required for this user
 *   enrolledAt    — timestamp when MFA was enrolled
 *   backupCodes   — array of 8 single-use backup codes (hashed)
 *   lastVerifiedAt — last successful MFA verification timestamp
 */

import mongoose from 'mongoose';

const mfaDeviceSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
    },
    secret: {
      type: String,
      required: true,
    },
    enabled: {
      type: Boolean,
      default: false,
    },
    enrolledAt: {
      type: Date,
      default: null,
    },
    lastVerifiedAt: {
      type: Date,
      default: null,
    },
    backupCodes: {
      type: [String],
      default: [],
    },
  },
  { timestamps: true }
);

mfaDeviceSchema.index({ userId: 1 }, { unique: true });

export const MfaDevice = mongoose.model('MfaDevice', mfaDeviceSchema);

export async function ensureMfaIndexes() {
  await MfaDevice.syncIndexes();
}
