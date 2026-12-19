import { ForecastSnapshot } from '../models/ForecastSnapshot.js';
import { SpatialCell } from '../models/SpatialCell.js';
import { getActiveCalibration, maybeTrainForecastModel } from './forecastModel.js';
import { getCityCodeVariants } from './cityConfig.js';

/** Both city code families match the same municipality. */
const cityQuery = (cityCode) =>
  cityCode ? { cityCode: { $in: getCityCodeVariants(cityCode) } } : {};

const BUCKET_MS = 10 * 60 * 1000;
const MAX_TARGET_AGE_MS = 20 * 60 * 1000;
const MISSING_OBSERVATION_AFTER_MS = 60 * 60 * 1000;
let verifierTimer = null;

const round = (value, digits = 2) => Number(value.toFixed(digits));

function bucketFor(date) {
  return new Date(Math.floor(new Date(date).getTime() / BUCKET_MS) * BUCKET_MS);
}

/**
 * Stores the forecast that was actually published for a cell.
 *
 * One document per cell per ten-minute bucket, matching the pipeline cadence.
 * An ingest that recalculates the same cell twice in a bucket updates that
 * forecast rather than creating several copies of it.
 */
export async function recordForecastSnapshot(cell) {
  const points = Array.isArray(cell?.forecast?.points) ? cell.forecast.points : [];
  if (!cell?.h3Index || !points.length) return null;

  const generatedAt = new Date(cell.forecast.generatedAt || Date.now());
  const bucket = bucketFor(generatedAt);
  const document = {
    h3Index: cell.h3Index,
    cityCode: cell.cityCode || null,
    bucket,
    generatedAt,
    source: cell.forecast.source || 'trend+weather',
    alertSeverity: Math.max(0, ...(Array.isArray(cell.alerts) ? cell.alerts : []).map((alert) => Number(alert.severity) || 0)),
    modelVersion: cell.forecast.model || process.env.FORECAST_MODEL_VERSION || 'trend-weather-v1',
    calibrationModel: cell.forecast.calibration?.modelVersion || null,
    points: points.map((point) => ({
      minutes: Number(point.minutes),
      at: new Date(point.at),
      baseRisk: Number.isFinite(Number(point.baseRisk)) ? Number(point.baseRisk) : Number(point.risk),
      risk: Number(point.risk),
      mobility: Number(point.mobility),
      climate: Number(point.climate),
      rainMmHr: Number(point.rainMmHr) || 0,
      floodRisk: Number(point.floodRisk) || 0,
      floodProbability: Number(point.floodProbability) || 0,
      floodDepthM: Number(point.floodDepthM) || 0,
      alertRisk: Number(point.alertRisk) || 0,
      actualRisk: null,
      error: null,
      verifiedAt: null,
      verification: 'PENDING',
    })),
  };

  try {
    return await ForecastSnapshot.findOneAndUpdate(
      { h3Index: cell.h3Index, bucket },
      { $set: document },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();
  } catch (error) {
    if (error.code === 11000) return null;
    throw error;
  }
}

/**
 * Scores every forecast point whose target time has arrived.
 *
 * A point is only scored when the cell has an observation close to the target
 * time. Otherwise it is marked as unverifiable, rather than comparing a
 * three-hour-old forecast with a reading from a different part of the day.
 */
export async function verifyDueForecasts({ now = new Date(), limit = 250 } = {}) {
  const due = await ForecastSnapshot.find({
    'points.at': { $lte: now },
    'points.verification': 'PENDING',
  })
    .sort({ generatedAt: 1 })
    .limit(limit);

  let verified = 0;
  let unverifiable = 0;

  for (const snapshot of due) {
    const cell = await SpatialCell.findOne({ h3Index: snapshot.h3Index }).lean();
    let changed = false;

    for (const point of snapshot.points) {
      if (point.verification !== 'PENDING' || !point.at || point.at > now) continue;

      const targetAge = cell?.lastUpdated
        ? Math.abs(new Date(cell.lastUpdated).getTime() - new Date(point.at).getTime())
        : Infinity;

      if (cell && targetAge <= MAX_TARGET_AGE_MS) {
        // The published forecast includes live alerts, so it is scored against
        // the same effective risk an operator would have seen at that time.
        // Both values come from the cell snapshot closest to the target.
        const actualCompositeRisk = Number(cell.compositeRisk) || 0;
        const actualAlertRisk = Number(cell.alertScore) || 0;
        point.actualCompositeRisk = actualCompositeRisk;
        point.actualAlertRisk = actualAlertRisk;
        point.actualRisk = Number(Math.max(actualCompositeRisk, actualAlertRisk).toFixed(2));
        point.error = round(point.risk - point.actualRisk);
        point.verifiedAt = now;
        point.verification = 'VERIFIED';
        verified += 1;
        changed = true;
      } else if (now - new Date(point.at).getTime() > MISSING_OBSERVATION_AFTER_MS) {
        point.actualRisk = null;
        point.error = null;
        point.verifiedAt = now;
        point.verification = 'NO_OBSERVATION_AT_TARGET';
        unverifiable += 1;
        changed = true;
      }
    }

    if (changed) await snapshot.save();
  }

  return { verified, unverifiable, checked: due.length };
}

/**
 * A historical benchmark that exists before the first live forecast matures.
 *
 * It is persistence, not the live model: the previous observed risk is used as
 * the prediction for the next stored observation. Calling it a model score
 * would be dishonest, so it is returned separately as a baseline.
 */
export function summarizeHistoryBaseline(cells) {
  const errors = [];
  const leads = [];

  for (const cell of cells || []) {
    const history = (Array.isArray(cell.history) ? cell.history : [])
      .filter((entry) => Number.isFinite(Number(entry?.compositeRisk)) && entry?.calculatedAt)
      .sort((left, right) => new Date(left.calculatedAt) - new Date(right.calculatedAt));

    for (let index = 1; index < history.length; index += 1) {
      const previous = history[index - 1];
      const actual = history[index];
      const leadMinutes =
        (new Date(actual.calculatedAt).getTime() - new Date(previous.calculatedAt).getTime()) /
        60000;
      if (!(leadMinutes > 0) || leadMinutes > 180) continue;
      errors.push(Number(previous.compositeRisk) - Number(actual.compositeRisk));
      leads.push(leadMinutes);
    }
  }

  if (!errors.length) {
    return {
      method: 'persistence',
      samples: 0,
      mae: null,
      rmse: null,
      bias: null,
      medianLeadMinutes: null,
      changedPairs: 0,
      changedShare: null,
    };
  }

  const absolute = errors.map(Math.abs);
  const changedPairs = errors.filter((value) => Math.abs(value) > 0.01).length;
  leads.sort((left, right) => left - right);
  return {
    method: 'persistence-on-stored-cell-history',
    samples: errors.length,
    mae: round(absolute.reduce((sum, value) => sum + value, 0) / errors.length),
    rmse: round(Math.sqrt(errors.reduce((sum, value) => sum + value * value, 0) / errors.length)),
    bias: round(errors.reduce((sum, value) => sum + value, 0) / errors.length),
    medianLeadMinutes: round(leads[Math.floor(leads.length / 2)], 1),
    changedPairs,
    changedShare: round(changedPairs / errors.length, 3),
  };
}

export async function getHistoricalBaseline({ hours = 24, cityCode = null } = {}) {
  const since = new Date(Date.now() - Math.max(1, Number(hours)) * 60 * 60 * 1000);
  const query = { lastUpdated: { $gte: since }, ...cityQuery(cityCode) };
  const cells = await SpatialCell.find(query, { history: 1, cityCode: 1 }).lean();
  return summarizeHistoryBaseline(cells);
}

export function summarizeForecastPoints(points) {
  const scored = (points || []).filter(
    (point) => point?.verification === 'VERIFIED' && Number.isFinite(Number(point.error))
  );

  const summarize = (rows) => {
    if (!rows.length) return { samples: 0, mae: null, rmse: null, bias: null };
    const errors = rows.map((row) => Number(row.error));
    const absolute = errors.map(Math.abs);
    return {
      samples: rows.length,
      mae: round(absolute.reduce((sum, value) => sum + value, 0) / rows.length),
      rmse: round(Math.sqrt(errors.reduce((sum, value) => sum + value * value, 0) / rows.length)),
      bias: round(errors.reduce((sum, value) => sum + value, 0) / rows.length),
    };
  };

  const byHorizon = {};
  for (const point of scored) {
    const key = String(point.minutes);
    if (!byHorizon[key]) byHorizon[key] = [];
    byHorizon[key].push(point);
  }

  return {
    ...summarize(scored),
    byHorizon: Object.fromEntries(
      Object.entries(byHorizon)
        .sort(([left], [right]) => Number(left) - Number(right))
        .map(([minutes, rows]) => [minutes, summarize(rows)])
    ),
  };
}

/**
 * Scores forecast events, not just averages.
 *
 * A point-level MAE cannot tell a model that predicts calm from one that can
 * predict a hazard, because calm dominates the sample. A snapshot is treated
 * as an event forecast when any of its points reaches the threshold; it is a
 * hit when the cell also reached that level at a verified target time.
 */
export function summarizeEventSkill(snapshots, threshold = 5) {
  let evaluatedSnapshots = 0;
  let actualEvents = 0;
  let predictedEvents = 0;
  let hits = 0;
  let misses = 0;
  let falseAlarms = 0;
  const leadMinutes = [];

  for (const snapshot of snapshots || []) {
    const points = Array.isArray(snapshot.points) ? snapshot.points : [];
    const verified = points.filter(
      (point) => point.verification === 'VERIFIED' && Number.isFinite(Number(point.actualRisk))
    );
    if (!verified.length) continue;
    evaluatedSnapshots += 1;

    const predicted = points.filter((point) => Number(point.risk) >= threshold);
    const actual = verified.filter((point) => Number(point.actualRisk) >= threshold);
    if (predicted.length) predictedEvents += 1;
    if (actual.length) actualEvents += 1;

    if (predicted.length && actual.length) {
      hits += 1;
      leadMinutes.push(Math.min(...predicted.map((point) => Number(point.minutes) || 0)));
    } else if (predicted.length) {
      falseAlarms += 1;
    } else if (actual.length) {
      misses += 1;
    }
  }

  leadMinutes.sort((left, right) => left - right);

  return {
    threshold,
    evaluatedSnapshots,
    actualEvents,
    predictedEvents,
    hits,
    misses,
    falseAlarms,
    hitRate: actualEvents ? round(hits / actualEvents, 3) : null,
    falseAlarmRate: predictedEvents ? round(falseAlarms / predictedEvents, 3) : null,
    precision: predictedEvents ? round(hits / predictedEvents, 3) : null,
    medianLeadMinutes: leadMinutes.length
      ? round(leadMinutes[Math.floor(leadMinutes.length / 2)], 1)
      : null,
    definition:
      'A snapshot is an event forecast when any horizon reaches the threshold; it is a hit when a verified target also reached it. Lead time is the earliest predicted horizon of a hit.',
  };
}

export async function getForecastAccuracy({ hours = 24, cityCode = null } = {}) {
  const since = new Date(Date.now() - Math.max(1, Number(hours)) * 60 * 60 * 1000);
  const query = {
    generatedAt: { $gte: since },
    'points.at': { $lte: new Date() },
    ...cityQuery(cityCode),
  };

  const latestQuery = cityQuery(cityCode);
  const [snapshots, latestSnapshot, historicalBaseline] = await Promise.all([
    ForecastSnapshot.find(query).sort({ generatedAt: -1 }).lean(),
    ForecastSnapshot.findOne(latestQuery, { modelVersion: 1, generatedAt: 1 })
      .sort({ generatedAt: -1 })
      .lean(),
    getHistoricalBaseline({ hours, cityCode }),
  ]);
  const points = snapshots.flatMap((snapshot) => snapshot.points || []);
  const scheduled = points.filter((point) => point.at && point.at <= new Date()).length;
  const summary = summarizeForecastPoints(points);
  const activeCalibration = await getActiveCalibration();

  return {
    periodHours: Number(hours),
    generatedAt: new Date().toISOString(),
    modelVersion:
      latestSnapshot?.modelVersion ||
      snapshots.find((snapshot) => snapshot.modelVersion)?.modelVersion ||
      process.env.FORECAST_MODEL_VERSION ||
      'trend-weather-v1',
    scheduledPoints: scheduled,
    scoredPoints: summary.samples,
    coverage: scheduled ? round(summary.samples / scheduled, 3) : 0,
    ...summary,
    eventSkill: summarizeEventSkill(snapshots),
    alertForecast: {
      snapshotsWithAlerts: snapshots.filter((snapshot) => Number(snapshot.alertSeverity) > 0).length,
      snapshotsWhereAlertSetTheForecast: snapshots.filter((snapshot) =>
        (snapshot.points || []).some(
          (point) => Number(point.alertRisk) > 0 && Number(point.alertRisk) >= Number(point.risk)
        )
      ).length,
    },
    historicalBaseline,
    calibration: activeCalibration
      ? {
          modelVersion: activeCalibration.modelVersion,
          modelType: activeCalibration.modelType || 'ridge',
          hiddenUnits: activeCalibration.hiddenUnits || null,
          loss: activeCalibration.loss || null,
          alpha: activeCalibration.alpha ?? null,
          trainedAt: activeCalibration.trainedAt,
          samples: activeCalibration.sampleCount,
          snapshotCount: activeCalibration.snapshotCount ?? null,
          trainSampleCount: activeCalibration.trainSampleCount ?? null,
          validationSampleCount: activeCalibration.validationSampleCount ?? null,
          testSampleCount: activeCalibration.testSampleCount ?? null,
          validationMae: activeCalibration.validationMae,
          baselineValidationMae: activeCalibration.baselineValidationMae,
          testMae: activeCalibration.testMae,
          baselineTestMae: activeCalibration.baselineTestMae,
          validationWindow: activeCalibration.validationWindow || null,
          testWindow: activeCalibration.testWindow || null,
        }
      : null,
    note:
      'Live points compare the published forecast with the next cell snapshot near the target time. ' +
      'The historical baseline is persistence on stored cell history, not the live model. ' +
      'Live points are scored against effective risk (composite or live alert, whichever is higher). ' +
      'Event skill counts snapshots that predicted the threshold and whether a verified target reached it. ' +
      'None of these measure whether a disaster occurred.',
  };
}

export function startForecastVerifier() {
  if (verifierTimer) return;
  const intervalMs = Number(process.env.FORECAST_VERIFY_INTERVAL_MS || 5 * 60 * 1000);

  const run = async () => {
    try {
      await verifyDueForecasts();
      await maybeTrainForecastModel();
    } catch (error) {
      console.error('[forecast] Verification run failed:', error.message);
    }
  };

  run();
  verifierTimer = setInterval(run, intervalMs);
  console.log(`[forecast] Verification active (check interval: ${intervalMs / 1000}s).`);
}

export function stopForecastVerifier() {
  if (verifierTimer) {
    clearInterval(verifierTimer);
    verifierTimer = null;
  }
}
