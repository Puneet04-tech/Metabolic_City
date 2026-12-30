import express from 'express';
import QRCode from 'qrcode';
import { latLngToCell } from 'h3-js';
import { protect, authorize } from '../middleware/auth.js';
import { normalizeCityCode } from '../services/cityConfig.js';

const router = express.Router();

// Both code families are accepted: CITY-MP-BPL (pipeline) and CITY-IND-BPL8
// (operator accounts and existing printed codes).
const CITY_CODE_PATTERN = /^CITY-[A-Z]{2,3}-[A-Z0-9]{2,8}$/;

const QR_STYLE = {
  width: 300,
  margin: 2,
  color: { dark: '#1D4ED8', light: '#FFFFFF' },
};

const CITY_CODE_ERROR = 'City code must look like CITY-MP-BPL or CITY-IND-BPL8.';
const LOCATION_ERROR = 'Latitude and longitude are required for a location code.';

function coordinateValue(value, limit) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || Math.abs(number) > limit) return null;
  return number;
}

/** A finite coordinate pair inside the valid ranges, or null. */
export function normalizeCoordinates(latitude, longitude) {
  const lat = coordinateValue(latitude, 90);
  const lon = coordinateValue(longitude, 180);
  if (lat === null || lon === null) return null;
  return { latitude: lat, longitude: lon };
}

/**
 * A printable code needs a real coordinate pair. Without one the report form
 * can never be submitted, or is anchored at 0,0.
 */
export function isUsableLocation(coords) {
  return Boolean(coords) && !(coords.latitude === 0 && coords.longitude === 0);
}

function cityCodeProblem(cityCode) {
  if (!cityCode) return 'cityCode is required';
  return CITY_CODE_PATTERN.test(cityCode) ? null : CITY_CODE_ERROR;
}

function h3IndexFor(coords) {
  try {
    return latLngToCell(coords.latitude, coords.longitude, 8);
  } catch (error) {
    console.error('H3 generation error:', error.message);
    return null;
  }
}

/**
 * QR Code Data Structure:
 * {
 *   "type": "citizen_report",
 *   "cityCode": "CITY-IND-BPL8",
 *   "locationId": "unique-location-id",
 *   "createdAt": "ISO-timestamp"
 * }
 *
 * Coordinates travel with the code so a resident can report without enabling
 * geolocation on the phone.
 */
function buildLocationCode({ cityCode, locationId, label, coords }) {
  const labelText = typeof label === 'string' ? label.trim() : '';
  return {
    type: 'citizen_report',
    cityCode,
    locationId,
    h3Index: h3IndexFor(coords),
    latitude: coords.latitude,
    longitude: coords.longitude,
    label: labelText || `Location ${locationId}`,
    createdAt: new Date().toISOString(),
  };
}

// Get frontend URL from environment or use default
const getFrontendUrl = () => process.env.FRONTEND_URL || 'http://localhost:5173';

/** The URL the printed code opens; the data rides as one query parameter. */
function buildReportUrl(frontendUrl, qrData) {
  const base = String(frontendUrl || '').replace(/\/+$/, '');
  return `${base}/citizen-report?data=${encodeURIComponent(JSON.stringify(qrData))}`;
}

// POST /api/v1/qr/generate - Generate QR code for a location
router.post('/generate', protect, authorize('operator', 'admin'), async (req, res, next) => {
  try {
    const locationId = String(req.body.locationId ?? '').trim();
    const { label } = req.body;
    const normalizedCityCode = normalizeCityCode(req.body.cityCode);

    if (!locationId) {
      return res.status(400).json({
        error: 'ERR_MISSING_FIELDS',
        message: 'cityCode and locationId are required',
      });
    }

    const cityProblem = cityCodeProblem(normalizedCityCode);
    if (cityProblem) {
      return res.status(400).json({
        error: normalizedCityCode ? 'ERR_INVALID_CITY_CODE' : 'ERR_MISSING_FIELDS',
        message: cityProblem,
      });
    }

    const coords = normalizeCoordinates(req.body.latitude, req.body.longitude);
    if (!isUsableLocation(coords)) {
      return res.status(400).json({ error: 'ERR_INVALID_LOCATION', message: LOCATION_ERROR });
    }

    const qrData = buildLocationCode({ cityCode: normalizedCityCode, locationId, label, coords });
    const reportUrl = buildReportUrl(getFrontendUrl(), qrData);
    const qrCode = await QRCode.toDataURL(reportUrl, QR_STYLE);

    return res.json({ success: true, qrCode, reportUrl, data: qrData, h3Index: qrData.h3Index });
  } catch (error) {
    return next(error);
  }
});

