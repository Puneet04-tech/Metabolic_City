import { jest } from '@jest/globals';
import {
  buildNodeEnvChecks,
  getEnvCheck,
  summarizeEnvChecks,
} from '../../src/services/envCheck.js';

describe('Environment check', () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
  });

  it('reports set, default and missing without returning values', () => {
    const checks = buildNodeEnvChecks({
      NODE_ENV: 'production',
      MONGO_URI: 'mongodb+srv://user:super-secret@example.net/db',
      JWT_SECRET: 'token-that-must-not-leak',
      CORS_ORIGINS: 'https://metabolic-city.onrender.com',
      FRONTEND_URL: 'https://metabolic-city.onrender.com',
      INTELLIGENCE_SERVICE_URL: 'https://metabolic-city-intelligence.onrender.com',
      SIGNUP_STAFF_CODE: 'staff-secret',
      INTELLIGENCE_ACTION_KEY: 'action-secret',
    });

    const serialized = JSON.stringify(checks);
    expect(serialized).not.toContain('super-secret');
    expect(serialized).not.toContain('token-that-must-not-leak');
    expect(serialized).not.toContain('staff-secret');
    expect(serialized).not.toContain('action-secret');

    const mongo = checks.find((item) => item.key === 'MONGO_URI');
    expect(mongo).toMatchObject({ ok: true, required: true, present: true, source: 'set' });

    const port = checks.find((item) => item.key === 'PORT');
    expect(port).toMatchObject({ ok: true, present: false, source: 'default' });

    const textbee = checks.find((item) => item.key === 'TEXTBEE_API_KEY');
    expect(textbee).toMatchObject({ ok: false, required: false, present: false, source: 'missing' });
  });

  it('fails a required check when the value is missing or wrong', () => {
    const checks = buildNodeEnvChecks({ NODE_ENV: 'development' });
    expect(checks.find((item) => item.key === 'JWT_SECRET')).toMatchObject({
      ok: false,
      required: true,
      source: 'missing',
    });
    expect(checks.find((item) => item.key === 'NODE_ENV')).toMatchObject({
      ok: false,
      present: true,
      source: 'set',
    });
  });

  it('counts required and optional checks separately', () => {
    const checks = buildNodeEnvChecks({ NODE_ENV: 'production' });
    const summary = summarizeEnvChecks(checks);
    expect(summary.total).toBe(checks.length);
    expect(summary.requiredTotal).toBeGreaterThan(0);
    expect(summary.requiredOk).toBeLessThan(summary.requiredTotal);
    expect(summary.optionalTotal + summary.requiredTotal).toBe(summary.total);
  });

  it('merges the Python service checks and marks the service', async () => {
    process.env.INTELLIGENCE_SERVICE_URL = 'https://python.example.test';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        checks: [
          {
            key: 'MONGO_URI',
            aliases: [],
            group: 'Core & providers',
            required: true,
            ok: true,
            present: true,
            source: 'set',
            hint: '',
          },
        ],
      }),
    });

    const result = await getEnvCheck();
    expect(global.fetch).toHaveBeenCalledWith(
      'https://python.example.test/v1/env-check',
      expect.objectContaining({ headers: { Accept: 'application/json' } })
    );
    expect(result.python).toEqual({ reachable: true, error: null });
    const pythonCheck = result.checks.find((item) => item.service === 'python');
    expect(pythonCheck).toMatchObject({ key: 'MONGO_URI', ok: true });
    expect(result.summary.total).toBe(result.checks.length);
  });

  it('shows the Python service as unreachable when the endpoint fails', async () => {
    process.env.INTELLIGENCE_SERVICE_URL = 'https://python.example.test';
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 });

    const result = await getEnvCheck();
    expect(result.python.reachable).toBe(false);
    expect(result.python.error).toContain('404');
    expect(result.checks.every((item) => item.service === 'node')).toBe(true);
    expect(result.summary.complete).toBe(false);
  });

  it('marks the combined result complete only when both services answer and required checks pass', async () => {
    process.env.INTELLIGENCE_SERVICE_URL = 'https://python.example.test';
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ checks: [] }),
    });

    const result = await getEnvCheck();
    expect(result.summary.complete).toBe(
      result.summary.requiredOk === result.summary.requiredTotal
    );
  });
});
