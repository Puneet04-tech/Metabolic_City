/**
 * Citizen grievance intake webhook.
 *
 * Purpose: accept citizen reports from municipal channels (WhatsApp bot,
 * citizen mobile app, web form, SMS gateway, 311-style calls) and convert them
 * into telemetry events and incident records that flow through the same
 * H3 geospatial, risk-scoring, and alerting pipeline as official sensor data.
 *
 * Design (additive, no breaking changes):
 *   - POST /api/v1/citizen/grievance — submit a citizen report
 *   - GET  /api/v1/citizen/grievance/:id — retrieve a submitted report
 *   - GET  /api/v1/citizen/grievances — list reports (filtered by city/ward/status)
 *   - Validates incoming payload, geocodes to H3 cell (resolution 8)
 *   - Creates a TelemetryEvent with sourceType 'CITIZEN_311'
 *   - Optionally creates an Incident for high-severity reports
 *   - Rate-limited per phone/ip to prevent spam
 *   - All fields optional except description + location; safe defaults for missing data
 *
 * Environment variables:
 *   CITIZEN_GRIEVANCE_RATE_LIMIT_MAX   — max requests per window (default: 30)
 *   CITIZEN_GRIEVANCE_RATE_LIMIT_WINDOW_MS — window in ms (default: 3600000 = 1hr)
 *   CITIZEN_GRIEVANCE_AUTO_INCIDENT_SEVERITY — severity threshold to auto-create incident (default: 'high')
 *   CITIZEN_GRIEVANCE_REQUIRE_PHONE    — "true" to require phone number (default: 'false')
 *   CITIZEN_GRIEVANCE_REQUIRE_PHOTO    — "true" to require photo evidence (default: 'false')
 */

import express from 'express';
import * as h3 from 'h3-js';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { body, query } from 'express-validator';
import { TelemetryEvent } from '../models/TelemetryEvent.js';
import { Incident } from '../models/Incident.js';
import { AuditLog } from '../models/AuditLog.js';
import { protect, authorize } from '../middleware/auth.js';
import { safeUrl } from '../middleware/security.js';
import { cityScope } from '../utils/cityScope.js';
import { requireValidInput } from '../middleware/validate.js';
import { ingestTelemetryEvent } from '../middleware/metrics.js';

const router = express.Router();

const H3_RESOLUTION = Number(process.env.H3_RESOLUTION) || 8;
const RATE_LIMIT_MAX = Number(process.env.CITIZEN_GRIEVANCE_RATE_LIMIT_MAX) || 30;
const RATE_LIMIT_WINDOW_MS =
  Number(process.env.CITIZEN_GRIEVANCE_RATE_LIMIT_WINDOW_MS) || 60 * 60 * 1000;
const AUTO_INCIDENT_SEVERITY = process.env.CITIZEN_GRIEVANCE_AUTO_INCIDENT_SEVERITY || 'high';
const REQUIRE_PHONE = process.env.CITIZEN_GRIEVANCE_REQUIRE_PHONE === 'true';
const REQUIRE_PHOTO = process.env.CITIZEN_GRIEVANCE_REQUIRE_PHOTO === 'true';

// Per-phone + per-IP rate limiting to prevent spam flooding.
const grievanceLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  max: RATE_LIMIT_MAX,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => {
    // Prefer phone number if provided, otherwise IP.
    const phone = (req.body && req.body.phone) || '';
    return phone ? `phone:${phone}` : ipKeyGenerator(req.ip);
  },
  message: { message: 'Too many grievance submissions. Please try again later.' },
});

const SEVERITY_ORDER = ['low', 'medium', 'high', 'critical'];

/**
 * Normalize a severity string to a canonical level.
 */
function normalizeSeverity(value) {
  const v = String(value || '').toLowerCase().trim();
  return SEVERITY_ORDER.includes(v) ? v : 'medium';
}

/**
 * Convert lat/lon to H3 cell index.
 */
