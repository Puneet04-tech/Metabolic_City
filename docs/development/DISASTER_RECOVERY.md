# Metabolic City - Disaster Recovery & Data Retention Policy

## Scope

This document covers backup, retention, and disaster recovery procedures for the
Metabolic City municipal deployment. It applies to the Node/Express backend,
the Python FastAPI intelligence service, and the shared MongoDB database.

**No Docker is used.** All scripts run directly with Node.js / Python and rely
on `mongodump` / `mongorestore` being available on the host.

---

## 1. Data Retention Policy

Retention periods are configurable per environment via environment variables.

| Collection | Retention | Archive before purge | Env variable |
|---|---|---|---|
| Telemetry events | 90 days | Yes | `TELEMETRY_RETENTION_DAYS` |
| Incidents | 730 days (2 years) | Yes | `INCIDENT_RETENTION_DAYS` |
| Audit logs | 1095 days (3 years) | Yes | `AUDIT_LOG_RETENTION_DAYS` |
| Backup archives | 30 days | N/A | `BACKUP_RETENTION_DAYS` |

### Run retention (dry-run first)

```bash
# See what would be purged without changing anything
DRY_RUN=true node scripts/dataRetention.js

# Actually purge/retention
node scripts/dataRetention.js
```

### Schedule

Retention should run once per day, ideally during off-peak municipal hours
(e.g. 02:00 local time). On Render use a cron job or a scheduled worker that
invokes `node scripts/dataRetention.js`.

---

## 2. Backups

Backup script: `backend/scripts/backupMongoDB.js`

### One-time backup

```bash
MONGODB_URI="mongodb+srv://..." \
MONGODB_DB_NAME=metabolic_city \
BACKUP_RETENTION_DAYS=30 \
ENCRYPTION_MASTER_KEY="<32+ char master key>" \
node scripts/backupMongoDB.js --out /backups/daily
```

### What it does

1. Runs `mongodump --gzip` against the configured database.
2. Verifies the dump directory is non-empty.
3. Optionally encrypts each `.bson.gz` file with AES-256-GCM derived from
   `ENCRYPTION_MASTER_KEY`.
4. Writes `manifest.json` (credentials redacted) alongside the backup.
5. Rotates backups older than `BACKUP_RETENTION_DAYS`.

### Encryption at rest

When `ENCRYPTION_MASTER_KEY` is set, every backup `.bson.gz` is encrypted
before the manifest is written. Keep the master key in a secret manager —
without it, encrypted backups cannot be restored.

### Schedule

Daily automated backup at 01:00 local time. Keep at least 30 days of daily
backups and one weekly full backup for 90 days.

---

## 3. Disaster Recovery Procedures

### Scenario A — Database restore from backup

**Prerequisites:** `mongorestore` available, backup directory present, and
`ENCRYPTION_MASTER_KEY` if the backup was encrypted.

1. Restore with the restore script. It decrypts `.enc` files (12-byte IV + 16-byte GCM tag + ciphertext) into a temporary folder, then runs `mongorestore`:
   ```bash
   MONGODB_URI="mongodb+srv://..." \
   MONGODB_DB_NAME=metabolic_city \
   ENCRYPTION_MASTER_KEY="<32+ char master key>" \
   node scripts/restoreMongoDB.js --backup /backups/daily/backup-<timestamp>
   ```

2. Or restore an unencrypted backup directly:
   ```bash
   mongorestore --uri="$MONGODB_URI" --db="$MONGODB_DB_NAME" --gzip /backups/daily/backup-<timestamp>/metabolic_city
   ```

3. Verify:
   ```bash
   curl https://api.metabolic-city.example/health
   # Expected: status "healthy", mongodb "ready"
   ```

### Scenario B — Complete service loss (Node + Python + DB)

1. **Restore the database** from the most recent encrypted backup (Scenario A).
2. **Redeploy the Node backend** from the Git repository to Render (or your
   chosen host) with the production environment variables.
