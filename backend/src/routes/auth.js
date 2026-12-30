import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { body } from 'express-validator';
import { User } from '../models/User.js';
import { TokenSession } from '../models/TokenSession.js';
import { AuditLog } from '../models/AuditLog.js';
import { protect, authorize, revokeToken, getJwtSecret } from '../middleware/auth.js';
import { requireValidInput } from '../middleware/validate.js';
import { rateLimit } from 'express-rate-limit';

const router = express.Router();

const ROLES = ['operator', 'field_crew', 'administrator'];

// An access token lives as long as its server-side session. JWT_EXPIRES_IN is
// not used for access tokens: a long value there silently produced a token the
// API treated as expired after 15 minutes.
const ACCESS_TOKEN_TTL = process.env.ACCESS_TOKEN_TTL || '15m';
const REFRESH_TOKEN_TTL = process.env.REFRESH_TOKEN_TTL || '7d';

function ttlToMs(ttl, fallbackMs) {
  const match = /^(\d+)([smhd])$/.exec(String(ttl).trim());
  if (!match) return fallbackMs;
  const unitMs = { s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 }[match[2]];
  return Number(match[1]) * unitMs;
}

const ACCESS_TOKEN_MS = ttlToMs(ACCESS_TOKEN_TTL, 15 * 60 * 1000);
const REFRESH_TOKEN_MS = ttlToMs(REFRESH_TOKEN_TTL, 7 * 24 * 60 * 60 * 1000);

const roleAliases = {
  field: 'field_crew',
  field_crew: 'field_crew',
  admin: 'administrator',
  administrator: 'administrator',
  operator: 'operator',
};

const toPlanRole = (role) => (role === 'field_crew' ? 'field' : role === 'administrator' ? 'admin' : role);

const createToken = (user, type, expiresIn) => {
  const tokenId = crypto.randomUUID();
  const payload = {
    sub: user._id.toString(),
    id: user._id.toString(),
    role: toPlanRole(user.role),
    cityCode: user.cityCode,
    jurisdiction: user.jurisdiction || user.cityCode,
    type,
    jti: tokenId,
  };
  return { token: jwt.sign(payload, getJwtSecret(), { expiresIn }), tokenId };
};

const persistSession = async (user, tokenId, expiresAt) => {
  await TokenSession.create({ jti: tokenId, userId: user._id, expiresAt });
};

const setRefreshCookie = (res, token) => {
  const isProd = process.env.NODE_ENV === 'production';
  const serialized = `metabolic_city_refresh=${encodeURIComponent(token)}; Max-Age=604800; Path=/api/auth; HttpOnly; SameSite=Strict${
    isProd ? '; Secure' : ''
  }`;
  res.setHeader('Set-Cookie', serialized);
};

const clearRefreshCookie = (res) => {
  const isProd = process.env.NODE_ENV === 'production';
  res.setHeader(
    'Set-Cookie',
    `metabolic_city_refresh=; Max-Age=0; Path=/api/auth; HttpOnly; SameSite=Strict${isProd ? '; Secure' : ''}`
  );
};

const readRefreshCookie = (req) => {
  const cookies = (req.headers.cookie || '').split(';').map((part) => part.trim());
  const value = cookies.find((part) => part.startsWith('metabolic_city_refresh='));
  return value ? decodeURIComponent(value.slice('metabolic_city_refresh='.length)) : null;
};

export const issueSession = async (res, user) => {
  const access = createToken(user, 'access', ACCESS_TOKEN_TTL);
  const refresh = createToken(user, 'refresh', REFRESH_TOKEN_TTL);
  await persistSession(user, access.tokenId, new Date(Date.now() + ACCESS_TOKEN_MS));
  await persistSession(user, refresh.tokenId, new Date(Date.now() + REFRESH_TOKEN_MS));
  setRefreshCookie(res, refresh.token);
  return access.token;
};

// Brute-force rate limiting on auth endpoints
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 40,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many authentication attempts. Please try again later.' },
});

const normalizeRole = (role) => roleAliases[(role || '').toString().trim().toLowerCase()] || '';

const STAFF_CODE_ERROR =
  'Staff accounts are issued by your municipality. A valid registration code is required.';
const INVALID_LOGIN_MESSAGE = 'Invalid credentials for the selected role.';

/**
 * A field crew signs in with a phone, so it may have its own provisioning
 * code; when none is configured the staff code covers it too.
 */
const staffCodeFor = (role) => {
  const configured =
    role === 'field_crew'
      ? process.env.SIGNUP_FIELD_CREW_CODE || process.env.SIGNUP_STAFF_CODE
      : process.env.SIGNUP_STAFF_CODE;
  return String(configured || '').trim();
};

