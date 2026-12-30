import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { body, query } from 'express-validator';
import { validationMessage } from '../middleware/validate.js';
import { protect, authorize } from '../middleware/auth.js';
import { normalizeCityCode } from '../services/cityConfig.js';
import { DeadLetterMessage } from '../models/DeadLetterMessage.js';
import { TelemetryEvent } from '../models/TelemetryEvent.js';
import { SpatialCell } from '../models/SpatialCell.js';
import { normalizeCoordinates, recalculateCell } from '../engine/risk.js';
import { buildEventIdentity } from '../services/eventProvenance.js';
import { rateLimit } from 'express-rate-limit';
import { addTelemetryEvent } from '../queues/telemetryQueue.js';
import { safeUrl } from '../middleware/security.js';
import { cityScope } from '../utils/cityScope.js';

const router = express.Router();

export function parseObservedAt(value) {
  if (!value) return new Date();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error('timestamp must be a valid ISO 8601 date string.');
  }
  // A future timestamp would keep a report at the top of the recency window
  // long after it was sent, so allow only a small clock-skew margin.
  if (date.getTime() > Date.now() + 10 * 60 * 1000) {
    throw new Error('timestamp cannot be in the future.');
  }
  return date;
}

async function writeDeadLetter(sourceType, payload, error) {
  try {
    await DeadLetterMessage.create({
      sourceType,
      payloadRaw: payload,
      errorType: 'TELEMETRY_VALIDATION_ERROR',
      failureReason: error.message,
    });
  } catch (dlqError) {
    console.error('[telemetry] Failed to write dead letter message:', dlqError.message);
  }
}

export async function ingest(sourceType, payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Payload must be a non-empty JSON object.');
  }

  // Sensor payloads use lat/lng; report payloads use latitude/longitude.
  const { latitude, longitude, h3Index } = normalizeCoordinates(
    payload.latitude ?? payload.lat,
    payload.longitude ?? payload.lng
  );
  const observedAt = parseObservedAt(payload.timestamp || payload.observedAt);
  const delayMins = payload.delayMins != null
    ? Number(payload.delayMins)
    : payload.delaySeconds != null
    ? Number(payload.delaySeconds) / 60
    : undefined;

  // Some adapters put their provenance inside `rawPayload`; the pipeline
  // writes it directly. Normalise once so a source is never looked up in the
  // wrong nesting level.
  const provenancePayload =
    payload.rawPayload && typeof payload.rawPayload === 'object'
      ? { ...payload, ...payload.rawPayload }
      : payload;
  const identity = buildEventIdentity({
    sourceType,
    payload: provenancePayload,
    h3Index,
    observedAt,
  });

  // Idempotency: retrying the same observation is not a second observation.
  const existing = await TelemetryEvent.findOne({ eventId: identity.eventId }).lean();
  if (existing) {
    return {
      event: existing,
      cell: await SpatialCell.findOne({ h3Index }).lean(),
      duplicate: true,
    };
  }

  let event;
  try {
    event = await TelemetryEvent.create({
      sourceType,
      ...identity,
      h3Index,
      latitude,
      longitude,
      // No hardcoded fallback: the model default applies when the source is silent.
      cityCode: normalizeCityCode(payload.cityCode) || undefined,
      observedAt,
      receivedAt: new Date(),
      routeId: payload.routeId,
      vehicleId: payload.vehicleId,
      delayMins: Number.isFinite(delayMins) ? delayMins : undefined,
      speedReductionPct: Number.isFinite(Number(payload.speedReductionPct)) ? Number(payload.speedReductionPct) : undefined,
      congestionLevel: payload.congestionLevel,
      rainMmHr: Number.isFinite(Number(payload.rainMmHr ?? payload.precipitationRate))
        ? Number(payload.rainMmHr ?? payload.precipitationRate)
        : undefined,
      visibilityM: Number.isFinite(Number(payload.visibilityM)) ? Number(payload.visibilityM) : undefined,
      windGustMps: Number.isFinite(Number(payload.windGustMps)) ? Number(payload.windGustMps) : undefined,
      temperatureC: Number.isFinite(Number(payload.temperatureC)) ? Number(payload.temperatureC) : undefined,
      humidityPct: Number.isFinite(Number(payload.humidityPct)) ? Number(payload.humidityPct) : undefined,
      weatherCondition: payload.weatherCondition,
      vulnerabilityScore: Number.isFinite(Number(payload.vulnerabilityScore))
        ? Math.min(100, Math.max(0, Number(payload.vulnerabilityScore)))
        : undefined,
      category: payload.category ? String(payload.category).slice(0, 60) : undefined,
      senderId: payload.senderId,
      reportText: payload.reportText ? String(payload.reportText).slice(0, 1000) : undefined,
      // Evidence links must be absolute http(s); a javascript:/data: URL would
      // become script execution when a console renders it.
      imageUrls: Array.isArray(payload.imageUrls)
        ? payload.imageUrls.map((url) => safeUrl(url)).filter(Boolean).slice(0, 5)
        : [],
      rawPayload: provenancePayload,
    });
  } catch (error) {
    if (error.code !== 11000) throw error;
    // Lost the race with an identical concurrent request; the observation is
    // already stored, so return it instead of failing the caller.
    const raced = await TelemetryEvent.findOne({ eventId: identity.eventId }).lean();
    return {
      event: raced,
      cell: await SpatialCell.findOne({ h3Index }).lean(),
      duplicate: true,
    };
  }

  const cell = await recalculateCell(h3Index);
  return { event, cell };
}

