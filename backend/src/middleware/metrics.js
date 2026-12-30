/**
 * Prometheus metrics middleware for Metabolic City backend.
 *
 * Purpose: expose a /metrics endpoint in Prometheus text exposition format so
 * any Prometheus scraper can observe HTTP traffic, circuit breaker health,
 * telemetry ingestion, and data pipeline cycles.
 *
 * Design (stdlib-only, no client-prometheus package since npm install is
 * blocked by the corporate proxy):
 *   - In-memory counters, gauges, and histograms keyed by metric name + labels
 *   - GET /metrics returns text/plain with all metrics rendered in Prometheus
 *     exposition format (# HELP / # TYPE / value lines)
 *   - Mounted additively: a single app.use('/api', metricsMiddleware) call plus
 *     one app.get('/metrics') route. No existing route or behavior changes.
 *   - Every metric is guarded so a missing dependency (e.g. mongoose not yet
 *     connected) never breaks the endpoint.
 *
 * Metrics exposed:
 *   - http_requests_total        counter {method, route, status}
 *   - http_request_duration_ms   histogram {method, route} (ms buckets)
 *   - circuit_breaker_state      gauge   {name} (1=closed,2=halfOpen,3=open)
 *   - circuit_breaker_trips_total counter {name} (open transitions)
 *   - circuit_breaker_failures_total counter {name}
 *   - circuit_breaker_successes_total counter {name}
 *   - circuit_breaker_fallbacks_total counter {name}
 *   - telemetry_events_ingested_total counter {sourceType, cityCode}
 *   - telemetry_events_dropped_total counter {reason}
 *   - pipeline_cycles_total      counter {status}
 *   - pipeline_last_cycle_duration_seconds gauge
 *   - pipeline_cycle_timestamp_seconds gauge (unixtime of last completed cycle)
 *   - weather_provider_calls_total counter {provider, status}
 *   - weather_provider_duration_ms histogram {provider}
 *   - active_connections         gauge
 *   - process_uptime_seconds     gauge
 *   - process_memory_rss_bytes   gauge
 *   - process_memory_heap_used_bytes gauge
 */

import { getCircuitStatus } from './circuitBreaker.js';
import { getPipelineStatus } from '../services/dataPipeline.js';
import { getLatencyStats } from './latencyMonitor.js';

// ---------- Metric storage ----------

const counters = new Map(); // name -> { labels: Map<string, number> }
const gauges = new Map();   // name -> { labels: Map<string, number> }
const histograms = new Map(); // name -> { buckets: Map<le, number>, sum: Map<string,number>, count: Map<string,number> }

function counterKey(name, labels) {
  return name + JSON.stringify(labels || {});
}

function incCounter(name, labels = {}, amount = 1) {
  const key = counterKey(name, labels);
  const entry = counters.get(key);
  if (entry) {
    entry.value += amount;
  } else {
    counters.set(key, { name, labels, value: amount });
  }
}

function setGauge(name, labels = {}, value) {
  const key = counterKey(name, labels);
  gauges.set(key, { name, labels, value });
}

function observeHistogram(name, labels = {}, value) {
  const key = counterKey(name, labels);
  let entry = histograms.get(key);
  if (!entry) {
    entry = { name, labels, buckets: new Map(), sum: 0, count: 0 };
    histograms.set(key, entry);
  }
  entry.sum += value;
  entry.count += 1;
  for (const le of [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]) {
    if (value <= le) {
      entry.buckets.set(le, (entry.buckets.get(le) || 0) + 1);
    }
  }
}

// Telemetry event ingestion (call from pollers/pipeline when events are written)
export function ingestTelemetryEvent(sourceType, cityCode) {
  incCounter('telemetry_events_ingested_total', { sourceType, cityCode });
}

export function dropTelemetryEvent(reason) {
  incCounter('telemetry_events_dropped_total', { reason });
}

// ---------- Middleware ----------

export function metricsMiddleware(req, res, next) {
  const start = process.hrtime.bigint();
  const route = req.route ? req.route.path : req.path;

  const originalJson = res.json;
  const originalSend = res.send;

  function finish(statusCode) {
    const end = process.hrtime.bigint();
    const durationMs = Number(end - start) / 1_000_000;
    incCounter('http_requests_total', { method: req.method, route, status: String(statusCode) });
    observeHistogram('http_request_duration_ms', { method: req.method, route }, durationMs);
  }

  res.json = function (data) {
    const statusCode = this.statusCode || 200;
    finish(statusCode);
    return originalJson.call(this, data);
  };

  res.send = function (data) {
    const statusCode = this.statusCode || 200;
    finish(statusCode);
    return originalSend.call(this, data);
  };

  next();
}

export function recordHttpRequest(method, route, statusCode, durationMs) {
  incCounter('http_requests_total', { method, route, status: String(statusCode) });
  observeHistogram('http_request_duration_ms', { method, route }, durationMs);
}

