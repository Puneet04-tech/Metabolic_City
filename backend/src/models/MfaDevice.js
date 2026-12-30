/**
 * MFA device model — TOTP (RFC 6238) enrollment for municipal staff.
 *
 * Stores the TOTP secret (encrypted at rest), hashed backup codes, and
 * enrollment state per user.
 */

import mongoose from 'mongoose';
import { encryptField, decryptField } from '../utils/fieldEncryption.js';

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

mfaDeviceSchema.pre('save', function (next) {
  try {
    if (this.isModified('secret')) {
      this.secret = encryptField(this.secret);
    }
    next();
  } catch (error) {
    next(error);
  }
});

function decryptDeviceSecret(doc) {
  if (!doc || typeof doc.secret !== 'string') return;
  const plain = decryptField(doc.secret);
  if (plain !== null) doc.secret = plain;
}

mfaDeviceSchema.post('findOne', function (doc) {
  decryptDeviceSecret(doc);
});

mfaDeviceSchema.post('find', function (docs) {
  for (const doc of docs) decryptDeviceSecret(doc);
});

export const MfaDevice = mongoose.model('MfaDevice', mfaDeviceSchema);

export async function ensureMfaIndexes() {
  await MfaDevice.syncIndexes();
}
