import { ForecastSnapshot } from '../models/ForecastSnapshot.js';
import { ForecastCalibration } from '../models/ForecastCalibration.js';

/**
 * Hybrid forecast model and its trained calibration layer.
 *
 * The rule-based forecast combines the cell trend, the hourly weather
 * forecast, the screening flood model and live alerts into a base risk. This
 * module trains a small ridge regression on verified forecast snapshots. It
 * learns how far the base risk usually sits from the risk that was actually
 * observed, and applies that learned correction, shrunk toward zero while the
 * sample count is small.
 *
 * There is no black box: six named features, six coefficients, and a
 * validation split that rejects a model that does not beat the untrained base
 * forecast. With no trained model, the forecast stays exactly as it was.
 */

export const FORECAST_MODEL_VERSION = 'hybrid-trend-weather-flood-v2';

export const FEATURE_NAMES = [
  'bias',
  'baseRisk',
  'floodRisk',
  'alertRisk',
  'leadFraction',
  'subscoreMean',
];

const MIN_SAMPLES = 30;
const MIN_VALIDATION = 5;
// A window where the base forecast already has almost no error cannot show a
// gain. Reject it as uninformative instead of requiring a model to beat zero.
const MIN_BASELINE_MAE = 0.01;
const RIDGE_LAMBDA = 1.0;
const MAX_CORRECTION = 2.5;
const VALIDATION_SHARE = 0.2;
const TEST_SHARE = 0.2;
const CALIBRATION_CACHE_MS = 5 * 60 * 1000;
const MAX_MLP_LAYERS = 4;
const MAX_MLP_UNITS = 64;
const MLP_TIMEOUT_MS = Number(process.env.FORECAST_ML_TIMEOUT_MS) || 60000;
const requestedTrainInterval = Number(process.env.FORECAST_TRAIN_INTERVAL_MS);
const TRAIN_INTERVAL_MS =
  Number.isFinite(requestedTrainInterval) && requestedTrainInterval > 0
    ? requestedTrainInterval
    : 6 * 60 * 60 * 1000;

let calibrationCache = { at: 0, value: null, loaded: false };
let lastTrainAttemptAt = 0;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const round = (value, digits = 3) => Number(Number(value).toFixed(digits));
const finiteOrZero = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

/** The feature vector for one forecast point, scaled to roughly 0..1. */
export function featuresForPoint(point) {
  const base = finiteOrZero(point?.baseRisk ?? point?.risk);
  const flood = finiteOrZero(point?.floodRisk);
  const alert = finiteOrZero(point?.alertRisk);
  const minutes = finiteOrZero(point?.minutes);
  const mobility = finiteOrZero(point?.mobility);
  const climate = finiteOrZero(point?.climate);
  return [
    1,
    clamp(base / 10, 0, 1.5),
    clamp(flood / 10, 0, 1),
    clamp(alert / 10, 0, 1),
    clamp(minutes / 180, 0, 1),
    clamp((mobility + climate) / 20, 0, 1),
  ];
}

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

/** A stored MLP must have a valid weight chain and input normalisation. */
function isUsableMlp(model) {
  if (!Array.isArray(model.layers) || !model.layers.length || model.layers.length > MAX_MLP_LAYERS) {
    return false;
  }
  const mean = model.featureMean;
  const std = model.featureStd;
  if (!Array.isArray(mean) || mean.length !== FEATURE_NAMES.length) return false;
  if (!Array.isArray(std) || std.length !== FEATURE_NAMES.length) return false;
  if (!mean.every(isFiniteNumber) || !std.every((value) => isFiniteNumber(value) && value > 0)) {
    return false;
  }

  let inputSize = FEATURE_NAMES.length;
  for (const layer of model.layers) {
    if (!layer || !Array.isArray(layer.weights) || !Array.isArray(layer.bias)) return false;
    const weights = layer.weights;
    const bias = layer.bias;
    if (!weights.length || weights.length !== inputSize) return false;
    if (!bias.length || bias.length > MAX_MLP_UNITS) return false;
    if (!bias.every(isFiniteNumber)) return false;
    for (const row of weights) {
      if (!Array.isArray(row) || row.length !== bias.length) return false;
      if (!row.every(isFiniteNumber)) return false;
    }
    inputSize = bias.length;
  }
  return inputSize === 1;
}

