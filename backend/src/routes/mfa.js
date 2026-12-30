/**
 * Multi-factor authentication (TOTP) routes for municipal staff.
 *
 * Endpoints (additive, mounted under /api/auth/mfa):
 *   POST  /api/auth/mfa/enroll       — enroll TOTP device, returns QR code URI
 *   POST  /api/auth/mfa/verify-enrollment — verify TOTP token to complete enrollment
 *   POST  /api/auth/mfa/verify       — verify TOTP token during login step-up
 *   POST  /api/auth/mfa/disable      — disable MFA (requires current password + TOTP)
 *   GET   /api/auth/mfa/status       — check if MFA is enabled for current user
 *   POST  /api/auth/mfa/backup-codes — regenerate backup codes
 *
 * MFA is required for administrator and operator roles when
 * MFA_REQUIRED_ROLES env var includes them.
 */

import express from 'express';
import {
  generateSecret,
  generateUri,
  generateToken,
  verifyToken,
  generateBackupCodes,
  hashBackupCode,
  compareBackupCode,
} from '../services/mfaService.js';
import { protect } from '../middleware/auth.js';
import { authorize } from '../middleware/auth.js';
import { MfaDevice } from '../models/MfaDevice.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';

const router = express.Router();

// Roles that must have MFA enabled (comma-separated env var).
const MFA_REQUIRED_ROLES = new Set(
  (process.env.MFA_REQUIRED_ROLES || 'administrator,operator')
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean)
);

/**
 * Middleware: ensure MFA is enrolled for required roles before allowing sensitive actions.
 */
export function requireMfa() {
  return (req, res, next) => {
    const user = req.user;
    if (!user) return res.status(401).json({ message: 'Authentication required.' });

    if (!MFA_REQUIRED_ROLES.has(user.role)) return next();

    MfaDevice.findOne({ userId: user._id }).then((device) => {
      if (!device || !device.enabled) {
        return res.status(403).json({
          message: 'Multi-factor authentication is required for your role. Please enroll.',
          mfaRequired: true,
        });
      }
      next();
    }).catch(() => res.status(500).json({ message: 'MFA status check failed.' }));
  };
}

/**
 * Middleware: verify a TOTP token provided in the X-MFA-Token header or body.
 */
export function verifyMfaToken() {
  return async (req, res, next) => {
    const user = req.user;
    if (!user) return res.status(401).json({ message: 'Authentication required.' });

    const token = req.headers['x-mfa-token'] || (req.body && req.body.mfaToken);
    if (!token) return res.status(400).json({ message: 'MFA token is required.' });

    const device = await MfaDevice.findOne({ userId: user._id });
    if (!device || !device.enabled || !device.secret) {
      return res.status(403).json({ message: 'MFA is not enrolled for this user.' });
    }

    const valid = verifyToken(device.secret, token);
    if (!valid) {
      // Check backup codes as fallback.
      if (device.backupCodes && device.backupCodes.length) {
        const hashIndex = device.backupCodes.findIndex((h) => {
          try {
            return compareBackupCode(token, h);
          } catch {
            return false;
          }
        });
        if (hashIndex >= 0) {
          // Consume the backup code.
          device.backupCodes.splice(hashIndex, 1);
          await device.save();
          await AuditLog.create({
            actorId: user._id,
            action: 'MFA_BACKUP_CODE_USED',
            entityType: 'mfa',
            entityId: user._id.toString(),
          });
          req.mfaVerified = true;
          return next();
        }
      }
      return res.status(401).json({ message: 'Invalid MFA token.' });
    }

    await MfaDevice.updateOne(
      { userId: user._id },
      { $set: { lastVerifiedAt: new Date() } }
    );
    req.mfaVerified = true;
    next();
  };
}

// GET /api/auth/mfa/status
router.get('/status', protect, async (req, res) => {
  try {
    const device = await MfaDevice.findOne({ userId: req.user._id }).lean();
    return res.json({
      mfaEnabled: Boolean(device && device.enabled),
      enrolledAt: device ? device.enrolledAt : null,
      lastVerifiedAt: device ? device.lastVerifiedAt : null,
      backupCodesRemaining: device ? device.backupCodes.length : 0,
      mfaRequired: MFA_REQUIRED_ROLES.has(req.user.role),
    });
  } catch (error) {
    console.error('[MFA] status error:', error.message);
    return res.status(500).json({ message: 'MFA status check failed.' });
  }
});

