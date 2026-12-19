import {
  FEATURE_NAMES,
  applyCalibration,
  buildTrainingRows,
  featuresForPoint,
  isUsableCalibration,
  mlpOutput,
  splitTrainingRows,
  trainCalibrationFromSnapshots,
  trainForecastModel,
} from '../../src/services/forecastModel.js';

const clamp = (value, min = 0, max = 10) => Math.max(min, Math.min(max, value));

function makeSnapshots(count, buildPoint) {
  const baseTime = new Date('2026-11-01T00:00:00.000Z').getTime();
  return Array.from({ length: count }, (_, index) => {
    const generatedAt = new Date(baseTime + index * 10 * 60000);
    return {
      generatedAt,
      points: [60, 120, 180].map((minutes) =>
        buildPoint({ index, minutes, generatedAt })
      ),
    };
  });
}

describe('forecast calibration model', () => {
  it('extracts six bounded features', () => {
    const features = featuresForPoint({
      baseRisk: 7,
      floodRisk: 5,
      alertRisk: 3,
      minutes: 120,
      mobility: 6,
      climate: 4,
    });
    expect(features).toHaveLength(FEATURE_NAMES.length);
    for (const value of features) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1.5);
    }
  });

  it('leaves the base forecast unchanged when no model is trained', () => {
    const result = applyCalibration({ baseRisk: 4.2 }, null);
    expect(result.risk).toBe(4.2);
    expect(result.applied).toBe(false);
    expect(result.correction).toBe(0);
  });

  it('does not train with too few verified points', () => {
    const snapshots = makeSnapshots(3, ({ minutes }) => ({
      minutes,
      baseRisk: 4,
      risk: 4,
      actualRisk: 4.5,
      verification: 'VERIFIED',
      at: new Date(),
    }));
    const result = trainCalibrationFromSnapshots(snapshots);
    expect(result.trained).toBe(false);
    expect(result.reason).toBe('not-enough-verified-points');
  });

  it('learns a correction that beats the base forecast on held-out data', () => {
    // The base forecast over-predicts calm points and under-predicts wet ones.
    // A deterministic pattern makes the learned correction measurable.
    const snapshots = makeSnapshots(80, ({ index, minutes }) => {
      const base = clamp(2 + ((index * 7) % 70) / 10);
      const flood = clamp(((index * 3) % 25) / 3);
      const actual = clamp(0.55 * base + 0.25 * flood + 0.8 + ((index + minutes) % 5) * 0.05);
      return {
        minutes,
        baseRisk: base,
        risk: base,
        floodRisk: flood,
        alertRisk: 0,
        mobility: base * 0.5,
        climate: base * 0.4,
        actualRisk: actual,
        verification: 'VERIFIED',
        at: new Date(new Date('2026-11-01T00:00:00.000Z').getTime() + index * 10 * 60000 + minutes * 60000),
      };
    });

    const result = trainCalibrationFromSnapshots(snapshots);
    expect(result.trained).toBe(true);
    expect(result.samples).toBe(240);
    expect(result.validationSampleCount).toBeGreaterThanOrEqual(5);
    expect(result.testSampleCount).toBeGreaterThanOrEqual(5);
    expect(result.validationMae).toBeLessThan(result.baselineValidationMae);
    expect(result.testMae).toBeLessThan(result.baselineTestMae);
    expect(result.snapshotCount).toBe(80);
    expect(result.validationWindow.points).toBe(48);
    expect(result.validationWindow.snapshots).toBe(16);
    expect(result.testWindow.points).toBe(48);
    expect(result.testWindow.snapshots).toBe(16);
    expect(result.testWindow.startAt).toBeTruthy();
    expect(result.coefficients).toHaveLength(FEATURE_NAMES.length);
    expect(result.alpha).toBeGreaterThan(0);
    expect(result.alpha).toBeLessThan(1);
  });

  it('keeps all points of a snapshot in one split window', () => {
    const snapshots = makeSnapshots(80, ({ index, minutes }) => {
      const base = clamp(2 + ((index * 7) % 70) / 10);
      const actual = clamp(0.55 * base + 0.8);
      return {
        minutes,
        baseRisk: base,
        risk: base,
        floodRisk: 2,
        alertRisk: 0,
        mobility: base * 0.5,
        climate: base * 0.4,
        actualRisk: actual,
        verification: 'VERIFIED',
        // Target times interleave between snapshots.
        at: new Date(
          new Date('2026-11-01T00:00:00.000Z').getTime() + index * 10 * 60000 + minutes * 60000
        ),
      };
    });
    const rows = buildTrainingRows(snapshots);
    const split = splitTrainingRows(rows);
    expect(split).not.toBeNull();
    expect(split.train.length + split.validation.length + split.test.length).toBe(rows.length);

    const windowBySnapshot = new Map();
    for (const [name, window] of [
      ['train', split.train],
      ['validation', split.validation],
      ['test', split.test],
    ]) {
      expect(window.length).toBeGreaterThan(0);
      for (const row of window) {
        if (windowBySnapshot.has(row.snapshot)) {
          expect(windowBySnapshot.get(row.snapshot)).toBe(name);
        } else {
          windowBySnapshot.set(row.snapshot, name);
        }
      }
    }
    expect(windowBySnapshot.size).toBe(80);
  });

  it('rejects a window where the base forecast is already perfect', () => {
    const snapshots = makeSnapshots(80, ({ index, minutes, generatedAt }) => {
      const base = clamp(2 + ((index * 7) % 70) / 10);
      const flood = clamp(((index * 3) % 25) / 3);
      const isValidationWindow = index >= 48 && index < 64;
      const actual = isValidationWindow
        ? base
        : clamp(0.55 * base + 0.25 * flood + 0.8 + ((index + minutes) % 5) * 0.05);
      return {
        minutes,
        baseRisk: base,
        risk: base,
        floodRisk: flood,
        alertRisk: 0,
        mobility: base * 0.5,
        climate: base * 0.4,
        actualRisk: actual,
        verification: 'VERIFIED',
        at: generatedAt,
      };
    });
    const result = trainCalibrationFromSnapshots(snapshots);
    expect(result.trained).toBe(false);
    expect(result.reason).toBe('validation-window-not-useful');
    expect(result.baselineValidationMae).toBe(0);
  });

  it('rejects a model that fails the separate test window', () => {
    const snapshots = makeSnapshots(80, ({ index, minutes, generatedAt }) => {
      const base = clamp(2 + ((index * 7) % 70) / 10);
      const isTestWindow = index >= 64;
      // Train and validation need a negative correction; the test window
      // needs a positive one, so the model loses there.
      const actual = isTestWindow ? clamp(base + 1) : clamp(base - 0.5);
      return {
        minutes,
        baseRisk: base,
        risk: base,
        floodRisk: 0,
        alertRisk: 0,
        mobility: base * 0.5,
        climate: base * 0.4,
        actualRisk: actual,
        verification: 'VERIFIED',
        at: generatedAt,
      };
    });
    const result = trainCalibrationFromSnapshots(snapshots);
    expect(result.trained).toBe(false);
    expect(result.reason).toBe('did-not-beat-base-forecast-on-test');
  });

  it('rejects a model when the base forecast is already perfect', () => {
    const snapshots = makeSnapshots(40, ({ index, minutes }) => {
      const base = clamp(1 + (index % 5) * 0.3);
      return {
        minutes,
        baseRisk: base,
        risk: base,
        actualRisk: base,
        verification: 'VERIFIED',
        at: new Date(new Date('2026-11-01T00:00:00.000Z').getTime() + index * 10 * 60000),
      };
    });
    const result = trainCalibrationFromSnapshots(snapshots);
    expect(result.trained).toBe(false);
  });

  it('applies a bounded correction and keeps risk inside the scale', () => {
    const model = { coefficients: [0, 10, 0, 0, 0, 0], alpha: 1 };
    const high = applyCalibration({ baseRisk: 9 }, model);
    expect(high.risk).toBeLessThanOrEqual(10);
    expect(Math.abs(high.correction)).toBeLessThanOrEqual(2.5);

    const low = applyCalibration({ baseRisk: 0.5 }, { ...model, coefficients: [0, -10, 0, 0, 0, 0] });
    expect(low.risk).toBe(0);
  });

  it('ignores a malformed saved model', () => {
    const short = applyCalibration({ baseRisk: 3 }, { coefficients: [1, 2], alpha: 1 });
    expect(short.applied).toBe(false);
    expect(short.risk).toBe(3);

    const missing = applyCalibration({ baseRisk: 3 }, { alpha: 1 });
    expect(missing.applied).toBe(false);
    expect(missing.risk).toBe(3);

    const nullCoefficients = applyCalibration({ baseRisk: 3 }, { coefficients: null, alpha: 1 });
    expect(nullCoefficients.applied).toBe(false);
    expect(nullCoefficients.risk).toBe(3);

    const nullEntry = applyCalibration(
      { baseRisk: 3 },
      { coefficients: [0, null, 0, 0, 0, 0], alpha: 1 }
    );
    expect(nullEntry.applied).toBe(false);
    expect(nullEntry.risk).toBe(3);

    const missingAlpha = applyCalibration(
      { baseRisk: 3 },
      { coefficients: [0, 1, 0, 0, 0, 0] }
    );
    expect(missingAlpha.applied).toBe(false);
  });
});

