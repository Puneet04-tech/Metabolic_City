/**
 * Backtests the flood screening model on real historical rainfall.
 *
 * The live audit has never seen a nonzero flood risk because the recorded
 * period was dry. This script takes a real rain event from the Open-Meteo
 * archive for the city, runs the actual model over the real terrain stored in
 * MongoDB, and reports what it produces. It also runs the same cells with the
 * rain removed, so a nonzero wet result is only meaningful if the dry control
 * stays at zero.
 *
 * Run from `backend/`:
 *   node scripts/floodBacktest.js
 *
 * Optional environment overrides:
 *   FLOOD_BACKTEST_LAT / FLOOD_BACKTEST_LON   defaults to Indore
 *   FLOOD_BACKTEST_START / FLOOD_BACKTEST_END defaults to 2026-07-20 .. 2026-07-22
 *   FLOOD_BACKTEST_CELLS                      number of cells to score (default 5)
 *
 * This is a sensitivity test on real rainfall, not a calibrated validation:
 * there is no observed waterlogging record to score against in this project.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import * as h3 from 'h3-js';
import { SpatialCell } from '../src/models/SpatialCell.js';
import { TerrainCell } from '../src/models/TerrainCell.js';
import { buildFloodForecast } from '../src/services/floodModel.js';

const ARCHIVE_URL = 'https://archive-api.open-meteo.com/v1/archive';
const LAT = Number(process.env.FLOOD_BACKTEST_LAT || 22.7196);
const LON = Number(process.env.FLOOD_BACKTEST_LON || 75.8577);
const START = process.env.FLOOD_BACKTEST_START || '2026-07-20';
const END = process.env.FLOOD_BACKTEST_END || '2026-07-22';
const MAX_CELLS = Math.max(1, Number(process.env.FLOOD_BACKTEST_CELLS || 5));

const distanceKm = (latA, lonA, latB, lonB) => {
  const toRad = (value) => (value * Math.PI) / 180;
  const dLat = toRad(latB - latA);
  const dLon = toRad(lonB - lonA);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(latA)) * Math.cos(toRad(latB)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

async function fetchArchiveRain() {
  const url = new URL(ARCHIVE_URL);
  url.searchParams.set('latitude', String(LAT));
  url.searchParams.set('longitude', String(LON));
  url.searchParams.set('start_date', START);
  url.searchParams.set('end_date', END);
  url.searchParams.set('hourly', 'precipitation');
  url.searchParams.set('timezone', 'UTC');

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Open-Meteo archive returned ${response.status}`);
  }
  const data = await response.json();
  const times = data?.hourly?.time || [];
  const precipitation = data?.hourly?.precipitation || [];

  return times
    .map((time, index) => ({
      time: new Date(`${time}Z`).getTime(),
      rainMmHr: Math.max(0, Number(precipitation[index]) || 0),
      visibilityM: 10000,
      windGustMps: 0,
    }))
    .filter((row) => Number.isFinite(row.time));
}

/** The three-hour window with the most rain, as the storm to forecast from. */
function stormWindow(rows) {
  let bestIndex = 0;
  let bestSum = -1;
  for (let index = 0; index < rows.length; index += 1) {
    const sum = rows.slice(index, index + 3).reduce((total, row) => total + row.rainMmHr, 0);
    if (sum > bestSum) {
      bestSum = sum;
      bestIndex = index;
    }
  }
  return {
    index: bestIndex,
    threeHourMm: Number(Math.max(0, bestSum).toFixed(1)),
    currentRainMmHr: rows[bestIndex]?.rainMmHr || 0,
    at: rows[bestIndex]?.time || Date.now(),
  };
}