// POST /api/v1/qr/batch-generate - Generate multiple QR codes for locations
router.post('/batch-generate', protect, authorize('operator', 'admin'), async (req, res, next) => {
  try {
    const { locations } = req.body;
    const normalizedCityCode = normalizeCityCode(req.body.cityCode);

    if (!Array.isArray(locations) || locations.length === 0) {
      return res.status(400).json({
        error: 'ERR_INVALID_REQUEST',
        message: 'cityCode and locations array are required',
      });
    }

    const cityProblem = cityCodeProblem(normalizedCityCode);
    if (cityProblem) {
      return res.status(400).json({
        error: normalizedCityCode ? 'ERR_INVALID_CITY_CODE' : 'ERR_INVALID_REQUEST',
        message: cityProblem,
      });
    }

    // Every location is checked before anything is generated: a partial batch
    // would print codes that cannot be used.
    const normalizedLocations = locations.map((location) => ({
      locationId: String(location?.locationId ?? '').trim(),
      label: location?.label,
      coords: normalizeCoordinates(location?.latitude, location?.longitude),
    }));
    const missingIds = normalizedLocations.filter((location) => !location.locationId).length;
    if (missingIds || normalizedLocations.some((location) => !isUsableLocation(location.coords))) {
      const invalidLocations = normalizedLocations
        .filter((location) => !location.locationId || !isUsableLocation(location.coords))
        .map((location) => location.locationId || 'unnamed location');
      return res.status(400).json({
        error: 'ERR_INVALID_LOCATION',
        message: `Every location needs a locationId and valid coordinates (check: ${invalidLocations.join(', ')}).`,
      });
    }
    const ids = normalizedLocations.map((location) => location.locationId);
    const duplicateIds = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
    if (duplicateIds.length) {
      return res.status(400).json({
        error: 'ERR_DUPLICATE_LOCATION',
        message: `Location ids must be unique (duplicate: ${duplicateIds.join(', ')}).`,
      });
    }

    const frontendUrl = getFrontendUrl();

    const qrCodes = await Promise.all(
      normalizedLocations.map(async (location) => {
        const { locationId, label, coords } = location;
        const qrData = buildLocationCode({ cityCode: normalizedCityCode, locationId, label, coords });
        const reportUrl = buildReportUrl(frontendUrl, qrData);

        return {
          locationId,
          label: qrData.label,
          qrCode: await QRCode.toDataURL(reportUrl, QR_STYLE),
          reportUrl,
          data: qrData,
          h3Index: qrData.h3Index,
        };
      })
    );

    return res.json({ success: true, count: qrCodes.length, qrCodes });
  } catch (error) {
    return next(error);
  }
});

/**
 * Parse the QR payload. Express has already decoded the query value, so the
 * raw JSON is tried first and decodeURIComponent is only a fallback for a
 * value that was encoded twice. This keeps a literal "%" in a label intact.
 */
export function parseQrData(data) {
  const text = String(data ?? '');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = JSON.parse(decodeURIComponent(text));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('QR data must be a JSON object');
  }
  return parsed;
}

// GET /api/v1/qr/decode - Decode QR code data (for testing/validation)
router.get('/decode', (req, res) => {
  const { data } = req.query;

  if (!data) {
    return res.status(400).json({
      error: 'ERR_MISSING_DATA',
      message: 'data parameter is required',
    });
  }

  try {
    return res.json({ success: true, decoded: parseQrData(data) });
  } catch {
    return res.status(400).json({
      error: 'ERR_INVALID_JSON',
      message: 'Invalid JSON data in QR code',
    });
  }
});

export default router;
