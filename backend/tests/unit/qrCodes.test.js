import { isUsableLocation, normalizeCoordinates, parseQrData } from '../../src/routes/qr.js';

describe('QR location data', () => {
  it('rejects empty or non-numeric coordinate fields instead of turning them into zero', () => {
    expect(normalizeCoordinates('', 77.41)).toBeNull();
    expect(normalizeCoordinates(23.25, '')).toBeNull();
    expect(normalizeCoordinates('   ', 77.41)).toBeNull();
    expect(normalizeCoordinates(null, 77.41)).toBeNull();
    expect(normalizeCoordinates(undefined, undefined)).toBeNull();
    expect(normalizeCoordinates('abc', 77)).toBeNull();
    expect(normalizeCoordinates(true, 77)).toBeNull();
  });

  it('rejects coordinates outside the valid range', () => {
    expect(normalizeCoordinates(91, 77)).toBeNull();
    expect(normalizeCoordinates(23, 181)).toBeNull();
    expect(normalizeCoordinates(-91, 77)).toBeNull();
    expect(normalizeCoordinates(23, -181)).toBeNull();
  });

  it('accepts valid numbers and numeric strings', () => {
    expect(normalizeCoordinates(23.2599, 77.4126)).toEqual({ latitude: 23.2599, longitude: 77.4126 });
    expect(normalizeCoordinates('23.2599', '77.4126')).toEqual({
      latitude: 23.2599,
      longitude: 77.4126,
    });
  });

  it('treats the empty island at 0,0 as unusable', () => {
    expect(isUsableLocation(normalizeCoordinates(0, 0))).toBe(false);
    expect(isUsableLocation(normalizeCoordinates(23.2599, 77.4126))).toBe(true);
    expect(isUsableLocation(null)).toBe(false);
  });

  it('parses a payload that has a literal percent sign in its label', () => {
    const payload = {
      locationId: 'LOC-001',
      label: '100% blocked drain',
      latitude: 23.2599,
      longitude: 77.4126,
    };
    expect(parseQrData(JSON.stringify(payload))).toEqual(payload);
  });

  it('still parses a payload that was encoded twice', () => {
    const payload = { locationId: 'LOC-002', label: 'Main road' };
    expect(parseQrData(encodeURIComponent(JSON.stringify(payload)))).toEqual(payload);
  });

  it('rejects a payload that is not a JSON object', () => {
    expect(() => parseQrData('"LOC-001"')).toThrow();
    expect(() => parseQrData('[1,2]')).toThrow();
    expect(() => parseQrData('null')).toThrow();
  });
});
