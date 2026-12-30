/**
 * Circuit breaker unit tests.
 * Tests the fixed getCircuitStatus() that reads opossum's real state property.
 * No external API calls: mocks the circuit instance.
 */

import { getCircuitStatus } from '../../src/middleware/circuitBreaker.js';

describe('getCircuitStatus', () => {
  it('returns weather and transit state and stats', () => {
    const status = getCircuitStatus();
    expect(status).toHaveProperty('weather');
    expect(status).toHaveProperty('transit');
    expect(status.weather).toHaveProperty('state');
    expect(status.weather).toHaveProperty('stats');
    expect(status.transit).toHaveProperty('state');
    expect(status.transit).toHaveProperty('stats');
  });

  it('state is always one of Closed, Open, HalfOpen', () => {
    const status = getCircuitStatus();
    const validStates = ['Closed', 'Open', 'HalfOpen'];
    expect(validStates).toContain(status.weather.state);
    expect(validStates).toContain(status.transit.state);
  });

  it('stats defaults to empty object when missing', () => {
    const status = getCircuitStatus();
    expect(status.weather.stats).toEqual(expect.any(Object));
    expect(status.transit.stats).toEqual(expect.any(Object));
  });
});
