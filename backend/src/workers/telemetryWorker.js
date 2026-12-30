import dotenv from 'dotenv';
import { Worker } from 'bullmq';
import Redis from 'ioredis';
import { connectDB } from '../config/db.js';
import { ingest } from '../routes/telemetry.js';
import { createDeadLetterMessage } from '../models/DeadLetterMessage.js';
import { broadcastRiskUpdate } from '../services/streamManager.js';

dotenv.config();

/**
 * Telemetry Ingestion Worker
 * Performance Principle: Async Processing - Background job processing
 *
 * Consumes jobs from the same `telemetryIngestion` queue the API writes to.
 * Each job is the telemetry event itself, so the worker runs the same ingest
 * function as the synchronous path: it stores the event, recalculates the H3
 * cell with the real risk engine and broadcasts the update.
 */

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
const redisConnection = new Redis(redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
});

await connectDB();

const worker = new Worker(
  'telemetryIngestion',
  async (job) => {
    const payload = job.data || {};
    console.log(`[WORKER] Processing telemetry job ${job.id} (${payload.sourceType || 'IOT_SENSOR'})`);

    const sourceType = payload.sourceType || 'IOT_SENSOR';
    const result = await ingest(sourceType, payload);
    const h3Index = result.event?.h3Index || result.cell?.h3Index;

    if (result.cell) {
      broadcastRiskUpdate(h3Index, {
        riskScore: result.cell.compositeRisk,
        riskLevel: result.cell.riskLevel,
        updatedAt: result.cell.lastUpdated,
      });
    }

    console.log(`[WORKER] Updated cell ${h3Index} with risk ${result.cell?.compositeRisk ?? 'unknown'}`);

    return {
      h3Index,
      riskScore: result.cell?.compositeRisk,
      duplicate: Boolean(result.duplicate),
      processedAt: new Date(),
    };
  },
  {
    connection: redisConnection,
    concurrency: 10,
    limiter: {
      max: 100, // Max 100 jobs per second
      duration: 1000,
    },
  }
);

/**
 * Worker Failure Guard (Dead Letter Fallback)
 * Reliability Principle: Error Handling - DLQ for failed jobs
 */
worker.on('failed', async (job, err) => {
  console.error(`[WORKER_FAIL] Job ${job?.id} failed after ${job?.attemptsMade || 0} attempts. Error: ${err.message}`);

  try {
    await createDeadLetterMessage(
      job?.id || 'unknown',
      'telemetryIngestion',
      job?.data,
      err.message,
      err.stack
    );
    console.log(`[WORKER_FAIL] Job ${job?.id} moved to Dead Letter Queue`);
  } catch (dlqErr) {
    console.error(`[CRITICAL_DLQ_FAILURE] Could not log to DeadLetterMessage: ${dlqErr.message}`);
  }
});

worker.on('completed', (job) => {
  console.log(`[WORKER_SUCCESS] Job ${job.id} completed successfully`);
});

worker.on('error', (err) => {
  console.error(`[WORKER_ERROR] Worker error: ${err.message}`);
});

async function shutdown(signal) {
  console.log(`[WORKER] ${signal} received, closing worker...`);
  await worker.close();
  await redisConnection.quit();
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export default worker;
