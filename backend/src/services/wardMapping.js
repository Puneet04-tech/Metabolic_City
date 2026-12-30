/**
 * GIS ward boundary to H3 cell mapping adapter.
 *
 * Purpose: integrate Metabolic City with existing municipal GIS/CAD systems
 * that use ward polygons (GeoJSON). Converts ward boundaries into sets of H3
 * cells (resolution 8) so that H3-based risk scoring, telemetry, and alerts
 * can be aggregated per municipal ward.
 *
 * Design (additive, no external dependencies):
 *   - GeoJSON Polygon/MultiPolygon -> H3 cell set (using h3-js polyfill)
 *   - Ward registry: wardCode -> { name, cityCode, h3Cells[], polygon, areaKm2 }
 *   - Reverse lookup: H3 cell -> ward(s) it belongs to
 *   - Spatial query: given a lat/lon, find which ward(s) contain it (2dsphere)
 *   - Persistence: WardBoundary MongoDB model for cached ward->H3 mappings
 *
 * Environment variables:
 *   H3_RESOLUTION — H3 resolution for ward cell mapping (default: 8)
 *   WARD_MAPPING_CACHE_TTL_MS — cache TTL for ward lookups (default: 3600000)
 */

import mongoose from 'mongoose';
import * as h3 from 'h3-js';

const H3_RESOLUTION = Number(process.env.H3_RESOLUTION) || 8;
const WARD_MAPPING_CACHE_TTL_MS = Number(process.env.WARD_MAPPING_CACHE_TTL_MS) || 3_600_000;

// ---------- Ward Boundary Model ----------

const wardBoundarySchema = new mongoose.Schema(
  {
    wardCode: { type: String, required: true, unique: true, index: true },
    wardName: { type: String, required: true },
    cityCode: { type: String, required: true, index: true },
    department: { type: String, default: null }, // owning municipal department
    polygon: {
      type: {
        type: String,
        enum: ['Polygon', 'MultiPolygon'],
        required: true,
      },
      coordinates: { type: mongoose.Schema.Types.Mixed, required: true },
    },
    h3Cells: { type: [String], default: [], index: true }, // H3 cell indexes covering this ward
    areaKm2: { type: Number, default: null },
    centroid: {
      type: { type: String, enum: ['Point'], required: true },
      coordinates: { type: [Number], required: true },
    },
    source: { type: String, default: 'gis-import' }, // e.g. 'gis-import', 'cad-export', 'manual'
    lastSyncedAt: { type: Date, default: Date.now },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

wardBoundarySchema.index({ cityCode: 1, isActive: 1 });
wardBoundarySchema.index({ centroid: '2dsphere' });

export const WardBoundary =
  mongoose.models.WardBoundary || mongoose.model('WardBoundary', wardBoundarySchema);

export async function ensureWardBoundaryIndexes() {
  await WardBoundary.syncIndexes();
}

// ---------- In-memory cache ----------

const wardCache = new Map(); // wardCode -> WardBoundary doc
const cellToWards = new Map(); // h3Index -> Set<wardCode>
let cacheLoaded = false;
let cacheLoadedAt = 0;

async function loadCache() {
  if (cacheLoaded && Date.now() - cacheLoadedAt < WARD_MAPPING_CACHE_TTL_MS) return;
  const wards = await WardBoundary.find({ isActive: true }).lean();
  wardCache.clear();
  cellToWards.clear();
  for (const ward of wards) {
    wardCache.set(ward.wardCode, ward);
    for (const cell of ward.h3Cells || []) {
      if (!cellToWards.has(cell)) cellToWards.set(cell, new Set());
      cellToWards.get(cell).add(ward.wardCode);
    }
  }
  cacheLoaded = true;
  cacheLoadedAt = Date.now();
}

// ---------- H3 polyfill helpers ----------

function h3CellToGeo(h3Index) {
  const fn = h3.cellToLatLng || h3.h3ToGeo;
  if (!fn) throw new Error('h3-js does not expose cellToLatLng/h3ToGeo');
  const [lat, lng] = fn(h3Index);
  return { lat, lng };
}

function geoToH3(lat, lng, resolution) {
  const fn = h3.latLngToCell || h3.geoToH3;
  if (!fn) throw new Error('h3-js does not expose latLngToCell/geoToH3');
  return fn(lat, lng, resolution);
}

/**
 * Ray-casting point-in-polygon test for GeoJSON [lng, lat] rings.
 * Returns true if the point is inside the outer ring and not inside any hole.
 */
function pointInPolygon(pointLngLat, rings) {
  const [px, py] = pointLngLat;
  let inside = false;

  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r];
    if (!ring || ring.length < 4) continue;

    let ringInside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0];
      const yi = ring[i][1];
      const xj = ring[j][0];
      const yj = ring[j][1];

      const intersect =
        yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
      if (intersect) ringInside = !ringInside;
    }

    // First ring is the outer boundary; subsequent rings are holes.
    if (r === 0) {
      inside = ringInside;
      if (!inside) return false; // Outside outer boundary.
    } else {
      if (ringInside) return false; // Inside a hole.
    }
  }
  return inside;
}

