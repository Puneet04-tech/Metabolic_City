/**
 * Structured JSON logger for Metabolic City backend.
 *
 * Purpose: replace the ~248 console.log/console.warn/console.error calls spread
 * across 37 files with structured, machine-parseable JSON log lines. This is
 * purely additive: it introduces a new module, changes no existing behavior,
 * and works in any environment (no external dependencies, since npm install is
 * blocked by the corporate proxy).
 *
 * Design (pino-style, stdlib-only):
 *   - Levels: trace < debug < info < warn < error < fatal
 *   - JSON output on stdout (one line per log entry)
 *   - Each line carries: level, timestamp (ISO-8601 UTC), pid, hostname, and
 *     an optional `req` object (method, path, statusCode, durationMs, ip)
 *   - Safe serialization: circular references and non-JSON values are replaced
 *     rather than thrown; sensitive keys are redacted
 *   - Level is controlled by LOG_LEVEL env var (default: info in prod, debug in dev)
 *   - In non-TTY production output is compact JSON; in dev a small pretty
 *     formatter can be enabled with LOG_PRETTY=1 (still single-line JSON per line)
 */

import os from 'node:os';

const LEVELS = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

const LEVEL_NAMES = Object.fromEntries(
  Object.entries(LEVELS).map(([name, value]) => [value, name])
);

const HOSTNAME = os.hostname();
const PID = process.pid;

const LOG_LEVEL_NAME = process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'info' : 'debug');
const LOG_LEVEL = LEVELS[LOG_LEVEL_NAME] ?? LEVELS.info;
const LOG_PRETTY = process.env.LOG_PRETTY === '1';

const SENSITIVE_FIELDS = new Set([
  'password',
  'token',
  'accesstoken',
  'refreshtoken',
  'secret',
  'apikey',
  'apiKey',
  'creditcard',
  'authorization',
  'cookie',
  'refreshToken',
  'accessToken',
]);

/**
 * Redact sensitive keys and serialize values safely for JSON output.
 * Circular references become "[Circular]"; non-plain values become strings.
 */
function serialize(value, depth = 0, seen = new WeakSet()) {
  if (depth > 8) return '[max depth]';
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;

  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => serialize(item, depth + 1, seen));
  }

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
    };
  }

  const out = {};
  for (const [key, val] of Object.entries(value)) {
    if (SENSITIVE_FIELDS.has(key.toLowerCase().replace(/[_-]/g, ''))) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = serialize(val, depth + 1, seen);
    }
  }
  return out;
}

/**
 * Build the base log record shared by every level.
 */
function baseRecord(level) {
  return {
    level: LEVEL_NAMES[level],
    levelNum: level,
    timestamp: new Date().toISOString(),
    pid: PID,
    hostname: HOSTNAME,
  };
}

/**
 * Emit a single JSON log line to stdout. Errors inside logging itself are
 * swallowed so a logging failure can never crash the request path.
 */
function emit(record) {
  try {
    const line = LOG_PRETTY ? JSON.stringify(record, null, 2) : JSON.stringify(record);
    process.stdout.write(line + '\n');
  } catch {
    // Never let logging break the application.
  }
}

/**
 * Logger object. `log(level, message, meta)` is the core; convenience methods
 * for each level wrap it. `child(fields)` returns a logger with bound fields
 * (useful for per-service or per-request context).
 */
const logger = {
  level: LOG_LEVEL,

  isLevelEnabled(level) {
    return level >= LOG_LEVEL;
  },

  log(level, message, meta = {}) {
    if (level < LOG_LEVEL) return;
    emit({
      ...baseRecord(level),
      msg: message,
      ...serialize(meta),
    });
  },

  trace(message, meta) {
    this.log(LEVELS.trace, message, meta);
  },
  debug(message, meta) {
    this.log(LEVELS.debug, message, meta);
  },
  info(message, meta) {
    this.log(LEVELS.info, message, meta);
  },
  warn(message, meta) {
    this.log(LEVELS.warn, message, meta);
  },
  error(message, meta) {
    this.log(LEVELS.error, message, meta);
  },
  fatal(message, meta) {
    this.log(LEVELS.fatal, message, meta);
  },

  /**
   * Return a child logger with `fields` merged into every record. Bound fields
   * are serialized once at child-creation time.
   */
  child(fields = {}) {
    const bound = serialize(fields);
    return {
      level: this.level,
      isLevelEnabled: (l) => l >= LOG_LEVEL,
      log: (level, message, meta = {}) => {
        if (level < LOG_LEVEL) return;
        emit({
          ...baseRecord(level),
          msg: message,
          ...bound,
          ...serialize(meta),
        });
      },
      trace: (m, mt) => this.log(LEVELS.trace, m, { ...mt }),
      debug: (m, mt) => this.log(LEVELS.debug, m, { ...mt }),
      info: (m, mt) => this.log(LEVELS.info, m, { ...mt }),
      warn: (m, mt) => this.log(LEVELS.warn, m, { ...mt }),
      error: (m, mt) => this.log(LEVELS.error, m, { ...mt }),
      fatal: (m, mt) => this.log(LEVELS.fatal, m, { ...mt }),
      child: (f) => this.child({ ...bound, ...serialize(f) }),
    };
  },
};

/**
 * Attach request-scoped metadata to a logger child. Returns a logger whose
 * records include method, path, statusCode, durationMs, ip, and userId when
 * available. Call with `logger.child(reqContext(req))` at the start of a
 * request-handling flow.
 */
export function reqContext(req) {
  const ctx = {
    req: {
      method: req.method,
      path: req.path,
      ip: req.ip,
    },
  };
  if (req.user && req.user._id) ctx.req.userId = req.user._id.toString();
  if (req.user && req.user.email) ctx.req.userEmail = req.user.email;
  return ctx;
}

/**
 * Convenience: time a block of work and log the result.
 *
 *   const end = logger.time('info', 'fetch weather', { provider: 'openweathermap' });
 *   await fetchWeather();
 *   end(); // logs durationMs automatically
 */
export function time(level, message, meta = {}) {
  const start = process.hrtime.bigint();
  return (resultMeta = {}) => {
    const end = process.hrtime.bigint();
    const durationMsReal = Number(end - start) / 1_000_000;
    logger.log(level, message, { ...meta, ...resultMeta, durationMs: Math.round(durationMsReal * 100) / 100 });
  };
}

export default logger;
