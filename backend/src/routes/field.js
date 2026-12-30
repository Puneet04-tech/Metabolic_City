import express from 'express';
import mongoose from 'mongoose';
import { body } from 'express-validator';
import { protect, authorize } from '../middleware/auth.js';
import { Incident } from '../models/Incident.js';
import { AuditLog } from '../models/AuditLog.js';
import { broadcastIncident } from '../engine/stream.js';
import { ingest } from './telemetry.js';
import { congestionLevelFor } from '../services/trafficService.js';
import { safeUrl } from '../middleware/security.js';
import { cityScope } from '../utils/cityScope.js';
import { requireValidInput } from '../middleware/validate.js';
import { buildFieldSummary } from '../utils/fieldSummary.js';

const router = express.Router();
const allowedStatuses = ['ACKNOWLEDGED', 'ARRIVED', 'RESOLVED'];
// Open statuses a crew can still act on. ESCALATED stays workable so an
// escalated task does not disappear from the crew it was dispatched to.
const OPEN_STATUSES = ['APPROVED', 'DISPATCHED', 'ACKNOWLEDGED', 'ARRIVED', 'ESCALATED'];
const ALLOWED_FROM = {
  ACKNOWLEDGED: ['APPROVED', 'DISPATCHED', 'ESCALATED'],
  ARRIVED: ['APPROVED', 'DISPATCHED', 'ACKNOWLEDGED', 'ESCALATED'],
  RESOLVED: ['APPROVED', 'DISPATCHED', 'ACKNOWLEDGED', 'ARRIVED', 'ESCALATED'],
};

// GET /api/v1/field/tasks - List assigned and unassigned approved tasks
router.get('/tasks', protect, authorize('field', 'admin'), async (req, res, next) => {
  try {
    const incidents = await Incident.find({
      ...cityScope(req.user),
      $or: [
        { assignedCrewId: req.user._id },
        { status: 'APPROVED', assignedCrewId: { $exists: false } },
        { status: 'DISPATCHED', assignedCrewId: req.user._id },
      ],
      status: { $in: OPEN_STATUSES },
    })
      .sort({ detectedAt: -1 })
      .limit(50)
      .lean();

    // An incident nobody closed is not live work months later. Flag anything
    // past the freshness window so the board can say so, and keep stale tasks
    // behind current ones instead of presenting them as today's queue.
    const staleHours = Number(process.env.FIELD_TASK_STALE_HOURS) || 72;
    const now = Date.now();
    const withAge = incidents.map((incident) => ({
      ...incident,
      stale:
        Boolean(incident.detectedAt) &&
        now - new Date(incident.detectedAt).getTime() > staleHours * 60 * 60 * 1000,
    }));
    withAge.sort(
      (left, right) =>
        Number(Boolean(left.stale)) - Number(Boolean(right.stale)) ||
        new Date(right.detectedAt || 0) - new Date(left.detectedAt || 0)
    );

    return res.json({ count: withAge.length, incidents: withAge });
  } catch (error) {
    return next(error);
  }
});

// GET /api/v1/field/summary - Counts and resolution time for this crew's board
router.get('/summary', protect, authorize('field', 'admin'), async (req, res, next) => {
  try {
    const staleHours = Number(process.env.FIELD_TASK_STALE_HOURS) || 72;
    const now = Date.now();
    const openQuery = {
      ...cityScope(req.user),
      $or: [
        { assignedCrewId: req.user._id },
        { status: 'APPROVED', assignedCrewId: { $exists: false } },
        { status: 'DISPATCHED', assignedCrewId: req.user._id },
      ],
      status: { $in: OPEN_STATUSES },
    };
    const thirtyDaysAgo = new Date(now - 30 * 24 * 60 * 60 * 1000);
    const resolvedQuery = {
      ...cityScope(req.user),
      assignedCrewId: req.user._id,
      status: 'RESOLVED',
      resolvedAt: { $gte: thirtyDaysAgo },
    };
    const [open, resolved] = await Promise.all([
      Incident.find(openQuery).select('status detectedAt').limit(200).lean(),
      Incident.find(resolvedQuery)
        .select('detectedAt dispatchedAt resolvedAt acknowledgedAt arrivedAt')
        .sort({ resolvedAt: -1 })
        .limit(200)
        .lean(),
    ]);

    return res.json(buildFieldSummary({ openTasks: open, resolvedTasks: resolved, staleHours, now }));
  } catch (error) {
    return next(error);
  }
});

