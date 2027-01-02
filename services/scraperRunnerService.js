/**
 * ===========================================
 * AF-Komik V2 - Centralized Scraper Runner Service
 * ===========================================
 *
 * Manages spawning standalone CLI scrapers in scraper/ without ever importing
 * scraper code into the Express runtime.
 *
 * Guarantees:
 * - Global single-job lock (mutex) preventing overlapping manual/scheduled jobs
 * - Sequential multi-source pipeline (e.g. komiku -> shinigami)
 * - Watchdog timeout (SIGTERM -> grace period -> SIGKILL)
 * - Streaming log ring-buffer + logs/scraper-output.log writer
 * - Cache invalidation after successful scrapes
 * - Clean shutdown on SIGTERM/SIGINT
 */

const { spawn: nodeSpawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const logger = require('../utils/smartLogger');
const statsService = require('./statsService');
const { cacheService } = require('./cacheService');

const ALLOWED_SOURCES = ['komiku', 'shinigami'];
const DEFAULT_SOURCE = 'shinigami';
const SCRAPER_DIR = path.join(__dirname, '../scraper');
const STATE_FILE = path.join(SCRAPER_DIR, 'state.json');
const SCRAPER_LOG_FILE = path.join(__dirname, '../logs/scraper-output.log');
const MAX_BUFFER_LINES = 500;
const EXIT_CODE_PROXY_HALT = 2;
const OVERRIDE_JSON_START = '__OVERRIDE_RESULT_JSON_START__';
const OVERRIDE_JSON_END = '__OVERRIDE_RESULT_JSON_END__';

function cleanupFilesList(files = []) {
  if (!Array.isArray(files)) return;
  for (const filePath of files) {
    try {
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch (e) {
      // Silent fail during temp file cleanup
    }
  }
}

let spawnFn = nodeSpawn;
let activeJob = null;

const lastOutputByType = {
  full: { stdout: [], stderr: [], startTime: null, endTime: null, status: 'idle' },
  latest: { stdout: [], stderr: [], startTime: null, endTime: null, status: 'idle' },
  scheduled: { stdout: [], stderr: [], startTime: null, endTime: null, status: 'idle' },
  'fix-chapters': { stdout: [], stderr: [], startTime: null, endTime: null, status: 'idle' },
  'single-comic': { stdout: [], stderr: [], startTime: null, endTime: null, status: 'idle' },
  override: { stdout: [], stderr: [], startTime: null, endTime: null, status: 'idle' },
  'bulk-override': { stdout: [], stderr: [], startTime: null, endTime: null, status: 'idle' }
};

function parseOverrideJsonOutput(linesOrText) {
  const text = Array.isArray(linesOrText)
    ? linesOrText.join('\n')
    : String(linesOrText || '');
  const startIdx = text.lastIndexOf(OVERRIDE_JSON_START);
  if (startIdx === -1) return null;
  const contentStart = startIdx + OVERRIDE_JSON_START.length;
  const endIdx = text.indexOf(OVERRIDE_JSON_END, contentStart);
  if (endIdx === -1) return null;
  const jsonStr = text.slice(contentStart, endIdx).trim();
  if (!jsonStr) return null;
  try {
    return JSON.parse(jsonStr);
  } catch (e) {
    return null;
  }
}

function resolveSource(rawSource, allowAll = false) {
  const normalized = String(rawSource || DEFAULT_SOURCE).trim().toLowerCase();
  if (allowAll && normalized === 'all') {
    return 'all';
  }
  return ALLOWED_SOURCES.includes(normalized) ? normalized : DEFAULT_SOURCE;
}

function resolveSourcesList(rawSources) {
  if (!rawSources) {
    return [DEFAULT_SOURCE];
  }

  let items = [];
  if (Array.isArray(rawSources)) {
    items = rawSources;
  } else if (typeof rawSources === 'string') {
    const trimmed = rawSources.trim().toLowerCase();
    if (trimmed === 'all' || trimmed === 'both') {
      return [...ALLOWED_SOURCES];
    }
    items = trimmed.split(',').map(s => s.trim()).filter(Boolean);
  }

  const valid = [];
  for (const item of items) {
    const normalized = String(item || '').trim().toLowerCase();
    if (normalized === 'all' || normalized === 'both') {
      for (const s of ALLOWED_SOURCES) {
        if (!valid.includes(s)) valid.push(s);
      }
    } else if (ALLOWED_SOURCES.includes(normalized) && !valid.includes(normalized)) {
      valid.push(normalized);
    }
  }

  return valid.length > 0 ? valid : [DEFAULT_SOURCE];
}

function appendToLogFile(line) {
  try {
    const logsDir = path.dirname(SCRAPER_LOG_FILE);
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }
    fs.appendFileSync(SCRAPER_LOG_FILE, line + '\n');
  } catch (e) {
    // Silent fail to avoid breaking scraper flow
  }
}

function clearLogFile() {
  try {
    const logsDir = path.dirname(SCRAPER_LOG_FILE);
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }
    fs.writeFileSync(SCRAPER_LOG_FILE, '');
  } catch (e) {
    // Silent fail
  }
}

