import express from 'express';
import mongoose from 'mongoose';
import { protect, authorize } from '../middleware/auth.js';
import { ConfigWeights } from '../models/ConfigWeights.js';
import { SpatialCell } from '../models/SpatialCell.js';
import { classifyRiskLevel, getActiveWeights, getRiskThreshold, recalculateAllActiveCells } from '../engine/risk.js';
import { buildWeightPreview } from '../utils/weightPreview.js';
import { User } from '../models/User.js';
import { AuditLog } from '../models/AuditLog.js';
import { isSameCity, getCityCodeVariants } from '../services/cityConfig.js';
import { auditScope } from '../utils/cityScope.js';
import { importWardBoundary, getWardsForCity, deactivateWard } from '../services/wardMapping.js';

const router = express.Router();

function parseThreshold(value) {
  if (value === undefined || value === null) return undefined;
  const threshold = Number(value);
  if (!Number.isFinite(threshold) || threshold < 3 || threshold > 10) {
    throw new Error('Risk threshold must be a number between 3.0 and 10.0.');
  }
  return Number(threshold.toFixed(2));
}

function parseWeights(body) {
  const Wm = Number(body?.Wm);
  const Wc = Number(body?.Wc);
  const Wv = Number(body?.Wv);

  if (!Number.isFinite(Wm) || Wm < 0 || Wm > 1 ||
      !Number.isFinite(Wc) || Wc < 0 || Wc > 1 ||
      !Number.isFinite(Wv) || Wv < 0 || Wv > 1) {
    throw new Error('All weights (Wm, Wc, Wv) must be numbers between 0 and 1.');
  }

  const sum = Wm + Wc + Wv;
  if (Math.abs(sum - 1.0) > 0.001) {
    throw new Error(`Weights must sum exactly to 1.0 (current sum: ${sum.toFixed(3)}).`);
  }

  return {
    Wm: Number(Wm.toFixed(3)),
    Wc: Number(Wc.toFixed(3)),
    Wv: Number(Wv.toFixed(3)),
  };
}

// GET /api/v1/admin/weights - Get current weights and threshold
router.get('/weights', protect, authorize('admin'), async (req, res, next) => {
  try {
    const [weights, threshold] = await Promise.all([getActiveWeights(), getRiskThreshold()]);
    return res.json({ weights, threshold });
  } catch (error) {
    return next(error);
  }
});

// POST /api/v1/admin/weights/dry-run - Preview effect of weights on active cells
router.post('/weights/dry-run', protect, authorize('admin'), async (req, res, next) => {
  try {
    const weights = parseWeights(req.body);
    const threshold = req.body?.threshold != null ? parseThreshold(req.body.threshold) : await getRiskThreshold();
    const cells = await SpatialCell.find().sort({ compositeRisk: -1 }).limit(200).lean();
    const { preview, summary } = buildWeightPreview(cells, weights, threshold, classifyRiskLevel);

    return res.json({
      weights,
      threshold,
      summary,
      preview,
    });
  } catch (error) {
    return res.status(422).json({ message: error.message });
  }
});

// PUT /api/v1/admin/weights - Commit weight changes and recalculate cells
router.put('/weights', protect, authorize('admin'), async (req, res, next) => {
  try {
    const weights = parseWeights(req.body);
    const threshold = parseThreshold(req.body?.threshold);

    const patch = { ...weights, key: 'active', updatedBy: req.user._id };
    if (threshold !== undefined) patch.threshold = threshold;

    const configured = await ConfigWeights.findOneAndUpdate(
      { key: 'active' },
      { $set: patch },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
    ).lean();

    await AuditLog.create({
      actorId: req.user._id,
      action: 'WEIGHTS_UPDATED',
      entityType: 'config_weights',
      entityId: 'active',
      metadata: { ...weights, threshold: configured.threshold },
    });

    // Asynchronously trigger recalculation of active cells
    recalculateAllActiveCells().catch((err) =>
      console.error('[admin] Background cell recalculation after weight update failed:', err.message)
    );

    return res.json({
      message: 'Dynamic risk weights updated successfully. Active spatial cells are being recalculated.',
      weights: { Wm: configured.Wm, Wc: configured.Wc, Wv: configured.Wv },
      threshold: configured.threshold,
    });
  } catch (error) {
    return res.status(422).json({ message: error.message });
  }
});

// POST /api/v1/admin/recalculate-all - Force full spatial grid recalculation
router.post('/recalculate-all', protect, authorize('admin'), async (req, res, next) => {
  try {
    const results = await recalculateAllActiveCells();
    await AuditLog.create({
      actorId: req.user._id,
      action: 'MANUAL_GRID_RECALCULATION',
      entityType: 'spatial_grid',
      metadata: { cellsCount: results.length },
    });
    return res.json({ message: 'Recalculated all active spatial cells.', cellsUpdated: results.length });
  } catch (error) {
    return next(error);
  }
});

// GET /api/v1/admin/users - List municipal users
router.get('/users', protect, authorize('admin'), async (req, res, next) => {
  try {
    const query = {};
    if (req.user.cityCode) query.cityCode = { $in: getCityCodeVariants(req.user.cityCode) };
    const users = await User.find(query);
    return res.json({ users: users.map(({ password, ...user }) => user) });
  } catch (error) {
    return next(error);
  }
});