// ---------- Circuit breaker metrics ----------

const CIRCUIT_STATE_ORDER = { closed: 1, halfOpen: 2, open: 3 };

export function refreshCircuitMetrics() {
  try {
    const status = getCircuitStatus();
    for (const [name, cb] of Object.entries(status)) {
      const stateNum = CIRCUIT_STATE_ORDER[(cb.state || 'closed').toLowerCase()] ?? 1;
      setGauge('circuit_breaker_state', { name }, stateNum);

      const stats = cb.stats || {};
      incCounter('circuit_breaker_failures_total', { name }, stats.failures || 0);
      incCounter('circuit_breaker_successes_total', { name }, stats.successes || 0);
      incCounter('circuit_breaker_fallbacks_total', { name }, stats.fallbacks || 0);
      incCounter('circuit_breaker_trips_total', { name }, stats.trips || 0);
    }
  } catch {
    // Circuit metrics are best-effort; never break the /metrics endpoint.
  }
}

// ---------- Pipeline metrics ----------

export function refreshPipelineMetrics() {
  try {
    const status = getPipelineStatus();
    incCounter('pipeline_cycles_total', { status: status.lastResult ? 'success' : 'partial' }, status.cycles || 0);
    if (status.lastResult) {
      setGauge('pipeline_last_cycle_duration_seconds', {}, 0); // set by pipeline caller when known
    }
  } catch {
    // Best-effort.
  }
}

// Record pipeline cycle duration (called by the pipeline after a completed cycle)
export function recordPipelineCycle(durationSeconds, success) {
  incCounter('pipeline_cycles_total', { status: success ? 'success' : 'failure' }, 1);
  setGauge('pipeline_last_cycle_duration_seconds', {}, durationSeconds);
  setGauge('pipeline_cycle_timestamp_seconds', {}, Date.now() / 1000);
}

// ---------- Weather provider metrics ----------

export function recordWeatherCall(provider, status, durationMs) {
  incCounter('weather_provider_calls_total', { provider, status });
  observeHistogram('weather_provider_duration_ms', { provider }, durationMs);
}

// ---------- Rendering ----------

function escapeLabel(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function renderMetric(name, help, type, lines) {
  lines.push(`# HELP ${name} ${help}`);
  lines.push(`# TYPE ${name} ${type}`);
  return lines;
}

function renderLabels(labels) {
  if (!labels || Object.keys(labels).length === 0) return '';
  const parts = Object.entries(labels)
    .map(([k, v]) => `${k}="${escapeLabel(v)}"`)
    .join(',');
  return `{${parts}}`;
}

export function renderMetrics() {
  const lines = [];

  // Counters
  for (const entry of counters.values()) {
    renderMetric(
      entry.name,
      `Total count of ${entry.name}`,
      'counter',
      lines
    );
    lines.push(`${entry.name}${renderLabels(entry.labels)} ${entry.value}`);
    lines.push('');
  }

  // Gauges
  for (const entry of gauges.values()) {
    renderMetric(entry.name, `Gauge value of ${entry.name}`, 'gauge', lines);
    lines.push(`${entry.name}${renderLabels(entry.labels)} ${entry.value}`);
    lines.push('');
  }

  // Histograms
  for (const entry of histograms.values()) {
    renderMetric(entry.name, `Histogram of ${entry.name}`, 'histogram', lines);
    const labelStr = renderLabels(entry.labels);
    let cumulative = 0;
    const sortedLes = [...entry.buckets.keys()].sort((a, b) => a - b);
    for (const le of sortedLes) {
      cumulative += entry.buckets.get(le);
      lines.push(`${entry.name}_bucket${labelStr},le="${le}" ${cumulative}`);
    }
    lines.push(`${entry.name}_bucket${labelStr},le="+Inf" ${entry.count}`);
    lines.push(`${entry.name}_sum${labelStr} ${entry.sum}`);
    lines.push(`${entry.name}_count${labelStr} ${entry.count}`);
    lines.push('');
  }

  // Process metrics
  const mem = process.memoryUsage();
  setGauge('process_uptime_seconds', {}, process.uptime());
  setGauge('process_memory_rss_bytes', {}, mem.rss);
  setGauge('process_memory_heap_used_bytes', {}, mem.heapUsed);
  for (const entry of gauges.values()) {
    if (entry.name.startsWith('process_')) {
      renderMetric(entry.name, `Process metric ${entry.name}`, 'gauge', lines);
      lines.push(`${entry.name}${renderLabels(entry.labels)} ${entry.value}`);
      lines.push('');
    }
  }

  return lines.join('\n') + '\n';
}

export default {
  metricsMiddleware,
  recordHttpRequest,
  ingestTelemetryEvent,
  dropTelemetryEvent,
  refreshCircuitMetrics,
  refreshPipelineMetrics,
  recordPipelineCycle,
  recordWeatherCall,
  renderMetrics,
};