function saveState(type, data) {
  try {
    let state = {};
    if (fs.existsSync(STATE_FILE)) {
      state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }

    state[type] = {
      status: data.status,
      startTime: data.startTime,
      endTime: data.endTime,
      exitCode: data.exitCode,
      options: data.options
    };
    state.lastUpdated = new Date();

    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (error) {
    logger.error('Failed to save scraper state', { category: 'scraper', err: error });
  }
}

function loadSavedState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch (e) {
    // Ignore corrupt state file
  }
  return {};
}

function invalidateScraperCaches(contextLabel = 'scrape') {
  statsService.invalidateCache();
  const chapterCleared = cacheService.clearByPattern('chapter:');
  const comicCleared = cacheService.clearByPattern('comic:');
  const listCleared = cacheService.clearByPattern('comics:list');
  cacheService.invalidateHomepage();
  cacheService.delete(cacheService.genresKey());

  logger.info('Caches invalidated after scraper run', {
    category: 'scraper',
    context: contextLabel,
    chapterCleared,
    comicCleared,
    listCleared
  });

  return { chapterCleared, comicCleared, listCleared };
}

function pushLines(buffer, lines) {
  buffer.push(...lines);
  if (buffer.length > MAX_BUFFER_LINES) {
    buffer.splice(0, buffer.length - MAX_BUFFER_LINES);
  }
}

function killChildWithGrace(child, killGraceMs = 10000) {
  if (!child || child.killed) return null;
  try {
    child.kill('SIGTERM');
  } catch (e) {
    return null;
  }

  const killTimer = setTimeout(() => {
    try {
      if (child && !child.killed) {
        child.kill('SIGKILL');
      }
    } catch (e) {
      // Ignore already exited
    }
  }, Math.max(50, killGraceMs));
  if (typeof killTimer.unref === 'function') {
    killTimer.unref();
  }
  return killTimer;
}

function buildLatestArgs(source, opts = {}) {
  const args = [
    'scrap-latest.js',
    '--source', source,
    '--pages', String(opts.pages || 5),
    '--limit', String(opts.limit || 100)
  ];
  if (opts.skipImages) args.push('--skip-images');
  if (opts.updateOngoing) {
    args.push('--update-ongoing');
    if (opts.ongoingLimit) args.push('--ongoing-limit', String(opts.ongoingLimit));
    if (opts.ongoingHours) args.push('--ongoing-hours', String(opts.ongoingHours));
  }
  if (opts.proxyMode && opts.proxyMode !== 'off' && opts.proxyFile) {
    args.push('--proxy-mode', opts.proxyMode, '--proxy-file', opts.proxyFile);
  } else {
    args.push('--proxy-mode', 'off');
  }
  return args;
}

