/**
 * ===========================================
 * AF-Komik V2 - Periodic Scraper Scheduler Service
 * ===========================================
 *
 * Manages periodic scraping schedules powered by `croner` (zero-dependency,
 * native timezone support, built-in nextRun() and overlap protection).
 *
 * Supported schedule types:
 * - 'daily'         : One or more HH:mm slots per day (default: ['07:00'] WIB)
 * - 'every_hours'   : Every 1..24 hours at minute offset 0..59
 * - 'every_minutes' : Every 15..59 minutes (enforced >= 15 min floor)
 * - 'cron'          : Custom 5-field cron (enforced >= 15 min interval floor)
 */

const { Cron } = require('croner');
const ScraperSchedule = require('../models/mongo/ScraperSchedule');
const scraperRunner = require('./scraperRunnerService');
const scraperProxyService = require('./scraperProxyService');
const logger = require('../utils/smartLogger');

const MIN_INTERVAL_MINUTES = 15;
const MAX_DAILY_TIMES = 6;
const TIME_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

let currentSchedule = null;
let activeJobs = [];
let pendingRetryTimer = null;

function isKillSwitchEnabled() {
  return process.env.SCRAPER_SCHEDULER_ENABLED !== 'false';
}

function validateTimezone(timezone) {
  const tz = String(timezone || '').trim();
  if (!tz) {
    throw new Error('Timezone is required');
  }
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch (e) {
    throw new Error(`Invalid timezone: "${tz}"`);
  }
}

function parseDailyTimes(rawTimes) {
  let list = [];
  if (Array.isArray(rawTimes)) {
    list = rawTimes;
  } else if (typeof rawTimes === 'string') {
    list = rawTimes.split(',').map(s => s.trim()).filter(Boolean);
  }

  if (list.length === 0) {
    list = [process.env.SCRAPER_DEFAULT_TIME || '07:00'];
  }

  const normalized = [];
  for (const item of list) {
    const val = String(item || '').trim();
    if (!TIME_REGEX.test(val)) {
      throw new Error(`Invalid daily time "${val}". Use HH:mm (00:00–23:59).`);
    }
    if (!normalized.includes(val)) {
      normalized.push(val);
    }
  }

  if (normalized.length > MAX_DAILY_TIMES) {
    throw new Error(`Maximum ${MAX_DAILY_TIMES} daily schedule slots allowed.`);
  }

  normalized.sort();
  return normalized;
}

function formatTimezoneLabel(timezone) {
  if (timezone === 'Asia/Jakarta') return 'WIB';
  if (timezone === 'Asia/Makassar') return 'WITA';
  if (timezone === 'Asia/Jayapura') return 'WIT';
  return timezone;
}

