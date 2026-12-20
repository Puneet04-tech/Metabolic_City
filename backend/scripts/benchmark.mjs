#!/usr/bin/env node
/**
 * Simple HTTP latency benchmark with no external dependency.
 *
 * Usage:
 *   node scripts/benchmark.mjs --url http://127.0.0.1:5055 --path /health \
 *     --requests 1000 --concurrency 20
 *
 * Options: --method GET|POST, --warmup 10.
 * Prints JSON with status counts, req/s and p50/p95/p99 latency.
 */
import { performance } from 'node:perf_hooks';

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index !== -1 && args[index + 1] ? args[index + 1] : fallback;
}

const baseUrl = option('url', 'http://127.0.0.1:5055').replace(/\/$/, '');
// Git Bash converts an argument that starts with "/" into a Windows path,
// so "health" is accepted and normalized here.
const rawPath = option('path', '/health');
const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
const method = option('method', 'GET').toUpperCase();
const requests = Math.max(1, Number(option('requests', '200')));
const concurrency = Math.max(1, Number(option('concurrency', '10')));
const warmup = Math.max(0, Number(option('warmup', '10')));

async function requestOnce() {
  const started = performance.now();
  const response = await fetch(`${baseUrl}${path}`, { method });
  await response.arrayBuffer();
  return { ms: performance.now() - started, ok: response.ok, status: response.status };
}

for (let index = 0; index < warmup; index += 1) {
  await requestOnce();
}

const latencies = [];
const statuses = {};
let errors = 0;
let cursor = 0;
const startedAll = performance.now();

async function worker() {
  while (true) {
    const index = cursor;
    cursor += 1;
    if (index >= requests) return;
    try {
      const result = await requestOnce();
      latencies.push(result.ms);
      statuses[result.status] = (statuses[result.status] || 0) + 1;
      if (!result.ok) errors += 1;
    } catch {
      errors += 1;
      statuses.ERROR = (statuses.ERROR || 0) + 1;
    }
  }
}

await Promise.all(
  Array.from({ length: Math.min(concurrency, requests) }, () => worker())
);
const durationMs = performance.now() - startedAll;
latencies.sort((left, right) => left - right);

function percentile(value) {
  if (!latencies.length) return null;
  const index = Math.max(0, Math.min(latencies.length - 1, Math.ceil((value / 100) * latencies.length) - 1));
  return Number(latencies[index].toFixed(2));
}

const mean = latencies.length
  ? Number((latencies.reduce((sum, item) => sum + item, 0) / latencies.length).toFixed(2))
  : null;

console.log(
  JSON.stringify(
    {
      target: `${method} ${baseUrl}${path}`,
      requests,
      concurrency,
      warmup,
      completed: latencies.length,
      errors,
      statuses,
      durationMs: Math.round(durationMs),
      requestsPerSecond: Number((latencies.length / (durationMs / 1000)).toFixed(2)),
      latencyMs: {
        min: percentile(0),
        p50: percentile(50),
        p95: percentile(95),
        p99: percentile(99),
        max: percentile(100),
        mean,
      },
    },
    null,
    2
  )
);

if (errors > 0) process.exitCode = 1;
