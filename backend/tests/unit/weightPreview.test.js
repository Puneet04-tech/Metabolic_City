import { buildWeightPreview } from '../../src/utils/weightPreview.js';

const classify = (risk, threshold) => {
  if (risk >= threshold) return 'CRITICAL';
  if (risk >= 5) return 'HIGH';
  if (risk >= 3) return 'MODERATE';
  return 'LOW';
};

describe('buildWeightPreview', () => {
  it('reports band transitions, city counts and movement in one summary', () => {
    const cells = [
      {
        h3Index: 'cell-a',
        cityCode: 'CITY-A',
        compositeRisk: 6.0,
        scores: { mobility: 10, climate: 0, vulnerability: 0 },
      },
      {
        h3Index: 'cell-b',
        cityCode: 'CITY-A',
        compositeRisk: 4.0,
        scores: { mobility: 0, climate: 10, vulnerability: 0 },
      },
      {
        h3Index: 'cell-c',
        cityCode: 'CITY-B',
        compositeRisk: 8.0,
        scores: { mobility: 10, climate: 10, vulnerability: 0 },
      },
    ];
    const { preview, summary } = buildWeightPreview(
      cells,
      { Wm: 0.7, Wc: 0.2, Wv: 0.1 },
      7,
      classify
    );

    expect(preview).toHaveLength(3);
    expect(preview[0]).toMatchObject({
      h3Index: 'cell-a',
      cityCode: 'CITY-A',
      currentRisk: 6,
      projectedRisk: 7,
      currentRiskLevel: 'HIGH',
      projectedRiskLevel: 'CRITICAL',
      delta: 1,
    });
    expect(summary.totalEvaluated).toBe(3);
    expect(summary.changedCells).toBe(2);
    expect(summary.currentCriticalCount).toBe(1);
    expect(summary.projectedCriticalCount).toBe(2);
    expect(summary.averageDelta).toBe(0);
    expect(summary.averageAbsoluteDelta).toBeCloseTo(1.33, 2);
    expect(summary.maxIncrease).toBe(1);
    expect(summary.maxDecrease).toBe(-2);
    expect(summary.bandTransitions.HIGH.CRITICAL).toBe(1);
    expect(summary.bandTransitions.MODERATE.LOW).toBe(1);
    expect(summary.cities['CITY-A']).toMatchObject({
      evaluated: 2,
      changedCells: 2,
      currentCriticalCount: 0,
      projectedCriticalCount: 1,
    });
    expect(summary.cities['CITY-B']).toMatchObject({
      evaluated: 1,
      changedCells: 0,
      currentCriticalCount: 1,
      projectedCriticalCount: 1,
    });
  });

  it('returns a zero summary for an empty city', () => {
    const { preview, summary } = buildWeightPreview([], { Wm: 0.4, Wc: 0.4, Wv: 0.2 }, 7, classify);
    expect(preview).toEqual([]);
    expect(summary).toMatchObject({
      totalEvaluated: 0,
      changedCells: 0,
      averageDelta: 0,
      averageAbsoluteDelta: 0,
      maxIncrease: 0,
      maxDecrease: 0,
    });
  });
});
