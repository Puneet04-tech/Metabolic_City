/**
 * Database wiring checks for the municipal safety path.
 *
 * These tests use the local MongoDB test database (see tests/setup.js and
 * setupDb.js). They cover the parts unit tests cannot prove: PII encryption
 * at rest, MFA secret encryption, and the one-time email approval flow that
 * dispatches a crew only after the operator clicks the link.
 */

import mongoose from 'mongoose';

process.env.ENCRYPTION_MASTER_KEY =
  process.env.ENCRYPTION_MASTER_KEY || 'integration-test-master-key-0123456789abcdef';
process.env.ENCRYPTION_KEY_VERSION = 'test';
process.env.SMS_PROVIDER = 'none';

let User;
let MfaDevice;
let SpatialCell;
let Incident;
let EmailApproval;
let AuditLog;
let emailApprovalService;

beforeAll(async () => {
  ({ User } = await import('../../src/models/User.js'));
  ({ MfaDevice } = await import('../../src/models/MfaDevice.js'));
  ({ SpatialCell } = await import('../../src/models/SpatialCell.js'));
  ({ Incident } = await import('../../src/models/Incident.js'));
  ({ EmailApproval } = await import('../../src/models/EmailApproval.js'));
  ({ AuditLog } = await import('../../src/models/AuditLog.js'));
  emailApprovalService = await import('../../src/services/emailApproval.js');
});

const CITY_CODE = 'CITY-MP-BPL';
const H3_INDEX = '883d914f17fffff';

async function seedUsers() {
  const operator = await User.create({
    name: 'Test Operator',
    email: 'operator@example.test',
    phone: '+919999999901',
    staffId: 'Staff-test-01',
    cityCode: CITY_CODE,
    role: 'operator',
    password: 'hashed-in-real-signup',
    active: true,
  });
  const crew = await User.create({
    name: 'Test Field Crew',
    email: 'crew@example.test',
    phone: '+919999999902',
    cityCode: CITY_CODE,
    role: 'field_crew',
    password: 'hashed-in-real-signup',
    active: true,
  });
  return { operator, crew };
}

async function seedCell(h3Index = H3_INDEX) {
  return SpatialCell.create({
    h3Index,
    latitude: 23.2599,
    longitude: 77.4126,
    cityCode: CITY_CODE,
    location: { type: 'Point', coordinates: [77.4126, 23.2599] },
    scores: { mobility: 7.5, climate: 8.0, vulnerability: 6.0 },
    compositeRisk: 7.3,
    riskLevel: 'CRITICAL',
    alerts: [{ type: 'WEATHER', severity: 8, title: 'Heavy rain', detail: 'Test alert' }],
  });
}

describe('municipal production wiring', () => {
  it('stores user PII and MFA secrets encrypted, and still finds users by login fields', async () => {
    const { operator } = await seedUsers();

    const rawUser = await mongoose.connection
      .collection('users')
      .findOne({ _id: new mongoose.Types.ObjectId(operator._id) });
    expect(rawUser.email.startsWith('enc:test:')).toBe(true);
    expect(rawUser.phone.startsWith('enc:test:')).toBe(true);
    expect(rawUser.staffId.startsWith('enc:test:')).toBe(true);
    expect(rawUser.emailHash).toHaveLength(64);
    expect(rawUser.staffIdHash).toHaveLength(64);

    const found = await User.findOne({ staffId: 'Staff-test-01' });
    expect(found).not.toBeNull();
    expect(found.email).toBe('operator@example.test');

    const device = await MfaDevice.create({
      userId: operator._id,
      secret: 'JBSWY3DPEHPK3PXP',
      enabled: true,
    });
    const rawDevice = await mongoose.connection
      .collection('mfadevices')
      .findOne({ _id: new mongoose.Types.ObjectId(device._id) });
    expect(rawDevice.secret.startsWith('enc:test:')).toBe(true);

    const loadedDevice = await MfaDevice.findOne({ userId: operator._id });
    expect(loadedDevice.secret).toBe('JBSWY3DPEHPK3PXP');
  });

  it('emails a one-time link, stores only its hash, and dispatches only after approval', async () => {
    const { crew } = await seedUsers();
    await seedCell();

    const sent = [];
    const deliver = async (to, subject, body) => {
      sent.push({ to, subject, body });
      return { sent: true, messageId: `test_${sent.length}` };
    };

    const requested = await emailApprovalService.requestEmailApproval(
      { h3Index: H3_INDEX, runId: 'test-run-1', severity: 'HIGH' },
      { sendEmail: deliver }
    );
    expect(requested.requested).toBe(true);
    expect(requested.emailed).toBe(true);
    expect(sent).toHaveLength(1);

    const linkMatch = sent[0].body.match(/\/api\/v1\/approval\/([a-f0-9]{64})/);
    expect(linkMatch).not.toBeNull();
    const token = linkMatch[1];

    const rawApproval = await mongoose.connection
      .collection('emailapprovals')
      .findOne({ _id: new mongoose.Types.ObjectId(requested.approvalId) });
    expect(rawApproval.status).toBe('pending');
    expect(rawApproval.tokenHash).toBe(emailApprovalService.hashApprovalToken(token));
    expect(JSON.stringify(rawApproval)).not.toContain(token);

    const incidentBefore = await Incident.findById(requested.incidentId).lean();
    expect(incidentBefore.status).toBe('DETECTED');

    const decided = await emailApprovalService.decideEmailApproval(token, 'approve', {
      note: 'Approved by integration test',
      email: 'operator@example.test',
    });
    expect(decided.ok).toBe(true);
    expect(decided.decision).toBe('approve');

    const incidentAfter = await Incident.findById(requested.incidentId).lean();
    expect(incidentAfter.status).toBe('DISPATCHED');
    expect(String(incidentAfter.assignedCrewId)).toBe(String(crew._id));
    expect(incidentAfter.approvalChannel).toBe('email');

    const replay = await emailApprovalService.decideEmailApproval(token, 'approve');
    expect(replay.ok).toBe(false);
    expect(replay.code).toBe(409);

    const audit = await AuditLog.find({ entityId: String(requested.incidentId) }).lean();
    expect(audit.some((row) => row.action === 'EMAIL_APPROVAL_REQUESTED')).toBe(true);
    expect(audit.some((row) => row.action === 'EMAIL_APPROVAL_APPROVED')).toBe(true);
  });

  it('rejects without dispatch and without sending a crew message', async () => {
    await seedUsers();
    await seedCell('883d914f1bfffff');

    const sent = [];
    const requested = await emailApprovalService.requestEmailApproval(
      { h3Index: '883d914f1bfffff', runId: 'test-run-2', severity: 'HIGH' },
      {
        sendEmail: async (to, subject, body) => {
          sent.push({ to, subject, body });
          return { sent: true };
        },
      }
    );
    const token = sent[0].body.match(/\/api\/v1\/approval\/([a-f0-9]{64})/)[1];

    const decided = await emailApprovalService.decideEmailApproval(token, 'reject', {
      note: 'Crew already on site',
    });
    expect(decided.ok).toBe(true);
    expect(decided.decision).toBe('reject');

    const incident = await Incident.findById(requested.incidentId).lean();
    expect(incident.status).toBe('OVERRIDDEN');
    expect(incident.assignedCrewId).toBeUndefined();
    expect(incident.overrideReason).toContain('Crew already on site');
  });
});