// POST /api/v1/field/sync - Synchronize outbox queue from offline field console
router.post('/sync', protect, authorize('field', 'admin'), async (req, res, next) => {
  try {
    const updates = Array.isArray(req.body?.updates) ? req.body.updates : [];
    if (!updates.length || updates.length > 50) {
      return res.status(422).json({ message: 'updates must contain an array of 1 to 50 items.' });
    }

    const results = [];
    for (const update of updates) {
      const { clientId, incidentId, status, resolutionNote, resolutionPhotoUrl, latitude, longitude } = update;

      if (!incidentId || !mongoose.isValidObjectId(incidentId) || !allowedStatuses.includes(status)) {
        results.push({
          clientId,
          incidentId,
          accepted: false,
          message: `Invalid incidentId or status. Allowed statuses: ${allowedStatuses.join(', ')}`,
        });
        continue;
      }

      const fields = { status, assignedCrewId: req.user._id };
      if (status === 'ACKNOWLEDGED') fields.acknowledgedAt = new Date();
      if (status === 'ARRIVED') fields.arrivedAt = new Date();
      if (status === 'RESOLVED') {
        fields.resolvedAt = new Date();
        if (resolutionNote) fields.resolutionNote = String(resolutionNote).slice(0, 1000);
        if (resolutionPhotoUrl) {
          // Only absolute http(s) evidence links are stored; a javascript: or
          // data: URL must not reach a console's <a href>/<img src>.
          const photo = safeUrl(resolutionPhotoUrl);
          if (photo) fields.resolutionPhotoUrl = photo;
        }
        const hasLatitude = latitude !== null && latitude !== '' && Number.isFinite(Number(latitude));
        const hasLongitude = longitude !== null && longitude !== '' && Number.isFinite(Number(longitude));
        if (hasLatitude && Number(latitude) >= -90 && Number(latitude) <= 90) {
          fields.resolutionLatitude = Number(latitude);
        }
        if (hasLongitude && Number(longitude) >= -180 && Number(longitude) <= 180) {
          fields.resolutionLongitude = Number(longitude);
        }
      }

      // Status moves forward only. A closed incident is not reopened and an
      // earlier state cannot overwrite a later one.
      const incident = await Incident.findOneAndUpdate(
        {
          _id: incidentId,
          ...cityScope(req.user),
          status: { $in: ALLOWED_FROM[status] },
          $or: [{ assignedCrewId: req.user._id }, { assignedCrewId: { $exists: false } }],
        },
        { $set: fields },
        { returnDocument: 'after' }
      ).lean();

      if (incident) {
        broadcastIncident(incident);
        await AuditLog.create({
          actorId: req.user._id,
          action: `FIELD_${status}`,
          entityType: 'incident',
          entityId: incident._id.toString(),
          metadata: { status, latitude, longitude, hasPhoto: Boolean(resolutionPhotoUrl) },
        });
        results.push({ clientId, accepted: true, incidentId });
      } else {
        results.push({
          clientId,
          accepted: false,
          incidentId,
          message:
            'Incident not found, already closed or in a later state, or assigned to another crew member.',
        });
      }
    }

    return res.json({
      total: updates.length,
      synced: results.filter((r) => r.accepted).length,
      results,
    });
  } catch (error) {
    return next(error);
  }
});