3. **Redeploy the Python FastAPI service** from the repository.
4. **Re-run index initialization** (`node scripts/init-indexes.js`) to ensure
   all TTL, unique, and geospatial indexes exist after restore.
5. **Re-import ward boundaries** if the `wardboundaries` collection was lost:
   re-run the ward GIS import for each municipal ward (GeoJSON → H3 cells).
6. **Verify health endpoints** on both services.
7. **Notify municipal operators** that the system is back online.

### Scenario C — Credential / master key loss

- **JWT_SECRET**: Rotate immediately. All existing access/refresh tokens are
  invalidated. Users must re-authenticate.
- **ENCRYPTION_MASTER_KEY**: If lost, encrypted backup files and encrypted
  user PII fields cannot be recovered. Generate a new key, re-encrypt new
  data going forward, and plan a manual PII re-collection for affected users.
- **ENCRYPTION_MASTER_KEY rotation**: Rotating the key does **not** re-encrypt
  existing encrypted fields. Only newly written/updated documents use the new
  key version. Plan a backfill if required.

### Scenario D — Python intelligence service down

- The Node backend continues operating for citizen reporting, incidents,
  telemetry, and dispatch. Forecast/ML features degrade gracefully (deterministic
  fallback templates in the Python service; Node proxies return 503 for
  intelligence endpoints only).
- Restart the Python service; no data loss occurs because telemetry is owned by
  the Node/MongoDB layer.

### Scenario E — Ward / H3 mapping loss

- Re-import each ward boundary from the municipal GIS source using
  `importWardBoundary(geojson, metadata)`.
- Re-run `ensureWardBoundaryIndexes()` to rebuild the 2dsphere and H3 cell
  indexes.
- Telemetry already ingested retains its `h3Index`; only ward-level rollups
  are affected until wards are re-imported.

---

## 4. Runbooks

### Daily operational checks

- [ ] `curl /health` returns 200 on both Node and Python services.
- [ ] `curl /metrics` returns Prometheus text format without errors.
- [ ] `/api/env-check` shows all required checks passing.
- [ ] Backup from last night completed (check backup directory + manifest).
- [ ] Circuit breaker status shows no open circuits on critical external APIs.

### Weekly checks

- [ ] Verify backup encryption works (test restore to a staging DB).
- [ ] Review retention logs for unexpected purge volumes.
- [ ] Rotate any credentials that have exceeded their rotation interval.

### Monthly checks

- [ ] Full disaster recovery drill: restore latest backup to staging and
  validate health endpoints + a sample incident lifecycle end-to-end.
- [ ] Review ward boundary coverage; confirm active wards match municipal GIS.

---

## 5. Scripts Reference

| Script | Purpose | Key env vars |
|---|---|---|
| `scripts/backupMongoDB.js` | mongodump + optional AES-256-GCM encryption + rotation | `MONGODB_URI`, `ENCRYPTION_MASTER_KEY`, `BACKUP_RETENTION_DAYS` |
| `scripts/restoreMongoDB.js` | decrypt backup files and run `mongorestore --drop` | `MONGODB_URI`, `MONGODB_DB_NAME`, `ENCRYPTION_MASTER_KEY` |
| `scripts/dataRetention.js` | Archive + purge telemetry/incidents/audit logs by age | `TELEMETRY_RETENTION_DAYS`, `INCIDENT_RETENTION_DAYS`, `AUDIT_LOG_RETENTION_DAYS`, `DRY_RUN` |
| `scripts/deploy-validate.js` | Pre-deployment environment validation | All production env vars |
| `scripts/init-indexes.js` | Initialize MongoDB indexes (TTL, unique, 2dsphere) | `MONGO_URI`, `MONGODB_DB_NAME` |
| `scripts/production-healthcheck.js` | Production readiness + runtime health check | `MONGO_URI`, `PORT`, `NODE_ENV` |

---

**Document version:** 1.0  
**Last updated:** 2026-12-30  
**Scope:** Municipal deployment, no Docker, additive-only changes.
