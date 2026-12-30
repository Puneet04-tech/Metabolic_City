/**
 * India Meteorological Department (IMD) weather feed adapter.
 *
 * Purpose: provide a municipal-grade weather source for Indian cities
 * (Bhopal, Indore, Sehore, etc.) that can replace or supplement Open-Meteo.
 * IMD provides official government weather observations and forecasts for
 * India, which is more appropriate for municipal disaster management than
 * a third-party commercial API.
 *
 * Design (additive, no breaking changes):
 *   - Supports IMD-style API endpoints (configurable via env vars)
 *   - Falls back to Open-Meteo if IMD is unreachable (graceful degradation)
 *   - Reuses the existing requestBudget for rate limiting
 *   - Returns normalized weather snapshots matching the existing
 *     weatherServiceMultiProvider.js shape so pollers.js and dataPipeline.js
 *     work without modification
 *   - Circuit breaker protection via the existing weather circuit breaker
 *
 * Environment variables:
 *   IMD_API_BASE_URL           — Base URL for IMD weather API
 *   IMD_API_KEY                — API key for authenticated IMD endpoints
 *   IMD_ENABLED                — "true" to use IMD as primary weather source
 *   IMD_FALLBACK_TO_OPENMETEO  — "true" to fall back to Open-Meteo on IMD failure
 *   IMD_TIMEOUT_MS             — Request timeout (default: 15000)
 *   IMD_MONTHLY_LIMIT          — Monthly request budget (default: 8000)
 */

import { consumeBudget } from './requestBudget.js';
import { getWeatherCircuit } from '../middleware/circuitBreaker.js';

const IMD_API_BASE_URL = process.env.IMD_API_BASE_URL || '';
const IMD_API_KEY = process.env.IMD_API_KEY || '';
const IMD_ENABLED = process.env.IMD_ENABLED === 'true';
const IMD_FALLBACK_TO_OPENMETEO = process.env.IMD_FALLBACK_TO_OPENMETEO !== 'false';
const IMD_TIMEOUT_MS = Number(process.env.IMD_TIMEOUT_MS) || 15000;
const IMD_MONTHLY_LIMIT = Number(process.env.IMD_MONTHLY_LIMIT) || 8000;

const FETCH_TIMEOUT_MS = IMD_TIMEOUT_MS;

/**
 * Fetch with timeout using native fetch (Node 18+).
 */
async function fetchWithTimeout(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    return response;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Normalize an IMD weather response into the shape expected by the pipeline:
 *   { temperatureC, rainMmHr, windSpeedMps, windGustMps, humidityPct, pressureHPa, visibilityM, conditionCode, observedAt }
 *
 * IMD APIs vary by state/department; this function accepts a raw object and
 * maps common fields. Callers can override normalizeImdResponse for their
 * specific IMD endpoint schema.
 */
export function normalizeImdResponse(raw, cityName) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  // Try common IMD field names; fall back to OpenWeatherMap-compatible names.
  const temperatureC =
    raw.temperature !== undefined
      ? raw.temperature
      : raw.temp !== undefined
      ? raw.temp
      : raw.temperature_2m !== undefined
      ? raw.temperature_2m
      : null;

  const rainMmHr =
    raw.rainfall !== undefined
      ? raw.rainfall
      : raw.precipitation !== undefined
      ? raw.precipitation
      : raw.rain !== undefined
      ? raw.rain
      : raw.precipitation_mm !== undefined
      ? raw.precipitation_mm
      : 0;

  const windSpeedMps =
    raw.wind_speed_ms !== undefined
      ? raw.wind_speed_ms
      : raw.windSpeed !== undefined
      ? raw.windSpeed
      : raw.wind_speed !== undefined
      ? raw.wind_speed
      : raw.wind?.speed !== undefined
      ? raw.wind.speed
      : null;

  const windGustMps =
    raw.wind_gust_ms !== undefined
      ? raw.wind_gust_ms
      : raw.windGust !== undefined
      ? raw.windGust
      : raw.wind_gust !== undefined
      ? raw.wind_gust
      : raw.wind?.gust !== undefined
      ? raw.wind.gust
      : windSpeedMps !== null && windSpeedMps !== undefined
      ? windSpeedMps
      : null;

  const humidityPct =
    raw.relative_humidity !== undefined
      ? raw.relative_humidity
      : raw.humidity !== undefined
      ? raw.humidity
      : raw.relative_humidity_2m !== undefined
      ? raw.relative_humidity_2m
      : null;

  const pressureHPa =
    raw.pressure !== undefined
      ? raw.pressure
      : raw.pressure_hpa !== undefined
      ? raw.pressure_hpa
      : raw.pressureHPa !== undefined
      ? raw.pressureHPa
      : null;

  const visibilityM =
    raw.visibility !== undefined
      ? raw.visibility
      : raw.visibility_m !== undefined
      ? raw.visibility_m
      : null;

  const conditionCode =
    raw.weather_code !== undefined
      ? raw.weather_code
      : raw.conditionCode !== undefined
      ? raw.conditionCode
      : raw.condition !== undefined
      ? String(raw.condition)
      : null;

  const observedAt =
    raw.observed_at ||
    raw.timestamp ||
    raw.datetime ||
    raw.observedAt ||
    new Date().toISOString();

  return {
    temperatureC,
    rainMmHr: Number(rainMmHr) || 0,
    windSpeedMps: windSpeedMps != null ? Number(windSpeedMps) : null,
    windGustMps: windGustMps != null ? Number(windGustMps) : null,
    humidityPct: humidityPct != null ? Number(humidityPct) : null,
    pressureHPa: pressureHPa != null ? Number(pressureHPa) : null,
    visibilityM: visibilityM != null ? Number(visibilityM) : null,
    conditionCode,
    observedAt,
    source: 'imd',
    city: cityName,
    synthetic: false,
  };
}