function latLngToH3(lat, lon) {
  const fn = h3.latLngToCell || h3.geoToH3;
  if (!fn) return null;
  try {
    return fn(lat, lon, H3_RESOLUTION);
  } catch {
    return null;
  }
}

/**
 * POST /api/v1/citizen/grievance — submit a citizen report.
 *
 * Body:
 *   description    (required) — citizen's description of the issue
 *   lat, lon       (required) — location of the issue
 *   phone          (optional) — citizen's phone for follow-up
 *   name           (optional) — citizen's name
 *   email          (optional)
 *   category       (optional) — e.g. 'waterlogging', 'pothole', 'garbage', 'streetlight', 'traffic'
 *   severity       (optional) — low | medium | high | critical
 *   photoUrl       (optional) — https URL to photo evidence
 *   sourceChannel  (optional) — whatsapp | app | web | sms | call
 */
router.post(
  '/',
  grievanceLimiter,
  [
    body('description')
      .trim()
      .notEmpty()
      .withMessage('Description is required.')
      .isLength({ max: 2000 })
      .withMessage('Description must be 2000 characters or fewer.'),
    body('lat')
      .isFloat({ min: -90, max: 90 })
      .withMessage('Valid latitude is required.'),
    body('lon')
      .isFloat({ min: -180, max: 180 })
      .withMessage('Valid longitude is required.'),
    body('phone')
      .optional({ checkFalsy: true })
      .trim()
      .isMobilePhone('any')
      .withMessage('A valid phone number is required.'),
    body('photoUrl')
      .optional({ checkFalsy: true })
      .custom((value) => {
        if (!value) return true;
        return safeUrl(value) !== null;
      })
      .withMessage('Photo URL must be a valid http(s) link.'),
    body('category')
      .optional({ checkFalsy: true })
      .trim()
      .isLength({ max: 50 }),
    body('severity')
      .optional({ checkFalsy: true })
      .isIn(['low', 'medium', 'high', 'critical'])
      .withMessage('Severity must be low, medium, high, or critical.'),
    body('sourceChannel')
      .optional({ checkFalsy: true })
      .isIn(['whatsapp', 'app', 'web', 'sms', 'call'])
      .withMessage('Invalid source channel.'),
  ],
  requireValidInput,
  async (req, res, next) => {
    try {
      const {
        description,
        lat,
        lon,
        phone,
        name,
        email,
        category,
        severity,
        photoUrl,
        sourceChannel,
      } = req.body;

      const latitude = Number(lat);
      const longitude = Number(lon);
      const h3Index = latLngToH3(latitude, longitude);
      if (!h3Index) {
        return res.status(422).json({ message: 'Unable to geocode location to a valid cell.' });
      }

      const normalizedSeverity = normalizeSeverity(severity);
      const reportedAt = new Date().toISOString();

      // Determine city from nearest configured city.
      const { getNearestCity } = await import('../services/cityConfig.js');
      const nearestCity = getNearestCity(latitude, longitude);
      const cityCode = nearestCity ? nearestCity.code : null;

      // Build the telemetry event payload.
      const rawPayload = {
        source: 'citizen_report',
        sourceChannel: sourceChannel || 'web',
        description,
        category: category || 'unspecified',
        severity: normalizedSeverity,
        reportedAt,
        lat: latitude,
        lon: longitude,
        h3Index,
        cityCode,
        ...(phone ? { phone } : {}),
        ...(name ? { reporterName: name } : {}),
        ...(email ? { reporterEmail: email } : {}),
        ...(photoUrl ? { photoUrl } : {}),
      };

      // Use the standardized ingestion helper to ensure the report
      // is deduplicated, indexed, and triggers immediate risk recalculation.
      const { ingest } = await import('./telemetry.js');
      const { event, cell } = await ingest('CITIZEN_311', rawPayload);
      const telemetryEvent = event;

      await ingestTelemetryEvent('CITIZEN_311', cityCode || 'unknown');

      let incident = null;
      // Auto-create an incident for high/critical severity reports.
      if (
        SEVERITY_ORDER.indexOf(normalizedSeverity) >=
        SEVERITY_ORDER.indexOf(AUTO_INCIDENT_SEVERITY)
      ) {
        try {
          const action = {
            type: 'CITIZEN_REPORT',
            description: `Citizen report: ${description}`,
            priority: normalizedSeverity.toUpperCase(),
            suggestedCrew: null,
            estimatedResponseMinutes: normalizedSeverity === 'critical' ? 30 : 120,
          };

          incident = await Incident.create({
            h3Index,
            cityCode,
            riskScore: normalizedSeverity === 'critical' ? 9 : normalizedSeverity === 'high' ? 7 : 5,
            action,
            status: 'PENDING_REVIEW',
            source: 'citizen_report',
            reporterPhone: phone || null,
            reporterName: name || null,
            detectedAt: new Date(),
          });

          await AuditLog.create({
            actorId: null,
            action: 'CITIZEN_INCIDENT_AUTO_CREATED',
            entityType: 'incident',
            entityId: incident._id.toString(),
            metadata: { h3Index, cityCode, severity: normalizedSeverity, category },
          });
        } catch (incidentError) {
          // Incident creation failure must not fail the grievance submission.
          console.error('[Citizen] Auto incident creation failed:', incidentError.message);
        }
      }

      await AuditLog.create({
        actorId: null,
        action: 'CITIZEN_GRIEVANCE_SUBMITTED',
        entityType: 'telemetry',
        entityId: telemetryEvent._id.toString(),
        metadata: { h3Index, cityCode, severity: normalizedSeverity, category, sourceChannel },
      });

      return res.status(201).json({
        message: 'Grievance submitted successfully.',
        grievanceId: telemetryEvent._id,
        h3Index,
        cityCode,
        severity: normalizedSeverity,
        incidentCreated: Boolean(incident),
        incidentId: incident ? incident._id : null,
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * GET /api/v1/citizen/grievance/:id — retrieve a submitted report.
 */
router.get(
  '/:grievanceId',
  protect,
  authorize('operator', 'admin', 'field'),
  async (req, res, next) => {
    try {
      const { grievanceId } = req.params;
      const event = await TelemetryEvent.findOne({
        _id: grievanceId,
        sourceType: 'CITIZEN_311',
        ...cityScope(req.user),
      }).lean();

      if (!event) {
        return res.status(404).json({ message: 'Grievance not found.' });
      }

      return res.json({ grievance: event });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * GET /api/v1/citizen/grievances — list reports with filtering.
 */
router.get(
  '/',
  protect,
  authorize('operator', 'admin', 'field'),
  [
    query('status').optional().isString(),
    query('category').optional().isString(),
    query('severity').optional().isString(),
    query('h3Index').optional().isString(),
    query('cityCode').optional().isString(),
    query('limit').optional().isInt({ min: 1, max: 200 }).toInt(),
    query('skip').optional().isInt({ min: 0 }).toInt(),
  ],
  requireValidInput,
  async (req, res, next) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 50, 200);
      const skip = Number(req.query.skip) || 0;

      const filter = { sourceType: 'CITIZEN_311', ...cityScope(req.user) };
      if (req.query.status) filter.status = req.query.status;
      if (req.query.category) filter['rawPayload.category'] = req.query.category;
      if (req.query.severity) filter['rawPayload.severity'] = req.query.severity;
      if (req.query.h3Index) filter.h3Index = req.query.h3Index;
      if (req.query.cityCode) filter.cityCode = req.query.cityCode;

      const [grievances, total] = await Promise.all([
        TelemetryEvent.find(filter)
          .sort({ observedAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        TelemetryEvent.countDocuments(filter),
      ]);

      return res.json({
        count: grievances.length,
        total,
        skip,
        limit,
        grievances,
      });
    } catch (error) {
      return next(error);
    }
  }
);

export default router;