/**
 * Generate H3 cells covering a GeoJSON Polygon/MultiPolygon using bounding-box
 * scan + point-in-polygon testing. No external polyfill dependency needed.
 *
 * @param {Array} coordinates - GeoJSON coordinates
 * @param {string} type - 'Polygon' or 'MultiPolygon'
 * @param {number} resolution - H3 resolution
 * @returns {string[]} H3 cell indexes
 */
function polygonToH3Cells(coordinates, type, resolution) {
  const polygons =
    type === 'MultiPolygon'
      ? coordinates
      : [coordinates]; // normalize to array of polygons

  const allCells = new Set();

  for (const polygon of polygons) {
    const outerRing = polygon[0];
    if (!outerRing || outerRing.length < 4) continue;

    // Bounding box of the outer ring [lng, lat].
    let minLng = Infinity,
      minLat = Infinity,
      maxLng = -Infinity,
      maxLat = -Infinity;
    for (const [lng, lat] of outerRing) {
      minLng = Math.min(minLng, lng);
      minLat = Math.min(minLat, lat);
      maxLng = Math.max(maxLng, lng);
      maxLat = Math.max(maxLat, lat);
    }

    // Approximate cell edge length in degrees at this resolution.
    // H3 res 8 cell ~0.7 km^2, edge ~0.9 km ~0.008 deg.
    const cellEdgeDeg = 0.01 / Math.pow(2, resolution - 8); // heuristic scaling

    const latSteps = Math.ceil((maxLat - minLat) / cellEdgeDeg) + 1;
    const lngSteps = Math.ceil((maxLng - minLng) / cellEdgeDeg) + 1;

    // Scan the bounding box at cell-edge granularity.
    for (let i = 0; i <= latSteps; i++) {
      const lat = minLat + (i / latSteps) * (maxLat - minLat);
      for (let j = 0; j <= lngSteps; j++) {
        const lng = minLng + (j / lngSteps) * (maxLng - minLng);
        if (!pointInPolygon([lng, lat], polygon)) continue;
        const cell = geoToH3(lat, lng, resolution);
        if (cell) allCells.add(cell);
      }
    }
  }

  return [...allCells];
}

/**
 * Import a ward boundary from GeoJSON and compute its H3 cell coverage.
 * @param {Object} geojson - GeoJSON Feature with Polygon/MultiPolygon geometry
 * @param {Object} metadata - { wardCode, wardName, cityCode, department, source }
 * @returns {Object} - The created/updated WardBoundary document
 */