async function main() {
  if (!process.env.MONGO_URI) {
    throw new Error('MONGO_URI is not set; the backtest needs the stored terrain.');
  }

  const rows = await fetchArchiveRain();
  const storm = stormWindow(rows);
  const rainHours = rows.filter((row) => row.rainMmHr > 0).length;
  const totalMm = rows.reduce((sum, row) => sum + row.rainMmHr, 0);

  console.log(
    `Archive ${START}..${END} at ${LAT},${LON}: ` +
      `${rainHours}/${rows.length} wet hours, ${totalMm.toFixed(1)} mm total, ` +
      `peak 3h window ${storm.threeHourMm} mm`
  );

  if (!rainHours) {
    throw new Error('The chosen window has no rain; pick another date range.');
  }

  await mongoose.connect(process.env.MONGO_URI);
  try {
    const cells = await SpatialCell.find(
      { 'context.floodSusceptibility': { $ne: null } },
      { h3Index: 1, cityCode: 1, context: 1 }
    ).lean();

    const candidates = cells
      .map((cell) => {
        let cellLat = null;
        let cellLon = null;
        try {
          [cellLat, cellLon] = h3.cellToLatLng(cell.h3Index);
        } catch {
          return null;
        }
        return {
          ...cell,
          km: distanceKm(LAT, LON, cellLat, cellLon),
          susceptibility: Number(cell.context?.floodSusceptibility) || 0,
        };
      })
      .filter(Boolean)
      .sort((left, right) => left.km - right.km || right.susceptibility - left.susceptibility)
      .slice(0, MAX_CELLS);

    if (!candidates.length) {
      throw new Error('No stored cells with flood susceptibility near the backtest point.');
    }

    const cityCode = candidates.find((cell) => cell.cityCode)?.cityCode || null;
    const terrainCount = cityCode ? await TerrainCell.countDocuments({ cityCode }) : 0;
    console.log(
      `Using ${candidates.length} cells, city ${cityCode || '(none)'}, ` +
        `${terrainCount} terrain rows available`
    );

    // The model expects forecast-shaped rows: future-only from `now`. Passing
    // the whole archive would sum every hour before the storm as well.
    const stormRows = rows.slice(storm.index, storm.index + 6);
    const dryRows = stormRows.map((row) => ({ ...row, rainMmHr: 0 }));
    const results = [];

    for (const cell of candidates) {
      const base = {
        cityCode: cell.cityCode,
        h3Index: cell.h3Index,
        context: cell.context,
        horizons: [60, 120, 180],
        now: storm.at,
      };
      const wet = await buildFloodForecast({
        ...base,
        currentRainMmHr: storm.currentRainMmHr,
        rows: stormRows,
      });
      const dry = await buildFloodForecast({
        ...base,
        currentRainMmHr: 0,
        rows: dryRows,
      });

      results.push({
        h3Index: cell.h3Index,
        kmFromPoint: Number(cell.km.toFixed(1)),
        floodSusceptibility: cell.susceptibility,
        wetPeak: wet.peak,
        wetRainfallMm: wet.points[0].rainfallMm,
        wetRunoffMm: wet.points[0].runoffMm,
        wetCurveNumber: wet.points[0].curveNumber,
        wetDrainageMmHr: wet.points[0].drainageCapacityMmHr,
        dryPeakRisk: dry.peak.risk,
        dryPeakProbability: dry.peak.probability,
        horizons: wet.points.map((point) => ({
          minutes: point.minutes,
          risk: point.floodRisk,
          depthM: point.depthM,
        })),
      });
    }

    results.sort((left, right) => right.wetPeak.risk - left.wetPeak.risk);
    if (process.env.FLOOD_BACKTEST_JSON === 'true') {
      console.log(JSON.stringify(results, null, 2));
    } else {
      for (const result of results) {
        console.log(
          `${result.h3Index}  ${result.kmFromPoint} km  susc ${result.floodSusceptibility}  ` +
            `rain ${result.wetRainfallMm} mm  runoff ${result.wetRunoffMm} mm  ` +
            `CN ${result.wetCurveNumber}  wet ${result.wetPeak.risk}/10  ` +
            `depth ${result.wetPeak.depthM} m  dry ${result.dryPeakRisk}/10`
        );
      }
    }

    const maxWet = Math.max(...results.map((result) => result.wetPeak.risk));
    const maxDry = Math.max(...results.map((result) => result.dryPeakRisk));
    const maxDepth = Math.max(...results.map((result) => result.wetPeak.depthM));

    console.log(
      `\nWet peak flood risk: ${maxWet.toFixed(2)}/10 | ` +
        `max ponding depth ${maxDepth.toFixed(3)} m | dry control peak: ${maxDry.toFixed(2)}/10`
    );
    console.log(
      maxWet > 0 && maxDry === 0
        ? 'RESULT: the screen responds to real rainfall and stays silent without it.'
        : 'RESULT: the screen did not separate rain from no rain on this sample; inspect the channel inputs.'
    );

    process.exitCode = maxWet > 0 && maxDry === 0 ? 0 : 1;
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error('Flood backtest failed:', error.message);
  process.exitCode = 1;
});
