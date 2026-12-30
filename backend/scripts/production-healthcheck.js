/**
 * Production health check for Metabolic City municipal deployment.
 *
 * Purpose: verify runtime readiness of the Node backend and its dependencies
 * (MongoDB, background scheduler, circuit breakers, Python intelligence service).
 * Exits non-zero if any critical check fails.
 *
 * Usage:
 *   node scripts/production-healthcheck.js
 *
 * Environment variables:
 *   MONGO_URI               — MongoDB connection string (required)
 *   MONGODB_DB_NAME         — Database name (default: metabolic_city)
 *   INTELLIGENCE_SERVICE_URL — Python FastAPI service URL
 *   PORT                    — Backend port (default: 5000)
 */

import mongoose from 'mongoose';
import { connectDB } from '../src/config/db.js';
import { getCircuitStatus } from '../src/middleware/circuitBreaker.js';
import { getSchedulerStatus } from '../src/services/backgroundScheduler.js';
import { getPipelineStatus } from '../src/services/dataPipeline.js';

const MONGODB_URI = process.env.MONGO_URI || process.env.MONGODB_URI;
const DB_NAME = process.env.MONGODB_DB_NAME || 'metabolic_city';

let failures = 0;

function fail(message) {
  console.error(`[FAIL] ${message}`);
  failures++;
}

function pass(message) {
  console.log(`[OK]   ${message}`);
}

function warn(message) {
  console.warn(`[WARN] ${message}`);
}

async function main() {
  console.log('=== Metabolic City production health check ===\n');

  // 1. Environment
  if (!MONGODB_URI) {
    fail('MONGO_URI/MONGODB_URI is not set.');
    process.exit(1);
  }

  // 2. MongoDB connectivity
  try {
    await connectDB();
    pass('MongoDB connection established.');
  } catch (error) {
    fail(`MongoDB connection failed: ${error.message}`);
    process.exit(1);
  }

  const dbReady = mongoose.connection.readyState === 1;
  if (!dbReady) {
    fail('MongoDB is not in ready state.');
    process.exit(1);
  }
  pass('MongoDB is ready.');

  // 3. Circuit breakers
  try {
    const circuitStatus = getCircuitStatus();
    const circuits = circuitStatus.circuits || {};
    let openCount = 0;
    for (const [name, state] of Object.entries(circuits)) {
      if (state === 'open' || state === 'OPEN') {
        openCount++;
        fail(`Circuit breaker '${name}' is OPEN.`);
      } else {
        pass(`Circuit breaker '${name}' is ${state}.`);
      }
    }
    if (openCount === 0) {
      pass('All circuit breakers are closed.');
    }
  } catch (error) {
    warn(`Could not read circuit breaker status: ${error.message}`);
  }

  // 4. Background scheduler / service lease
  try {
    const scheduler = getSchedulerStatus();
    const owner = scheduler.leaseOwner || '(none)';
    const isLeader = scheduler.isLeader || false;
    if (isLeader) {
      pass(`This instance owns the scheduler lease (${owner}).`);
    } else if (owner) {
      warn(`Scheduler lease owned by another instance: ${owner}. Standby mode.`);
    } else {
      warn('No scheduler lease owner — background jobs may not run.');
    }
  } catch (error) {
    warn(`Could not read scheduler status: ${error.message}`);
  }

  // 5. Pipeline status
  try {
    const pipeline = getPipelineStatus();
    const enabled = pipeline.enabled !== false;
    if (enabled) {
      pass('Data pipeline is enabled.');
    } else {
      warn('Data pipeline is disabled.');
    }
  } catch (error) {
    warn(`Could not read pipeline status: ${error.message}`);
  }

  // 6. Python intelligence service
  const intelUrl = process.env.INTELLIGENCE_SERVICE_URL;
  if (intelUrl) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      const response = await fetch(`${intelUrl.replace(/\/+$/, '')}/health`, {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (response.ok) {
        pass(`Python intelligence service is reachable (${intelUrl}).`);
      } else {
        warn(`Python intelligence service returned HTTP ${response.status}.`);
      }
    } catch (error) {
      warn(`Python intelligence service unreachable: ${error.message}`);
    }
  } else {
    warn('INTELLIGENCE_SERVICE_URL not set — intelligence features unavailable.');
  }

  // 7. Summary
  console.log('\n=== Health check summary ===');
  if (failures > 0) {
    console.error(`HEALTH CHECK FAILED with ${failures} critical failure(s).`);
    await mongoose.connection.close();
    process.exit(1);
  }

  console.log('All critical health checks passed. Instance is ready to serve traffic.');
  await mongoose.connection.close();
  process.exit(0);
}

main().catch((error) => {
  console.error(`Health check error: ${error.message}`);
  process.exit(1);
});
