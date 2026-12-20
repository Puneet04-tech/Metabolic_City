import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { ServiceLease } from '../models/ServiceLease.js';
import { startTelemetryPollers, stopTelemetryPollers } from './pollers.js';
import { startEscalationMonitor, stopEscalationMonitor } from './escalation.js';
import { startAlertMonitor, stopAlertMonitor } from './alertService.js';
import { startForecastVerifier, stopForecastVerifier } from './forecastAudit.js';
import { startScheduledPipeline, stopScheduledPipeline } from './dataPipeline.js';
import { startApprovalExpiryMonitor, stopApprovalExpiryMonitor } from './emailApproval.js';

export const LEASE_KEY = 'background-jobs';
const DEFAULT_LEASE_TTL_MS = 90000;
const MIN_LEASE_TTL_MS = 30000;

function configuredLeaseTtlMs() {
  const value = Number(process.env.SCHEDULER_LEASE_TTL_MS);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LEASE_TTL_MS;
  return Math.max(MIN_LEASE_TTL_MS, Math.floor(value));
}

const defaultJobs = {
  start() {
    startTelemetryPollers();
    startEscalationMonitor();
    startAlertMonitor();
    startForecastVerifier();
    startScheduledPipeline();
    startApprovalExpiryMonitor();
  },
  stop() {
    stopTelemetryPollers();
    stopEscalationMonitor();
    stopAlertMonitor();
    stopForecastVerifier();
    stopScheduledPipeline();
    stopApprovalExpiryMonitor();
  },
};

function asLean(value) {
  return value && typeof value.lean === 'function' ? value.lean() : value;
}

/**
 * Build a scheduler with injectable dependencies so the lease behaviour can be
 * tested without MongoDB or timers.
 */
export function createScheduler({
  leaseModel = ServiceLease,
  jobs = defaultJobs,
  holderId = `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`,
  ttlMs = configuredLeaseTtlMs,
  now = () => new Date(),
  logger = console,
} = {}) {
  let started = false;
  let leader = false;
  let jobsRunning = false;
  let timer = null;
  let tickBusy = false;
  let lastRenewedAt = null;
  let leaseExpiresAt = null;
  let lastError = null;

  async function tryAcquire(current, ttl) {
    const expiresAt = new Date(current.getTime() + ttl);
    try {
      const lease = await asLean(
        leaseModel.findOneAndUpdate(
          {
            key: LEASE_KEY,
            $or: [{ expiresAt: { $lte: current } }, { holderId }],
          },
          {
            $set: { holderId, expiresAt },
            $setOnInsert: { acquiredAt: current },
          },
          { upsert: true, returnDocument: 'after' }
        )
      );
      return lease?.holderId === holderId ? expiresAt : null;
    } catch (error) {
      // Another instance inserted the same key first. It owns the lease.
      if (error?.code === 11000) return null;
      throw error;
    }
  }

  async function tryRenew(current, ttl) {
    const expiresAt = new Date(current.getTime() + ttl);
    const result = await leaseModel.updateOne(
      { key: LEASE_KEY, holderId, expiresAt: { $gt: current } },
      { $set: { expiresAt } }
    );
    const matched = result?.matchedCount ?? result?.modifiedCount ?? 0;
    return matched === 1 ? expiresAt : null;
  }

  async function release() {
    try {
      await leaseModel.deleteOne({ key: LEASE_KEY, holderId });
    } catch (error) {
      logger.warn(`[scheduler] Could not release lease: ${error.message}`);
    }
  }

  function stopJobs() {
    if (!jobsRunning) return;
    try {
      jobs.stop();
    } catch (error) {
      lastError = `stop failed: ${error.message}`;
    }
    jobsRunning = false;
  }

  function startJobs() {
    if (jobsRunning) return;
    try {
      jobs.start();
      jobsRunning = true;
    } catch (error) {
      lastError = `start failed: ${error.message}`;
      logger.error(`[scheduler] Background jobs could not start: ${error.message}`);
    }
  }

  async function tick() {
    if (tickBusy) return status();
    tickBusy = true;
    try {
      const current = now();
      const ttl = ttlMs();
      const ownedUntil = leader
        ? await tryRenew(current, ttl)
        : await tryAcquire(current, ttl);

      if (ownedUntil) {
        if (!leader) {
          logger.log('[scheduler] Acquired background job lease.');
        }
        leader = true;
        lastRenewedAt = current.toISOString();
        leaseExpiresAt = ownedUntil.toISOString();
        lastError = null;
        startJobs();
      } else if (leader) {
        logger.warn('[scheduler] Lost background job lease; stopping jobs.');
        leader = false;
        stopJobs();
        leaseExpiresAt = null;
      }
    } catch (error) {
      lastError = error.message;
      logger.error(`[scheduler] Lease check failed: ${error.message}`);
      // Do not keep running side effects when ownership cannot be confirmed.
      if (leader) {
        leader = false;
        stopJobs();
        leaseExpiresAt = null;
      }
    } finally {
      tickBusy = false;
    }
    return status();
  }

  function status() {
    return {
      started,
      leader,
      jobsRunning,
      leaseTtlMs: ttlMs(),
      lastRenewedAt,
      leaseExpiresAt,
      lastError,
    };
  }

  async function start() {
    if (started) return status();
    started = true;
    await tick();
    const intervalMs = Math.max(5000, Math.min(30000, Math.floor(ttlMs() / 3)));
    timer = setInterval(() => {
      tick().catch((error) => {
        lastError = error.message;
        logger.error(`[scheduler] Periodic lease check failed: ${error.message}`);
      });
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return status();
  }

  async function stop() {
    started = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    stopJobs();
    leader = false;
    leaseExpiresAt = null;
    await release();
    return status();
  }

  return { start, stop, tick, status };
}

export const backgroundScheduler = createScheduler();

export function startBackgroundScheduler() {
  return backgroundScheduler.start();
}

export function stopBackgroundScheduler() {
  return backgroundScheduler.stop();
}

export function getSchedulerStatus() {
  return backgroundScheduler.status();
}