/** A saved model is usable only when its parameters and alpha are valid. */
export function isUsableCalibration(model) {
  if (!model) return false;
  if (!isFiniteNumber(model.alpha) || model.alpha < 0) return false;
  if (model.modelType === 'mlp') return isUsableMlp(model);
  if (!Array.isArray(model.coefficients)) return false;
  if (model.coefficients.length !== FEATURE_NAMES.length) return false;
  return model.coefficients.every(isFiniteNumber);
}

/** Solve A x = b by Gaussian elimination with partial pivoting, or null. */
function solveLinearSystem(matrix, vector) {
  const size = vector.length;
  const rows = matrix.map((row, index) => [...row, vector[index]]);

  for (let column = 0; column < size; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < size; row += 1) {
      if (Math.abs(rows[row][column]) > Math.abs(rows[pivot][column])) pivot = row;
    }
    if (Math.abs(rows[pivot][column]) < 1e-9) return null;
    [rows[column], rows[pivot]] = [rows[pivot], rows[column]];

    const divisor = rows[column][column];
    for (let col = column; col <= size; col += 1) rows[column][col] /= divisor;

    for (let row = 0; row < size; row += 1) {
      if (row === column) continue;
      const factor = rows[row][column];
      if (!factor) continue;
      for (let col = column; col <= size; col += 1) {
        rows[row][col] -= factor * rows[column][col];
      }
    }
  }

  return rows.map((row) => row[size]);
}

/** Ridge regression from features to the residual (actual - base risk). */
export function fitRidge(rows, lambda = RIDGE_LAMBDA) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const size = FEATURE_NAMES.length;
  const matrix = Array.from({ length: size }, () => Array(size).fill(0));
  const vector = Array(size).fill(0);
  let used = 0;

  for (const row of rows) {
    const features = row?.features;
    if (!Array.isArray(features) || features.length !== size) continue;
    if (!Number.isFinite(row.residual) || features.some((value) => !Number.isFinite(value))) continue;
    used += 1;
    for (let i = 0; i < size; i += 1) {
      vector[i] += features[i] * row.residual;
      for (let j = 0; j < size; j += 1) {
        matrix[i][j] += features[i] * features[j];
      }
    }
  }
  if (!used) return null;

  // Do not penalise the intercept, so the model can learn a steady bias.
  for (let i = 1; i < size; i += 1) matrix[i][i] += lambda;

  const coefficients = solveLinearSystem(matrix, vector);
  if (!coefficients || coefficients.some((value) => !Number.isFinite(value))) return null;
  return coefficients;
}

/** Turn verified snapshot documents into training rows. */
export function buildTrainingRows(snapshots) {
  const rows = [];
  const ordered = (snapshots || [])
    .map((snapshot, index) => ({
      snapshot,
      index,
      snapshotAt: snapshot?.generatedAt ? new Date(snapshot.generatedAt).getTime() : 0,
    }))
    .sort((left, right) => left.snapshotAt - right.snapshotAt || left.index - right.index);
  for (let snapshotOrder = 0; snapshotOrder < ordered.length; snapshotOrder += 1) {
    const { snapshot, snapshotAt } = ordered[snapshotOrder];
    const safeSnapshotAt = Number.isFinite(snapshotAt) ? snapshotAt : 0;
    for (const point of snapshot?.points || []) {
      if (point?.verification !== 'VERIFIED') continue;
      const actual = Number(point.actualRisk);
      const base = Number(point.baseRisk ?? point.risk);
      if (!Number.isFinite(actual) || !Number.isFinite(base)) continue;
      const clampedBase = clamp(base, 0, 10);
      const clampedActual = clamp(actual, 0, 10);
      const pointAt = point.at ? new Date(point.at).getTime() : safeSnapshotAt;
      rows.push({
        features: featuresForPoint({ ...point, baseRisk: base }),
        base: clampedBase,
        actual: clampedActual,
        residual: clampedActual - clampedBase,
        at: Number.isFinite(pointAt) ? pointAt : 0,
        snapshot: snapshotOrder,
        snapshotAt: safeSnapshotAt,
      });
    }
  }
  return rows.sort((left, right) => left.at - right.at);
}

