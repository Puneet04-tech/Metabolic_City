import express from 'express';
import QRCode from 'qrcode';
import h3 from 'h3-js';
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

/** A finite coordinate pair inside the valid ranges, or null. */
function normalizeCoordinates(latitude, longitude) {
  const lat = Number(latitude);
  const lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { latitude: lat, longitude: lon };
}

/**
 * A printable code needs a real coordinate pair. Without one the report form
 * can never be submitted, or is anchored at 0,0.
 */
function isUsableLocation(coords) {
  return Boolean(coords) && !(coords.latitude === 0 && coords.longitude === 0);
}

function cityCodeProblem(cityCode) {
  if (!cityCode) return 'cityCode is required';
  return CITY_CODE_PATTERN.test(cityCode) ? null : CITY_CODE_ERROR;
}

function h3IndexFor(coords) {
  try {
    return h3.latLngToCell(coords.latitude, coords.longitude, 8);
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
  return {
    type: 'citizen_report',
    cityCode,
    locationId,
    h3Index: h3IndexFor(coords),
    ...coords,
    label: label || `Location ${locationId}`,
    createdAt: new Date().toISOString(),
  };
}

// Get frontend URL from environment or use default
const getFrontendUrl = () => process.env.FRONTEND_URL || 'http://localhost:5173';

/** The URL the printed code opens; the data rides as one query parameter. */
function buildReportUrl(frontendUrl, qrData) {
  return `${frontendUrl}/citizen-report?data=${encodeURIComponent(JSON.stringify(qrData))}`;
}

// POST /api/v1/qr/generate - Generate QR code for a location
router.post('/generate', protect, authorize('operator', 'admin'), async (req, res, next) => {
  try {
    const { locationId, label } = req.body;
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
    const invalidLocations = locations
      .filter((location) => !isUsableLocation(normalizeCoordinates(location.latitude, location.longitude)))
      .map((location) => location.locationId || 'unnamed location');

    if (invalidLocations.length) {
      return res.status(400).json({
        error: 'ERR_INVALID_LOCATION',
        message: `Latitude and longitude are required for every location (missing: ${invalidLocations.join(', ')}).`,
      });
    }

    const frontendUrl = getFrontendUrl();

    const qrCodes = await Promise.all(
      locations.map(async (location) => {
        const { locationId, label } = location;
        const coords = normalizeCoordinates(location.latitude, location.longitude);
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
    return res.json({ success: true, decoded: JSON.parse(decodeURIComponent(data)) });
  } catch (error) {
    return res.status(400).json({
      error: 'ERR_INVALID_JSON',
      message: 'Invalid JSON data in QR code',
    });
  }
});

export default router;
