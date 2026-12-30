/**
 * MongoDB index initialization for Metabolic City municipal deployment.
 *
 * Purpose: ensure all production indexes exist after a fresh database restore
 * or new deployment. In production, `autoIndex` is disabled in db.js, so
 * TTL, unique, partial-filter, and 2dsphere indexes must be created
 * explicitly.
 *
 * Calls:
 *   ensureUserIndexes()            — User (emailHash, role-specific unique)
 *   ensureMfaIndexes()             — MfaDevice (userId unique)
 *   ensureWardBoundaryIndexes()    — WardBoundary (cityCode, 2dsphere centroid, h3Cells)
 *   AuditLog.createIndexes()       — AuditLog (actor+time, action+time, TTL)
 *   TelemetryEvent.createIndexes() — TelemetryEvent (h3Index+time, source+time, TTL)
 *   ApiUsage.createIndexes()       — ApiUsage (provider + month)
 *   Incident — indexes defined in schema (h3Index+status, status+time, etc.)
 *
 * Usage:
 *   node scripts/init-indexes.js
 *
 * Environment variables:
 *   MONGO_URI          — MongoDB connection string (required)
 *   MONGODB_DB_NAME    — Database name (default: metabolic_city)
 */

import 'dotenv/config';
import mongoose from 'mongoose';
import { ensureUserIndexes } from '../src/models/User.js';
import { ensureMfaIndexes } from '../src/models/MfaDevice.js';
import { ensureWardBoundaryIndexes } from '../src/services/wardMapping.js';
import { AuditLog } from '../src/models/AuditLog.js';
import { TelemetryEvent } from '../src/models/TelemetryEvent.js';
import { ApiUsage } from '../src/models/ApiUsage.js';
import { Incident } from '../src/models/Incident.js';

const MONGODB_URI = process.env.MONGO_URI || process.env.MONGODB_URI;
const DB_NAME = process.env.MONGODB_DB_NAME || 'metabolic_city';

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

async function main() {
  if (!MONGODB_URI) {
    console.error('[FAIL] MONGO_URI/MONGODB_URI is not set.');
    process.exit(1);
  }

  log(`Connecting to MongoDB database '${DB_NAME}'...`);
  await mongoose.connect(MONGODB_URI, { dbName: DB_NAME });

  const results = {};

  // 1. User indexes (emailHash sparse index, role-specific partial unique indexes)
  try {
    await ensureUserIndexes();
    results.user = 'ok';
    log('User indexes ensured.');
  } catch (error) {
    results.user = error.message;
    log(`User indexes FAILED: ${error.message}`);
  }

  // 2. MFA device indexes
  try {
    await ensureMfaIndexes();
    results.mfa = 'ok';
    log('MFA device indexes ensured.');
  } catch (error) {
    results.mfa = error.message;
    log(`MFA indexes FAILED: ${error.message}`);
  }

  // 3. Ward boundary indexes (cityCode+isActive, 2dsphere centroid, h3Cells)
  try {
    await ensureWardBoundaryIndexes();
    results.wardBoundary = 'ok';
    log('Ward boundary indexes ensured.');
  } catch (error) {
    results.wardBoundary = error.message;
    log(`Ward boundary indexes FAILED: ${error.message}`);
  }

  // 4. AuditLog indexes (TTL on createdAt)
  try {
    await AuditLog.createIndexes();
    results.auditLog = 'ok';
    log('AuditLog indexes ensured.');
  } catch (error) {
    results.auditLog = error.message;
    log(`AuditLog indexes FAILED: ${error.message}`);
  }

  // 5. TelemetryEvent indexes (TTL on observedAt via schema, plus compound indexes)
  try {
    await TelemetryEvent.createIndexes();
    results.telemetryEvent = 'ok';
    log('TelemetryEvent indexes ensured.');
  } catch (error) {
    results.telemetryEvent = error.message;
    log(`TelemetryEvent indexes FAILED: ${error.message}`);
  }

  // 6. ApiUsage indexes (provider + month)
  try {
    await ApiUsage.createIndexes();
    results.apiUsage = 'ok';
    log('ApiUsage indexes ensured.');
  } catch (error) {
    results.apiUsage = error.message;
    log(`ApiUsage indexes FAILED: ${error.message}`);
  }

  // 7. Incident indexes
  try {
    await Incident.createIndexes();
    results.incident = 'ok';
    log('Incident indexes ensured.');
  } catch (error) {
    results.incident = error.message;
    log(`Incident indexes FAILED: ${error.message}`);
  }

  const failed = Object.values(results).filter((r) => r !== 'ok');
  log('\n=== Index initialization summary ===');
  for (const [collection, status] of Object.entries(results)) {
    console.log(`  ${collection}: ${status}`);
  }

  if (failed.length > 0) {
    console.error(`\n${failed.length} collection(s) had index failures.`);
    process.exit(1);
  }

  log('\nAll indexes initialized successfully.');
  await mongoose.connection.close();
}

main().catch((error) => {
  console.error(`Index initialization error: ${error.message}`);
  process.exit(1);
});