async function handleIngest(sourceType, payload, res) {
  try {
    const result = await ingest(sourceType, payload || {});
    return res.status(result.duplicate ? 200 : 201).json({
      accepted: true,
      duplicate: Boolean(result.duplicate),
      event: result.event,
      cell: result.cell,
    });
  } catch (error) {
    await writeDeadLetter(sourceType, payload || {}, error);
    return res.status(422).json({ accepted: false, message: error.message, degraded: true });
  }
}

// Public citizen rate limiter to prevent report spam
const citizenLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { message: 'Too many reports from this connection. Please try again in a few minutes.' },
});

// Validation rules
const coordValidators = [
  body('latitude').isFloat({ min: -90, max: 90 }).withMessage('latitude must be a number between -90 and 90.'),
  body('longitude').isFloat({ min: -180, max: 180 }).withMessage('longitude must be a number between -180 and 180.'),
];

// POST /api/v1/telemetry/transit
router.post('/transit', protect, authorize('operator', 'admin'), coordValidators, (req, res) => {
  const message = validationMessage(req);
  if (message) return res.status(422).json({ accepted: false, message });
  return handleIngest('GTFS_TRANSIT', req.body || {}, res);
});

// POST /api/v1/telemetry/weather
router.post('/weather', protect, authorize('operator', 'admin'), coordValidators, (req, res) => {
  const message = validationMessage(req);
  if (message) return res.status(422).json({ accepted: false, message });
  return handleIngest('WEATHER_API', req.body || {}, res);
});

/**
 * A stable, non-identifying reporter id for a public report: the same network
 * on the same day counts as the same reporter. It cannot be reversed to an IP
 * address.
 */
function citizenSenderId(req) {
  const address = req.ip || req.socket?.remoteAddress || 'unknown';
  const day = new Date().toISOString().slice(0, 10);
  return `CITIZEN_${createHash('sha256').update(`${address}|${day}`).digest('hex').slice(0, 24)}`;
}

// POST /api/v1/telemetry/citizen
router.post('/citizen', citizenLimiter, coordValidators, (req, res) => {
  const message = validationMessage(req);
  if (message) return res.status(422).json({ accepted: false, message });

  // Reporter identity is assigned by the server. When the client chose it, one
  // person could send two reports that look like two independent witnesses and
  // "corroborate" a hazard nobody else saw.
  const payload = { ...(req.body || {}), senderId: citizenSenderId(req) };
  delete payload.sourceType;
  delete payload.h3Index;
  return handleIngest('CITIZEN_311', payload, res);
});

// POST /api/v1/telemetry/batch - Bulk ingestion for survey or high frequency data
router.post('/batch', protect, authorize('operator', 'admin'), async (req, res) => {
  const items = Array.isArray(req.body?.events) ? req.body.events : [];
  if (!items.length || items.length > 200) {
    return res.status(422).json({ message: 'events must be an array of 1 to 200 items.' });
  }

  const results = [];
  const affectedCells = new Set();

  for (const item of items) {
    try {
      const sourceType = item.sourceType || 'GIS_STATIC';
      const result = await ingest(sourceType, item);
      results.push({ accepted: true, eventId: result.event._id, h3Index: result.event.h3Index });
      affectedCells.add(result.event.h3Index);
    } catch (err) {
      await writeDeadLetter(item.sourceType || 'UNKNOWN', item, err);
      results.push({ accepted: false, message: err.message });
    }
  }

  return res.status(201).json({
    total: items.length,
    processed: results.filter((r) => r.accepted).length,
    affectedCellsCount: affectedCells.size,
    results,
  });
});

