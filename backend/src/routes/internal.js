import express from 'express';
import { timingSafeEqual } from 'crypto';
import mongoose from 'mongoose';
import { SpatialCell } from '../models/SpatialCell.js';
import { Incident } from '../models/Incident.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import { sendSms } from '../services/sms.js';
import { sendEmail } from '../services/email.js';
import { requestEmailApproval } from '../services/emailApproval.js';
import { broadcastIncident } from '../engine/stream.js';
import { getCityCodeVariants, isSameCity } from '../services/cityConfig.js';

const router = express.Router();

/**
 * Service-to-service endpoint for the Python intelligence agents.
 *
 * The agents run their LangGraph reasoning inside the Python service but the
 * incident lifecycle, crew records, SMS gateway and Socket.IO broadcasts all
 * live here. This route is the only write path back. It is guarded by a
 * shared secret (INTELLIGENCE_ACTION_KEY) instead of a user JWT, because the
 * caller is a service, not a person. Field dispatch still requires an
 * operator-approved incident: PRD rule 4, human approval for critical actions.
 * Every action writes an AuditLog entry.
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

/** True only for an incident an operator approved through the decision flow. */
export function isOperatorApprovedIncident(incident) {
  return Boolean(incident && incident.operatorId && incident.operatorDecisionAt);
}

async function latestOpenIncident(h3Index) {
  return Incident.findOne({ h3Index, status: { $in: OPEN_STATUSES } })
    .sort({ detectedAt: -1 })
    .lean();
}

export async function handleDispatch(body) {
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

  const incident = await latestOpenIncident(h3Index);
  if (!incident || !isOperatorApprovedIncident(incident)) {
    const error = new Error(
      'Field dispatch requires an operator-approved incident. Approve the cell in the operator console first.'
    );
    error.status = 409;
    throw error;
  }

  // Already dispatched/acknowledged/on-site: do not double-assign a crew.
  if (incident.status !== 'APPROVED') {
    return {
      action: 'dispatch',
      dispatched: false,
      reason: `incident already ${incident.status.toLowerCase()}`,
      incident,
    };
  }

  if (crewId && !mongoose.isValidObjectId(crewId)) {
    const error = new Error('Invalid crewId format.');
    error.status = 422;
    throw error;
  }

  let crew = null;
  if (crewId && mongoose.isValidObjectId(crewId)) {
    crew = await User.findById(crewId);
    if (crew && (crew.role !== 'field_crew' || crew.active === false)) crew = null;
    // A crew from another municipality is not a valid dispatch target.
    if (crew && cell.cityCode && crew.cityCode && !isSameCity(cell.cityCode, crew.cityCode)) {
      crew = null;
    }
  }
  if (!crew) {
    const crewCities = getCityCodeVariants(cell.cityCode);
    // Never fall back to a crew outside the cell's municipality. A cell with
    // no city can still use any active crew.
    crew = await User.findOne({
      role: 'field_crew',
      active: true,
      ...(crewCities.length ? { cityCode: { $in: crewCities } } : {}),
    });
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

  const dispatchText =
    message ||
    `[METABOLIC CITY DISPATCH] ${incident.action?.dispatchText || `Incident at H3 ${h3Index}. Report to cell.`}`;
  const sms = crew.phone
    ? await sendSms(crew.phone, dispatchText)
    : { sent: false, reason: 'crew_has_no_phone' };
  // Email is a parallel channel: a crew member may have one, the other, or both.
  const email = crew.email
    ? await sendEmail(crew.email, `[METABOLIC CITY DISPATCH] H3 ${h3Index}`, dispatchText)
    : { sent: false, reason: 'crew_has_no_email' };

  await AuditLog.create({
    action: 'AGENT_DISPATCH',
    entityType: 'incident',
    entityId: incident._id.toString(),
    metadata: {
      h3Index,
      runId: runId || null,
      crewId: String(crew._id),
      smsSent: Boolean(sms?.sent),
      emailSent: Boolean(email?.sent),
    },
  });

  broadcastIncident(updated);
  return {
    action: 'dispatch',
    dispatched: true,
    incident: updated,
    crew: { id: String(crew._id), name: crew.name },
    sms,
    email,
  };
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

  const allManagers = await User.find({ role: 'administrator', active: true });
  const cityVariants = getCityCodeVariants(incident.cityCode);
  const managers = cityVariants.length
    ? allManagers.filter((manager) => cityVariants.includes(manager.cityCode))
    : allManagers;
  const smsResults = [];
  const emailResults = [];
  const text = `[METABOLIC CITY ESCALATION] Agent escalated incident at H3 ${incident.h3Index} (Risk: ${Number(incident.riskScore || 0).toFixed(1)}/10). Status was ${incident.status}.`;
  for (const manager of managers) {
    if (manager.phone) {
      try {
        smsResults.push(await sendSms(manager.phone, text));
      } catch (smsErr) {
        smsResults.push({ sent: false, error: smsErr.message });
      }
    }
    if (manager.email) {
      try {
        emailResults.push(await sendEmail(manager.email, `[METABOLIC CITY ESCALATION] H3 ${incident.h3Index}`, text));
      } catch (mailErr) {
        emailResults.push({ sent: false, error: mailErr.message });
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
  return { action: 'escalate', escalated: true, incident: updated, sms: smsResults, email: emailResults };
}

async function handleNotify(body) {
  const { phones, emails, message, subject } = body || {};
  const phoneList = Array.isArray(phones) ? phones : [];
  const emailList = Array.isArray(emails) ? emails : [];
  const hasRecipients = phoneList.length + emailList.length > 0;
  if (
    !hasRecipients ||
    phoneList.length > 10 ||
    emailList.length > 10 ||
    typeof message !== 'string' ||
    !message.trim()
  ) {
    const error = new Error('message and 1-10 phones and/or emails are required.');
    error.status = 422;
    throw error;
  }

  const text = message.slice(0, 1500);
  const results = [];
  for (const phone of phoneList) {
    try {
      results.push(await sendSms(phone, text));
    } catch (smsErr) {
      results.push({ sent: false, error: smsErr.message });
    }
  }
  for (const address of emailList) {
    try {
      results.push(await sendEmail(address, subject || '[METABOLIC CITY ALERT]', text));
    } catch (mailErr) {
      results.push({ sent: false, error: mailErr.message });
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
    // The autonomous loop asks for human approval here. This action only
    // creates a pending approval and sends the email; it never dispatches.
    if (action === 'approval-request') return res.json(await requestEmailApproval(req.body));
    return res.status(422).json({ message: 'Unknown agent action.' });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ message: error.message });
    return next(error);
  }
});

export default router;
