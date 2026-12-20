import express from 'express';
import { rateLimit } from 'express-rate-limit';
import {
  decideEmailApproval,
  escapeHtml,
  getApprovalByToken,
  listApprovalRequests,
} from '../services/emailApproval.js';
import { protect, authorize } from '../middleware/auth.js';

const router = express.Router();

const decisionLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many approval attempts. Wait a minute and try again.' },
});

// Pages under this router carry a one-time token in the URL or show a
// decision. Never cache them, never leak the URL as a referrer, never index.
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  next();
});

function layout(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #f4f7f6; color: #14211d; }
  main { max-width: 640px; margin: 24px auto; padding: 24px; background: #fff; border: 1px solid #d9e4df; border-radius: 12px; }
  h1 { margin: 0 0 8px; font-size: 1.4rem; }
  .badge { display: inline-block; padding: 3px 10px; border-radius: 999px; background: #e7f3ee; font-weight: 600; font-size: .85rem; }
  table { width: 100%; border-collapse: collapse; margin: 16px 0; }
  th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid #edf2f0; vertical-align: top; }
  th { width: 38%; color: #52645e; font-weight: 500; }
  .message { padding: 12px; background: #f7faf9; border-left: 4px solid #2f7d62; border-radius: 4px; white-space: pre-wrap; }
  form { margin: 12px 0 0; }
  label { display: block; margin-bottom: 5px; color: #52645e; font-size: .9rem; }
  textarea { box-sizing: border-box; width: 100%; min-height: 64px; padding: 8px; border: 1px solid #c9d7d1; border-radius: 8px; font: inherit; resize: vertical; }
  .actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 12px; }
  button { border: 0; border-radius: 8px; padding: 12px 18px; font-size: 1rem; font-weight: 600; cursor: pointer; }
  .approve { background: #1f7a5a; color: #fff; }
  .reject { background: #fff; color: #8a2b2b; border: 1px solid #d9b4b4; }
  .muted { color: #63736d; font-size: .9rem; }
  .ok { color: #1f7a5a; }
  .bad { color: #8a2b2b; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

function summaryRows(request) {
  const proposal = request.proposal || {};
  const resources = (proposal.recommendedResources || []).join(', ') || 'Field inspection';
  const note = request.decisionNote
    ? `<tr><th>Operator note</th><td>${escapeHtml(request.decisionNote)}</td></tr>`
    : '';
  return `<table>
    <tr><th>H3 cell</th><td>${escapeHtml(request.h3Index)}</td></tr>
    <tr><th>City</th><td>${escapeHtml(request.cityCode || 'unknown')}</td></tr>
    <tr><th>Severity</th><td>${escapeHtml(proposal.severity || 'HIGH')}</td></tr>
    <tr><th>Effective risk</th><td>${Number(proposal.effectiveRisk || 0).toFixed(1)}/10</td></tr>
    <tr><th>Category</th><td>${escapeHtml(proposal.category || 'municipal-hazard')}</td></tr>
    <tr><th>Resources</th><td>${escapeHtml(resources)}</td></tr>
    <tr><th>Crew on standby</th><td>${escapeHtml(proposal.crewName || 'next active crew')}</td></tr>
    ${note}
  </table>
  <p><strong>Message the crew will get</strong></p>
  <div class="message">${escapeHtml(proposal.dispatchMessage || 'Field inspection required.')}</div>`;
}

/**
 * Sanitized approval queue for the operator console. It never returns a token
 * hash, raw token, or recipient email address.
 */
router.get('/requests', protect, authorize('operator', 'admin'), async (req, res, next) => {
  try {
    const data = await listApprovalRequests({ cityCode: req.user.cityCode || null });
    return res.json(data);
  } catch (error) {
    return next(error);
  }
});

router.get('/:token', async (req, res, next) => {
  try {
    const request = await getApprovalByToken(req.params.token);
    if (!request) {
      return res
        .status(404)
        .type('html')
        .send(layout('Approval link not valid', '<h1>Approval link not valid</h1><p>This link is not recognised. No action was taken.</p>'));
    }
    if (request.status !== 'pending') {
      const message = {
        approved: 'This request was already approved and dispatched.',
        rejected: 'This request was already rejected.',
        expired: 'This link has expired. No action was taken.',
        failed: 'This request could not be dispatched.',
        superseded: 'This incident was already handled another way.',
      }[request.status] || `This request is ${request.status}.`;
      return res
        .status(request.status === 'expired' ? 410 : 409)
        .type('html')
        .send(
          layout(
            'Approval already handled',
            `<h1>Approval already handled</h1><p class="muted">${escapeHtml(message)}</p>${summaryRows(request)}`
          )
        );
    }
    const action = `/api/v1/approval/${encodeURIComponent(req.params.token)}/decide`;
    const body = `<h1>Operator approval</h1>
      <p><span class="badge">${escapeHtml(request.proposal?.severity || 'HIGH')}</span></p>
      ${summaryRows(request)}
      <p>If you approve, the incident is marked approved by you, the crew is assigned, the status changes to <strong>DISPATCHED</strong>, and the crew gets the message by SMS and email.</p>
      <form method="post" action="${action}">
        <label for="decision-note">Note for the audit record (optional)</label>
        <textarea id="decision-note" name="note" maxlength="500" rows="2" placeholder="Example: pump truck is already on the way"></textarea>
        <div class="actions">
          <button class="approve" type="submit" name="decision" value="approve">Approve and dispatch</button>
          <button class="reject" type="submit" name="decision" value="reject">Reject</button>
        </div>
      </form>
      <p class="muted">This link works once. It expires at ${escapeHtml(new Date(request.expiresAt).toISOString())}.</p>`;
    return res.type('html').send(layout('Operator approval', body));
  } catch (error) {
    return next(error);
  }
});

router.post('/:token/decide', decisionLimiter, async (req, res, next) => {
  try {
    const decision = String(req.body?.decision || '').toLowerCase();
    const result = await decideEmailApproval(req.params.token, decision, {
      ip: req.ip,
      note: req.body?.note,
    });
    if (!result.ok) {
      return res
        .status(result.code || 400)
        .type('html')
        .send(layout('Decision not applied', `<h1>Decision not applied</h1><p class="bad">${escapeHtml(result.message)}</p>`));
    }
    if (result.decision === 'reject') {
      return res.type('html').send(
        layout(
          'Rejected',
          `<h1 class="ok">Rejected</h1><p>The incident was overridden. No crew was dispatched and no message was sent.</p>${summaryRows(result.request)}`
        )
      );
    }
    const incident = result.incident || {};
    return res.type('html').send(
      layout(
        'Approved and dispatched',
        `<h1 class="ok">Approved and dispatched</h1>
        <p>The incident status is now <strong>${escapeHtml(incident.status || 'DISPATCHED')}</strong>.</p>
        <table>
          <tr><th>H3 cell</th><td>${escapeHtml(incident.h3Index || result.request?.h3Index)}</td></tr>
          <tr><th>Crew assigned</th><td>${escapeHtml(result.crew?.name || 'field crew')}</td></tr>
          <tr><th>SMS to crew</th><td>${result.sms?.sent ? 'Sent' : `Not sent (${escapeHtml(result.sms?.reason || result.sms?.error || 'unavailable')})`}</td></tr>
          <tr><th>Email to crew</th><td>${result.email?.sent ? 'Sent' : `Not sent (${escapeHtml(result.email?.reason || result.email?.error || 'unavailable')})`}</td></tr>
        </table>
        ${result.request?.decisionNote ? `<p><strong>Operator note</strong></p><div class="message">${escapeHtml(result.request.decisionNote)}</div>` : ''}
        <p><strong>Dispatch message</strong></p>
        <div class="message">${escapeHtml(result.dispatchText || '')}</div>`
      )
    );
  } catch (error) {
    return next(error);
  }
});

export default router;