/**
 * Sensor ingestion accepts a shared key so devices do not need a JWT, but it
 * must never be open: without a configured INGEST_API_KEY only a signed-in
 * operator or admin may post.
 */
function requireIngestAuth(req, res, next) {
  const configuredKey = process.env.INGEST_API_KEY;
  const suppliedKey = req.headers['x-api-key'];

  if (configuredKey && typeof suppliedKey === 'string') {
    const expected = Buffer.from(configuredKey);
    const supplied = Buffer.from(suppliedKey);
    if (expected.length === supplied.length && timingSafeEqual(expected, supplied)) {
      return next();
    }
  }

  return protect(req, res, (error) => (error ? next(error) : authorize('operator', 'admin')(req, res, next)));
}

// POST /api/v1/telemetry/ingest - Ingestion for sensor/survey payloads
router.post('/ingest', requireIngestAuth, async (req, res, next) => {
  try {
    const payload = req.body;

    // Nil Input Guard
    if (!payload || Object.keys(payload).length === 0) {
      return res.status(400).json({
        error_code: 'ERR_NIL_TELEMETRY_PAYLOAD',
        message: 'Request payload cannot be null or empty.',
      });
    }

    // Empty Input / Field Validation Guard
    const { lat, lng, sensorId } = payload;
    if (lat === undefined || lng === undefined || !sensorId) {
      return res.status(422).json({
        error_code: 'ERR_INVALID_TELEMETRY_SCHEMA',
        message: 'Payload missing required fields: lat, lng, sensorId.',
      });
    }

    const event = {
      ...payload,
      sourceType: payload.sourceType || 'IOT_SENSOR',
      latitude: payload.latitude ?? lat,
      longitude: payload.longitude ?? lng,
    };

    const job = await addTelemetryEvent(event);

    // When Redis is disabled the queue accepts nothing; process inline instead
    // of returning QUEUED for a job that would never run.
    if (job?.local) {
      const result = await ingest(event.sourceType, event);
      return res.status(result.duplicate ? 200 : 201).json({
        status: result.duplicate ? 'DUPLICATE' : 'ACCEPTED',
        eventId: result.event._id,
        h3Index: result.event.h3Index,
        timestamp: new Date().toISOString(),
      });
    }

    return res.status(202).json({
      status: 'QUEUED',
      jobId: job.id,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    await writeDeadLetter(req.body?.sourceType || 'IOT_SENSOR', req.body || {}, err);
    return res.status(422).json({ accepted: false, message: err.message, degraded: true });
  }
});

// GET /api/v1/telemetry/events
router.get(
  '/events',
  protect,
  authorize('operator', 'field', 'admin'),
  [
    query('limit').optional().isInt({ min: 1, max: 500 }).toInt(),
    query('sourceType').optional().isString(),
    query('h3Index').optional().isString(),
  ],
  async (req, res, next) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 50, 500);
      const filter = { ...cityScope(req.user) };

      if (req.query.sourceType) filter.sourceType = req.query.sourceType;
      if (req.query.h3Index) filter.h3Index = req.query.h3Index;
      if (req.query.from || req.query.to) {
        filter.observedAt = {};
        if (req.query.from) {
          const fromDate = new Date(req.query.from);
          if (Number.isNaN(fromDate.getTime())) {
            return res.status(422).json({ message: 'Invalid from date.' });
          }
          filter.observedAt.$gte = fromDate;
        }
        if (req.query.to) {
          const toDate = new Date(req.query.to);
          if (Number.isNaN(toDate.getTime())) {
            return res.status(422).json({ message: 'Invalid to date.' });
          }
          filter.observedAt.$lte = toDate;
        }
      }

      const events = await TelemetryEvent.find(filter).sort({ observedAt: -1 }).limit(limit).lean();
      return res.json({ count: events.length, events });
    } catch (error) {
      return next(error);
    }
  }
);

// GET /api/v1/telemetry/stats
router.get('/stats', protect, authorize('operator', 'admin'), async (req, res, next) => {
  try {
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const match = { observedAt: { $gte: oneDayAgo }, ...cityScope(req.user) };
    const [countsBySource, deadLetterCount, totalEvents] = await Promise.all([
      TelemetryEvent.aggregate([
        { $match: match },
        { $group: { _id: '$sourceType', count: { $sum: 1 } } },
      ]),
      DeadLetterMessage.countDocuments({ receivedAt: { $gte: oneDayAgo } }),
      TelemetryEvent.countDocuments(match),
    ]);

    return res.json({
      period: 'last_24h',
      totalEvents,
      deadLetterCount,
      bySource: countsBySource,
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
