#!/usr/bin/env node
/**
 * Fail when a relative import does not match the real file name's case.
 *
 * Windows resolves "components/field/TaskCard" and "components/Field/TaskCard"
 * to the same file, but Linux CI does not. This scan catches that class of
 * error before the CI test job fails to load a test file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcRoot = path.join(root, 'src');
const extensions = ['', '.js', '.jsx', '.mjs', '.css', '.json'];
const files = [];

function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (/\.(js|jsx)$/.test(entry.name)) files.push(full);
  }
}

function matchesCase(resolved) {
  const relative = path.relative(root, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const parts = relative.split(path.sep);
  let current = root;
  for (const part of parts) {
    if (!fs.existsSync(current) || !fs.statSync(current).isDirectory()) return false;
    if (!fs.readdirSync(current).includes(part)) return false;
    current = path.join(current, part);
  }
  return fs.existsSync(current) && fs.statSync(current).isFile();
}

function resolves(base, specifier) {
  const clean = specifier.split('?')[0];
  for (const extension of extensions) {
    if (matchesCase(path.resolve(base, clean + extension))) return true;
  }
  for (const extension of ['.js', '.jsx']) {
    if (matchesCase(path.resolve(base, clean, `index${extension}`))) return true;
  }
  return false;
}

walk(srcRoot);

const importPattern =
  /(?:import\s+(?:[^'"]*?\s+from\s+)?|import\s*\(\s*|require\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
const failures = [];

for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  const base = path.dirname(file);
  for (const match of text.matchAll(importPattern)) {
    const specifier = match[1];
    if (!resolves(base, specifier)) {
      failures.push(`${path.relative(root, file)} -> ${specifier}`);
    }
  }
}

if (failures.length) {
  console.error('Relative import case or path mismatch:');
  for (const failure of failures) console.error(`  ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`Import case check passed (${files.length} files).`);
}