const safeEqual = (supplied, expected) => {
  if (!supplied || !expected) return false;
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

// Per-account throttling, so credential stuffing from many addresses still
// runs into a lock instead of only the per-IP limiter.
const LOGIN_MAX_FAILURES = Number(process.env.LOGIN_MAX_FAILURES) || 8;
const LOGIN_LOCK_MINUTES = Number(process.env.LOGIN_LOCK_MINUTES) || 15;

const validateSignupRoleFields = (role, payload) => {
  const errors = [];
  if (role === 'operator' && !payload.staffId) errors.push('Operator Console Staff ID is required.');
  if (role === 'field_crew' && !payload.phone) errors.push('Registered mobile phone number is required.');
  if (role === 'administrator' && !payload.adminId) errors.push('Administrator account ID is required.');
  return errors;
};

const sanitizeUser = (user) => ({
  _id: user._id,
  name: user.name,
  email: user.email,
  cityCode: user.cityCode,
  role: user.role,
  staffId: user.staffId,
  phone: user.phone,
  adminId: user.adminId,
  organization: user.organization || 'Metabolic City',
  jurisdiction: user.jurisdiction || user.cityCode,
  wards: user.wards || [],
  departments: user.departments || [],
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
});

const commonValidators = [
  body('cityCode').trim().escape().notEmpty().withMessage('Municipality / City Code is required.')
    .isLength({ min: 2, max: 50 }).withMessage('City code must be between 2 and 50 characters.'),
  body('role').custom((role) => ROLES.includes(normalizeRole(role)))
    .withMessage('Invalid role selected. Must be operator, field_crew, or administrator.'),
  body('password').isLength({ min: 8, max: 72 }).withMessage('Password must be between 8 and 72 characters.')
    .matches(/[a-zA-Z]/).withMessage('Password must contain at least one letter.')
    .matches(/\d/).withMessage('Password must contain at least one number.'),
];

const signupValidators = [
  ...commonValidators,
  body('name').trim().escape().notEmpty().withMessage('Full name is required.')
    .isLength({ min: 2, max: 100 }).withMessage('Name must be between 2 and 100 characters.'),
  body('email').trim().normalizeEmail().isEmail().withMessage('A valid email address is required.')
    .isLength({ max: 160 }).withMessage('Email address is too long.'),
];

// POST /api/auth/signup
router.post('/signup', authLimiter, signupValidators, requireValidInput, async (req, res) => {
  try {
    const role = normalizeRole(req.body.role);
    const roleErrors = validateSignupRoleFields(role, req.body);
    if (roleErrors.length) {
      return res.status(400).json({ message: roleErrors[0] });
    }

    // No staff role is self-service. Knowing a city code must never be enough
    // to open a console, receive dispatch messages, or vouch for a report as
    // field-verified. The comparison is constant-time and fails closed when no
    // code is configured.
    const expectedCode = staffCodeFor(role);
    const providedCode = String(req.body.inviteCode || '').trim();
    if (!safeEqual(providedCode, expectedCode)) {
      return res.status(403).json({ message: STAFF_CODE_ERROR });
    }

    const cityCode = req.body.cityCode.trim();
    const existingUser = await User.findOne({
      $or: [
        { email: req.body.email },
        ...(role === 'operator' && req.body.staffId ? [{ cityCode, role, staffId: req.body.staffId.trim() }] : []),
        ...(role === 'field_crew' && req.body.phone ? [{ cityCode, role, phone: req.body.phone.trim() }] : []),
        ...(role === 'administrator' && req.body.adminId ? [{ cityCode, role, adminId: req.body.adminId.trim() }] : []),
      ],
    });

    if (existingUser) {
      return res.status(409).json({ message: 'An account with these credentials already exists in this municipality.' });
    }

    const salt = await bcrypt.genSalt(12);
    const hashedPassword = await bcrypt.hash(req.body.password, salt);

    const userData = {
      name: req.body.name.trim(),
      email: req.body.email.trim().toLowerCase(),
      password: hashedPassword,
      cityCode,
      jurisdiction: req.body.jurisdiction ? req.body.jurisdiction.trim() : cityCode,
      role,
      organization: req.body.organization ? req.body.organization.trim() : 'Metabolic City',
    };

    if (role === 'operator') userData.staffId = req.body.staffId.trim();
    if (role === 'field_crew') userData.phone = req.body.phone.trim();
    if (role === 'administrator') userData.adminId = req.body.adminId.trim();

    const user = await User.create(userData);

    await AuditLog.create({
      actorId: user._id,
      action: 'USER_REGISTERED',
      entityType: 'user',
      entityId: user._id.toString(),
      metadata: { role, cityCode, email: user.email },
    });

    const token = await issueSession(res, user);
    return res.status(201).json({ token, user: sanitizeUser(user) });
  } catch (error) {
    console.error('Signup error:', error);
    if (error.code === 11000) {
      return res.status(409).json({ message: 'An account with these credentials already exists.' });
    }
    return res.status(500).json({ message: 'Registration failed. Please try again.' });
  }
});

// POST /api/auth/login
router.post('/login', authLimiter, commonValidators, requireValidInput, async (req, res) => {
  try {
    const role = normalizeRole(req.body.role);
    const cityCode = req.body.cityCode.trim();

    const query = { cityCode, role, active: true };
    if (role === 'operator') {
      if (!req.body.staffId) return res.status(400).json({ message: 'Staff ID is required.' });
      query.staffId = req.body.staffId.trim();
    } else if (role === 'field_crew') {
      if (!req.body.phone) return res.status(400).json({ message: 'Phone number is required.' });
      query.phone = req.body.phone.trim();
    } else if (role === 'administrator') {
      if (!req.body.adminId) return res.status(400).json({ message: 'Administrator ID is required.' });
      query.adminId = req.body.adminId.trim();
    }

    const userRecord = await User.findOne(query);
    if (!userRecord) {
      return res.status(401).json({ message: INVALID_LOGIN_MESSAGE });
    }

    // One message for every failure: a different reply for an unknown staff ID
    // and a wrong password tells an attacker which IDs exist.
    if (userRecord.lockUntil && new Date(userRecord.lockUntil).getTime() > Date.now()) {
      return res.status(429).json({
        message: 'Too many failed sign-in attempts for this account. Try again later.',
      });
    }

    const user = userRecord.select ? userRecord.select('+password') : { ...userRecord };
    if (!user.password) {
      return res.status(401).json({ message: INVALID_LOGIN_MESSAGE });
    }

    const isPasswordValid = await bcrypt.compare(req.body.password, user.password);
    if (!isPasswordValid) {
      const attempts = Number(user.failedLoginAttempts || 0) + 1;
      const lockUntil =
        attempts >= LOGIN_MAX_FAILURES ? new Date(Date.now() + LOGIN_LOCK_MINUTES * 60 * 1000) : null;
      await User.updateOne(user._id, {
        $set: {
          failedLoginAttempts: lockUntil ? 0 : attempts,
          ...(lockUntil ? { lockUntil } : {}),
        },
      });
      return res.status(401).json({ message: INVALID_LOGIN_MESSAGE });
    }

    if (user.failedLoginAttempts || user.lockUntil) {
      await User.updateOne(user._id, { $set: { failedLoginAttempts: 0, lockUntil: null } });
    }

    await AuditLog.create({
      actorId: user._id,
      action: 'USER_LOGIN',
      entityType: 'user',
      entityId: user._id.toString(),
      metadata: { role, cityCode },
    });

    const token = await issueSession(res, user);
    return res.json({ token, user: sanitizeUser(user) });
  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ message: 'Authentication failed. Please try again.' });
  }
});