function buildCronSpecs({ scheduleType = 'daily', config = {}, timezone = 'Asia/Jakarta' } = {}) {
  const safeTz = validateTimezone(timezone);
  const tzLabel = formatTimezoneLabel(safeTz);

  if (scheduleType === 'daily') {
    const times = parseDailyTimes(config.times);
    const cronExpressions = times.map((timeStr) => {
      const [hh, mm] = timeStr.split(':').map(n => parseInt(n, 10));
      return `${mm} ${hh} * * *`;
    });
    return {
      scheduleType: 'daily',
      config: { ...config, times, cronExpression: cronExpressions[0] },
      cronExpressions,
      primaryCron: cronExpressions[0],
      description: `Setiap hari pukul ${times.join(', ')} ${tzLabel}`
    };
  }

  if (scheduleType === 'every_hours') {
    const intervalHours = parseInt(config.intervalHours, 10);
    const minuteOffset = config.minuteOffset !== undefined && config.minuteOffset !== ''
      ? parseInt(config.minuteOffset, 10)
      : 0;

    if (!Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > 24) {
      throw new Error('intervalHours must be an integer between 1 and 24.');
    }
    if (!Number.isInteger(minuteOffset) || minuteOffset < 0 || minuteOffset > 59) {
      throw new Error('minuteOffset must be an integer between 0 and 59.');
    }

    const cronExpr = intervalHours === 24
      ? `${minuteOffset} 0 * * *`
      : `${minuteOffset} */${intervalHours} * * *`;
    const mmPad = String(minuteOffset).padStart(2, '0');
    const description = intervalHours === 24
      ? `Setiap 24 jam pukul 00:${mmPad} ${tzLabel}`
      : `Setiap ${intervalHours} jam pada menit :${mmPad} (${tzLabel})`;

    return {
      scheduleType: 'every_hours',
      config: { ...config, intervalHours, minuteOffset, cronExpression: cronExpr },
      cronExpressions: [cronExpr],
      primaryCron: cronExpr,
      description
    };
  }

  if (scheduleType === 'every_minutes') {
    const intervalMinutes = parseInt(config.intervalMinutes, 10);
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < MIN_INTERVAL_MINUTES || intervalMinutes > 59) {
      throw new Error(`intervalMinutes must be an integer between ${MIN_INTERVAL_MINUTES} and 59.`);
    }

    const cronExpr = `*/${intervalMinutes} * * * *`;
    return {
      scheduleType: 'every_minutes',
      config: { ...config, intervalMinutes, cronExpression: cronExpr },
      cronExpressions: [cronExpr],
      primaryCron: cronExpr,
      description: `Setiap ${intervalMinutes} menit (${tzLabel})`
    };
  }

  if (scheduleType === 'cron') {
    const cronExpr = String(config.cronExpression || '').trim().replace(/\s+/g, ' ');
    const parts = cronExpr ? cronExpr.split(' ') : [];
    if (parts.length !== 5) {
      throw new Error('Custom cron expression must have exactly 5 fields (min hour day month weekday).');
    }

    let probeJob;
    try {
      probeJob = new Cron(cronExpr, { paused: true, timezone: safeTz });
    } catch (err) {
      throw new Error(`Invalid cron expression: ${err.message}`);
    }

    const nextRuns = probeJob.nextRuns(2);
    if (nextRuns.length >= 2) {
      const gapMs = nextRuns[1].getTime() - nextRuns[0].getTime();
      if (gapMs < MIN_INTERVAL_MINUTES * 60 * 1000) {
        throw new Error(`Custom cron interval must be at least ${MIN_INTERVAL_MINUTES} minutes.`);
      }
    }

    return {
      scheduleType: 'cron',
      config: { ...config, cronExpression: cronExpr },
      cronExpressions: [cronExpr],
      primaryCron: cronExpr,
      description: `Cron kustom "${cronExpr}" (${tzLabel})`
    };
  }

  throw new Error(`Unsupported scheduleType: "${scheduleType}"`);
}

function toBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1' || value === 'on') return true;
  if (value === 'false' || value === '0' || value === 'off') return false;
  return fallback;
}