// PATCH /api/v1/admin/users/:userId/active - Activate / Deactivate user
router.patch('/users/:userId/active', protect, authorize('admin'), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.userId)) {
      return res.status(422).json({ message: 'Invalid user ID format.' });
    }

    // An administrator cannot lock themselves out, and governs one
    // municipality: another city's accounts are not theirs to deactivate,
    // even when the ID is known.
    if (String(req.params.userId) === String(req.user._id)) {
      return res.status(422).json({ message: 'You cannot change your own account status.' });
    }

    const target = await User.findById(req.params.userId);
    if (!target || (target.cityCode && req.user.cityCode && !isSameCity(target.cityCode, req.user.cityCode))) {
      return res.status(404).json({ message: 'User not found.' });
    }

    const active = Boolean(req.body?.active);
    const result = await User.updateOne({ _id: req.params.userId }, { $set: { active } });

    await AuditLog.create({
      actorId: req.user._id,
      action: active ? 'USER_ACTIVATED' : 'USER_DEACTIVATED',
      entityType: 'user',
      entityId: req.params.userId,
      metadata: { active },
    });

    return res.json({ updated: result.modifiedCount === 1, active });
  } catch (error) {
    return next(error);
  }
});

// GET /api/v1/admin/audit-logs - Query system audit trails
router.get('/audit-logs', protect, authorize('admin'), async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const filter = {};

    // Audit entries name people, emails and decisions: an admin sees their own
    // city's actors plus unattributed system entries.
    Object.assign(filter, await auditScope(req.user));

    if (req.query.action) filter.action = String(req.query.action).slice(0, 60);
    if (req.query.entityType) filter.entityType = String(req.query.entityType).slice(0, 60);

    const logs = await AuditLog.find(filter)
      .populate('actorId', 'name email role staffId')
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    return res.json({ count: logs.length, logs });
  } catch (error) {
    return next(error);
  }
});

// PATCH /api/v1/admin/users/:userId/scope - Assign municipal wards/departments
router.patch('/users/:userId/scope', protect, authorize('admin'), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.userId)) {
      return res.status(422).json({ message: 'Invalid user ID format.' });
    }
    const target = await User.findById(req.params.userId);
    if (!target || (target.cityCode && req.user.cityCode && !isSameCity(target.cityCode, req.user.cityCode))) {
      return res.status(404).json({ message: 'User not found.' });
    }
    const toList = (value, max) => {
      if (value === undefined) return undefined;
      if (!Array.isArray(value)) throw new Error('wards and departments must be arrays of strings.');
      return value.map((item) => String(item).trim()).filter(Boolean).slice(0, max);
    };
    const wards = toList(req.body?.wards, 200);
    const departments = toList(req.body?.departments, 20);
    if (wards === undefined && departments === undefined) {
      return res.status(422).json({ message: 'Provide wards and/or departments.' });
    }
    const patch = {};
    if (wards !== undefined) patch.wards = wards;
    if (departments !== undefined) patch.departments = departments;
    const result = await User.updateOne({ _id: req.params.userId }, { $set: patch });
    await AuditLog.create({
      actorId: req.user._id,
      action: 'USER_SCOPE_UPDATED',
      entityType: 'user',
      entityId: req.params.userId,
      metadata: patch,
    });
    return res.json({ updated: result.modifiedCount === 1, ...patch });
  } catch (error) {
    return res.status(422).json({ message: error.message });
  }
});

// GET /api/v1/admin/wards - List mapped municipal wards
router.get('/wards', protect, authorize('admin', 'operator'), async (req, res, next) => {
  try {
    const cityCode = req.query.cityCode || req.user.cityCode;
    const wards = await getWardsForCity(String(cityCode));
    return res.json({ count: wards.length, wards });
  } catch (error) {
    return next(error);
  }
});

// POST /api/v1/admin/wards/import - Import a GeoJSON ward boundary as H3 cells
router.post('/wards/import', protect, authorize('admin'), async (req, res, next) => {
  try {
    const { geojson, wardCode, wardName, cityCode, department } = req.body || {};
    if (!geojson || !wardCode || !wardName || !cityCode) {
      return res.status(422).json({ message: 'geojson, wardCode, wardName and cityCode are required.' });
    }
    const geometry = geojson.geometry || geojson;
    if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type)) {
      return res.status(422).json({ message: 'geojson must be a Polygon or MultiPolygon.' });
    }
    const ward = await importWardBoundary(geojson, {
      wardCode: String(wardCode).trim(),
      wardName: String(wardName).trim(),
      cityCode: String(cityCode).trim(),
      department: department ? String(department).trim() : null,
      source: 'admin-import',
    });
    await AuditLog.create({
      actorId: req.user._id,
      action: 'WARD_BOUNDARY_IMPORTED',
      entityType: 'ward',
      entityId: ward.wardCode,
      metadata: { cityCode: ward.cityCode, cells: ward.h3Cells?.length || 0 },
    });
    return res.status(201).json({ ward: { wardCode: ward.wardCode, wardName: ward.wardName, cityCode: ward.cityCode, h3CellCount: ward.h3Cells?.length || 0 } });
  } catch (error) {
    return res.status(422).json({ message: error.message });
  }
});

// DELETE /api/v1/admin/wards/:wardCode - Deactivate a ward mapping
router.delete('/wards/:wardCode', protect, authorize('admin'), async (req, res, next) => {
  try {
    await deactivateWard(String(req.params.wardCode));
    await AuditLog.create({
      actorId: req.user._id,
      action: 'WARD_BOUNDARY_DEACTIVATED',
      entityType: 'ward',
      entityId: String(req.params.wardCode),
    });
    return res.json({ deactivated: true });
  } catch (error) {
    return next(error);
  }
});

export default router;
