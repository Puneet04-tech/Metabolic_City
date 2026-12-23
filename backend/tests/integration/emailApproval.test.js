import express from 'express';
import request from 'supertest';
import approvalRoutes from '../../src/routes/approval.js';
import { Incident } from '../../src/models/Incident.js';
import { EmailApproval } from '../../src/models/EmailApproval.js';
import { SpatialCell } from '../../src/models/SpatialCell.js';
import { User } from '../../src/models/User.js';
import {
  expireEmailApprovals,
  listApprovalRequests,
  requestEmailApproval,
} from '../../src/services/emailApproval.js';

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use('/api/v1/approval', approvalRoutes);

async function seed() {
  const cell = await SpatialCell.create({
    h3Index: '883d914f17fffff',
    latitude: 23.2599,
    longitude: 77.4126,
    cityCode: 'CITY-MP-BPL',
    compositeRisk: 8.6,
    riskLevel: 'CRITICAL',
    scores: { mobility: 8, climate: 8, vulnerability: 8 },
  });
  const operator = await User.create({
    name: 'Test Operator',
    email: 'operator@example.test',
    cityCode: 'CITY-MP-BPL',
    role: 'operator',
    staffId: 'OP-E2E-1',
    password: 'test-password',
  });
  const crew = await User.create({
    name: 'Test Field Crew',
    email: 'crew@example.test',
    phone: '+919999900001',
    cityCode: 'CITY-MP-BPL',
    role: 'field_crew',
    staffId: 'CRW-E2E-1',
    password: 'test-password',
  });
  return { cell, operator, crew };
}

function requestPayload(cell, crew) {
  return {
    h3Index: cell.h3Index,
    runId: 'e2e-run-1',
    severity: 'CRITICAL',
    effectiveRisk: 8.6,
    dispatchMessage: 'Send the pump truck to the underpass.',
    recommendedResources: ['Municipal Dewatering Pump Truck'],
    crewId: String(crew._id),
    category: 'flood',
  };
}

describe('email approval end-to-end on the local test database', () => {
  it('approves from the email link and sets the incident to DISPATCHED', async () => {
    const { cell, operator, crew } = await seed();
    let emailBody = '';
    const result = await requestEmailApproval(requestPayload(cell, crew), {
      sendEmail: async (to, subject, body) => {
        emailBody = body;
        return { sent: true, provider: 'test', messageId: 'mail-1' };
      },
    });

    expect(result.requested).toBe(true);
    expect(result.emailed).toBe(true);
    const before = await Incident.findById(result.incidentId).lean();
    expect(before.status).toBe('DETECTED');

    const tokenMatch = emailBody.match(/\/api\/v1\/approval\/([a-f0-9]{64})/);
    expect(tokenMatch).toBeTruthy();

    // The form page must not use no-referrer, or Chrome sends Origin: null.
    const page = await request(app).get(`/api/v1/approval/${tokenMatch[1]}`);
    expect(page.status).toBe(200);
    expect(page.headers['referrer-policy']).toBe('same-origin');
    expect(page.text).toContain('Approve and dispatch');

    const queueBefore = await listApprovalRequests({ cityCode: 'CITY-MP-BPL' });
    expect(queueBefore.pending).toHaveLength(1);
    expect(queueBefore.pending[0].h3Index).toBe(cell.h3Index);
    expect(queueBefore.pending[0].minutesLeft).toBeGreaterThan(0);
    expect(JSON.stringify(queueBefore)).not.toContain('operator@example.test');
    expect(JSON.stringify(queueBefore)).not.toContain('tokenHash');

    const response = await request(app)
      .post(`/api/v1/approval/${tokenMatch[1]}/decide`)
      .type('form')
      .send({ decision: 'approve', note: '  Pump truck is already on the way.  ' });

    expect(response.status).toBe(200);
    expect(response.text).toContain('Approved and dispatched');
    expect(response.text).toContain('Pump truck is already on the way.');

    const after = await Incident.findById(result.incidentId).lean();
    expect(after.status).toBe('DISPATCHED');
    expect(String(after.operatorId)).toBe(String(operator._id));
    expect(after.operatorDecisionAt).toBeTruthy();
    expect(String(after.assignedCrewId)).toBe(String(crew._id));
    expect(after.dispatchedAt).toBeTruthy();

    const approval = await EmailApproval.findById(result.approvalId).lean();
    expect(approval.status).toBe('approved');
    expect(approval.decisionNote).toBe('Pump truck is already on the way.');
    const queueAfter = await listApprovalRequests({ cityCode: 'CITY-MP-BPL' });
    expect(queueAfter.pending).toHaveLength(0);
    expect(queueAfter.recent[0].decisionNote).toBe('Pump truck is already on the way.');
    // A second click must not dispatch again.
    const replay = await request(app)
      .post(`/api/v1/approval/${tokenMatch[1]}/decide`)
      .type('form')
      .send({ decision: 'approve' });
    expect(replay.status).toBe(409);
  });

  it('rejects from the email link with a note and sends nothing to the crew', async () => {
    const { cell, crew } = await seed();
    let emailBody = '';
    let emailsSent = 0;
    const result = await requestEmailApproval(requestPayload(cell, crew), {
      sendEmail: async (to, subject, body) => {
        emailsSent += 1;
        emailBody = body;
        return { sent: true, provider: 'test', messageId: 'mail-reject' };
      },
    });
    const tokenMatch = emailBody.match(/\/api\/v1\/approval\/([a-f0-9]{64})/);
    expect(tokenMatch).toBeTruthy();

    const response = await request(app)
      .post(`/api/v1/approval/${tokenMatch[1]}/decide`)
      .type('form')
      .send({ decision: 'reject', note: 'False alarm; no flooding on site.' });

    expect(response.status).toBe(200);
    expect(response.text).toContain('Rejected');
    expect(response.text).toContain('False alarm; no flooding on site.');
    expect(emailsSent).toBe(1);

    const incident = await Incident.findById(result.incidentId).lean();
    expect(incident.status).toBe('OVERRIDDEN');
    expect(incident.overrideReason).toContain('False alarm; no flooding on site.');
    const approval = await EmailApproval.findById(result.approvalId).lean();
    expect(approval.status).toBe('rejected');
    expect(approval.decisionNote).toBe('False alarm; no flooding on site.');
    expect(approval.dispatch).toBeUndefined();
  });

  it('closes the DETECTED incident when the approval link expires', async () => {
    const { cell, crew } = await seed();
    const result = await requestEmailApproval(requestPayload(cell, crew), {
      sendEmail: async () => ({ sent: true, provider: 'test', messageId: 'mail-2' }),
    });
    await EmailApproval.updateOne(
      { _id: result.approvalId },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );

    const sweep = await expireEmailApprovals();
    expect(sweep.expired).toBe(1);
    expect(sweep.closed).toBe(1);

    const incident = await Incident.findById(result.incidentId).lean();
    expect(incident.status).toBe('OVERRIDDEN');
    expect(incident.overrideReason).toMatch(/expired/i);
    const approval = await EmailApproval.findById(result.approvalId).lean();
    expect(approval.status).toBe('expired');
  });
});
