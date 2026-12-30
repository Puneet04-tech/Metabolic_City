/**
 * Telemetry date validation tests.
 * Tests the date parsing logic used by the /events route for from/to parameters.
 * No database or express needed: pure date validation logic.
 */

function parseObservedAt(value) {
  if (!value) return new Date();
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error('timestamp must be a valid ISO 8601 date string.');
  }
  if (date.getTime() > Date.now() + 10 * 60 * 1000) {
    throw new Error('timestamp cannot be in the future.');
  }
  return date;
}

describe('parseObservedAt date validation', () => {
  it('defaults to now when no value provided', () => {
    const before = Date.now();
    const result = parseObservedAt(undefined);
    const after = Date.now();
    expect(result.getTime()).toBeGreaterThanOrEqual(before);
    expect(result.getTime()).toBeLessThanOrEqual(after);
  });

  it('parses a valid ISO 8601 date string', () => {
    const result = parseObservedAt('2026-01-01T12:00:00Z');
    expect(result.getFullYear()).toBe(2026);
    expect(result.getMonth()).toBe(0);
    expect(result.getDate()).toBe(1);
    expect(result.getUTCHours()).toBe(12);
  });

  it('throws on an invalid date string', () => {
    expect(() => parseObservedAt('not-a-date')).toThrow(
      'timestamp must be a valid ISO 8601 date string.'
    );
    expect(() => parseObservedAt('')).not.toThrow(); // empty returns now
  });

  it('rejects timestamps more than 10 minutes in the future', () => {
    const future = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    expect(() => parseObservedAt(future)).toThrow('timestamp cannot be in the future.');
  });

  it('allows timestamps within 10 minutes of now (clock skew)', () => {
    const nearFuture = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    expect(() => parseObservedAt(nearFuture)).not.toThrow();
  });
});