/** Keep every point of one snapshot in the same time-ordered window. */
export function splitTrainingRows(rows) {
  const ordered = [...rows].sort(
    (left, right) =>
      (left.snapshotAt || 0) - (right.snapshotAt || 0) ||
      (left.snapshot || 0) - (right.snapshot || 0)
  );
  const groups = [];
  for (const row of ordered) {
    const last = groups[groups.length - 1];
    const previous = last?.[0];
    if (
      !previous ||
      previous.snapshotAt !== row.snapshotAt ||
      previous.snapshot !== row.snapshot
    ) {
      groups.push([row]);
    } else {
      last.push(row);
    }
  }
  if (groups.length < 3) return null;

  const total = rows.length;
  const validationTarget = Math.max(MIN_VALIDATION, Math.floor(total * VALIDATION_SHARE));
  const testTarget = Math.max(MIN_VALIDATION, Math.floor(total * TEST_SHARE));

  const testGroups = [];
  let testCount = 0;
  while (groups.length > 2 && testCount < testTarget) {
    const group = groups.pop();
    testGroups.unshift(group);
    testCount += group.length;
  }

  const validationGroups = [];
  let validationCount = 0;
  while (groups.length > 1 && validationCount < validationTarget) {
    const group = groups.pop();
    validationGroups.unshift(group);
    validationCount += group.length;
  }

  const train = groups.flat();
  const validation = validationGroups.flat();
  const test = testGroups.flat();
  if (Math.min(train.length, validation.length, test.length) < MIN_VALIDATION) return null;
  return { train, validation, test };
}

function windowStats(rows) {
  const snapshots = new Set(rows.map((row) => row.snapshot));
  const times = rows.map((row) => row.snapshotAt || row.at || 0);
  return {
    points: rows.length,
    snapshots: snapshots.size,
    startAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
    endAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
  };
}

function calibratedRisk(base, features, coefficients, alpha) {
  const raw = features.reduce((sum, value, index) => sum + value * coefficients[index], 0);
  const correction = clamp(raw * alpha, -MAX_CORRECTION, MAX_CORRECTION);
  return clamp(base + correction, 0, 10);
}

/** Forward pass of the stored neural network. Output is bounded by tanh. */
export function mlpOutput(features, model) {
  let activation = features.map(
    (value, index) => (value - model.featureMean[index]) / model.featureStd[index]
  );
  for (const layer of model.layers) {
    const next = layer.bias.map((bias, outputIndex) => {
      let sum = bias;
      for (let inputIndex = 0; inputIndex < activation.length; inputIndex += 1) {
        sum += activation[inputIndex] * layer.weights[inputIndex][outputIndex];
      }
      return Math.tanh(sum);
    });
    activation = next;
  }
  return activation[0];
}

function calibratedMlpRisk(base, features, model, alpha) {
  const correction = clamp(mlpOutput(features, model) * MAX_CORRECTION * alpha, -MAX_CORRECTION, MAX_CORRECTION);
  return clamp(base + correction, 0, 10);
}

/** The learned correction for one point, shrunk by the model's sample count. */
export function applyCalibration(point, model) {
  const base = clamp(finiteOrZero(point?.baseRisk ?? point?.risk), 0, 10);
  const noChange = { risk: round(base, 2), correction: 0, applied: false, alpha: 0 };
  if (!isUsableCalibration(model)) return noChange;

  const alpha = clamp(model.alpha, 0, 1);
  const features = featuresForPoint({ ...point, baseRisk: base });
  const risk =
    model.modelType === 'mlp'
      ? calibratedMlpRisk(base, features, model, alpha)
      : calibratedRisk(base, features, model.coefficients, alpha);
  return {
    risk: round(risk, 2),
    correction: round(risk - base, 2),
    applied: true,
    alpha: round(alpha, 3),
  };
}

function meanAbsoluteError(rows, predict) {
  if (!rows.length) return null;
  const total = rows.reduce((sum, row) => sum + Math.abs(predict(row) - row.actual), 0);
  return total / rows.length;
}

