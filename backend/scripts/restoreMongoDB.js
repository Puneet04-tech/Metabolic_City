/**
 * Restore a MongoDB backup made by backupMongoDB.js.
 *
 * Usage:
 *   node scripts/restoreMongoDB.js --backup /backups/daily/backup-<timestamp>
 *
 * Encrypted files use: 12-byte IV + 16-byte GCM auth tag + ciphertext.
 */

import 'dotenv/config';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const MONGODB_URI = process.env.MONGODB_URI;
const DB_NAME = process.env.MONGODB_DB_NAME || 'metabolic_city';
const MASTER_KEY = process.env.ENCRYPTION_MASTER_KEY || '';

const backupIndex = process.argv.indexOf('--backup');
const BACKUP_DIR = backupIndex >= 0 ? process.argv[backupIndex + 1] : '';

function fail(message) {
  console.error(`[restore] ${message}`);
  process.exit(1);
}

function decryptFile(inputPath, outputPath) {
  const key = crypto.scryptSync(MASTER_KEY, 'metabolic-city-backup', 32);
  const payload = fs.readFileSync(inputPath);
  if (payload.length < 28) throw new Error(`Encrypted file is too short: ${path.basename(inputPath)}`);
  const iv = payload.subarray(0, 12);
  const tag = payload.subarray(12, 28);
  const ciphertext = payload.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  fs.writeFileSync(outputPath, plaintext);
}

if (!MONGODB_URI) fail('MONGODB_URI is required.');
if (!BACKUP_DIR) fail('Pass --backup <backup directory>.');
const sourceDbDir = path.join(BACKUP_DIR, DB_NAME);
if (!fs.existsSync(sourceDbDir)) fail(`Backup folder not found: ${sourceDbDir}`);

const files = fs.readdirSync(sourceDbDir);
const hasEncrypted = files.some((file) => file.endsWith('.enc'));
if (hasEncrypted && !MASTER_KEY) fail('Backup is encrypted. Set ENCRYPTION_MASTER_KEY.');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metabolic-restore-'));
try {
  for (const file of files) {
    const inputPath = path.join(sourceDbDir, file);
    if (!fs.statSync(inputPath).isFile()) continue;
    if (file.endsWith('.enc')) {
      const outputPath = path.join(tempDir, file.slice(0, -4));
      decryptFile(inputPath, outputPath);
    } else {
      fs.copyFileSync(inputPath, path.join(tempDir, file));
    }
  }

  console.log(`[restore] Restoring '${DB_NAME}' from ${BACKUP_DIR}...`);
  execSync(
    `mongorestore --uri="${MONGODB_URI}" --db="${DB_NAME}" --gzip --drop "${tempDir}"`,
    { stdio: 'inherit', timeout: 300000 }
  );
  console.log('[restore] Restore complete. Run node scripts/init-indexes.js next.');
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
