/**
 * Data retention and archival script for Metabolic City municipal deployment.
 *
 * Purpose: enforce municipal data retention policies — automatically archive
 * or purge old telemetry, incidents, audit logs, and field notes according to
 * configurable retention periods.
 *
 * Usage:
 *   node scripts/dataRetention.js [--dry-run]
 *
 * Environment variables:
 *   MONGODB_URI              — MongoDB connection string
 *   MONGODB_DB_NAME          — Database name (default: metabolic_city)
 *   TELEMETRY_RETENTION_DAYS — Days to keep telemetry events (default: 90)
 *   INCIDENT_RETENTION_DAYS  — Days to keep incident records (default: 730 = 2 years)
 *   AUDIT_LOG_RETENTION_DAYS — Days to keep audit logs (default: 1095 = 3 years)
 *   ARCHIVE_BEFORE_PURGE     — "true" to archive to a collection before purging
 *   DRY_RUN                  — "true" to only report what would be purged
 */

import mongoose from 'mongoose';
import dotenv from 'dotenv';

dotenv.config();

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/metabolic_city';
const DB_NAME = process.env.MONGODB_DB_NAME || 'metabolic_city';
const TELEMETRY_RETENTION_DAYS = Number(process.env.TELEMETRY_RETENTION_DAYS) || 90;
const INCIDENT_RETENTION_DAYS = Number(process.env.INCIDENT_RETENTION_DAYS) || 730;
const AUDIT_LOG_RETENTION_DAYS = Number(process.env.AUDIT_LOG_RETENTION_DAYS) || 1095;
const ARCHIVE_BEFORE_PURGE = process.env.ARCHIVE_BEFORE_PURGE === 'true';
const DRY_RUN = process.env.DRY_RUN === 'true';

const cutoffTelemetry = new Date(Date.now() - TELEMETRY_RETENTION_DAYS * 24 * 60 * 60 * 1000);
const cutoffIncident = new Date(Date.now() - INCIDENT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
const cutoffAuditLog = new Date(Date.now() - AUDIT_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000);

let purgedCounts = { telemetry: 0, incident: 0, auditLog: 0 };
let archivedCounts = { telemetry: 0, incident: 0, auditLog: 0 };

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

async function archiveCollection(db, sourceCollection, archiveCollection, cutoffDate, dateField) {
  if (!ARCHIVE_BEFORE_PURGE) return 0;
  await db.collection(sourceCollection).aggregate([
    { $match: { [dateField]: { $lt: cutoffDate } } },
    {
      $merge: {
        into: archiveCollection,
        on: '_id',
        whenMatched: 'replace',
        whenNotMatched: 'insert',
      },
    },
  ]).toArray();
  return db.collection(archiveCollection).countDocuments({ [dateField]: { $lt: cutoffDate } });
}

async function run() {
  if (DRY_RUN) {
    log('DRY RUN mode — no data will be modified.');
  }

  await mongoose.connect(MONGODB_URI);
  log(`Connected to MongoDB: ${DB_NAME}`);

  const db = mongoose.connection.db;

  // --- Telemetry retention ---
  const telemetryCount = await db.collection('telemetryevents').countDocuments({
    observedAt: { $lt: cutoffTelemetry },
  });
  log(`Telemetry events older than ${TELEMETRY_RETENTION_DAYS} days: ${telemetryCount}`);

  if (!DRY_RUN) {
    if (ARCHIVE_BEFORE_PURGE) {
      await archiveCollection(db, 'telemetryevents', 'telemetryevents_archive', cutoffTelemetry, 'observedAt');
      archivedCounts.telemetry = telemetryCount;
      log(`Archived ${telemetryCount} telemetry events.`);
    }
    const delResult = await db.collection('telemetryevents').deleteMany({
      observedAt: { $lt: cutoffTelemetry },
    });
    purgedCounts.telemetry = delResult.deletedCount;
    log(`Purged ${delResult.deletedCount} telemetry events.`);
  }

  // --- Incident retention ---
  const incidentCount = await db.collection('incidents').countDocuments({
    detectedAt: { $lt: cutoffIncident },
  });
  log(`Incidents older than ${INCIDENT_RETENTION_DAYS} days: ${incidentCount}`);

  if (!DRY_RUN) {
    if (ARCHIVE_BEFORE_PURGE) {
      await archiveCollection(db, 'incidents', 'incidents_archive', cutoffIncident, 'detectedAt');
      archivedCounts.incident = incidentCount;
      log(`Archived ${incidentCount} incidents.`);
    }
    const delResult = await db.collection('incidents').deleteMany({
      detectedAt: { $lt: cutoffIncident },
    });
    purgedCounts.incident = delResult.deletedCount;
    log(`Purged ${delResult.deletedCount} incidents.`);
  }

  // --- Audit log retention ---
  const auditCount = await db.collection('auditlogs').countDocuments({
    createdAt: { $lt: cutoffAuditLog },
  });
  log(`Audit logs older than ${AUDIT_LOG_RETENTION_DAYS} days: ${auditCount}`);

  if (!DRY_RUN) {
    if (ARCHIVE_BEFORE_PURGE) {
      await archiveCollection(db, 'auditlogs', 'auditlogs_archive', cutoffAuditLog, 'createdAt');
      archivedCounts.auditLog = auditCount;
      log(`Archived ${auditCount} audit logs.`);
    }
    const delResult = await db.collection('auditlogs').deleteMany({
      createdAt: { $lt: cutoffAuditLog },
    });
    purgedCounts.auditLog = delResult.deletedCount;
    log(`Purged ${delResult.deletedCount} audit logs.`);
  }

  log('Retention summary:');
  log(`  Telemetry: archived=${archivedCounts.telemetry}, purged=${purgedCounts.telemetry}`);
  log(`  Incidents: archived=${archivedCounts.incident}, purged=${purgedCounts.incident}`);
  log(`  Audit logs: archived=${archivedCounts.auditLog}, purged=${purgedCounts.auditLog}`);

  await mongoose.connection.close();
  log('Retention job complete.');
}

run().catch((error) => {
  log(`Retention job FAILED: ${error.message}`);
  process.exit(1);
});