// POST /api/auth/refresh
router.post('/refresh', async (req, res) => {
  const refreshToken = readRefreshCookie(req);
  if (!refreshToken) {
    return res.status(401).json({ message: 'Refresh session is required.' });
  }

  try {
    const decoded = jwt.verify(refreshToken, getJwtSecret());
    if (decoded.type !== 'refresh' || !decoded.jti) {
      clearRefreshCookie(res);
      return res.status(401).json({ message: 'Invalid refresh session token.' });
    }

    const session = await TokenSession.findOne({ jti: decoded.jti, revokedAt: null });
    if (!session) {
      clearRefreshCookie(res);
      return res.status(401).json({ message: 'Refresh session has expired or been revoked.' });
    }

    await TokenSession.updateOne({ jti: decoded.jti }, { $set: { revokedAt: new Date() } });
    const user = await User.findById(decoded.sub);
    if (!user || user.active === false) {
      clearRefreshCookie(res);
      return res.status(401).json({ message: 'User account not found or deactivated.' });
    }

    const token = await issueSession(res, user);
    return res.json({ token, user: sanitizeUser(user) });
  } catch {
    clearRefreshCookie(res);
    return res.status(401).json({ message: 'Invalid or expired refresh session.' });
  }
});

// GET /api/auth/me
router.get('/me', protect, async (req, res) => {
  return res.json({ user: sanitizeUser(req.user) });
});

// POST /api/auth/logout
router.post('/logout', protect, async (req, res) => {
  try {
    if (req.auth?.jti) {
      await TokenSession.updateOne({ jti: req.auth.jti }, { $set: { revokedAt: new Date() } });
    }
    const refreshToken = readRefreshCookie(req);
    if (refreshToken) {
      try {
        const decoded = jwt.verify(refreshToken, getJwtSecret());
        if (decoded.jti) {
          await TokenSession.updateOne({ jti: decoded.jti }, { $set: { revokedAt: new Date() } });
        }
      } catch {
        // Safe to ignore stale cookie decoding error on logout
      }
    }
    revokeToken(req.token);
    clearRefreshCookie(res);

    await AuditLog.create({
      actorId: req.user._id,
      action: 'USER_LOGOUT',
      entityType: 'user',
      entityId: req.user._id.toString(),
    });

    return res.status(204).end();
  } catch (error) {
    console.error('Logout error:', error);
    return res.status(204).end();
  }
});

// GET /api/auth/admin/status
router.get('/admin/status', protect, authorize('administrator'), async (req, res) => {
  return res.json({
    status: 'ok',
    role: req.user.role,
    admin: true,
    jurisdiction: req.user.jurisdiction,
    serverTime: new Date().toISOString(),
  });
});

export default router;