// GET /api/v1/field/history - Resolved assignments by this crew member
router.get('/history', protect, authorize('field', 'admin'), async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 30, 100);
    const incidents = await Incident.find({
      ...cityScope(req.user),
      assignedCrewId: req.user._id,
      status: 'RESOLVED',
    })
      .sort({ resolvedAt: -1 })
      .limit(limit)
      .lean();

    return res.json({ count: incidents.length, incidents });
  } catch (error) {
    return next(error);
  }
});

// POST /api/v1/field/position - A crew's own position and road speed
//
// The crew app is already running on a phone in a vehicle on a real road.
// Reporting the position turns it into a traffic sensor: the speed the crew
// is doing is a real measurement of that road, and it needs no agreement
// with anybody.
router.post(
  '/position',
  protect,
  authorize('field', 'admin'),
  [
    body('latitude').isFloat({ min: -90, max: 90 }),
    body('longitude').isFloat({ min: -180, max: 180 }),
    body('speedMps').isFloat({ min: 0, max: 60 }).optional(),
    body('freeFlowSpeedMps').isFloat({ min: 0, max: 60 }).optional(),
  ],
  requireValidInput,
  async (req, res, next) => {
    const speedMps = Number(req.body.speedMps);
    const freeFlowSpeedMps = Number(req.body.freeFlowSpeedMps);
    if (!Number.isFinite(speedMps)) {
      return res.status(422).json({ message: 'speedMps is required to record a road speed.' });
    }

    const speedReductionPct =
      Number.isFinite(freeFlowSpeedMps) && freeFlowSpeedMps > 0
        ? Math.max(0, Math.min(100, ((freeFlowSpeedMps - speedMps) / freeFlowSpeedMps) * 100))
        : 0;

    try {
      const result = await ingest('TRAFFIC_API', {
        latitude: req.body.latitude,
        longitude: req.body.longitude,
        delayMins: 0,
        speedReductionPct,
        congestionLevel: congestionLevelFor(speedReductionPct),
        cityCode: req.user.cityCode,
        rawPayload: {
          source: 'field-crew-gps',
          senderId: `CREW_${req.user._id}`,
          speedMps,
          freeFlowSpeedMps: Number.isFinite(freeFlowSpeedMps) ? freeFlowSpeedMps : null,
        },
      });

      return res.status(201).json({
        message: 'Road speed recorded.',
        event: result.event,
        cell: result.cell,
      });
    } catch (error) {
      return next(error);
    }
  }
);

// POST /api/v1/field/report - Direct on-ground hazard reporting by field crew
router.post(
  '/report',
  protect,
  authorize('field', 'admin'),
  [
    body('latitude').isFloat({ min: -90, max: 90 }),
    body('longitude').isFloat({ min: -180, max: 180 }),
    body('reportText').isString().trim().notEmpty().withMessage('Hazard description is required.'),
  ],
  requireValidInput,
  async (req, res, next) => {
    try {
      const result = await ingest('CITIZEN_311', {
        latitude: req.body.latitude,
        longitude: req.body.longitude,
        reportText: `[FIELD CREW VERIFIED REPORT] ${req.body.reportText}`,
        senderId: `CREW_${req.user._id}`,
        category: req.body.category ? String(req.body.category).slice(0, 60) : 'GENERAL_HAZARD',
        imageUrls: Array.isArray(req.body.imageUrls)
          ? req.body.imageUrls.map((url) => safeUrl(url)).filter(Boolean).slice(0, 5)
          : [],
        // A crew rating is evidence, not a dial: keep it inside the 0-100 scale
        // the risk engine expects.
        vulnerabilityScore: Number.isFinite(Number(req.body.vulnerabilityScore))
          ? Math.min(100, Math.max(0, Number(req.body.vulnerabilityScore)))
          : undefined,
        cityCode: req.user.cityCode,
      });

      return res.status(201).json({
        message: 'Field hazard telemetry recorded successfully.',
        event: result.event,
        cell: result.cell,
      });
    } catch (error) {
      return next(error);
    }
  }
);

export default router;
