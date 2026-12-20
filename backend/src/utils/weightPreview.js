export const RISK_BANDS = ['LOW', 'MODERATE', 'HIGH', 'CRITICAL'];

const round = (value, digits = 2) => Number(Number(value || 0).toFixed(digits));

function emptyTransitions() {
  return Object.fromEntries(
    RISK_BANDS.map((from) => [from, Object.fromEntries(RISK_BANDS.map((to) => [to, 0]))])
  );
}

/**
 * Build the dry-run preview and summary for proposed risk weights.
 * `classify(currentRisk, threshold)` returns the risk band name.
 */
export function buildWeightPreview(cells, weights, threshold, classify) {
  const transitions = emptyTransitions();
  const cities = {};
  let deltaSum = 0;
  let absoluteDeltaSum = 0;
  let maxIncrease = 0;
  let maxDecrease = 0;
  let changedCells = 0;
  let currentCriticalCount = 0;
  let projectedCriticalCount = 0;

  const preview = (cells || []).map((cell) => {
    const mobility = Number(cell.scores?.mobility) || 0;
    const climate = Number(cell.scores?.climate) || 0;
    const vulnerability = Number(cell.scores?.vulnerability) || 0;
    const currentRisk = Number(cell.compositeRisk) || 0;
    const projectedRisk = Number(
      (weights.Wm * mobility + weights.Wc * climate + weights.Wv * vulnerability).toFixed(2)
    );
    const currentRiskLevel = classify(currentRisk, threshold);
    const projectedRiskLevel = classify(projectedRisk, threshold);
    const delta = Number((projectedRisk - currentRisk).toFixed(2));
    const changedBand = currentRiskLevel !== projectedRiskLevel;

    deltaSum += delta;
    absoluteDeltaSum += Math.abs(delta);
    if (delta > maxIncrease) maxIncrease = delta;
    if (delta < maxDecrease) maxDecrease = delta;
    if (changedBand) changedCells += 1;
    if (currentRiskLevel === 'CRITICAL') currentCriticalCount += 1;
    if (projectedRiskLevel === 'CRITICAL') projectedCriticalCount += 1;
    if (transitions[currentRiskLevel] && transitions[currentRiskLevel][projectedRiskLevel] !== undefined) {
      transitions[currentRiskLevel][projectedRiskLevel] += 1;
    }

    const city = cell.cityCode || 'unknown';
    if (!cities[city]) {
      cities[city] = {
        evaluated: 0,
        changedCells: 0,
        currentCriticalCount: 0,
        projectedCriticalCount: 0,
      };
    }
    cities[city].evaluated += 1;
    if (changedBand) cities[city].changedCells += 1;
    if (currentRiskLevel === 'CRITICAL') cities[city].currentCriticalCount += 1;
    if (projectedRiskLevel === 'CRITICAL') cities[city].projectedCriticalCount += 1;

    return {
      h3Index: cell.h3Index,
      cityCode: cell.cityCode || null,
      currentRisk: round(currentRisk),
      projectedRisk,
      currentRiskLevel,
      projectedRiskLevel,
      delta,
    };
  });

  const total = preview.length;
  return {
    preview,
    summary: {
      totalEvaluated: total,
      changedCells,
      currentCriticalCount,
      projectedCriticalCount,
      averageDelta: total ? round(deltaSum / total) : 0,
      averageAbsoluteDelta: total ? round(absoluteDeltaSum / total) : 0,
      maxIncrease: round(maxIncrease),
      maxDecrease: round(maxDecrease),
      bandTransitions: transitions,
      cities,
    },
  };
}
