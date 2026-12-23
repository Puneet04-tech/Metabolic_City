import { isAllowedOrigin, isApprovalFormPost, sameHost } from '../../src/config/origins.js';

describe('browser origin rules', () => {
  it('allows no origin and rejects an unknown origin', () => {
    expect(isAllowedOrigin(undefined)).toBe(true);
    expect(isAllowedOrigin('https://evil.example')).toBe(false);
  });

  it('matches the request host for same-origin calls', () => {
    expect(sameHost('https://metabolic-city.onrender.com', 'metabolic-city.onrender.com')).toBe(true);
    expect(sameHost('https://evil.example', 'metabolic-city.onrender.com')).toBe(false);
    expect(sameHost('null', 'metabolic-city.onrender.com')).toBe(false);
  });

  it('allows a null-origin form post only on the approval decide route', () => {
    expect(isApprovalFormPost('POST', '/api/v1/approval/abc123/decide')).toBe(true);
    expect(isApprovalFormPost('post', '/api/v1/approval/abc123/decide/')).toBe(true);
    expect(isApprovalFormPost('POST', '/api/v1/approval/abc123')).toBe(false);
    expect(isApprovalFormPost('GET', '/api/v1/approval/abc123/decide')).toBe(false);
    expect(isApprovalFormPost('POST', '/api/v1/approval/abc123/decide/extra')).toBe(false);
    expect(isApprovalFormPost('POST', '/api/v1/alerts')).toBe(false);
  });
});
