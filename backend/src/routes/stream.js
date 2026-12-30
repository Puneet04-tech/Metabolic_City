import express from 'express';
import { protect, authorize } from '../middleware/auth.js';
import { listActiveCells } from '../engine/risk.js';
import { addStreamClient } from '../engine/stream.js';
import { cityCodesFor } from '../utils/cityScope.js';

const router = express.Router();

router.get('/h3', protect, authorize('operator', 'field', 'admin'), async (req, res, next) => {
  try {
    res.status(200).set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    const cells = await listActiveCells({ cityCodes: cityCodesFor(req.user) });
    res.write(`event: snapshot\ndata: ${JSON.stringify({ cells })}\n\n`);
    addStreamClient(res);
  } catch (error) {
    next(error);
  }
});

export default router;