function clampInt(raw, fallback, min, max, label) {
  const value = (raw === undefined || raw === null || raw === '') ? fallback : parseInt(raw, 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function validateSourcesStrict(rawSources) {
  let list = [];
  if (Array.isArray(rawSources)) {
    list = rawSources;
  } else if (typeof rawSources === 'string') {
    const trimmed = rawSources.trim().toLowerCase();
    if (trimmed === 'all' || trimmed === 'both') {
      return [...scraperRunner.ALLOWED_SOURCES];
    }
    list = trimmed.split(',').map(s => s.trim()).filter(Boolean);
  }

  if (list.length === 0) {
    throw new Error('At least one scraper source must be selected (komiku or shinigami).');
  }

  const normalized = [];
  for (const item of list) {
    const s = String(item || '').trim().toLowerCase();
    if (s === 'all' || s === 'both') {
      for (const allowed of scraperRunner.ALLOWED_SOURCES) {
        if (!normalized.includes(allowed)) normalized.push(allowed);
      }
      continue;
    }
    if (!scraperRunner.ALLOWED_SOURCES.includes(s)) {
      throw new Error(`Unsupported scraper source: "${item}". Allowed: ${scraperRunner.ALLOWED_SOURCES.join(', ')}`);
    }
    if (!normalized.includes(s)) {
      normalized.push(s);
    }
  }

  return normalized;
}

function validateScheduleInput(payload = {}, existingDoc = null) {
  const base = existingDoc
    ? (typeof existingDoc.toObject === 'function' ? existingDoc.toObject() : existingDoc)
    : {};

  const enabled = payload.enabled !== undefined
    ? toBoolean(payload.enabled, Boolean(base.enabled))
    : Boolean(base.enabled);

  const timezone = validateTimezone(
    payload.timezone !== undefined
      ? payload.timezone
      : (base.timezone || process.env.SCRAPER_DEFAULT_TIMEZONE || 'Asia/Jakarta')
  );

  const scheduleType = String(payload.scheduleType || base.scheduleType || 'daily').trim().toLowerCase();
  const mergedConfig = { ...(base.config || {}), ...(payload.config || {}) };

  const cronSpecs = buildCronSpecs({ scheduleType, config: mergedConfig, timezone });

  const existingOpts = base.scraperOptions || {};
  const incomingOpts = payload.scraperOptions || {};

  const sources = incomingOpts.sources !== undefined
    ? validateSourcesStrict(incomingOpts.sources)
    : validateSourcesStrict(existingOpts.sources || ['shinigami']);

  const scraperOptions = {
    sources,
    pages: clampInt(incomingOpts.pages, existingOpts.pages ?? 5, 1, 50, 'pages'),
    limit: clampInt(incomingOpts.limit, existingOpts.limit ?? 100, 1, 1000, 'limit'),
    skipImages: incomingOpts.skipImages !== undefined
      ? toBoolean(incomingOpts.skipImages, false)
      : Boolean(existingOpts.skipImages),
    updateOngoing: incomingOpts.updateOngoing !== undefined
      ? toBoolean(incomingOpts.updateOngoing, false)
      : Boolean(existingOpts.updateOngoing),
    ongoingLimit: clampInt(incomingOpts.ongoingLimit, existingOpts.ongoingLimit ?? 50, 1, 500, 'ongoingLimit'),
    ongoingHours: clampInt(incomingOpts.ongoingHours, existingOpts.ongoingHours ?? 24, 1, 720, 'ongoingHours'),
    timeoutMinutes: clampInt(
      incomingOpts.timeoutMinutes,
      existingOpts.timeoutMinutes ?? (parseInt(process.env.SCRAPER_DEFAULT_TIMEOUT_MINUTES, 10) || 45),
      5,
      360,
      'timeoutMinutes'
    ),
    retryOnFailure: incomingOpts.retryOnFailure !== undefined
      ? toBoolean(incomingOpts.retryOnFailure, true)
      : (existingOpts.retryOnFailure !== undefined ? Boolean(existingOpts.retryOnFailure) : true),
    retryDelayMinutes: clampInt(incomingOpts.retryDelayMinutes, existingOpts.retryDelayMinutes ?? 5, 1, 60, 'retryDelayMinutes')
  };

  return {
    normalized: {
      enabled,
      timezone,
      scheduleType: cronSpecs.scheduleType,
      config: cronSpecs.config,
      scraperOptions
    },
    cronSpecs
  };
}

function stopActiveJobs() {
  for (const job of activeJobs) {
    try {
      job.stop();
    } catch (e) {
      // Ignore stop errors
    }
  }
  activeJobs = [];

  if (pendingRetryTimer) {
    clearTimeout(pendingRetryTimer);
    pendingRetryTimer = null;
  }
}

function getNextRunAt() {
  if (activeJobs.length === 0) return null;

  let earliest = null;
  for (const job of activeJobs) {
    try {
      const next = job.nextRun();
      if (next instanceof Date && (!earliest || next.getTime() < earliest.getTime())) {
        earliest = next;
      }
    } catch (e) {
      // Ignore nextRun errors
    }
  }
  return earliest;
}

const scraperSchedulerService = {
  MIN_INTERVAL_MINUTES,
  MAX_DAILY_TIMES,
  validateTimezone,
  buildCronSpecs,
  validateScheduleInput,
  isKillSwitchEnabled,

  stop() {
    stopActiveJobs();
  },

  applySchedule(scheduleDoc) {
    stopActiveJobs();
    currentSchedule = scheduleDoc;

    if (!scheduleDoc) {
      return { active: false, nextRunAt: null, description: '' };
    }

    const plain = typeof scheduleDoc.toObject === 'function' ? scheduleDoc.toObject() : scheduleDoc;
    const cronSpecs = buildCronSpecs({
      scheduleType: plain.scheduleType || 'daily',
      config: plain.config || {},
      timezone: plain.timezone || 'Asia/Jakarta'
    });

    if (plain.enabled && isKillSwitchEnabled()) {
      for (const expr of cronSpecs.cronExpressions) {
        const job = new Cron(
          expr,
          { timezone: plain.timezone || 'Asia/Jakarta', protect: true },
          () => {
            scraperSchedulerService.executeScheduledRun({ trigger: 'scheduled' }).catch((err) => {
              logger.error('Unhandled error in scheduled scraper run', { category: 'scraper', err });
            });
          }
        );
        activeJobs.push(job);
      }
    }

    return {
      active: activeJobs.length > 0,
      nextRunAt: getNextRunAt(),
      description: cronSpecs.description,
      cronExpressions: cronSpecs.cronExpressions
    };
  },

  async init() {
    const doc = await ScraperSchedule.getOrCreateDefault();
    const applied = this.applySchedule(doc);

    logger.info('Scraper scheduler initialized', {
      category: 'scraper',
      killSwitchEnabled: isKillSwitchEnabled(),
      enabled: Boolean(doc.enabled),
      active: applied.active,
      scheduleType: doc.scheduleType,
      cronExpression: doc.config?.cronExpression || null,
      timezone: doc.timezone,
      sources: doc.scraperOptions?.sources || ['shinigami'],
      nextRunAt: applied.nextRunAt ? applied.nextRunAt.toISOString() : null,
      description: applied.description
    });

    return this.getStatus();
  },

  getStatus() {
    const plain = currentSchedule
      ? (typeof currentSchedule.toObject === 'function' ? currentSchedule.toObject() : currentSchedule)
      : null;

    let description = '';
    if (plain) {
      try {
        description = buildCronSpecs({
          scheduleType: plain.scheduleType || 'daily',
          config: plain.config || {},
          timezone: plain.timezone || 'Asia/Jakarta'
        }).description;
      } catch (e) {
        description = '';
      }
    }

    const nextRunAt = getNextRunAt();
    return {
      killSwitchEnabled: isKillSwitchEnabled(),
      enabled: Boolean(plain?.enabled),
      active: activeJobs.length > 0,
      nextRunAt: nextRunAt ? nextRunAt.toISOString() : null,
      description,
      schedule: plain,
      runner: scraperRunner.getStatus()
    };
  },

  async updateSchedule(payload, { adminId = null, ip = null } = {}) {
    const existing = currentSchedule || await ScraperSchedule.getOrCreateDefault();
    const { normalized } = validateScheduleInput(payload, existing);

    const updated = await ScraperSchedule.findOneAndUpdate(
      { key: ScraperSchedule.DEFAULT_KEY },
      {
        $set: {
          ...normalized,
          updatedBy: adminId || null
        }
      },
      { new: true, upsert: true }
    );

    this.applySchedule(updated);

    logger.audit('admin.scraper_schedule_updated', {
      adminId: adminId ? String(adminId) : null,
      ip: ip || null,
      enabled: normalized.enabled,
      scheduleType: normalized.scheduleType,
      cronExpression: normalized.config.cronExpression,
      timezone: normalized.timezone,
      sources: normalized.scraperOptions.sources
    });

    return this.getStatus();
  },

  async toggleSchedule(enabled, { adminId = null, ip = null } = {}) {
    const flag = toBoolean(enabled, false);
    const updated = await ScraperSchedule.findOneAndUpdate(
      { key: ScraperSchedule.DEFAULT_KEY },
      {
        $set: {
          enabled: flag,
          updatedBy: adminId || null
        }
      },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    this.applySchedule(updated);

    logger.audit('admin.scraper_schedule_updated', {
      adminId: adminId ? String(adminId) : null,
      ip: ip || null,
      enabled: flag,
      scheduleType: updated.scheduleType,
      cronExpression: updated.config?.cronExpression || null,
      timezone: updated.timezone,
      sources: updated.scraperOptions?.sources || ['shinigami']
    });

    return this.getStatus();
  },

  async executeScheduledRun({ trigger = 'scheduled', triggeredBy = null, isRetry = false, proxyModeOverride = null } = {}) {
    if (!currentSchedule) {
      currentSchedule = await ScraperSchedule.getOrCreateDefault();
    }

    const plain = typeof currentSchedule.toObject === 'function' ? currentSchedule.toObject() : currentSchedule;
    const opts = plain.scraperOptions || {};
    const sources = scraperRunner.resolveSourcesList(opts.sources);

    if (scraperRunner.isRunning()) {
      const now = new Date();
      const skippedSummary = {
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
        status: 'skipped',
        trigger,
        sources,
        exitCode: null,
        summary: 'Skipped: another scraper job is already running',
        details: null
      };

      try {
        currentSchedule = await ScraperSchedule.recordRun(skippedSummary);
      } catch (dbErr) {
        logger.warn('Failed to persist skipped schedule run', { category: 'scraper', err: dbErr });
      }

      logger.audit('scraper.scheduled_skipped_busy', {
        trigger,
        triggeredBy: triggeredBy ? String(triggeredBy) : null,
        sources
      });

      return { ok: false, skipped: true, reason: 'busy', ...skippedSummary };
    }

    let runtimeProxy;
    try {
      runtimeProxy = await scraperProxyService.prepareRuntimeProxyFile({
        branches: 1,
        proxyModeOverride
      });
    } catch (proxyErr) {
      const now = new Date();
      const failedSummary = {
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
        status: 'failed',
        trigger,
        sources,
        exitCode: 1,
        summary: `Proxy configuration error: ${proxyErr.message}`,
        details: null
      };
      try {
        currentSchedule = await ScraperSchedule.recordRun(failedSummary);
      } catch (dbErr) {
        logger.warn('Failed to persist proxy-error schedule run', { category: 'scraper', err: dbErr });
      }
      logger.warn('Scheduled scraper aborted due to proxy configuration error', {
        category: 'scraper',
        trigger,
        error: proxyErr.message
      });
      return { ok: false, ...failedSummary, error: proxyErr.message };
    }

    logger.audit('scraper.scheduled_started', {
      trigger,
      triggeredBy: triggeredBy ? String(triggeredBy) : null,
      isRetry,
      sources,
      pages: opts.pages || 5,
      limit: opts.limit || 100,
      proxyMode: runtimeProxy.mode,
      proxyCount: runtimeProxy.proxyCount
    });

    const result = await scraperRunner.runSequentialLatest({
      sources,
      pages: opts.pages || 5,
      limit: opts.limit || 100,
      skipImages: Boolean(opts.skipImages),
      updateOngoing: Boolean(opts.updateOngoing),
      ongoingLimit: opts.ongoingLimit || 50,
      ongoingHours: opts.ongoingHours || 24,
      timeoutMinutes: opts.timeoutMinutes || 45,
      trigger,
      triggeredBy,
      proxyMode: runtimeProxy.mode,
      proxyFile: runtimeProxy.filePath,
      proxyCount: runtimeProxy.proxyCount,
      cleanupFiles: runtimeProxy.filePath ? [runtimeProxy.filePath] : []
    });

    const runSummary = {
      startedAt: result.startedAt,
      finishedAt: result.finishedAt,
      durationMs: result.durationMs,
      status: result.status,
      trigger,
      sources: result.sources,
      exitCode: result.exitCode,
      summary: result.summary,
      details: result.results
    };

    try {
      currentSchedule = await ScraperSchedule.recordRun(runSummary);
    } catch (dbErr) {
      logger.warn('Failed to persist scheduled run history', { category: 'scraper', err: dbErr });
    }

    if (result.status === 'completed') {
      logger.audit('scraper.scheduled_completed', {
        trigger,
        sources: result.sources,
        durationMs: result.durationMs,
        summary: result.summary
      });
    } else if (result.status === 'timeout') {
      logger.audit('scraper.scheduled_timeout', {
        trigger,
        sources: result.sources,
        durationMs: result.durationMs,
        summary: result.summary
      });
    } else {
      logger.audit('scraper.scheduled_failed', {
        trigger,
        sources: result.sources,
        durationMs: result.durationMs,
        status: result.status,
        summary: result.summary
      });
    }

    if (
      result.status === 'failed' &&
      !isRetry &&
      trigger === 'scheduled' &&
      opts.retryOnFailure &&
      !pendingRetryTimer
    ) {
      const delayMs = Math.max(1, parseInt(opts.retryDelayMinutes, 10) || 5) * 60 * 1000;
      logger.info('Scheduling one-time retry for failed periodic scraper', {
        category: 'scraper',
        delayMs,
        sources
      });
      pendingRetryTimer = setTimeout(() => {
        pendingRetryTimer = null;
        scraperSchedulerService.executeScheduledRun({ trigger: 'scheduled', isRetry: true }).catch((err) => {
          logger.error('Retry scheduled scraper failed', { category: 'scraper', err });
        });
      }, delayMs);
      if (typeof pendingRetryTimer.unref === 'function') {
        pendingRetryTimer.unref();
      }
    }

    return result;
  }
};

module.exports = scraperSchedulerService;