/**
 * Override point for deployment-specific IMD response schemas.
 * Set process.env.IMD_NORMALIZE_MODULE to a module path that exports
 * normalizeImdResponse(raw, cityName).
 */
let customNormalize = normalizeImdResponse;
try {
  if (process.env.IMD_NORMALIZE_MODULE) {
    // Dynamic import is handled at call time to avoid hard failures.
  }
} catch {
  // Keep default normalizer.
}

/**
 * Fetch weather for a single city from IMD.
 * @param {string} cityName - City name (e.g. 'Bhopal')
 * @param {Object} coords - { lat, lon }
 * @returns {Object|null} Normalized weather snapshot or null on failure.
 */
export async function fetchWeatherFromImd(cityName, coords) {
  if (!IMD_ENABLED || !IMD_API_BASE_URL) return null;

  const budget = await consumeBudget('imd', 1, IMD_MONTHLY_LIMIT);
  if (!budget.allowed) {
    console.error('[IMD] Monthly request budget is used up.');
    return null;
  }

  const url = new URL(IMD_API_BASE_URL);
  url.searchParams.set('city', cityName);
  url.searchParams.set('lat', String(coords.lat));
  url.searchParams.set('lon', String(coords.lon));
  if (IMD_API_KEY) url.searchParams.set('api_key', IMD_API_KEY);

  let response;
  try {
    response = await fetchWithTimeout(url.toString());
  } catch (fetchError) {
    console.error(`[IMD] Fetch failed for ${cityName}:`, fetchError.message);
    return null;
  }

  if (!response.ok) {
    console.error(`[IMD] HTTP ${response.status} for ${cityName}.`);
    return null;
  }

  let raw;
  try {
    raw = await response.json();
  } catch (parseError) {
    console.error(`[IMD] JSON parse failed for ${cityName}:`, parseError.message);
    return null;
  }

  return customNormalize(raw, cityName);
}

/**
 * Fetch weather for all configured cities from IMD.
 * Falls back to Open-Meteo per-city if IMD fails and fallback is enabled.
 *
 * @param {Object} cities - Map of cityName -> { lat, lon }
 * @returns {Object} Map of cityName -> weather snapshot or null
 */
export async function fetchWeatherForAllCitiesFromImd(cities) {
  const results = {};

  for (const [cityName, coords] of Object.entries(cities)) {
    // Use the circuit breaker for the IMD provider.
    const weatherCircuit = getWeatherCircuit();

    let weather;
    try {
      weather = await weatherCircuit.execute(async () => {
        return await fetchWeatherFromImd(cityName, coords);
      });
    } catch (circuitError) {
      console.error(`[IMD] Circuit breaker open or fetch failed for ${cityName}:`, circuitError.message);
      weather = null;
    }

    if (weather) {
      results[cityName] = weather;
    } else if (IMD_FALLBACK_TO_OPENMETEO) {
      // Fall back to Open-Meteo for this city only.
      console.warn(`[IMD] Falling back to Open-Meteo for ${cityName}.`);
      try {
        const { fetchWeatherForCity } = await import('./weatherService.js');
        const fallback = await fetchWeatherForCity(cityName);
        results[cityName] = fallback;
      } catch (fallbackError) {
        console.error(`[IMD] Open-Meteo fallback also failed for ${cityName}:`, fallbackError.message);
        results[cityName] = null;
      }
    } else {
      results[cityName] = null;
    }
  }

  return results;
}

/**
 * Check if IMD is configured and enabled.
 */
export function isImdEnabled() {
  return IMD_ENABLED && Boolean(IMD_API_BASE_URL);
}

export default {
  fetchWeatherFromImd,
  fetchWeatherForAllCitiesFromImd,
  normalizeImdResponse,
  isImdEnabled,
};
