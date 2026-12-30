import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rateLimit } from 'express-rate-limit';
import authRoutes from './routes/auth.js';
import telemetryRoutes from './routes/telemetry.js';
import streamRoutes from './routes/stream.js';
import spatialCellRoutes from './routes/spatialCells.js';
import incidentRoutes from './routes/incidents.js';
import fieldRoutes from './routes/field.js';
import adminRoutes from './routes/admin.js';
import analyticsRoutes from './routes/analytics.js';
import { connectDB } from './config/db.js';
import { getPipelineStatus } from './services/dataPipeline.js';
import logger from './utils/logger.js';
import { metricsMiddleware, renderMetrics, recordPipelineCycle, refreshCircuitMetrics } from './middleware/metrics.js';
import {
  startBackgroundScheduler,
  stopBackgroundScheduler,
  getSchedulerStatus,
} from './services/backgroundScheduler.js';
import { auditLogMiddleware } from './middleware/auditLog.js';
import { idempotencyMiddleware } from './middleware/idempotency.js';
import { getCircuitStatus } from './middleware/circuitBreaker.js';
import spatialAnalysisRoutes from './routes/spatialAnalysis.js';
import { latencyMonitor, getLatencyStats } from './middleware/latencyMonitor.js';
import { initializeStreamServer, closeStreamServer } from './services/streamManager.js';
import qrRoutes from './routes/qr.js';
import alertRoutes from './routes/alerts.js';
import systemRoutes from './routes/system.js';
import intelligenceRoutes from './routes/intelligence.js';
import internalRoutes from './routes/internal.js';
import approvalRoutes from './routes/approval.js';
import ssoRoutes from './routes/sso.js';
import mfaRoutes from './routes/mfa.js';
import { requireMfa } from './routes/mfa.js';
import citizenGrievanceRoutes from './routes/citizenGrievance.js';
import { redactApprovalUrl } from './services/emailApproval.js';
import { allowedOrigins, isAllowedOrigin, sameHost, isApprovalFormPost } from './config/origins.js';
import { rejectUnsafeQuery, stripUnsafeBodyKeys } from './middleware/security.js';

dotenv.config();

// PRINCIPLE: Scalability - Stateless service configuration
// All session data stored in MongoDB, JWT tokens carry auth state

const app = express();
const port = Number(process.env.PORT) || 5000;
const isProd = process.env.NODE_ENV === 'production';

// Single-service deploy: serve the built frontend when it exists.
// In development there is no dist folder, so Vite dev server is used instead.
// res.sendFile() requires an absolute path, so resolve FRONTEND_DIST here
// instead of trusting the env var to be absolute.
const frontendDist = path.resolve(
  process.env.FRONTEND_DIST || path.join(process.cwd(), '../frontend/dist')
);

/**
 * Hashes the inline <script> blocks Vite leaves in index.html so the CSP can
 * allow exactly those and nothing else. Derived from the same file the browser
 * receives, so the hash cannot drift from the served build.
 */
function inlineScriptHashes(distPath) {
  try {
    const html = readFileSync(path.join(distPath, 'index.html'), 'utf8');
    const hashes = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
      .map((match) => match[1])
      .filter((body) => body.trim())
      .map((body) => `'sha256-${createHash('sha256').update(body).digest('base64')}'`);
    // Fallback keeps the app usable if the shell changes shape unexpectedly.
    return hashes.length ? hashes : ["'unsafe-inline'"];
  } catch {
    return ["'unsafe-inline'"];
  }
}

// Trust the first proxy hop (needed for correct client IP behind reverse proxy).
app.set('trust proxy', 1);

// PRINCIPLE: Security - Defense in Depth (Layer 1: HTTP Headers)
// Helmet.js for security headers, CSP, HSTS
app.use(
  helmet({
    // A restrictive policy: scripts only from this origin plus the hashes of
    // the shell's own inline boot script, no framing, no plugins. Fonts come
    // from Google Fonts, and map tiles from an https tile server.
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", ...inlineScriptHashes(frontendDist)],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
        connectSrc: ["'self'", 'https:', 'wss:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        workerSrc: ["'self'", 'blob:'],
      },
    },
    crossOriginEmbedderPolicy: false,
    strictTransportSecurity: isProd ? { maxAge: 31536000, includeSubDomains: true, preload: true } : false,
    // Keep the origin in the Referer of cross-site requests. Map tiles are
    // fetched from a third-party tile server, and tile providers (including
    // OpenStreetMap) identify the requesting app by that Referer. `no-referrer`
    // made every tile request anonymous, which providers treat as an app that
    // is not following their usage policy.
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  })
);

