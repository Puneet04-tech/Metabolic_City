import express from 'express';
import mongoose from 'mongoose';
import { body, query } from 'express-validator';
import { protect, authorize } from '../middleware/auth.js';
import { enforcePermission, wardAccess, ACTIONS } from '../middleware/rbac.js';
import { requireMfa, verifyMfaToken } from '../routes/mfa.js';
import { CellLock } from '../models/CellLock.js';
import { Incident } from '../models/Incident.js';
import { SpatialCell } from '../models/SpatialCell.js';
import { synthesizeAction } from '../services/actionSynthesizer.js';
import { AuditLog } from '../models/AuditLog.js';
import { User } from '../models/User.js';
import { isSameCity } from '../services/cityConfig.js';
import { broadcastIncident } from '../engine/stream.js';
import { cityScope, inScope } from '../utils/cityScope.js';
import { requireValidInput } from '../middleware/validate.js';

const router = express.Router();

/**
 * Load a cell the signed-in operator may act on. The risk threshold is not
 * enforced here: operators can dispatch any cell in their city, and the UI
 * warns them when the cell is below the threshold.
 */
const loadOperatorCell = async (h3Index, user) => {
  const cell = await SpatialCell.findOne({ h3Index }).lean();
  if (!cell) {
    const error = new Error('H3 spatial cell not found.');
    error.status = 404;
    throw error;
  }
  if (!inScope(cell, user)) {
    const error = new Error('This spatial cell belongs to another municipality.');
    error.status = 403;
    throw error;
  }
  return cell;
};

// GET /api/v1/incidents - List incidents with filtering & pagination
router.get(
  '/',
  protect,
  authorize('operator', 'admin', 'field'),
  enforcePermission(ACTIONS.VIEW_INCIDENT),
  [
    query('status').optional().isString(),
    query('priority').optional().isString(),
    query('h3Index').optional().isString(),
    query('limit').optional().isInt({ min: 1, max: 200 }).toInt(),
  ],
  async (req, res, next) => {
    try {
      const limit = Math.min(Number(req.query.limit) || 100, 200);
      // Another city's incidents, crew phone numbers and notes are not this
      // operator's business just because the ID is guessable.
      const filter = { ...cityScope(req.user) };

      if (req.query.status) {
        const statuses = req.query.status.split(',').map((s) => s.trim().toUpperCase());
        filter.status = { $in: statuses };
      }
      if (req.query.priority) filter['action.priority'] = req.query.priority.toUpperCase();
      if (req.query.h3Index) filter.h3Index = req.query.h3Index;

      const incidents = await Incident.find(filter)
        .populate('operatorId', 'name email staffId')
        .populate('assignedCrewId', 'name phone')
        .sort({ detectedAt: -1 })
        .limit(limit)
        .lean();

      return res.json({ count: incidents.length, incidents });
    } catch (error) {
      return next(error);
    }
  }
);

// GET /api/v1/incidents/:id - Get single incident
router.get('/:incidentId', protect, authorize('operator', 'admin', 'field'), enforcePermission(ACTIONS.VIEW_INCIDENT), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.incidentId)) {
      return res.status(422).json({ message: 'Invalid incident ID format.' });
    }

    const incident = await Incident.findOne({
      _id: req.params.incidentId,
      ...cityScope(req.user),
    })
      .populate('operatorId', 'name email staffId')
      .populate('assignedCrewId', 'name phone')
      .lean();

    if (!incident) {
      return res.status(404).json({ message: 'Incident not found.' });
    }

    return res.json({ incident });
  } catch (error) {
    return next(error);
  }
});

// GET /api/v1/incidents/:h3Index/action - Synthesize action for critical cell
router.get('/:h3Index/action', protect, authorize('operator', 'admin'), enforcePermission(ACTIONS.VIEW_INCIDENT), async (req, res, next) => {
  try {
    const cell = await loadOperatorCell(req.params.h3Index, req.user);
    const transitAlerts = req.query.transitAlert ? (Array.isArray(req.query.transitAlert) ? req.query.transitAlert : [req.query.transitAlert]) : [];
    const action = await synthesizeAction(cell, transitAlerts);

    const activeLock = await CellLock.findOne({
      h3Index: cell.h3Index,
      expiresAt: { $gt: new Date() },
    }).lean();

    // The latest incident is the cell's current lifecycle state. It stays
    // visible after resolution so the operator can see what happened without
    // opening the field history.
    const incident = await Incident.findOne({ h3Index: cell.h3Index })
      .sort({ detectedAt: -1 })
      .select('_id status riskScore detectedAt operatorDecisionAt assignedCrewId dispatchedAt acknowledgedAt arrivedAt resolvedAt escalatedAt')
      .lean();

    return res.json({
      cell,
      action,
      lock: activeLock ? { ownerId: activeLock.lockOwnerId, expiresAt: activeLock.expiresAt } : null,
      incident,
    });
  } catch (error) {
    return res.status(error.status || 422).json({ message: error.message });
  }
});

