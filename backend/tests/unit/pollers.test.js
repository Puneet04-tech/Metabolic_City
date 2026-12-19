import {
  cityCodeForPoint,
  observedAtFromFeed,
  parseWeatherPoints,
} from '../../src/services/pollers.js';
import { getNearestCity } from '../../src/services/cityConfig.js';

describe('poller helpers', () => {
  it('files a weather point under the nearest city instead of one default', () => {
    expect(cityCodeForPoint(23.2599, 77.4126)).toBe('CITY-MP-BPL');
    expect(cityCodeForPoint(22.7196, 75.8577)).toBe('CITY-MP-IDR');
    expect(cityCodeForPoint(23.208, 77.0816)).toBe('CITY-MP-SHR');
    expect(cityCodeForPoint(23.0175, 76.7221)).toBe('CITY-MP-AST');
  });

  it('does not pick a city for an invalid coordinate', () => {
    expect(getNearestCity('', 77)).toBeNull();
    expect(getNearestCity(null, 77)).toBeNull();
    expect(cityCodeForPoint('', 77)).toBeNull();
    expect(getNearestCity(91, 0)).toBeNull();
  });

  it('reads GTFS seconds and milliseconds without multiplying the clock', () => {
    expect(observedAtFromFeed(1760000000)).toBe(new Date(1760000000 * 1000).toISOString());
    expect(observedAtFromFeed(1760000000000)).toBe(new Date(1760000000000).toISOString());
    const before = Date.now();
    const fallback = new Date(observedAtFromFeed(undefined)).getTime();
    expect(fallback).toBeGreaterThanOrEqual(before);
    expect(fallback).toBeLessThanOrEqual(Date.now());
  });

  it('drops invalid or empty weather points', () => {
    const previous = process.env.OPENWEATHER_POINTS;
    process.env.OPENWEATHER_POINTS = '23.2599,77.4126; bad ; 0,0; 91,77; 22.7196,75.8577';
    try {
      expect(parseWeatherPoints()).toEqual([
        { latitude: 23.2599, longitude: 77.4126 },
        { latitude: 22.7196, longitude: 75.8577 },
      ]);
    } finally {
      if (previous === undefined) delete process.env.OPENWEATHER_POINTS;
      else process.env.OPENWEATHER_POINTS = previous;
    }
  });
});
