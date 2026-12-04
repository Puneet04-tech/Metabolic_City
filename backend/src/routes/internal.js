import express from 'express';
import { timingSafeEqual } from 'crypto';
import mongoose from 'mongoose';
import { SpatialCell } from '../models/SpatialCell.js';
import { Incident } from '../models/Incident.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import { synthesizeAction } from '../services/actionSynthesizer.js';
import { sendSms } from '../services/sms.js';
import { broadcastIncident } from '../engine/stream.js';

const router = express.Router();

/**
 * Service-to-service endpoint for the Python intelligence agents.
 *
 * The agents run their LangGraph reasoning inside the Python service but the
 * incident lifecycle, crew records, SMS gateway and Socket.IO broadcasts all
 * live here. This route is the only write path back: it is guarded by a
 * shared secret (INTELLIGENCE_ACTION_KEY) instead of a user JWT, because the
 * caller is a service, not a person. Every action still writes an AuditLog
 * entry so operator consoles can see exactly what the agent did.
 */
function requireIntelligenceKey(req, res, next) {
  const configuredKey = process.env.INTELLIGENCE_ACTION_KEY;
  const suppliedKey = req.headers['x-intelligence-key'];

  if (configuredKey && typeof suppliedKey === 'string') {
    const expected = Buffer.from(configuredKey);
    const supplied = Buffer.from(suppliedKey);
    if (expected.length === supplied.length && timingSafeEqual(expected, supplied)) {
      return next();
    }
  }

  return res.status(401).json({ message: 'Unauthorized: invalid intelligence service key.' });
}

const OPEN_STATUSES = ['APPROVED', 'DISPATCHED', 'ACKNOWLEDGED', 'ARRIVED'];

async function latestOpenIncident(h3Index) {
  return Incident.findOne({ h3Index, status: { $in: OPEN_STATUSES } })
    .sort({ detectedAt: -1 })
    .lean();
}

async function handleDispatch(body) {
  const { h3Index, crewId, message, runId } = body || {};
  if (!h3Index || typeof h3Index !== 'string') {
    const error = new Error('h3Index is required.');
    error.status = 422;
    throw error;
  }

  const cell = await SpatialCell.findOne({ h3Index }).lean();
  if (!cell) {
    const error = new Error('H3 spatial cell not found.');
    error.status = 404;
    throw error;
  }

  let incident = await latestOpenIncident(h3Index);
  let created = false;

  if (!incident) {
    const action = await synthesizeAction(cell);
    const doc = await Incident.create({
      h3Index: cell.h3Index,
      cityCode: cell.cityCode || undefined,
      riskScore: cell.compositeRisk,
      scores: cell.scores,
      action,
      status: 'APPROVED',
      operatorDecisionAt: new Date(),
    });
    incident = doc.toObject ? doc.toObject() : doc;
    created = true;
  }

  // Already dispatched/acknowledged/on-site: do not double-assign a crew.
  if (incident.status !== 'APPROVED') {
    return {
      action: 'dispatch',
      dispatched: false,
      reason: `incident already ${incident.status.toLowerCase()}`,
      incident,
      created,
    };
  }

  let crew = null;
  if (crewId && mongoose.isValidObjectId(crewId)) {
    crew = await User.findById(crewId);
    if (crew && (crew.role !== 'field_crew' || crew.active === false)) crew = null;
  }
  if (!crew) {
    const fallback = await User.findOne({ role: 'field_crew', active: true, cityCode: { $in: [cell.cityCode] } });
    crew = fallback || (await User.findOne({ role: 'field_crew', active: true }));
  }
  if (!crew) {
    const error = new Error('No active field crew available for dispatch.');
    error.status = 409;
    throw error;
  }

  const updated = await Incident.findByIdAndUpdate(
    incident._id,
    {
      $set: {
        assignedCrewId: crew._id,
        status: 'DISPATCHED',
        dispatchedAt: new Date(),
      },
    },
    { returnDocument: 'after' }
  )
    .populate('assignedCrewId', 'name phone')
    .lean();

  const sms = crew.phone
    ? await sendSms(
        crew.phone,
        message ||
          `[METABOLIC CITY DISPATCH] ${incident.action?.dispatchText || `Incident at H3 ${h3Index}. Report to cell.`}`
      )
    : { sent: false, reason: 'crew_has_no_phone' };

  await AuditLog.create({
    action: 'AGENT_DISPATCH',
    entityType: 'incident',
    entityId: incident._id.toString(),
    metadata: {
      h3Index,
      runId: runId || null,
      crewId: String(crew._id),
      incidentCreated: created,
      smsSent: Boolean(sms?.sent),
    },
  });

  broadcastIncident(updated);
  return { action: 'dispatch', dispatched: true, incident: updated, crew: { id: String(crew._id), name: crew.name }, sms, created };
}

async function handleEscalate(body) {
  const { incidentId } = body || {};
  if (!incidentId || !mongoose.isValidObjectId(incidentId)) {
    const error = new Error('A valid incidentId is required.');
    error.status = 422;
    throw error;
  }

  const incident = await Incident.findById(incidentId).lean();
  if (!incident) {
    const error = new Error('Incident not found.');
    error.status = 404;
    throw error;
  }
  if (!OPEN_STATUSES.includes(incident.status)) {
    return { action: 'escalate', escalated: false, reason: `incident already ${incident.status.toLowerCase()}`, incident };
  }

  const updated = await Incident.findByIdAndUpdate(
    incident._id,
    { $set: { status: 'ESCALATED', escalatedAt: new Date() }, $inc: { escalationCount: 1 } },
    { returnDocument: 'after' }
  ).lean();

  const managers = await User.find({ role: 'administrator', active: true, phone: { $exists: true, $type: 'string' } });
  const smsResults = [];
  const text = `[METABOLIC CITY ESCALATION] Agent escalated incident at H3 ${incident.h3Index} (Risk: ${Number(incident.riskScore || 0).toFixed(1)}/10). Status was ${incident.status}.`;
  for (const manager of managers) {
    if (manager.phone) {
      try {
        smsResults.push(await sendSms(manager.phone, text));
      } catch (smsErr) {
        smsResults.push({ sent: false, error: smsErr.message });
      }
    }
  }

  await AuditLog.create({
    action: 'AGENT_ESCALATED',
    entityType: 'incident',
    entityId: incident._id.toString(),
    metadata: { h3Index: incident.h3Index, previousStatus: incident.status, runId: body.runId || null },
  });

  broadcastIncident(updated);
  return { action: 'escalate', escalated: true, incident: updated, sms: smsResults };
}

async function handleNotify(body) {
  const { phones, message } = body || {};
  if (!Array.isArray(phones) || !phones.length || phones.length > 10 || typeof message !== 'string' || !message.trim()) {
    const error = new Error('phones (1-10) and message are required.');
    error.status = 422;
    throw error;
  }
  const results = [];
  for (const phone of phones) {
    try {
      results.push(await sendSms(phone, message.slice(0, 1500)));
    } catch (smsErr) {
      results.push({ sent: false, error: smsErr.message });
    }
  }
  return { action: 'notify', results };
}

router.post('/agent-action', requireIntelligenceKey, async (req, res, next) => {
  try {
    const { action } = req.body || {};
    if (action === 'dispatch') return res.json(await handleDispatch(req.body));
    if (action === 'escalate') return res.json(await handleEscalate(req.body));
    if (action === 'notify') return res.json(await handleNotify(req.body));
    return res.status(422).json({ message: 'Unknown agent action.' });
  } catch (error) {
    return next(error);
  }
});

export default router;