function mlpModel() {
  const zeros = Array(6).fill(0);
  return {
    modelType: 'mlp',
    featureMean: zeros,
    featureStd: Array(6).fill(1),
    alpha: 1,
    layers: [
      {
        weights: [
          [2, 0],
          [0, 0],
          [0, 0],
          [0, 0],
          [0, 0],
          [0, 0],
        ],
        bias: [0, 0],
      },
      { weights: [[1], [0]], bias: [0] },
    ],
  };
}

describe('neural network forecast calibration', () => {
  it('runs the stored MLP forward pass and matches manual math', () => {
    const model = mlpModel();
    const features = featuresForPoint({ baseRisk: 4 });
    const expected = Math.tanh(Math.tanh(2));
    expect(mlpOutput(features, model)).toBeCloseTo(expected, 6);

    const result = applyCalibration({ baseRisk: 4 }, model);
    expect(result.applied).toBe(true);
    expect(result.risk).toBeCloseTo(Math.min(10, 4 + expected * 2.5), 2);
    expect(Math.abs(result.correction)).toBeLessThanOrEqual(2.5);
  });

  it('accepts a valid MLP and rejects a broken weight chain', () => {
    expect(isUsableCalibration(mlpModel())).toBe(true);

    const badChain = mlpModel();
    badChain.layers[1] = { weights: [[1], [0], [0]], bias: [0] };
    expect(isUsableCalibration(badChain)).toBe(false);

    const badStd = { ...mlpModel(), featureStd: Array(6).fill(0) };
    expect(isUsableCalibration(badStd)).toBe(false);

    const badWeight = mlpModel();
    badWeight.layers[0].weights[0][0] = null;
    expect(isUsableCalibration(badWeight)).toBe(false);

    const emptyLayers = { ...mlpModel(), layers: [] };
    expect(isUsableCalibration(emptyLayers)).toBe(false);

    const ignored = applyCalibration({ baseRisk: 4 }, badChain);
    expect(ignored.applied).toBe(false);
    expect(ignored.risk).toBe(4);
  });

  it('delegates training to the Python ML service when it is configured', async () => {
    const originalUrl = process.env.INTELLIGENCE_SERVICE_URL;
    const originalFetch = global.fetch;
    process.env.INTELLIGENCE_SERVICE_URL = 'http://python.test';
    global.fetch = async (url, options) => {
      expect(String(url)).toBe('http://python.test/v1/forecast/train');
      expect(options.method).toBe('POST');
      return {
        ok: true,
        json: async () => ({
          trained: true,
          modelType: 'mlp',
          modelVersion: 'mlp-v1',
          samples: 240,
          validationMae: 0.4,
          baselineValidationMae: 0.8,
        }),
      };
    };
    try {
      const result = await trainForecastModel({ now: new Date('2026-11-02T00:00:00Z') });
      expect(result.trained).toBe(true);
      expect(result.engine).toBe('python-mlp');
      expect(result.modelVersion).toBe('mlp-v1');
    } finally {
      global.fetch = originalFetch;
      if (originalUrl === undefined) delete process.env.INTELLIGENCE_SERVICE_URL;
      else process.env.INTELLIGENCE_SERVICE_URL = originalUrl;
    }
  });
});