export async function importWardBoundary(geojson, metadata) {
  const geometry = geojson.geometry || geojson;
  const coords = geometry.coordinates;
  const type = geometry.type;

  if (!['Polygon', 'MultiPolygon'].includes(type)) {
    throw new Error('Only GeoJSON Polygon and MultiPolygon geometries are supported.');
  }

  const cells = polygonToH3Cells(coords, H3_RESOLUTION);
  if (cells.length === 0) {
    throw new Error('No H3 cells could be derived from the ward geometry.');
  }

  // Compute centroid: average of outer ring vertices (approx).
  const outerRing = type === 'MultiPolygon' ? coords[0][0] : coords[0];
  let sumLat = 0,
    sumLng = 0,
    count = 0;
  for (const c of outerRing) {
    sumLat += c[1];
    sumLng += c[0];
    count++;
  }
  const centroidLat = sumLat / count;
  const centroidLng = sumLng / count;

  // Approximate area (very rough: planar degrees -> km², not accurate for large areas).
  const areaKm2 = cells.length * Math.pow(0.01, 2) * 111 * 111; // heuristic only

  const wardData = {
    wardCode: metadata.wardCode,
    wardName: metadata.wardName,
    cityCode: metadata.cityCode,
    department: metadata.department || null,
    polygon: { type, coordinates: coords },
    h3Cells: cells,
    areaKm2,
    centroid: { type: 'Point', coordinates: [centroidLng, centroidLat] },
    source: metadata.source || 'gis-import',
    lastSyncedAt: new Date(),
    isActive: true,
  };

  const existing = await WardBoundary.findOne({ wardCode: metadata.wardCode });
  let ward;
  if (existing) {
    ward = await WardBoundary.findByIdAndUpdate(existing._id, wardData, {
      new: true,
    });
  } else {
    ward = await WardBoundary.create(wardData);
  }

  // Invalidate cache so next lookup reloads.
  cacheLoaded = false;
  await loadCache();

  return ward;
}

/**
 * Get the H3 cells covering a ward.
 * @param {string} wardCode
 * @returns {string[]} H3 cell indexes
 */
export async function getWardH3Cells(wardCode) {
  await loadCache();
  const ward = wardCache.get(wardCode);
  if (!ward) {
    const doc = await WardBoundary.findOne({ wardCode, isActive: true }).lean();
    if (!doc) return [];
    wardCache.set(wardCode, doc);
    return doc.h3Cells || [];
  }
  return ward.h3Cells || [];
}

/**
 * Get the ward(s) that contain a given H3 cell.
 * @param {string} h3Index
 * @returns {string[]} ward codes
 */
export async function getWardsForCell(h3Index) {
  await loadCache();
  const wards = cellToWards.get(h3Index);
  if (wards) return [...wards];

  const doc = await WardBoundary.findOne({
    h3Cells: h3Index,
    isActive: true,
  }).lean();
  if (!doc) return [];
  cellToWards.set(h3Index, new Set([doc.wardCode]));
  return [doc.wardCode];
}

/**
 * Find the ward(s) containing a lat/lon point using MongoDB 2dsphere.
 * @param {number} lat
 * @param {number} lng
 * @returns {Object[]} Matching ward documents
 */
export async function findWardsAtPoint(lat, lng) {
  const cell = geoToH3(lat, lng, H3_RESOLUTION);
  if (!cell) return [];
  const wardCodes = await getWardsForCell(cell);
  if (!wardCodes.length) return [];
  return WardBoundary.find({ wardCode: { $in: wardCodes }, isActive: true }).lean();
}

/**
 * Get all active wards for a city.
 * @param {string} cityCode
 * @returns {Object[]}
 */
export async function getWardsForCity(cityCode) {
  return WardBoundary.find({ cityCode, isActive: true }).lean();
}

/**
 * Deactivate a ward (soft delete).
 */
export async function deactivateWard(wardCode) {
  await WardBoundary.updateOne({ wardCode }, { $set: { isActive: false } });
  cacheLoaded = false;
}

export default {
  WardBoundary,
  ensureWardBoundaryIndexes,
  importWardBoundary,
  getWardH3Cells,
  getWardsForCell,
  findWardsAtPoint,
  getWardsForCity,
  deactivateWard,
  H3_RESOLUTION,
};