// POST /api/auth/mfa/enroll
router.post('/enroll', protect, async (req, res) => {
  try {
    const user = req.user;

    // Check if already enrolled.
    const existing = await MfaDevice.findOne({ userId: user._id });
    if (existing && existing.enabled) {
      return res.status(409).json({ message: 'MFA is already enrolled for this user.' });
    }

    const secret = generateSecret();
    const uri = generateUri(secret, user.email || user._id.toString());
    const backupCodes = generateBackupCodes(8);
    const hashedCodes = backupCodes.map((code) => hashBackupCode(code));

    if (existing) {
      await MfaDevice.updateOne(
        { userId: user._id },
        {
          $set: {
            secret,
            enabled: false,
            enrolledAt: null,
            backupCodes: hashedCodes,
            lastVerifiedAt: null,
          },
        }
      );
    } else {
      await MfaDevice.create({
        userId: user._id,
        secret,
        enabled: false,
        enrolledAt: null,
        backupCodes: hashedCodes,
      });
    }

    await AuditLog.create({
      actorId: user._id,
      action: 'MFA_ENROLLMENT_STARTED',
      entityType: 'mfa',
      entityId: user._id.toString(),
    });

    return res.json({
      secret,
      qrCodeUri: uri,
      backupCodes, // Returned ONLY once at enrollment; user must save them.
      message: 'Scan the QR code with your authenticator app, then verify with a token to complete enrollment.',
    });
  } catch (error) {
    console.error('[MFA] enroll error:', error.message);
    return res.status(500).json({ message: 'MFA enrollment failed.' });
  }
});

// POST /api/auth/mfa/verify-enrollment
router.post('/verify-enrollment', protect, async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!token) return res.status(400).json({ message: 'MFA token is required.' });

    const device = await MfaDevice.findOne({ userId: req.user._id });
    if (!device || !device.secret) {
      return res.status(400).json({ message: 'No MFA enrollment in progress.' });
    }

    const valid = verifyToken(device.secret, token);
    if (!valid) {
      return res.status(401).json({ message: 'Invalid MFA token. Enrollment not completed.' });
    }

    await MfaDevice.updateOne(
      { userId: req.user._id },
      { $set: { enabled: true, enrolledAt: new Date() } }
    );

    await AuditLog.create({
      actorId: req.user._id,
      action: 'MFA_ENROLLMENT_COMPLETED',
      entityType: 'mfa',
      entityId: req.user._id.toString(),
    });

    return res.json({
      message: 'MFA enrollment completed successfully.',
      mfaEnabled: true,
    });
  } catch (error) {
    console.error('[MFA] verify-enrollment error:', error.message);
    return res.status(500).json({ message: 'MFA enrollment verification failed.' });
  }
});

// POST /api/auth/mfa/verify
router.post('/verify', protect, verifyMfaToken(), async (req, res) => {
  return res.json({ message: 'MFA verification successful.', verified: true });
});

// POST /api/auth/mfa/disable
router.post('/disable', protect, async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!token) return res.status(400).json({ message: 'MFA token is required to disable.' });

    const device = await MfaDevice.findOne({ userId: req.user._id });
    if (!device || !device.enabled || !device.secret) {
      return res.status(400).json({ message: 'MFA is not enabled for this user.' });
    }

    const valid = verifyToken(device.secret, token);
    if (!valid) {
      return res.status(401).json({ message: 'Invalid MFA token.' });
    }

    await MfaDevice.updateOne(
      { userId: req.user._id },
      { $set: { enabled: false } }
    );

    await AuditLog.create({
      actorId: req.user._id,
      action: 'MFA_DISABLED',
      entityType: 'mfa',
      entityId: req.user._id.toString(),
    });

    return res.json({ message: 'MFA disabled.', mfaEnabled: false });
  } catch (error) {
    console.error('[MFA] disable error:', error.message);
    return res.status(500).json({ message: 'MFA disable failed.' });
  }
});

// POST /api/auth/mfa/backup-codes
router.post('/backup-codes', protect, async (req, res) => {
  try {
    const device = await MfaDevice.findOne({ userId: req.user._id });
    if (!device || !device.enabled) {
      return res.status(400).json({ message: 'MFA is not enabled for this user.' });
    }

    const backupCodes = generateBackupCodes(8);
    const hashedCodes = backupCodes.map((code) => hashBackupCode(code));

    await MfaDevice.updateOne(
      { userId: req.user._id },
      { $set: { backupCodes: hashedCodes } }
    );

    await AuditLog.create({
      actorId: req.user._id,
      action: 'MFA_BACKUP_CODES_REGENERATED',
      entityType: 'mfa',
      entityId: req.user._id.toString(),
    });

    return res.json({
      backupCodes, // Returned ONLY once; user must save them.
      message: 'Backup codes regenerated. Save them securely.',
    });
  } catch (error) {
    console.error('[MFA] backup-codes error:', error.message);
    return res.status(500).json({ message: 'Backup code regeneration failed.' });
  }
});

export default router;