/**
 * Train and validate a calibration model from snapshot documents.
 *
 * Rows are time-ordered: the older 60% trains the model, the next 20% is the
 * validation window, and the newest 20% is a separate test window. A model is
 * saved only when it beats the untrained base forecast on both held-out
 * windows, so neither validation nor test data is used for fitting.
 */
export function trainCalibrationFromSnapshots(snapshots) {
  const rows = buildTrainingRows(snapshots);
  if (rows.length < MIN_SAMPLES) {
    return { trained: false, reason: 'not-enough-verified-points', samples: rows.length };
  }

  const split = splitTrainingRows(rows);
  if (!split) {
    return { trained: false, reason: 'not-enough-training-points', samples: rows.length };
  }
  const { train: trainRows, validation: validationRows, test: testRows } = split;
  const coefficients = fitRidge(trainRows);
  if (!coefficients) {
    return { trained: false, reason: 'fit-failed', samples: rows.length };
  }

  // Shrink the learned correction toward the base forecast when data is thin.
  const alpha = trainRows.length / (trainRows.length + 50);
  const predictRow = (row) => calibratedRisk(row.base, row.features, coefficients, alpha);
  const modelMae = meanAbsoluteError(validationRows, predictRow);
  const baselineMae = meanAbsoluteError(validationRows, (row) => row.base);
  if (!Number.isFinite(modelMae) || !Number.isFinite(baselineMae)) {
    return { trained: false, reason: 'validation-failed', samples: rows.length };
  }
  const testMae = meanAbsoluteError(testRows, predictRow);
  const baselineTestMae = meanAbsoluteError(testRows, (row) => row.base);
  if (!Number.isFinite(testMae) || !Number.isFinite(baselineTestMae)) {
    return { trained: false, reason: 'validation-failed', samples: rows.length };
  }
  if (baselineMae < MIN_BASELINE_MAE || baselineTestMae < MIN_BASELINE_MAE) {
    return {
      trained: false,
      reason:
        baselineMae < MIN_BASELINE_MAE
          ? 'validation-window-not-useful'
          : 'test-window-not-useful',
      samples: rows.length,
      validationMae: round(modelMae),
      baselineValidationMae: round(baselineMae),
      testMae: round(testMae),
      baselineTestMae: round(baselineTestMae),
    };
  }
  if (modelMae >= baselineMae - 1e-9 || testMae >= baselineTestMae - 1e-9) {
    return {
      trained: false,
      reason:
        modelMae >= baselineMae - 1e-9
          ? 'did-not-beat-base-forecast'
          : 'did-not-beat-base-forecast-on-test',
      samples: rows.length,
      validationMae: round(modelMae),
      baselineValidationMae: round(baselineMae),
      testMae: round(testMae),
      baselineTestMae: round(baselineTestMae),
    };
  }

  return {
    trained: true,
    samples: rows.length,
    snapshotCount: new Set(rows.map((row) => row.snapshot)).size,
    trainSampleCount: trainRows.length,
    validationSampleCount: validationRows.length,
    testSampleCount: testRows.length,
    validationWindow: windowStats(validationRows),
    testWindow: windowStats(testRows),
    validationMae: round(modelMae),
    baselineValidationMae: round(baselineMae),
    testMae: round(testMae),
    baselineTestMae: round(baselineTestMae),
    alpha: round(alpha, 4),
    target: 'residual-over-base-risk',
    featureNames: FEATURE_NAMES,
    coefficients: coefficients.map((value) => round(value, 6)),
  };
}

/** Load the active calibration model, cached for a short time. */
export async function getActiveCalibration({ force = false } = {}) {
  const age = Date.now() - calibrationCache.at;
  if (!force && calibrationCache.loaded && age < CALIBRATION_CACHE_MS) {
    return calibrationCache.value;
  }
  try {
    const model = await ForecastCalibration.findOne({ active: true })
      .sort({ trainedAt: -1 })
      .lean();
    if (model && !isUsableCalibration(model)) {
      console.warn('[forecast-model] Ignoring active calibration with invalid coefficients.');
      calibrationCache = { at: Date.now(), value: null, loaded: true };
      return null;
    }
    calibrationCache = { at: Date.now(), value: model || null, loaded: true };
    return calibrationCache.value;
  } catch (error) {
    console.error('[forecast-model] Failed to read calibration model:', error.message);
    return calibrationCache.value || null;
  }
}

