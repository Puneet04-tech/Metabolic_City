/**
 * MongoDB backup script for Metabolic City municipal deployment.
 *
 * Purpose: create a consistent backup of the metabolic_city database using
 * mongodump, with optional encryption at rest, rotation, and verification.
 *
 * Usage:
 *   node scripts/backupMongoDB.js [--out /backups/daily] [--encrypt]
 *
 * Environment variables:
 *   MONGODB_URI              — MongoDB connection string
 *   MONGODB_DB_NAME          — Database name (default: metabolic_city)
 *   BACKUP_RETENTION_DAYS    — Days to keep backups (default: 30)
 *   ENCRYPTION_MASTER_KEY    — If set, backup archive is AES-256-GCM encrypted
 *
 * Requires: mongodump available on PATH.
 */

import 'dotenv/config';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/metabolic_city';
const DB_NAME = process.env.MONGODB_DB_NAME || 'metabolic_city';
const RETENTION_DAYS = Number(process.env.BACKUP_RETENTION_DAYS) || 30;
const MASTER_KEY = process.env.ENCRYPTION_MASTER_KEY || '';

const BACKUP_ROOT = path.resolve(process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1]
  : path.join(process.cwd(), 'backups'));

const TIMESTAMP = new Date().toISOString().replace(/[:.]/g, '-');
const BACKUP_DIR = path.join(BACKUP_ROOT, `backup-${TIMESTAMP}`);

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

// File format: 12-byte IV + 16-byte GCM auth tag + ciphertext.
function encryptFile(inputPath, outputPath) {
  if (!MASTER_KEY) return Promise.resolve(false);
  return new Promise((resolve, reject) => {
    const key = crypto.scryptSync(MASTER_KEY, 'metabolic-city-backup', 32);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const chunks = [];
    const input = fs.createReadStream(inputPath);
    input.on('data', (chunk) => chunks.push(cipher.update(chunk)));
    input.on('error', reject);
    cipher.on('error', reject);
    input.on('end', () => {
      try {
        chunks.push(cipher.final());
        const tag = cipher.getAuthTag();
        fs.writeFileSync(outputPath, Buffer.concat([iv, tag, ...chunks]));
        fs.unlinkSync(inputPath); // remove unencrypted temp
        resolve(true);
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function rotateOldBackups() {
  if (!fs.existsSync(BACKUP_ROOT)) return;
  const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const entries = fs.readdirSync(BACKUP_ROOT);
  for (const entry of entries) {
    const fullPath = path.join(BACKUP_ROOT, entry);
    try {
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory() && stat.mtimeMs < cutoff) {
        fs.rmSync(fullPath, { recursive: true, force: true });
        log(`Rotated expired backup: ${entry}`);
      }
    } catch {
      // Ignore individual file errors during rotation.
    }
  }
}

async function main() {
  try {
    fs.mkdirSync(BACKUP_ROOT, { recursive: true });
    fs.mkdirSync(BACKUP_DIR, { recursive: true });

    log(`Starting backup of database '${DB_NAME}' to ${BACKUP_DIR}`);

    // Run mongodump.
    execSync(
      `mongodump --uri="${MONGODB_URI}" --db="${DB_NAME}" --out="${BACKUP_DIR}" --gzip`,
      { stdio: 'inherit', timeout: 300000 }
    );

    log('mongodump completed successfully.');

    // Verify backup contains data.
    const dumpDir = path.join(BACKUP_DIR, DB_NAME);
    if (!fs.existsSync(dumpDir) || fs.readdirSync(dumpDir).length === 0) {
      throw new Error('Backup directory is empty — mongodump may have failed silently.');
    }

    // Optionally encrypt each .bson.gz file.
    if (MASTER_KEY) {
      log('Encrypting backup files at rest...');
      const files = fs.readdirSync(dumpDir);
      for (const file of files) {
        if (file.endsWith('.bson.gz')) {
          const inputPath = path.join(dumpDir, file);
          const outputPath = path.join(dumpDir, `${file}.enc`);
          await encryptFile(inputPath, outputPath);
        }
      }
      log('Backup files encrypted.');
    }

    // Write a backup manifest.
    const manifest = {
      database: DB_NAME,
      uri: MONGODB_URI.replace(/\/\/[^:]+:[^@]+@/, '://***:***@'), // hide credentials
      timestamp: new Date().toISOString(),
      encrypted: Boolean(MASTER_KEY),
      retentionDays: RETENTION_DAYS,
      files: fs.readdirSync(dumpDir),
    };
    fs.writeFileSync(
      path.join(BACKUP_DIR, 'manifest.json'),
      JSON.stringify(manifest, null, 2)
    );

    log('Backup manifest written.');

    // Rotate old backups.
    await rotateOldBackups();
    log(`Backup complete: ${BACKUP_DIR}`);
    process.exit(0);
  } catch (error) {
    log(`Backup FAILED: ${error.message}`);
    process.exit(1);
  }
}

main();
