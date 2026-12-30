import { createHash, randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { EmailApproval } from '../models/EmailApproval.js';
import { Incident } from '../models/Incident.js';
import { SpatialCell } from '../models/SpatialCell.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import { synthesizeAction } from './actionSynthesizer.js';
import { sendEmail } from './email.js';
import { sendSms } from './sms.js';
import { broadcastIncident } from '../engine/stream.js';
import { getCityCodeVariants, isSameCity } from './cityConfig.js';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OPEN_STATUSES = ['APPROVED', 'DISPATCHED', 'ACKNOWLEDGED', 'ARRIVED'];
const DECIDABLE_STATUSES = ['DETECTED', 'APPROVED'];

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

export function hashApprovalToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

/** Remove the one-time approval token before a URL is written to any log. */
export function redactApprovalUrl(url) {
  return String(url || '').replace(/(\/api\/v1\/approval\/)[^/?#\s]+/i, '$1[redacted]');
}

export function approvalExpired(request, now = new Date()) {
  return Boolean(request?.expiresAt && new Date(request.expiresAt).getTime() <= now.getTime());
}

export function isPendingApproval(request, now = new Date()) {
  return Boolean(request && request.status === 'pending' && !approvalExpired(request, now));
}

export function approvalTtlMinutes() {
  const raw = Number(process.env.EMAIL_APPROVAL_TTL_MINUTES);
  if (!Number.isFinite(raw) || raw <= 0) return 60;
  return Math.min(1440, Math.max(5, Math.round(raw)));
}

/** Public base URL the operator reaches from the email link. */
export function approvalBaseUrl() {
  const configured =
    process.env.EMAIL_APPROVAL_BASE_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    process.env.FRONTEND_URL ||
    'http://localhost:5000';
  return String(configured).replace(/\/+$/, '');
}

export function approvalLink(token) {
  return `${approvalBaseUrl()}/api/v1/approval/${encodeURIComponent(token)}`;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Trim an optional operator note and cap it at 500 characters. */
export function normalizeDecisionNote(note) {
  if (note === undefined || note === null) return null;
  const text = String(note).replace(/\s+/g, ' ').trim().slice(0, 500);
  return text || null;
}

/** Safe view of one approval request for the operator console. */
export function publicApprovalView(request, now = new Date()) {
  if (!request) return null;
  const pending = isPendingApproval(request, now);
  const expiresAt = request.expiresAt ? new Date(request.expiresAt) : null;
  return {
    id: String(request._id || ''),
    incidentId: request.incidentId ? String(request.incidentId) : null,
    runId: request.runId || null,
    h3Index: request.h3Index || null,
    cityCode: request.cityCode || null,
    status: request.status || 'pending',
    severity: request.proposal?.severity || null,
    category: request.proposal?.category || null,
    effectiveRisk: request.proposal?.effectiveRisk ?? null,
    crewName: request.proposal?.crewName || null,
    recipientCount: (request.recipientEmails || []).length,
    createdAt: request.createdAt || null,
    expiresAt: request.expiresAt || null,
    decidedAt: request.decidedAt || null,
    decisionNote: request.decisionNote || null,
    minutesLeft:
      pending && expiresAt
        ? Math.max(1, Math.ceil((expiresAt.getTime() - now.getTime()) / 60000))
        : 0,
  };
}

/** Pending requests and recent decisions for the operator console. */
export async function listApprovalRequests({
  cityCode = null,
  now = new Date(),
  pendingLimit = 20,
  recentLimit = 20,
} = {}) {
  const scope = {};
  if (cityCode) {
    const variants = getCityCodeVariants(cityCode);
    if (variants.length) scope.cityCode = { $in: variants };
  }
  const [pending, recent] = await Promise.all([
    EmailApproval.find({ ...scope, status: 'pending', expiresAt: { $gt: now } })
      .sort({ expiresAt: 1 })
      .limit(pendingLimit)
      .lean(),
    EmailApproval.find({
      ...scope,
      status: { $in: ['approved', 'rejected', 'expired', 'failed', 'superseded'] },
    })
      .sort({ decidedAt: -1, updatedAt: -1 })
      .limit(recentLimit)
      .lean(),
  ]);
  return {
    generatedAt: now.toISOString(),
    pending: pending.map((request) => publicApprovalView(request, now)),
    recent: recent.map((request) => publicApprovalView(request, now)),
  };
}

/** Plain-text email that shows the operator exactly what approval will send. */
export function buildApprovalEmail({ proposal, cell, operatorName, link, expiresAt }) {
  const resources = (proposal.recommendedResources || []).join(', ') || 'field inspection';
  const expires = expiresAt ? new Date(expiresAt).toISOString() : 'soon';
  return [
    `Hello ${operatorName || 'Operator'},`,
    '',
    'The 5-agent loop found an event that needs your approval.',
    '',
    `H3 cell: ${proposal.h3Index}`,
    `City: ${proposal.cityCode || cell?.cityCode || 'unknown'}`,
    `Severity: ${proposal.severity || 'HIGH'}`,
    `Effective risk: ${Number(proposal.effectiveRisk || 0).toFixed(1)}/10`,
    `Category: ${proposal.category || 'municipal-hazard'}`,
    proposal.runId ? `Agent run: ${proposal.runId}` : null,
    '',
    'Message the crew will get:',
    proposal.dispatchMessage || 'Field inspection required.',
    '',
    `Recommended resources: ${resources}`,
    `Crew on standby: ${proposal.crewName || 'next active crew'}`,
    '',
    'Open this link to approve or reject. No login is needed:',
    link,
    '',
    'If you approve, the system:',
    '1. Marks the incident approved by you.',
    '2. Assigns the crew and changes the status to DISPATCHED.',
    '3. Sends the dispatch message to the crew by email.',
    '',
    'If you reject, the incident is overridden and nothing is sent.',
    `This link works once and expires at ${expires}.`,
    '',
    '- Metabolic City',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

async function pickOperators(cityCode) {
  const operators = await User.find({ role: 'operator', active: true });
  const withEmail = (users) => users.filter((user) => EMAIL_PATTERN.test(String(user.email || '')));
  const valid = withEmail(operators);
  const variants = getCityCodeVariants(cityCode);
  const local = variants.length ? valid.filter((user) => variants.includes(user.cityCode)) : valid;
  if (local.length) return local.slice(0, 3);
  if (valid.length) return valid.slice(0, 3);
  const admins = withEmail(await User.find({ role: 'administrator', active: true }));
  return admins.slice(0, 3);
}

async function pickCrew(cityCode, crewId) {
  if (crewId && mongoose.isValidObjectId(crewId)) {
    const crew = await User.findById(crewId);
    if (
      crew &&
      crew.role === 'field_crew' &&
      crew.active !== false &&
      (!cityCode || !crew.cityCode || isSameCity(cityCode, crew.cityCode))
    ) {
      return crew;
    }
  }
  const crews = await User.find({ role: 'field_crew', active: true });
  const variants = getCityCodeVariants(cityCode);
  return crews.find((crew) => !variants.length || variants.includes(crew.cityCode)) || crews[0] || null;
}

/**
 * Called by the 5-agent loop. It creates a DETECTED incident and emails the
 * operator a one-time approval link. Nothing is dispatched until the operator
 * clicks approve in that email.
 */
export async function requestEmailApproval(payload = {}, deps = {}) {
  const deliver = deps.sendEmail || sendEmail;
  const h3Index = typeof payload.h3Index === 'string' ? payload.h3Index.trim() : '';
  if (!h3Index) throw httpError(422, 'h3Index is required.');

  const cell = await SpatialCell.findOne({ h3Index }).lean();
  if (!cell) throw httpError(404, 'H3 spatial cell not found.');
  const cityCode = cell.cityCode || payload.cityCode || null;

  const openIncident = await Incident.findOne({ h3Index, status: { $in: OPEN_STATUSES } })
    .sort({ detectedAt: -1 })
    .lean();
  if (openIncident) {
    return {
      action: 'approval-request',
      requested: false,
      emailed: false,
      reason: 'incident-already-open',
      incidentId: String(openIncident._id),
      status: openIncident.status,
    };
  }

  const pending = await EmailApproval.findOne({
    h3Index,
    status: 'pending',
    expiresAt: { $gt: new Date() },
  }).lean();
  if (pending) {
    return {
      action: 'approval-request',
      requested: false,
      emailed: false,
      reason: 'approval-already-pending',
      approvalId: String(pending._id),
      expiresAt: pending.expiresAt,
    };
  }

  const operators = await pickOperators(cityCode);
  if (!operators.length) {
    throw httpError(409, 'No active operator or administrator with an email address.');
  }
  const crew = await pickCrew(cityCode, payload.crewId);
  if (!crew) throw httpError(409, 'No active field crew available for dispatch.');

  const severity = String(payload.severity || '').toUpperCase();
  const action = synthesizeAction(cell);
  if (['CRITICAL', 'HIGH', 'MODERATE', 'LOW'].includes(severity)) action.priority = severity;
  if (typeof payload.dispatchMessage === 'string' && payload.dispatchMessage.trim()) {
    action.dispatchText = payload.dispatchMessage.trim().slice(0, 1000);
  }
  if (Array.isArray(payload.recommendedResources) && payload.recommendedResources.length) {
    action.recommendedResources = payload.recommendedResources.map(String).slice(0, 12);
  }
  const effectiveRisk = Number(payload.effectiveRisk ?? cell.compositeRisk ?? 0) || 0;

  const incident = await Incident.create({
    h3Index,
    cityCode: cityCode || undefined,
    riskScore: effectiveRisk,
    scores: cell.scores,
    action,
    status: 'DETECTED',
    approvalChannel: 'email',
    agentRunId: payload.runId ? String(payload.runId).slice(0, 120) : undefined,
  });

  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + approvalTtlMinutes() * 60 * 1000);
  const proposal = {
    severity: action.priority,
    category: payload.category || 'municipal-hazard',
    effectiveRisk,
    dispatchMessage: action.dispatchText,
    recommendedResources: action.recommendedResources,
    crewName: crew.name,
  };

  const request = await EmailApproval.create({
    h3Index,
    cityCode,
    incidentId: incident._id,
    runId: payload.runId ? String(payload.runId) : null,
    tokenHash: hashApprovalToken(token),
    status: 'pending',
    expiresAt,
    operatorId: operators[0]._id,
    operatorRole: operators[0].role,
    recipientEmails: operators.map((operator) => String(operator.email).toLowerCase()),
    crewId: crew._id,
    requestedBy: 'intelligence',
    proposal,
  });

  const body = buildApprovalEmail({
    proposal: { ...proposal, h3Index, cityCode, runId: payload.runId },
    cell,
    operatorName: operators[0].name || 'Operator',
    link: approvalLink(token),
    expiresAt,
  });
  const subject = `[METABOLIC CITY APPROVAL] ${action.priority} ${h3Index}`;
  const emailResults = [];
  for (const operator of operators) {
    try {
      emailResults.push({ email: operator.email, ...(await deliver(operator.email, subject, body)) });
    } catch (error) {
      emailResults.push({ email: operator.email, sent: false, error: error.message });
    }
  }
  const emailed = emailResults.some((result) => result.sent);
  if (!emailed) {
    await EmailApproval.updateOne(
      { _id: request._id },
      { $set: { status: 'failed', emailResults } }
    );
    await Incident.deleteOne({ _id: incident._id });
    return {
      action: 'approval-request',
      requested: false,
      emailed: false,
      reason: 'email-not-sent',
      emailResults: emailResults.map((result) => ({
        sent: Boolean(result.sent),
        reason: result.reason || result.error || null,
      })),
    };
  }

  await EmailApproval.updateOne({ _id: request._id }, { $set: { emailResults } });
  await AuditLog.create({
    action: 'EMAIL_APPROVAL_REQUESTED',
    entityType: 'incident',
    entityId: incident._id.toString(),
    metadata: {
      h3Index,
      runId: payload.runId || null,
      approvalId: request._id.toString(),
      recipients: operators.length,
      severity: action.priority,
    },
  });

  return {
    action: 'approval-request',
    requested: true,
    emailed: true,
    approvalId: request._id.toString(),
    incidentId: incident._id.toString(),
    expiresAt,
    operators: operators.length,
    crew: { id: crew._id.toString(), name: crew.name },
    status: 'pending',
  };
}

const EXPIRED_REASON = 'Approval link expired without operator decision';

/** Close the DETECTED incident that was waiting for this approval link. */
async function closeIncidentForExpiredApproval(request) {
  if (!request?.incidentId || !mongoose.isValidObjectId(request.incidentId)) return null;
  const incident = await Incident.findOneAndUpdate(
    { _id: request.incidentId, status: 'DETECTED' },
    {
      $set: {
        status: 'OVERRIDDEN',
        overrideReason: EXPIRED_REASON,
        approvalChannel: 'email',
        emailApprovalId: request._id,
      },
    },
    { returnDocument: 'after' }
  ).lean();
  if (!incident) return null;
  await AuditLog.create({
    action: 'EMAIL_APPROVAL_EXPIRED',
    entityType: 'incident',
    entityId: incident._id.toString(),
    metadata: {
      h3Index: incident.h3Index,
      approvalId: String(request._id),
      channel: 'email',
      statusTo: 'OVERRIDDEN',
    },
  });
  broadcastIncident(incident);
  return incident;
}

/** Expire pending approvals and close their DETECTED incidents. */
export async function expireEmailApprovals(now = new Date()) {
  const pending = await EmailApproval.find({
    status: 'pending',
    expiresAt: { $lte: now },
  }).lean();
  let expired = 0;
  let closed = 0;
  for (const request of pending) {
    const claimed = await EmailApproval.findOneAndUpdate(
      { _id: request._id, status: 'pending' },
      { $set: { status: 'expired' } },
      { returnDocument: 'after' }
    ).lean();
    if (!claimed) continue;
    expired += 1;
    if (await closeIncidentForExpiredApproval(claimed)) closed += 1;
  }
  return { expired, closed };
}

export async function getApprovalByToken(token) {
  if (typeof token !== 'string' || token.length < 32) return null;
  const request = await EmailApproval.findOne({ tokenHash: hashApprovalToken(token) }).lean();
  if (!request) return null;
  if (request.status === 'pending' && approvalExpired(request)) {
    const expired = await EmailApproval.findOneAndUpdate(
      { _id: request._id, status: 'pending' },
      { $set: { status: 'expired' } },
      { returnDocument: 'after' }
    ).lean();
    if (expired) {
      await closeIncidentForExpiredApproval(expired);
      return expired;
    }
    return (await EmailApproval.findById(request._id).lean()) || { ...request, status: 'expired' };
  }
  return request;
}

/**
 * Apply the operator's email decision. "approve" approves the incident,
 * assigns the crew, changes status to DISPATCHED and notifies the crew.
 */
export async function decideEmailApproval(token, decision, meta = {}) {
  if (!['approve', 'reject'].includes(decision)) {
    return { ok: false, code: 422, message: 'Decision must be approve or reject.' };
  }
  const request = await getApprovalByToken(token);
  if (!request) {
    return { ok: false, code: 404, message: 'This approval link is not valid.' };
  }
  if (request.status === 'expired') {
    return { ok: false, code: 410, message: 'This approval link has expired. No action was taken.' };
  }
  if (request.status !== 'pending') {
    return {
      ok: false,
      code: 409,
      message: `This request was already ${request.status}. No second action was taken.`,
      request,
    };
  }

  const now = new Date();
  const nextStatus = decision === 'approve' ? 'approved' : 'rejected';
  const note = normalizeDecisionNote(meta.note);
  // Atomic claim: a double click or a replayed link cannot dispatch twice.
  const claimed = await EmailApproval.findOneAndUpdate(
    { _id: request._id, status: 'pending' },
    {
      $set: {
        status: nextStatus,
        decidedAt: now,
        decisionChannel: 'email',
        decidedByEmail: meta.email || request.recipientEmails?.[0] || null,
        decisionNote: note,
      },
    },
    { returnDocument: 'after' }
  ).lean();
  if (!claimed) {
    return { ok: false, code: 409, message: 'This request was already handled.', request };
  }

  if (decision === 'reject') {
    let incident = null;
    if (request.incidentId && mongoose.isValidObjectId(request.incidentId)) {
      incident = await Incident.findOneAndUpdate(
        { _id: request.incidentId, status: { $in: DECIDABLE_STATUSES } },
        {
          $set: {
            status: 'OVERRIDDEN',
            operatorId: request.operatorId,
            operatorDecisionAt: now,
            overrideReason: note
              ? `Rejected by operator by email: ${note}`
              : 'Rejected by operator by email',
            approvalChannel: 'email',
            emailApprovalId: request._id,
          },
        },
        { returnDocument: 'after' }
      ).lean();
    }
    await AuditLog.create({
      actorId: request.operatorId,
      action: 'EMAIL_APPROVAL_REJECTED',
      entityType: 'incident',
      entityId: String(request.incidentId || ''),
      metadata: {
        h3Index: request.h3Index,
        approvalId: String(request._id),
        channel: 'email',
        note,
      },
    });
    if (incident) broadcastIncident(incident);
    return { ok: true, decision: 'reject', request: claimed, incident };
  }

  const incident =
    request.incidentId && mongoose.isValidObjectId(request.incidentId)
      ? await Incident.findById(request.incidentId).lean()
      : await Incident.findOne({ h3Index: request.h3Index, status: { $in: DECIDABLE_STATUSES } })
          .sort({ detectedAt: -1 })
          .lean();
  if (!incident || !DECIDABLE_STATUSES.includes(incident.status)) {
    await EmailApproval.updateOne({ _id: request._id }, { $set: { status: 'superseded' } });
    return { ok: false, code: 409, message: 'This incident is already handled or closed.' };
  }

  let crew =
    request.crewId && mongoose.isValidObjectId(request.crewId)
      ? await User.findById(request.crewId)
      : null;
  if (!crew || crew.role !== 'field_crew' || crew.active === false) {
    crew = await pickCrew(incident.cityCode || request.cityCode, null);
  }
  if (!crew) {
    await EmailApproval.updateOne({ _id: request._id }, { $set: { status: 'failed' } });
    return { ok: false, code: 409, message: 'No active field crew is available. Nothing was dispatched.' };
  }

  const dispatchText =
    request.proposal?.dispatchMessage ||
    incident.action?.dispatchText ||
    `[METABOLIC CITY DISPATCH] Incident at H3 ${incident.h3Index}. Report to cell.`;

  const updated = await Incident.findOneAndUpdate(
    { _id: incident._id, status: { $in: DECIDABLE_STATUSES } },
    {
      $set: {
        status: 'DISPATCHED',
        operatorId: request.operatorId,
        operatorDecisionAt: now,
        approvalChannel: 'email',
        emailApprovalId: request._id,
        assignedCrewId: crew._id,
        dispatchedAt: now,
        'action.dispatchText': dispatchText,
      },
    },
    { returnDocument: 'after' }
  )
    .populate('assignedCrewId', 'name phone')
    .lean();
  if (!updated) {
    await EmailApproval.updateOne({ _id: request._id }, { $set: { status: 'superseded' } });
    return { ok: false, code: 409, message: 'This incident is already handled.' };
  }

  const sms = crew.phone
    ? await sendSms(crew.phone, dispatchText)
    : { sent: false, reason: 'crew_has_no_phone' };
  const email = crew.email
    ? await sendEmail(
        crew.email,
        `[METABOLIC CITY DISPATCH] H3 ${incident.h3Index}`,
        dispatchText
      )
    : { sent: false, reason: 'crew_has_no_email' };

  await EmailApproval.updateOne(
    { _id: request._id },
    {
      $set: {
        incidentId: updated._id,
        crewId: crew._id,
        dispatch: {
          dispatchMessage: dispatchText,
          smsSent: Boolean(sms?.sent),
          emailSent: Boolean(email?.sent),
        },
      },
    }
  );

  await AuditLog.create({
    actorId: request.operatorId,
    action: 'EMAIL_APPROVAL_APPROVED',
    entityType: 'incident',
    entityId: updated._id.toString(),
    metadata: {
      h3Index: incident.h3Index,
      approvalId: String(request._id),
      runId: request.runId || null,
      crewId: String(crew._id),
      channel: 'email',
      statusFrom: incident.status,
      statusTo: 'DISPATCHED',
      smsSent: Boolean(sms?.sent),
      emailSent: Boolean(email?.sent),
      note,
    },
  });

  broadcastIncident(updated);
  return {
    ok: true,
    decision: 'approve',
    request: claimed,
    incident: updated,
    crew: { id: String(crew._id), name: crew.name },
    sms,
    email,
    dispatchText,
  };
}

let expiryTimer = null;

/** Periodic sweep so a DETECTED incident closes even if nobody opens the link. */
export function startApprovalExpiryMonitor() {
  if (expiryTimer) return;
  const seconds = Number(process.env.EMAIL_APPROVAL_SWEEP_SECONDS);
  const intervalMs = Math.max(15000, (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000);
  const sweep = () => {
    expireEmailApprovals().catch((error) => {
      console.error('[email-approval] Expiry sweep failed:', error.message);
    });
  };
  sweep();
  expiryTimer = setInterval(sweep, intervalMs);
  if (typeof expiryTimer.unref === 'function') expiryTimer.unref();
}

export function stopApprovalExpiryMonitor() {
  if (!expiryTimer) return;
  clearInterval(expiryTimer);
  expiryTimer = null;
}