// POST /api/v1/incidents/:h3Index/lock - Acquire mutex on cell decision
router.post('/:h3Index/lock', protect, authorize('operator', 'admin'), async (req, res, next) => {
  try {
    await loadOperatorCell(req.params.h3Index, req.user);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 60 * 1000); // 60s TTL

    const activeLock = await CellLock.findOne({
      h3Index: req.params.h3Index,
      expiresAt: { $gt: now },
    }).lean();

    if (activeLock && String(activeLock.lockOwnerId) !== String(req.user._id)) {
      return res.status(409).json({
        status: 'LOCKED_BY_OTHER_OPERATOR',
        message: 'Another operator is currently evaluating this spatial cell.',
        lock: {
          ownerId: activeLock.lockOwnerId,
          expiresAt: activeLock.expiresAt,
        },
      });
    }

    if (activeLock) {
      const lock = await CellLock.findByIdAndUpdate(
        activeLock._id,
        { $set: { expiresAt } },
        { returnDocument: 'after' }
      ).lean();
      return res.status(201).json({ status: 'LOCK_ACQUIRED', lock });
    }

    await CellLock.deleteMany({
      h3Index: req.params.h3Index,
      expiresAt: { $lte: now },
    });

    const lock = await CellLock.create({
      h3Index: req.params.h3Index,
      lockOwnerId: req.user._id,
      expiresAt,
    });

    return res.status(201).json({ status: 'LOCK_ACQUIRED', lock: lock.toObject() });
  } catch (error) {
    if (error.code === 11000) {
      const activeLock = await CellLock.findOne({
        h3Index: req.params.h3Index,
        expiresAt: { $gt: new Date() },
      }).lean();
      return res.status(409).json({
        status: 'LOCKED_BY_OTHER_OPERATOR',
        message: 'Another operator is currently evaluating this spatial cell.',
        lock: activeLock
          ? {
              ownerId: activeLock.lockOwnerId,
              expiresAt: activeLock.expiresAt,
            }
          : null,
      });
    }
    return next(error);
  }
});

// POST /api/v1/incidents/:h3Index/decision - Operator approval or override
router.post(
  '/:h3Index/decision',
  protect,
  authorize('operator', 'admin'),
  enforcePermission(ACTIONS.DISPATCH_CREW),
  requireMfa(),
  verifyMfaToken(),
  [
    body('decision').isIn(['approve', 'override']).withMessage('decision must be approve or override.'),
    body('overrideReason').optional().isString().trim(),
  ],
  requireValidInput,
  async (req, res, next) => {
    try {
      const { decision, overrideReason } = req.body;
      const cell = await loadOperatorCell(req.params.h3Index, req.user);

      const lock = await CellLock.findOne({
        h3Index: cell.h3Index,
        lockOwnerId: req.user._id,
        expiresAt: { $gt: new Date() },
      }).lean();

      if (!lock) {
        return res.status(409).json({
          status: 'LOCK_REQUIRED',
          message: 'An active cell lock owned by your session is required before committing an incident decision.',
        });
      }

      // Approving the same cell twice must not open two incidents. The lock
      // prevents concurrent operators; this covers the sequential case.
      if (decision === 'approve') {
        const openIncident = await Incident.findOne({
          h3Index: cell.h3Index,
          status: { $in: ['APPROVED', 'DISPATCHED', 'ACKNOWLEDGED', 'ARRIVED'] },
        })
          .sort({ detectedAt: -1 })
          .lean();

        if (openIncident) {
          await CellLock.deleteOne({ _id: lock._id });
          return res.status(409).json({
            status: 'INCIDENT_ALREADY_OPEN',
            message: 'An open incident already exists for this cell.',
            incident: openIncident,
          });
        }
      }

      const action = await synthesizeAction(cell);
      const incident = await Incident.create({
        h3Index: cell.h3Index,
        cityCode: req.user.cityCode || cell.cityCode || undefined,
        riskScore: cell.compositeRisk,
        scores: cell.scores,
        action,
        status: decision === 'approve' ? 'APPROVED' : 'OVERRIDDEN',
        operatorId: req.user._id,
        operatorDecisionAt: new Date(),
        overrideReason: decision === 'override' ? overrideReason || 'Operator manual intervention' : undefined,
        lockOwnerId: req.user._id,
      });

      await CellLock.deleteOne({ _id: lock._id });

      await AuditLog.create({
        actorId: req.user._id,
        action: `INCIDENT_${decision.toUpperCase()}`,
        entityType: 'incident',
        entityId: incident._id.toString(),
        metadata: {
          h3Index: cell.h3Index,
          riskScore: cell.compositeRisk,
          decision,
          overrideReason,
        },
      });

      broadcastIncident(incident);
      return res.status(201).json({ incident });
    } catch (error) {
      return next(error);
    }
  }
);

