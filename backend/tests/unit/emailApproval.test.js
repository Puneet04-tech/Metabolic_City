import {
  approvalExpired,
  approvalLink,
  buildApprovalEmail,
  escapeHtml,
  hashApprovalToken,
  isPendingApproval,
  normalizeDecisionNote,
  publicApprovalView,
  redactApprovalUrl,
} from '../../src/services/emailApproval.js';

describe('email approval helpers', () => {
  it('hashes the link token so the raw token is never stored', () => {
    const raw = 'a'.repeat(64);
    const hashed = hashApprovalToken(raw);
    expect(hashed).toHaveLength(64);
    expect(hashed).not.toBe(raw);
    expect(hashApprovalToken(raw)).toBe(hashed);
  });

  it('treats expired and decided requests as not pending', () => {
    const now = new Date('2026-01-01T12:00:00Z');
    expect(
      isPendingApproval(
        { status: 'pending', expiresAt: new Date('2026-01-01T13:00:00Z') },
        now
      )
    ).toBe(true);
    expect(
      isPendingApproval(
        { status: 'pending', expiresAt: new Date('2026-01-01T11:59:59Z') },
        now
      )
    ).toBe(false);
    expect(
      isPendingApproval(
        { status: 'approved', expiresAt: new Date('2026-01-01T13:00:00Z') },
        now
      )
    ).toBe(false);
    expect(approvalExpired({ expiresAt: new Date('2026-01-01T11:00:00Z') }, now)).toBe(true);
  });

  it('builds an absolute one-time approval link from the configured base URL', () => {
    const previous = process.env.EMAIL_APPROVAL_BASE_URL;
    process.env.EMAIL_APPROVAL_BASE_URL = 'https://city.example.test/';
    try {
      expect(approvalLink('abc123')).toBe(
        'https://city.example.test/api/v1/approval/abc123'
      );
    } finally {
      if (previous === undefined) delete process.env.EMAIL_APPROVAL_BASE_URL;
      else process.env.EMAIL_APPROVAL_BASE_URL = previous;
    }
  });

  it('removes the one-time token from request log URLs', () => {
    const token = 'b'.repeat(64);
    expect(redactApprovalUrl(`/api/v1/approval/${token}`)).toBe(
      '/api/v1/approval/[redacted]'
    );
    expect(redactApprovalUrl(`/api/v1/approval/${token}/decide`)).toBe(
      '/api/v1/approval/[redacted]/decide'
    );
    expect(redactApprovalUrl('/health')).toBe('/health');
  });

  it('trims and caps an optional operator note', () => {
    expect(normalizeDecisionNote('  pump   is on the way \n now ')).toBe('pump is on the way now');
    expect(normalizeDecisionNote('   ')).toBeNull();
    expect(normalizeDecisionNote('x'.repeat(700))).toHaveLength(500);
    expect(normalizeDecisionNote(undefined)).toBeNull();
  });

  it('hides token hashes and recipient emails in the console view', () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const view = publicApprovalView(
      {
        _id: 'approval-1',
        incidentId: 'incident-1',
        h3Index: '883d914f17fffff',
        cityCode: 'CITY-MP-BPL',
        status: 'pending',
        tokenHash: 'secret-hash',
        recipientEmails: ['operator@example.test'],
        expiresAt: new Date('2026-01-01T12:30:00Z'),
        proposal: { severity: 'HIGH', effectiveRisk: 7.5, crewName: 'Crew One' },
      },
      now
    );
    expect(view).toMatchObject({
      id: 'approval-1',
      status: 'pending',
      severity: 'HIGH',
      minutesLeft: 30,
      recipientCount: 1,
    });
    expect(view).not.toHaveProperty('tokenHash');
    expect(view).not.toHaveProperty('recipientEmails');
    expect(JSON.stringify(view)).not.toContain('operator@example.test');
  });

  it('escapes HTML from stored text', () => {
    expect(escapeHtml('<script>alert("x")</script>')).toBe(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'
    );
  });

  it('shows the operator exactly what approval will send', () => {
    const body = buildApprovalEmail({
      proposal: {
        h3Index: '883d914f17fffff',
        cityCode: 'CITY-MP-BPL',
        severity: 'HIGH',
        effectiveRisk: 7.5,
        category: 'flood',
        runId: 'run-7',
        dispatchMessage: 'Send the pump truck to the underpass.',
        recommendedResources: ['Municipal Dewatering Pump Truck'],
        crewName: 'Crew One',
      },
      cell: { cityCode: 'CITY-MP-BPL' },
      operatorName: 'Asha',
      link: 'https://city.example.test/api/v1/approval/token',
      expiresAt: '2026-01-01T13:00:00Z',
    });
    expect(body).toContain('Hello Asha');
    expect(body).toContain('Send the pump truck to the underpass.');
    expect(body).toContain('Municipal Dewatering Pump Truck');
    expect(body).toContain('Crew One');
    expect(body).toContain('DISPATCHED');
    expect(body).toContain('https://city.example.test/api/v1/approval/token');
    expect(body).toContain('works once');
  });
});