// PRINCIPLE: Security - Defense in Depth (Layer 2: CORS)
// Strict CORS allow-list. Never allow '*' with credentials.
// Requests that come from this service's own host are always allowed: the
// single-service deploy serves the SPA from this very origin, and Vite marks
// its assets `crossorigin`, so the browser sends an Origin header even for
// /assets/*.css and /assets/*.js. Rejecting those 403s the app's own CSS/JS.
const sharedCorsOptions = {
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
  maxAge: 86400,
};

app.use(
  cors((req, callback) => {
    callback(null, {
      ...sharedCorsOptions,
      origin(origin, done) {
        // No Origin means a non-browser client (curl, health check, server-to-server).
        if (isAllowedOrigin(origin)) return done(null, true);
        if (sameHost(origin, req.get('host'))) return done(null, true); // same-origin asset/API call
        if (origin === 'null' && isApprovalFormPost(req.method, req.path)) return done(null, true);
        return done(new Error('Not allowed by CORS'));
      },
    });
  })
);

if (isProd) {
  console.log('[cors] Allowed browser origins:', allowedOrigins.join(', ') || '(none configured)');
}

app.use(express.json({ limit: '100kb' }));
// The email approval page posts a simple HTML form.
app.use(express.urlencoded({ extended: false, limit: '10kb' }));

// PRINCIPLE: Security - Defense in Depth (Layer 2.5: Injection Hardening)
// Reject Mongo operator-shaped query strings and strip operator/prototype keys
// from bodies before any route sees them.
app.use(rejectUnsafeQuery);
app.use(stripUnsafeBodyKeys);

// Mask the one-time approval token before morgan writes the request URL.
morgan.token('url', (req) => redactApprovalUrl(req.originalUrl || req.url));
app.use(morgan(isProd ? 'combined' : 'dev'));

// PRINCIPLE: Security - Defense in Depth (Layer 3: Rate Limiting)
// PRINCIPLE: Reliability - Backpressure Handling
// Global API rate limit: protect against DDoS / abuse on the whole API.
app.use(
  '/api',
  rateLimit({
    windowMs: Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60000),
    limit: Number(process.env.RATE_LIMIT_MAX ?? 300),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { message: 'Too many requests. Please try again later.' },
  })
);

// PRINCIPLE: Real-Time Processing - Latency Awareness
// Apply latency monitoring to all API routes
app.use('/api', latencyMonitor);

// PRINCIPLE: Security - Audit Logging
// PRINCIPLE: Data Integrity - Idempotency
// Apply audit logging and idempotency to all API routes
app.use('/api', auditLogMiddleware);
app.use('/api', idempotencyMiddleware);

// PRINCIPLE: Observability - Prometheus Metrics
// Expose /metrics in Prometheus text exposition format. Mounted additively on
// /api so it shares rate limiting and the existing middleware stack.
app.use('/api', metricsMiddleware);

app.get('/metrics', (req, res) => {
  refreshCircuitMetrics();
  res.type('text/plain').send(renderMetrics());
});

// PRINCIPLE: Reliability - Health Checks
// Health check endpoint for monitoring and auto-healing
// Liveness answers only whether the process is alive. Readiness checks the
// database, so Render can restart a dead process without restarting a process
// that is up and waiting for a transient database failure to recover.
const livenessHandler = (req, res) => {
  res.json({
    status: 'alive',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.round(process.uptime()),
  });
};

const healthHandler = (req, res) => {
  const dbReady = mongoose.connection.readyState === 1;
  const status = dbReady ? 'healthy' : 'degraded';
  const circuitStatus = getCircuitStatus();
  const latencyStats = getLatencyStats();

  res.status(dbReady ? 200 : 503).json({
    status,
    timestamp: new Date().toISOString(),
    version: '5.0',
    services: {
      mongodb: dbReady ? 'ready' : 'unavailable',
      authentication: 'ready',
      h3: 'ready',
      backgroundJobs: getSchedulerStatus(),
      circuitBreakers: circuitStatus,
      pipeline: getPipelineStatus(),
    },
    performance: {
      latency: latencyStats,
    },
  });
};