function spawnTrackedProcess({ job, script, args, timeoutMs = 0, killGraceMs = 10000, logPrefix = '[SCRAPER]' }) {
  return new Promise((resolve) => {
    const startedAt = new Date();
    let settled = false;
    let watchdogTimer = null;
    let killGraceTimer = null;
    let exitCode = null;
    let spawnError = null;
    let localTimedOut = false;

    const cleanupTimers = () => {
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
      if (killGraceTimer) {
        clearTimeout(killGraceTimer);
        killGraceTimer = null;
      }
    };

    const finalize = (resultStatus, code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      job.child = null;

      const finishedAt = new Date();
      resolve({
        ok: resultStatus === 'completed',
        status: resultStatus,
        exitCode: code,
        timedOut: localTimedOut || job.timedOut,
        stopped: job.stopRequested,
        startedAt,
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        error: spawnError ? spawnError.message : null
      });
    };

    appendToLogFile(`${logPrefix} Starting: node ${script} ${args.join(' ')}`);

    let child;
    try {
      child = spawnFn('node', [script, ...args], {
        cwd: SCRAPER_DIR,
        env: { ...process.env }
      });
    } catch (error) {
      spawnError = error;
      appendToLogFile(`[STDERR] Failed to spawn ${script}: ${error.message}`);
      return finalize('failed', null);
    }

    job.child = child;

    if (timeoutMs > 0) {
      watchdogTimer = setTimeout(() => {
        localTimedOut = true;
        job.timedOut = true;
        appendToLogFile(`[WATCHDOG] Job exceeded timeout (${timeoutMs}ms), sending SIGTERM...`);
        logger.warn('Scraper job timed out, terminating process', {
          category: 'scraper',
          type: job.type,
          script,
          timeoutMs
        });
        killGraceTimer = killChildWithGrace(child, killGraceMs);
      }, timeoutMs);
      if (typeof watchdogTimer.unref === 'function') {
        watchdogTimer.unref();
      }
    }

    if (child.stdout) {
      child.stdout.on('data', (data) => {
        const lines = data.toString().split(/\r?\n/).filter(l => l.trim());
        if (lines.length === 0) return;
        pushLines(job.stdout, lines);
        lines.forEach(line => appendToLogFile(line));
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (data) => {
        const lines = data.toString().split(/\r?\n/).filter(l => l.trim());
        if (lines.length === 0) return;
        pushLines(job.stderr, lines);
        lines.forEach(line => appendToLogFile('[STDERR] ' + line));
      });
    }

    child.on('error', (error) => {
      spawnError = error;
      appendToLogFile(`[STDERR] Process error: ${error.message}`);
      logger.error('Scraper process error', { category: 'scraper', type: job.type, err: error });
      finalize('failed', null);
    });

    child.on('close', (code) => {
      exitCode = code;
      if (job.timedOut || localTimedOut) {
        finalize('timeout', exitCode);
      } else if (job.stopRequested) {
        finalize('stopped', exitCode);
      } else if (exitCode === EXIT_CODE_PROXY_HALT) {
        finalize('paused_proxy_exhausted', exitCode);
      } else if (exitCode === 0) {
        finalize('completed', exitCode);
      } else {
        finalize('failed', exitCode);
      }
    });
  });
}

const scraperRunnerService = {
  ALLOWED_SOURCES,
  DEFAULT_SOURCE,
  SCRAPER_DIR,
  STATE_FILE,
  SCRAPER_LOG_FILE,
  OVERRIDE_JSON_START,
  OVERRIDE_JSON_END,
  resolveSource,
  resolveSourcesList,
  parseOverrideJsonOutput,
  invalidateScraperCaches,

  /**
   * Inject a custom spawn function for deterministic unit testing.
   */
  _setSpawnFn(fn) {
    spawnFn = typeof fn === 'function' ? fn : nodeSpawn;
  },

  isRunning() {
    return activeJob !== null;
  },

  getStatus() {
    const savedState = loadSavedState();
    const activeSummary = activeJob ? {
      type: activeJob.type,
      trigger: activeJob.trigger,
      triggeredBy: activeJob.triggeredBy,
      startedAt: activeJob.startedAt,
      options: activeJob.options,
      timedOut: activeJob.timedOut,
      stopRequested: activeJob.stopRequested
    } : null;

    return {
      running: activeJob !== null,
      activeJob: activeSummary,
      lastState: savedState,
      types: { ...lastOutputByType }
    };
  },

  getOutput() {
    if (activeJob) {
      return {
        running: true,
        type: activeJob.type,
        output: [...activeJob.stdout, ...activeJob.stderr]
      };
    }

    let bestType = null;
    let bestEnd = 0;
    for (const [type, data] of Object.entries(lastOutputByType)) {
      const endMs = data.endTime ? new Date(data.endTime).getTime() : 0;
      if ((data.stdout.length + data.stderr.length) > 0 && endMs >= bestEnd) {
        bestEnd = endMs;
        bestType = type;
      }
    }

    return {
      running: false,
      type: bestType,
      output: bestType ? [...lastOutputByType[bestType].stdout, ...lastOutputByType[bestType].stderr] : []
    };
  },

  /**
   * Start a single scraper CLI process under the global single-job lock.
   * Resolves when the process closes (or rejects acquisition immediately if busy).
   */
  async startSingleProcess({
    type = 'latest',
    script,
    args = [],
    options = {},
    triggeredBy = null,
    trigger = 'manual',
    timeoutMs = 0,
    killGraceMs = 10000,
    clearLog = true,
    cleanupFiles = []
  }) {
    if (activeJob) {
      cleanupFilesList(cleanupFiles);
      return {
        ok: false,
        code: 'ALREADY_RUNNING',
        error: `Another scraper job (${activeJob.type}) is already running`
      };
    }

    const startedAt = new Date();
    const job = {
      type,
      trigger,
      triggeredBy,
      startedAt,
      options,
      child: null,
      timedOut: false,
      stopRequested: false,
      cleanupFiles,
      stdout: [],
      stderr: []
    };
    activeJob = job;

    if (clearLog) {
      clearLogFile();
      appendToLogFile(`[SCRAPER] Starting ${type} at ${startedAt.toISOString()}`);
    }

    lastOutputByType[type] = {
      stdout: job.stdout,
      stderr: job.stderr,
      startTime: startedAt,
      endTime: null,
      status: 'running',
      options,
      triggeredBy,
      trigger
    };

    try {
      const outcome = await spawnTrackedProcess({
        job,
        script,
        args,
        timeoutMs,
        killGraceMs,
        logPrefix: `[${type.toUpperCase()}]`
      });

      const isPartialOverrideHalt = (
        (type === 'override' || type === 'bulk-override') &&
        ['stopped', 'paused_stopped', 'paused_proxy_exhausted', 'timeout'].includes(outcome.status)
      );

      if (outcome.ok || isPartialOverrideHalt) {
        scraperRunnerService.invalidateScraperCaches(type);
      }

      if (outcome.status === 'paused_proxy_exhausted') {
        logger.audit('scraper.halted_proxy_exhausted', {
          type,
          trigger,
          triggeredBy: triggeredBy ? String(triggeredBy) : null,
          exitCode: outcome.exitCode
        });
      }

      const finalRecord = {
        stdout: [...job.stdout],
        stderr: [...job.stderr],
        startTime: startedAt,
        endTime: outcome.finishedAt,
        status: outcome.status,
        exitCode: outcome.exitCode,
        options,
        triggeredBy,
        trigger
      };
      lastOutputByType[type] = finalRecord;
      saveState(type, finalRecord);

      return outcome;
    } finally {
      cleanupFilesList(cleanupFiles);
      if (activeJob === job) {
        activeJob = null;
      }
    }
  },

  /**
   * Run latest scraper sequentially across one or more sources under a single
   * global lock and shared watchdog timeout budget.
   */
  async runSequentialLatest({
    sources = [DEFAULT_SOURCE],
    pages = 5,
    limit = 100,
    skipImages = false,
    updateOngoing = false,
    ongoingLimit = 50,
    ongoingHours = 24,
    timeoutMinutes = 45,
    timeoutMs = null,
    killGraceMs = 10000,
    trigger = 'scheduled',
    triggeredBy = null,
    proxyMode = 'off',
    proxyFile = null,
    proxyCount = 0,
    cleanupFiles = []
  } = {}) {
    if (activeJob) {
      cleanupFilesList(cleanupFiles);
      return {
        ok: false,
        code: 'ALREADY_RUNNING',
        status: 'skipped',
        error: `Another scraper job (${activeJob.type}) is already running`,
        trigger,
        sources: resolveSourcesList(sources),
        results: [],
        startedAt: new Date(),
        finishedAt: new Date(),
        durationMs: 0,
        exitCode: null,
        summary: `Skipped: job ${activeJob.type} is running`
      };
    }

    const sourceList = resolveSourcesList(sources);
    const totalTimeoutMs = timeoutMs != null
      ? Math.max(0, timeoutMs)
      : Math.max(1, parseInt(timeoutMinutes, 10) || 45) * 60 * 1000;
    const deadlineMs = totalTimeoutMs > 0 ? Date.now() + totalTimeoutMs : 0;

    const startedAt = new Date();
    const jobType = trigger === 'scheduled' ? 'scheduled' : 'latest';
    const options = {
      sources: sourceList,
      pages,
      limit,
      skipImages,
      updateOngoing,
      ongoingLimit,
      ongoingHours,
      timeoutMinutes,
      proxyMode,
      proxyCount
    };

    const job = {
      type: jobType,
      trigger,
      triggeredBy,
      startedAt,
      options,
      child: null,
      timedOut: false,
      stopRequested: false,
      cleanupFiles,
      stdout: [],
      stderr: []
    };
    activeJob = job;

    clearLogFile();
    appendToLogFile(`[SCRAPER] Starting sequential latest (${sourceList.join(' -> ')}) at ${startedAt.toISOString()}`);

    lastOutputByType[jobType] = {
      stdout: job.stdout,
      stderr: job.stderr,
      startTime: startedAt,
      endTime: null,
      status: 'running',
      options,
      triggeredBy,
      trigger
    };

    const results = [];
    let anySucceeded = false;
    let lastExitCode = null;

    try {
      for (const source of sourceList) {
        if (job.stopRequested) {
          results.push({ source, status: 'stopped', exitCode: null, durationMs: 0 });
          break;
        }

        const remainingMs = deadlineMs > 0 ? Math.max(0, deadlineMs - Date.now()) : 0;
        if (deadlineMs > 0 && remainingMs === 0) {
          job.timedOut = true;
          results.push({ source, status: 'timeout', exitCode: null, durationMs: 0 });
          break;
        }

        const args = buildLatestArgs(source, { ...options, proxyFile });
        const outcome = await spawnTrackedProcess({
          job,
          script: 'scrap-latest.js',
          args,
          timeoutMs: remainingMs,
          killGraceMs,
          logPrefix: `[LATEST:${source.toUpperCase()}]`
        });

        results.push({
          source,
          status: outcome.status,
          exitCode: outcome.exitCode,
          durationMs: outcome.durationMs,
          error: outcome.error || null
        });
        lastExitCode = outcome.exitCode;

        if (outcome.ok) {
          anySucceeded = true;
        }
        if (outcome.status === 'paused_proxy_exhausted') {
          logger.audit('scraper.halted_proxy_exhausted', {
            type: jobType,
            trigger,
            triggeredBy: triggeredBy ? String(triggeredBy) : null,
            source,
            exitCode: outcome.exitCode
          });
          break;
        }
        if (outcome.timedOut || outcome.stopped) {
          break;
        }
      }

      if (anySucceeded) {
        scraperRunnerService.invalidateScraperCaches(`${jobType} latest (${sourceList.join(', ')})`);
      }

      let finalStatus = 'completed';
      if (job.timedOut) {
        finalStatus = 'timeout';
      } else if (job.stopRequested) {
        finalStatus = 'stopped';
      } else if (results.some(r => r.status === 'paused_proxy_exhausted')) {
        finalStatus = 'paused_proxy_exhausted';
      } else if (results.some(r => r.status !== 'completed')) {
        finalStatus = 'failed';
      }

      const finishedAt = new Date();
      const summaryParts = results.map(r => `${r.source}:${r.status}`);
      const summary = summaryParts.join(', ');

      const finalRecord = {
        stdout: [...job.stdout],
        stderr: [...job.stderr],
        startTime: startedAt,
        endTime: finishedAt,
        status: finalStatus,
        exitCode: lastExitCode,
        options,
        triggeredBy,
        trigger
      };
      lastOutputByType[jobType] = finalRecord;
      saveState(jobType, finalRecord);

      return {
        ok: finalStatus === 'completed',
        status: finalStatus,
        trigger,
        sources: sourceList,
        results,
        startedAt,
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        exitCode: lastExitCode,
        summary
      };
    } finally {
      cleanupFilesList(cleanupFiles);
      if (activeJob === job) {
        activeJob = null;
      }
    }
  },

  /**
   * Run a short-lived read-only scraper CLI (e.g. dry-run preview) without
   * acquiring the global activeJob lock or polluting scraper-output.log.
   */
  runReadOnlyCommand({ script, args = [], timeoutMs = 45000, killGraceMs = 5000, cleanupFiles = [] } = {}) {
    return new Promise((resolve) => {
      const stdout = [];
      const stderr = [];
      let settled = false;
      let timedOut = false;
      let spawnError = null;
      let watchdogTimer = null;
      let killGraceTimer = null;

      const cleanupTimers = () => {
        if (watchdogTimer) {
          clearTimeout(watchdogTimer);
          watchdogTimer = null;
        }
        if (killGraceTimer) {
          clearTimeout(killGraceTimer);
          killGraceTimer = null;
        }
      };

      const finalize = (exitCode) => {
        if (settled) return;
        settled = true;
        cleanupTimers();
        cleanupFilesList(cleanupFiles);

        let status = 'failed';
        if (timedOut) {
          status = 'timeout';
        } else if (exitCode === EXIT_CODE_PROXY_HALT) {
          status = 'paused_proxy_exhausted';
        } else if (!spawnError && exitCode === 0) {
          status = 'completed';
        }

        resolve({
          ok: !timedOut && !spawnError && exitCode === 0,
          status,
          exitCode,
          timedOut,
          stdout,
          stderr,
          parsedJson: parseOverrideJsonOutput(stdout),
          error: spawnError ? spawnError.message : null
        });
      };

      let child;
      try {
        child = spawnFn('node', [script, ...args], {
          cwd: SCRAPER_DIR,
          env: { ...process.env }
        });
      } catch (err) {
        spawnError = err;
        return finalize(null);
      }

      if (timeoutMs > 0) {
        watchdogTimer = setTimeout(() => {
          timedOut = true;
          killGraceTimer = killChildWithGrace(child, killGraceMs);
        }, timeoutMs);
        if (typeof watchdogTimer.unref === 'function') {
          watchdogTimer.unref();
        }
      }

      if (child.stdout) {
        child.stdout.on('data', (data) => {
          const lines = data.toString().split(/\r?\n/).filter(l => l.trim());
          if (lines.length > 0) pushLines(stdout, lines);
        });
      }

      if (child.stderr) {
        child.stderr.on('data', (data) => {
          const lines = data.toString().split(/\r?\n/).filter(l => l.trim());
          if (lines.length > 0) pushLines(stderr, lines);
        });
      }

      child.on('error', (err) => {
        spawnError = err;
        finalize(null);
      });

      child.on('close', (code) => {
        finalize(code);
      });
    });
  },

  /**
   * Request termination of the currently running scraper job.
   */
  stopCurrentJob({ stoppedBy = null, reason = 'manual_stop', killGraceMs = 10000 } = {}) {
    if (!activeJob) {
      return { stopped: false, type: null };
    }

    const jobType = activeJob.type;
    activeJob.stopRequested = true;
    appendToLogFile(`[SCRAPER] Stop requested (${reason}) by ${stoppedBy || 'system'}`);

    if (activeJob.child) {
      killChildWithGrace(activeJob.child, killGraceMs);
    }

    return { stopped: true, type: jobType };
  },

  /**
   * Stop active scraper cleanly during Express graceful shutdown.
   */
  shutdown() {
    if (activeJob) {
      logger.info('Stopping active scraper job for server shutdown', {
        category: 'scraper',
        type: activeJob.type
      });
      if (activeJob.cleanupFiles) {
        cleanupFilesList(activeJob.cleanupFiles);
      }
      this.stopCurrentJob({ stoppedBy: 'system', reason: 'server_shutdown', killGraceMs: 2000 });
    }
  }
};

module.exports = scraperRunnerService;
