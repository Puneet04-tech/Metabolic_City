import { buildFieldSummary } from '../../src/utils/fieldSummary.js';

const NOW = new Date('2026-12-20T12:00:00Z').getTime();
const HOUR = 60 * 60 * 1000;

describe('buildFieldSummary', () => {
  it('counts open tasks, stale tasks and recent resolution time', () => {
    const summary = buildFieldSummary({
      staleHours: 72,
      now: NOW,
      openTasks: [
        { status: 'DISPATCHED', detectedAt: new Date(NOW - 90 * HOUR).toISOString() },
        { status: 'APPROVED', detectedAt: new Date(NOW - 10 * HOUR).toISOString() },
        { status: 'ACKNOWLEDGED', detectedAt: new Date(NOW - 80 * HOUR).toISOString() },
      ],
      resolvedTasks: [
        {
          detectedAt: new Date(NOW - 6 * HOUR).toISOString(),
          dispatchedAt: new Date(NOW - 5 * HOUR).toISOString(),
          resolvedAt: new Date(NOW - 4 * HOUR).toISOString(),
        },
        {
          detectedAt: new Date(NOW - 3 * HOUR).toISOString(),
          resolvedAt: new Date(NOW - 1 * HOUR).toISOString(),
        },
        { resolvedAt: new Date(NOW - HOUR).toISOString() },
      ],
    });

    expect(summary.open).toEqual({
      total: 3,
      stale: 2,
      byStatus: { DISPATCHED: 1, APPROVED: 1, ACKNOWLEDGED: 1 },
    });
    expect(summary.resolvedLast30Days).toBe(3);
    // Two tasks have usable timestamps: 60 minutes and 120 minutes.
    expect(summary.averageResolutionMinutes).toBe(90);
    expect(summary.fastestResolutionMinutes).toBe(60);
    expect(summary.generatedAt).toBe(new Date(NOW).toISOString());
  });

  it('does not invent a resolution time when timestamps are missing', () => {
    const summary = buildFieldSummary({
      now: NOW,
      openTasks: [{ status: 'APPROVED' }],
      resolvedTasks: [{ status: 'RESOLVED' }],
    });
    expect(summary.open.total).toBe(1);
    expect(summary.open.stale).toBe(0);
    expect(summary.averageResolutionMinutes).toBeNull();
    expect(summary.fastestResolutionMinutes).toBeNull();
  });
});