// PATCH /api/v1/incidents/:incidentId/assign - Dispatch to field crew
router.patch(
  '/:incidentId/assign',
  protect,
  authorize('operator', 'admin'),
  [body('crewId').isMongoId().withMessage('A valid crewId is required.')],
  requireValidInput,
  async (req, res, next) => {
    try {
      if (!mongoose.isValidObjectId(req.params.incidentId)) {
        return res.status(422).json({ message: 'Invalid incident ID format.' });
      }

      const existing = await Incident.findOne({
        _id: req.params.incidentId,
        ...cityScope(req.user),
      }).lean();
      if (!existing) {
        return res.status(404).json({ message: 'Incident not found.' });
      }

      // A closed or overridden incident is not reopened by assigning a crew.
      const ASSIGNABLE_STATUSES = ['APPROVED', 'DISPATCHED', 'ACKNOWLEDGED', 'ARRIVED', 'ESCALATED'];
      if (!ASSIGNABLE_STATUSES.includes(existing.status)) {
        return res.status(409).json({
          message: `An incident with status ${existing.status} cannot be assigned.`,
        });
      }

      // A dispatch may only target a real, active crew account in the same
      // municipality. Without this, any ID could be marked as a destination.
      const crew = await User.findById(req.body.crewId);
      if (!crew || crew.role !== 'field_crew' || crew.active === false) {
        return res.status(422).json({ message: 'Assignments must target an active field crew account.' });
      }
      if (existing.cityCode && crew.cityCode && !isSameCity(crew.cityCode, existing.cityCode)) {
        return res.status(422).json({ message: 'That crew member belongs to a different municipality.' });
      }

      const incident = await Incident.findByIdAndUpdate(
        existing._id,
        {
          $set: {
            assignedCrewId: req.body.crewId,
            status: 'DISPATCHED',
            dispatchedAt: new Date(),
          },
        },
        { returnDocument: 'after' }
      )
        .populate('assignedCrewId', 'name phone')
        .lean();

      if (!incident) {
        return res.status(404).json({ message: 'Incident not found.' });
      }

      await AuditLog.create({
        actorId: req.user._id,
        action: 'INCIDENT_ASSIGNED',
        entityType: 'incident',
        entityId: incident._id.toString(),
        metadata: { crewId: req.body.crewId, status: 'DISPATCHED' },
      });

      broadcastIncident(incident);
      return res.json({ incident });
    } catch (error) {
      return next(error);
    }
  }
);

// POST /api/v1/incidents/:incidentId/notes - Add field/operator note
router.post(
  '/:incidentId/notes',
  protect,
  authorize('operator', 'admin', 'field'),
  [
    body('note')
      .isString()
      .trim()
      .notEmpty()
      .withMessage('Note text is required.')
      .isLength({ max: 2000 })
      .withMessage('Note text must be 2000 characters or fewer.'),
  ],
  requireValidInput,
  async (req, res, next) => {
    try {
      if (!mongoose.isValidObjectId(req.params.incidentId)) {
        return res.status(422).json({ message: 'Invalid incident ID format.' });
      }

      const incident = await Incident.findOneAndUpdate(
        { _id: req.params.incidentId, ...cityScope(req.user) },
        {
          $push: {
            fieldNotes: {
              crewId: req.user._id,
              note: req.body.note.trim(),
              timestamp: new Date(),
            },
          },
        },
        { returnDocument: 'after' }
      ).lean();

      if (!incident) {
        return res.status(404).json({ message: 'Incident not found.' });
      }

      return res.json({ incident });
    } catch (error) {
      return next(error);
    }
  }
);

export default router;