app.get('/health/live', livenessHandler);
app.get('/health', healthHandler);
app.get('/api/health', healthHandler);

app.use('/api/auth', authRoutes);
app.use('/api/auth/sso', ssoRoutes);
app.use('/api/auth/mfa', mfaRoutes);
app.use('/api/v1/citizen', citizenGrievanceRoutes);
app.use('/api/v1/telemetry', telemetryRoutes);
app.use('/api/v1/stream', streamRoutes);
app.use('/api/v1/spatial-cells', spatialCellRoutes);
app.use('/api/v1/incidents', incidentRoutes);
app.use('/api/v1/field', fieldRoutes);
app.use('/api/v1/admin', adminRoutes);
app.use('/api/v1/analytics', analyticsRoutes);
app.use('/api/v1/spatial', spatialAnalysisRoutes);
app.use('/api/v1/qr', qrRoutes);
app.use('/api/v1/alerts', alertRoutes);
app.use('/api/v1/system', systemRoutes);
app.use('/api/v1/intelligence', intelligenceRoutes);
app.use('/api/v1/internal', internalRoutes);
// Public, token-protected email approval page. No login is needed because the
// one-time link in the operator email is the credential.
app.use('/api/v1/approval', approvalRoutes);

console.log('[server] Frontend dist path:', frontendDist, 'exists:', existsSync(frontendDist));
if (existsSync(frontendDist)) {
  // Force correct MIME types BEFORE static serving
  app.use((req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    const ext = path.extname(req.path).toLowerCase();
    const mimeTypes = {
      '.html': 'text/html',
      '.js': 'application/javascript',
      '.css': 'text/css',
      '.json': 'application/json',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
      '.woff': 'font/woff',
      '.woff2': 'font/woff2',
      '.ttf': 'font/ttf',
      '.eot': 'application/vnd.ms-fontobject',
      '.webmanifest': 'application/manifest+json',
    };
    if (mimeTypes[ext]) res.setHeader('Content-Type', mimeTypes[ext]);
    next();
  });
  app.use(express.static(frontendDist));
  // SPA fallback: only real client routes get the shell. API paths and requests
  // for a file (a missing .css/.js) must not be answered with index.html,
  // otherwise the browser rejects the response on its MIME type.
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path === '/health' || path.extname(req.path)) {
      return next();
    }
    return res.sendFile(path.join(frontendDist, 'index.html'));
  });
} else {
  console.warn('[server] Frontend dist not found at', frontendDist, '- SPA routes will not work');
}

// PRINCIPLE: Usability - Error Handling
// One 404 answers every unknown route: an API path, a missing asset, or an
// unknown non-API path.
app.use((req, res) => {
  res.status(404).json({ message: 'Not found' });
});

// PRINCIPLE: Security - Defense in Depth (Layer 7: Error Handling)
// PRINCIPLE: Maintainability - Centralized Error Handler
// Centralized error handler (do not leak internals in production).
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ message: 'Request body too large.' });
  }
  if (err.message === 'Not allowed by CORS') {
    return res.status(403).json({ message: 'Origin not allowed.' });
  }
  if (isProd) {
    console.error('[error]', err.message);
  } else {
    console.error(err.stack);
  }
  return res.status(500).json({ message: 'Internal server error' });
});

let server;

const shutdown = async (signal) => {
  console.log(`[server] ${signal} received; initiating graceful shutdown.`);
  await stopBackgroundScheduler();
  await closeStreamServer();
  if (server) {
    await new Promise((resolve) => server.close(() => resolve()));
  }
  await mongoose.connection.close(false);
  console.log('[server] Graceful shutdown complete.');
  process.exit(0);
};

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));

connectDB()
  .then(async () => {
    // One web instance owns the background jobs. Extra instances stand by and
    // take over when the lease expires, so scaling out cannot duplicate SMS,
    // provider calls or pipeline writes.
    await startBackgroundScheduler();

    server = app.listen(port, () => {
      console.log(`Server running on http://localhost:${port} (${process.env.NODE_ENV || 'development'})`);
    });
    server.keepAliveTimeout = 65000;
    server.headersTimeout = 66000;
    
    // Initialize distributed WebSocket server with Redis adapter
    // Reliability Principle: Distributed WebSocket - Multi-pod support
    await initializeStreamServer(server);
  })
  .catch((error) => {
    console.error('Failed to connect to database:', error.message);
    process.exit(1);
  });