/**
 * Ask the Python intelligence service to train its NumPy neural network.
 * Returns null when the service is not configured or cannot be reached, so
 * the local ridge model can run as the fallback.
 */
async function trainWithIntelligenceService(now) {
  if (process.env.FORECAST_ML_ENABLED === 'false') return null;
  const baseUrl = (process.env.INTELLIGENCE_SERVICE_URL || '').replace(/\/+$/, '');
  if (!baseUrl) return null;
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (process.env.INTELLIGENCE_ACTION_KEY) {
      headers['x-intelligence-key'] = process.env.INTELLIGENCE_ACTION_KEY;
    }
    const response = await fetch(`${baseUrl}/v1/forecast/train`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ now: new Date(now).toISOString() }),
      signal: AbortSignal.timeout(MLP_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.warn(`[forecast-model] Intelligence training returned HTTP ${response.status}; using ridge fallback.`);
      return null;
    }
    const payload = await response.json();
    if (!payload || typeof payload.trained !== 'boolean') return null;
    if (payload.trained) {
      calibrationCache = { at: 0, value: null, loaded: false };
      return { ...payload, engine: 'python-mlp' };
    }
    return payload;
  } catch (error) {
    console.warn(`[forecast-model] Intelligence training unavailable (${error.message}); using ridge fallback.`);
    return null;
  }
}

/**
 * Train from the stored verified forecast snapshots and save the model when
 * it passes validation. The Python MLP is tried first when configured; the
 * local ridge model is the fallback. A failed save leaves the previous active
 * model in place.
 */
export async function trainForecastModel({ now = new Date(), preferMlp = true } = {}) {
  if (preferMlp) {
    const mlpResult = await trainWithIntelligenceService(now);
    if (mlpResult) return mlpResult;
  }
  const since = new Date(new Date(now).getTime() - 30 * 24 * 60 * 60 * 1000);
  const snapshots = await ForecastSnapshot.find({
    generatedAt: { $gte: since },
    'points.verification': 'VERIFIED',
  })
    .sort({ generatedAt: 1 })
    .limit(3000)
    .lean();

  const result = trainCalibrationFromSnapshots(snapshots);
  if (!result.trained) return result;

  const trainedAt = new Date(now);
  const stamp = trainedAt.toISOString().slice(0, 16).replace(/[:T]/g, '');
  const modelVersion = `${FORECAST_MODEL_VERSION}-cal-${stamp}`;
  const created = await ForecastCalibration.create({
    modelVersion,
    modelType: 'ridge',
    trainedAt,
    active: true,
    target: result.target,
    featureNames: result.featureNames,
    coefficients: result.coefficients,
    alpha: result.alpha,
    sampleCount: result.samples,
    snapshotCount: result.snapshotCount,
    trainSampleCount: result.trainSampleCount,
    validationSampleCount: result.validationSampleCount,
    testSampleCount: result.testSampleCount,
    validationWindow: result.validationWindow,
    testWindow: result.testWindow,
    validationMae: result.validationMae,
    baselineValidationMae: result.baselineValidationMae,
    testMae: result.testMae,
    baselineTestMae: result.baselineTestMae,
  });
  await ForecastCalibration.updateMany(
    { active: true, _id: { $ne: created._id } },
    { $set: { active: false } }
  );
  calibrationCache = { at: 0, value: null, loaded: false };
  return { ...result, modelVersion, trainedAt };
}

/**
 * Run training at most once per interval so the forecast verifier can call
 * this on every pass without reading the snapshot collection every time.
 */
export async function maybeTrainForecastModel({ now = Date.now() } = {}) {
  if (now - lastTrainAttemptAt < TRAIN_INTERVAL_MS) return { trained: false, skipped: true };
  lastTrainAttemptAt = now;
  try {
    return await trainForecastModel({ now: new Date(now) });
  } catch (error) {
    console.error('[forecast-model] Training failed:', error.message);
    return { trained: false, error: error.message };
  }
}
