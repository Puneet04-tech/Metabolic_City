import express from 'express';
import mongoose from 'mongoose';
import { protect, authorize } from '../middleware/auth.js';
import { getSourceHealth } from '../services/sourceHealth.js';
import { getAlertSummary } from '../services/alertService.js';
import { getForecastAccuracy } from '../services/forecastAudit.js';
import { trainForecastModel } from '../services/forecastModel.js';
import { getEnvCheck } from '../services/envCheck.js';
import { getSchedulerStatus } from '../services/backgroundScheduler.js';
import { getConnectionStats } from '../services/streamManager.js';
import { streamClientCount } from '../engine/stream.js';
import { cityCodesFor, isAdmin } from '../utils/cityScope.js';

const router = express.Router();

router.get('/env-check', protect, authorize('admin'), async (req, res, next) => {
  try {
    return res.json(await getEnvCheck());
  } catch (error) {
    return next(error);
  }
});

router.get('/sources', protect, authorize('operator', 'admin'), async (req, res, next) => {
  try {
    return res.json(await getSourceHealth());
  } catch (error) {
    return next(error);
  }
});

router.get('/status', protect, authorize('operator', 'admin'), async (req, res, next) => {
  try {
    const cityCodes = cityCodesFor(req.user);

    const [sources, alerts, queue] = await Promise.all([
      getSourceHealth(),
      getAlertSummary(cityCodes),
      import('../queues/telemetryQueue.js')
        .then((module) => module.getQueueStats())
        .catch(() => ({ mode: 'unavailable' })),
    ]);

    return res.json({
      generatedAt: new Date().toISOString(),
      database: mongoose.connection.readyState === 1 ? 'ready' : 'unavailable',
      stream: {
        ...getConnectionStats(),
        sseClients: streamClientCount(),
      },
      backgroundJobs: getSchedulerStatus(),
      queue,
      alerts,
      sources,
    });
  } catch (error) {
    return next(error);
  }
});

// POST /api/v1/system/forecast-train - Trigger forecast model training (admin)
router.post('/forecast-train', protect, authorize('admin'), async (req, res, next) => {
  try {
    const result = await trainForecastModel();
    if (!result.trained) {
      return res.status(200).json({ trained: false, ...result });
    }
    return res.json({ trained: true, ...result });
  } catch (error) {
    return next(error);
  }
});

router.get('/forecast-accuracy', protect, authorize('operator', 'admin'), async (req, res, next) => {
  try {
    const hours = Math.min(Math.max(Number(req.query.hours) || 24, 1), 24 * 30);
    // An operator may only read their own municipality's forecast record; the
    // query string is a request, not an authorisation.
    const requestedCity = req.query.cityCode ? String(req.query.cityCode).slice(0, 50) : null;
    const cityCode = isAdmin(req.user) ? requestedCity : req.user.cityCode || requestedCity;
    return res.json(await getForecastAccuracy({ hours, cityCode }));
  } catch (error) {
    return next(error);
  }
});

export default router;
