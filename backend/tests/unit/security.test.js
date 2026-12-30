/**
 * Security middleware unit tests.
 * No database required: pure input-validation functions.
 */

import {
  rejectUnsafeQuery,
  stripUnsafeBodyKeys,
  safeUrl,
} from '../../src/middleware/security.js';

const mockNext = () => {};
const mockRes = (status) => {
  let sentStatus = null;
  let sentBody = null;
  return {
    status: (code) => {
      sentStatus = code;
      return {
        json: (body) => {
          sentBody = body;
          return {};
        },
      };
    },
    get sent() {
      return { status: sentStatus, body: sentBody };
    },
  };
};

describe('stripUnsafeBodyKeys', () => {
  it('removes $top-level keys from request body', () => {
    const req = { body: { name: 'ok', $set: { x: 1 }, status: 'active' } };
    const res = mockRes();
    stripUnsafeBodyKeys(req, res, mockNext);
    expect(req.body.$set).toBeUndefined();
    expect(req.body.name).toBe('ok');
    expect(req.body.status).toBe('active');
  });

  it('removes __proto__ and constructor keys', () => {
    const req = {
      body: JSON.parse(
        '{"data":{"__proto__":{"polluted":true},"constructor":{"prototype":{}},"name":"ok"}}'
      ),
    };
    const res = mockRes();
    stripUnsafeBodyKeys(req, res, mockNext);
    expect(Object.hasOwn(req.body.data, '__proto__')).toBe(false);
    expect(Object.hasOwn(req.body.data, 'constructor')).toBe(false);
    expect(req.body.data.name).toBe('ok');
    expect({}.polluted).toBeUndefined();
  });

  it('removes nested $ operator keys', () => {
    const req = {
      body: { filter: { age: { $gt: 18 }, name: 'John' } },
    };
    const res = mockRes();
    stripUnsafeBodyKeys(req, res, mockNext);
    expect(req.body.filter.age).toBeUndefined();
    expect(req.body.filter.name).toBe('John');
  });

  it('leaves safe bodies untouched', () => {
    const req = { body: { latitude: 23.25, longitude: 77.41, message: 'flood near road' } };
    const res = mockRes();
    stripUnsafeBodyKeys(req, res, mockNext);
    expect(req.body.latitude).toBe(23.25);
    expect(req.body.message).toBe('flood near road');
  });
});

describe('rejectUnsafeQuery', () => {
  it('passes safe query parameters', () => {
    const req = { query: { status: 'open', limit: '10' } };
    const res = mockRes();
    const next = mockNext;
    rejectUnsafeQuery(req, res, next);
    // If next was called without a status send, res.status stays null
    expect(res.sent.status).toBeNull();
  });

  it('rejects $ operator in query', () => {
    const req = { query: { status: { $ne: 'open' } } };
    const res = mockRes();
    rejectUnsafeQuery(req, res, mockNext);
    expect(res.sent.status).toBe(400);
    expect(res.sent.body.message).toContain('Invalid query parameters');
  });

  it('rejects dotted property access in query', () => {
    const req = { query: { 'a.b': '1' } };
    const res = mockRes();
    rejectUnsafeQuery(req, res, mockNext);
    expect(res.sent.status).toBe(400);
  });
});

describe('safeUrl', () => {
  it('allows http and https URLs', () => {
    expect(safeUrl('https://example.com/image.png')).toBe('https://example.com/image.png');
    expect(safeUrl('http://example.com/image.png')).toBe('http://example.com/image.png');
  });

  it('rejects javascript and data URLs', () => {
    expect(safeUrl('javascript:alert(1)')).toBeNull();
    expect(safeUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
  });

  it('returns null for non-strings', () => {
    expect(safeUrl(null)).toBeNull();
    expect(safeUrl(123)).toBeNull();
    expect(safeUrl(undefined)).toBeNull();
  });

  it('trims and caps length', () => {
    const longUrl = 'https://example.com/' + 'a'.repeat(600);
    const result = safeUrl(longUrl);
    expect(result).toHaveLength(500);
  });
});
