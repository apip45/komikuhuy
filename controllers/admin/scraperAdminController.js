/**
 * ===========================================
 * AF-Komik V2 - Scraper Admin Controller
 * ===========================================
 *
 * Handles manual scraper controls, periodic scheduler management,
 * live console output, and NDJSON/plain-text log viewing & download.
 *
 * All child-process spawning is delegated to services/scraperRunnerService.js
 * so manual and scheduled jobs share one global lock and watchdog timeout.
 */

const path = require('path');
const fs = require('fs');
const logger = require('../../utils/smartLogger');
const statsService = require('../../services/statsService');
const scraperRunner = require('../../services/scraperRunnerService');
const scraperScheduler = require('../../services/scraperSchedulerService');
const scraperProxyService = require('../../services/scraperProxyService');

const { resolveSource, SCRAPER_LOG_FILE } = scraperRunner;

function getProgressFilePath(source = 'komiku') {
  const resolved = resolveSource(source);
  const filename = resolved === 'komiku'
    ? 'progress-full.json'
    : `progress-full-${resolved}.json`;
  return path.join(__dirname, `../../scraper/${filename}`);
}

// Helper function to strip ANSI color escape codes
function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;]*m/g, '');
}

// Helper function to parse console log lines safely across Windows/Unix newlines
function parseConsoleLines(content, maxLines = 500) {
  return String(content || '')
    .split(/\r?\n/)
    .filter(l => l.trim())
    .slice(-maxLines);
}

// Helper function to escape HTML
function escapeHtml(text) {
  const map = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#039;'
  };
  return String(text || '').replace(/[&<>"']/g, m => map[m]);
}

// Allowed log sources for /admin/logs, /api/admin/logs, and /admin/logs/download
const ALLOWED_LOG_SOURCES = ['app', 'error', 'audit', 'scraper'];
const PINO_LEVEL_MAP = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };
const MAX_LOG_READ_BYTES = 2 * 1024 * 1024; // 2 MB tail cap for 1GB VPS RAM

const KNOWN_PINO_KEYS = new Set([
  'level', 'time', 'pid', 'hostname', 'service', 'env',
  'msg', 'reqId', 'userId', 'username', 'category', 'event',
  'responseTime', 'err'
]);

function readFileTailUtf8(filePath, maxBytes = MAX_LOG_READ_BYTES) {
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) {
    return fs.readFileSync(filePath, 'utf8');
  }
  const start = Math.max(0, stat.size - maxBytes);
  const length = stat.size - start;
  const buf = Buffer.alloc(length);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, length, start);
  } finally {
    fs.closeSync(fd);
  }
  const text = buf.toString('utf8');
  const firstNewline = text.indexOf('\n');
  return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
}

function resolveLogFilePath(source, customLogsDir = null) {
  const normalized = String(source || '').trim().toLowerCase();
  if (!ALLOWED_LOG_SOURCES.includes(normalized)) {
    return null;
  }

  const logsDir = customLogsDir || path.resolve(process.cwd(), process.env.LOG_DIR || 'logs');

  if (normalized === 'scraper') {
    const candidates = [
      path.join(logsDir, 'scraper.log'),
      path.join(__dirname, '../../scraper/logs/scraper.log'),
      SCRAPER_LOG_FILE
    ];
    return candidates.find(p => fs.existsSync(p)) || candidates[0];
  }

  try {
    if (fs.existsSync(logsDir)) {
      const pattern = new RegExp(`^${normalized}\\.\\d{4}-\\d{2}-\\d{2}\\.\\d+\\.log$`);
      const rotated = fs.readdirSync(logsDir)
        .filter(name => pattern.test(name))
        .map(name => {
          const full = path.join(logsDir, name);
          return { name, full, mtimeMs: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));

      if (rotated.length > 0) {
        return rotated[0].full;
      }
    }
  } catch (e) {
    // Fall through to default file names
  }

  const direct = path.join(logsDir, `${normalized}.log`);
  if (fs.existsSync(direct)) return direct;

  const testFile = path.join(logsDir, `${normalized}.test.log`);
  if (fs.existsSync(testFile)) return testFile;

  return direct;
}

function parseLogEntry(rawLine) {
  const clean = stripAnsi(rawLine).trim();
  if (!clean) return null;

  if (clean.startsWith('{') && clean.endsWith('}')) {
    try {
      const parsed = JSON.parse(clean);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const level = typeof parsed.level === 'number'
          ? (PINO_LEVEL_MAP[parsed.level] || 'info')
          : (String(parsed.level || 'info').toLowerCase());

        const meta = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (!KNOWN_PINO_KEYS.has(k)) {
            meta[k] = v;
          }
        }

        return {
          format: 'json',
          level,
          time: parsed.time || null,
          msg: parsed.msg != null ? String(parsed.msg) : (parsed.event || ''),
          reqId: parsed.reqId || null,
          userId: parsed.userId || null,
          username: parsed.username || null,
          category: parsed.category || null,
          event: parsed.event || null,
          responseTime: parsed.responseTime != null ? parsed.responseTime : null,
          err: parsed.err || null,
          meta: Object.keys(meta).length > 0 ? meta : null,
          raw: clean
        };
      }
    } catch (e) {
      // Fall back to plain text entry
    }
  }

  const lower = clean.toLowerCase();
  let inferredLevel = 'info';
  if (lower.includes('[fatal]')) inferredLevel = 'fatal';
  else if (lower.includes('[error]') || lower.includes('[stderr]') || lower.includes('error:')) inferredLevel = 'error';
  else if (lower.includes('[warn]') || lower.includes('warning')) inferredLevel = 'warn';
  else if (lower.includes('[debug]')) inferredLevel = 'debug';

  return {
    format: 'text',
    level: inferredLevel,
    time: null,
    msg: clean,
    reqId: null,
    userId: null,
    username: null,
    category: null,
    event: null,
    responseTime: null,
    err: null,
    meta: null,
    raw: clean
  };
}

function wantsJson(req) {
  return Boolean(
    req.xhr ||
    (req.headers && req.headers.accept && req.headers.accept.includes('application/json')) ||
    (req.headers && req.headers['content-type'] && req.headers['content-type'].includes('application/json'))
  );
}

function normalizeSchedulePayload(body = {}) {
  if (body.config || body.scraperOptions) {
    return body;
  }

  // Flatten form-encoded submissions
  const rawSources = body.sources !== undefined ? body.sources : body['sources[]'];
  const config = {};
  if (body.times !== undefined) config.times = body.times;
  if (body.intervalHours !== undefined) config.intervalHours = body.intervalHours;
  if (body.minuteOffset !== undefined) config.minuteOffset = body.minuteOffset;
  if (body.intervalMinutes !== undefined) config.intervalMinutes = body.intervalMinutes;
  if (body.cronExpression !== undefined) config.cronExpression = body.cronExpression;

  const scraperOptions = {};
  if (rawSources !== undefined) scraperOptions.sources = rawSources;
  if (body.pages !== undefined) scraperOptions.pages = body.pages;
  if (body.limit !== undefined) scraperOptions.limit = body.limit;
  if (body.skipImages !== undefined) scraperOptions.skipImages = body.skipImages;
  if (body.updateOngoing !== undefined) scraperOptions.updateOngoing = body.updateOngoing;
  if (body.ongoingLimit !== undefined) scraperOptions.ongoingLimit = body.ongoingLimit;
  if (body.ongoingHours !== undefined) scraperOptions.ongoingHours = body.ongoingHours;
  if (body.timeoutMinutes !== undefined) scraperOptions.timeoutMinutes = body.timeoutMinutes;
  if (body.retryOnFailure !== undefined) scraperOptions.retryOnFailure = body.retryOnFailure;
  if (body.retryDelayMinutes !== undefined) scraperOptions.retryDelayMinutes = body.retryDelayMinutes;

  return {
    enabled: body.enabled,
    timezone: body.timezone,
    scheduleType: body.scheduleType,
    config,
    scraperOptions
  };
}

function handleBusyResponse(req, res, forceJson = false) {
  const status = scraperRunner.getStatus();
  const activeType = status.activeJob?.type || 'another';
  const message = `Another scraper job (${activeType}) is already running`;
  logger.warn(message, { category: 'scraper', activeType });

  if (forceJson || wantsJson(req)) {
    return res.status(409).json({
      success: false,
      error: message
    });
  }
  return res.redirect('/admin/scraper?error=already_running');
}

/**
 * Scraper Admin Controller
 */
const ScraperAdminController = {
  stripAnsi,
  parseConsoleLines,
  ALLOWED_LOG_SOURCES,
  resolveLogFilePath,
  parseLogEntry,

  /**
   * Invalidate all scraper-affected caches after a successful scraper run.
   */
  invalidateScraperCaches(contextLabel = 'scrape') {
    return scraperRunner.invalidateScraperCaches(contextLabel);
  },

  /**
   * Render scraper control page
   * GET /admin/scraper
   */
  async scraperPage(req, res) {
    try {
      logger.info(`Scraper page accessed by admin ${req.session.userId}`);

      const status = this.getScraperStatus();

      let scheduleStatus = scraperScheduler.getStatus();
      if (!scheduleStatus.schedule) {
        try {
          scheduleStatus = await scraperScheduler.init();
        } catch (schedErr) {
          logger.warn('Failed to load scraper schedule for admin page', {
            category: 'scraper',
            err: schedErr
          });
        }
      }

      // Get database stats (optimized with caching)
      let dbStats = { comics: 0, chapters: 0, images: 0 };
      try {
        const stats = await statsService.getDatabaseStats();
        dbStats.comics = stats.comics.total;
        dbStats.chapters = stats.chapters.total;
        dbStats.images = stats.images.total;
      } catch (dbErr) {
        logger.error(`Error fetching DB stats: ${dbErr.message}`);
      }

      const branchLimits = scraperProxyService.getBranchLimits();
      let proxyConfig = null;
      try {
        proxyConfig = await scraperProxyService.getConfig();
      } catch (proxyErr) {
        logger.warn('Failed to load scraper proxy config for admin page', {
          category: 'scraper',
          err: proxyErr
        });
      }

      res.render('pages/admin/scraper', {
        layout: 'layouts/admin',
        title: 'Scraper Control - Admin',
        page: 'scraper',
        user: req.session,
        status,
        scheduleStatus,
        proxyConfig,
        branchLimits,
        dbStats,
        query: req.query
      });
    } catch (error) {
      logger.error(`Scraper page error: ${error.message}`);
      res.status(500).render('errors/500', {
        title: 'Server Error',
        message: error.message
      });
    }
  },

  /**
   * Get periodic scraper schedule (API)
   * GET /api/admin/scraper/schedule
   */
  async getSchedule(req, res) {
    try {
      let scheduleStatus = scraperScheduler.getStatus();
      if (!scheduleStatus.schedule) {
        scheduleStatus = await scraperScheduler.init();
      }
      return res.json({
        success: true,
        data: scheduleStatus
      });
    } catch (error) {
      logger.error(`Get schedule error: ${error.message}`);
      return res.status(500).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Update periodic scraper schedule (Web + API)
   * PUT /api/admin/scraper/schedule or POST /admin/scraper/schedule
   */
  async updateSchedule(req, res) {
    try {
      const payload = normalizeSchedulePayload(req.body || {});
      const status = await scraperScheduler.updateSchedule(payload, {
        adminId: req.session?.userId || null,
        ip: req.ip || null
      });

      if (wantsJson(req)) {
        return res.json({
          success: true,
          message: 'Scraper schedule updated',
          data: status
        });
      }

      return res.redirect('/admin/scraper?success=schedule_updated');
    } catch (error) {
      logger.warn(`Update schedule validation/error: ${error.message}`);

      if (wantsJson(req)) {
        return res.status(400).json({
          success: false,
          error: error.message
        });
      }

      return res.redirect('/admin/scraper?error=' + encodeURIComponent(error.message));
    }
  },

  /**
   * Quick toggle periodic scraper schedule (Web + API)
   * POST /api/admin/scraper/schedule/toggle or POST /admin/scraper/schedule/toggle
   */
  async toggleSchedule(req, res) {
    try {
      const enabled = req.body?.enabled;
      const status = await scraperScheduler.toggleSchedule(enabled, {
        adminId: req.session?.userId || null,
        ip: req.ip || null
      });

      if (wantsJson(req)) {
        return res.json({
          success: true,
          message: status.enabled ? 'Periodic scraper enabled' : 'Periodic scraper paused',
          data: status
        });
      }

      return res.redirect('/admin/scraper?success=schedule_updated');
    } catch (error) {
      logger.error(`Toggle schedule error: ${error.message}`);

      if (wantsJson(req)) {
        return res.status(500).json({
          success: false,
          error: error.message
        });
      }

      return res.redirect('/admin/scraper?error=' + encodeURIComponent(error.message));
    }
  },

  /**
   * Run periodic scraper immediately using saved schedule options
   * POST /api/admin/scraper/schedule/run-now or POST /admin/scraper/schedule/run-now
   */
  async runScheduleNow(req, res) {
    try {
      if (scraperRunner.isRunning()) {
        return handleBusyResponse(req, res);
      }

      // Fire in background; scraperRunner acquires the global lock synchronously
      scraperScheduler.executeScheduledRun({
        trigger: 'manual',
        triggeredBy: req.session?.userId || null
      }).catch((err) => {
        logger.error('Manual periodic scraper run failed', { category: 'scraper', err });
      });

      if (wantsJson(req)) {
        return res.status(202).json({
          success: true,
          message: 'Periodic scraper started'
        });
      }

      return res.redirect('/admin/scraper?success=schedule_run_started');
    } catch (error) {
      logger.error(`Run schedule now error: ${error.message}`);

      if (wantsJson(req)) {
        return res.status(500).json({
          success: false,
          error: error.message
        });
      }

      return res.redirect('/admin/scraper?error=start_failed');
    }
  },

  /**
   * Get proxy pool configuration (credentials masked)
   * GET /api/admin/scraper/proxies
   */
  async getProxies(req, res) {
    try {
      const config = await scraperProxyService.getConfig();
      return res.json({
        success: true,
        data: config
      });
    } catch (error) {
      logger.error(`Get proxy config error: ${error.message}`);
      return res.status(500).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Update proxy pool configuration & proxy list
   * PUT /api/admin/scraper/proxies
   */
  async updateProxies(req, res) {
    try {
      const { config, invalidLines } = await scraperProxyService.updateConfig(req.body || {}, {
        adminId: req.session?.userId || null,
        ip: req.ip || null
      });
      return res.json({
        success: true,
        message: invalidLines.length > 0
          ? `Pengaturan proxy disimpan (${invalidLines.length} baris tidak valid dilewati).`
          : 'Pengaturan proxy berhasil disimpan.',
        data: config,
        invalidLines
      });
    } catch (error) {
      logger.warn(`Update proxy config validation/error: ${error.message}`);
      return res.status(400).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Sync proxy list from Webshare Free Download URL
   * POST /api/admin/scraper/proxies/sync-webshare
   */
  async syncWebshareProxies(req, res) {
    try {
      const result = await scraperProxyService.syncFromWebshare({
        downloadUrl: req.body?.downloadUrl || req.body?.webshareDownloadUrl || '',
        defaultProtocol: req.body?.defaultProtocol || null,
        replaceProxies: req.body?.replaceProxies !== undefined ? req.body.replaceProxies : true,
        adminId: req.session?.userId || null,
        ip: req.ip || null
      });
      return res.json({
        success: true,
        message: `Berhasil menyinkronkan ${result.syncedCount} proxy dari Webshare.`,
        data: result.config,
        syncedCount: result.syncedCount,
        invalidLines: result.invalidLines
      });
    } catch (error) {
      logger.warn(`Sync Webshare proxy error: ${error.message}`);
      return res.status(400).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Test connectivity & latency for all saved proxies
   * POST /api/admin/scraper/proxies/test
   */
  async testProxies(req, res) {
    try {
      const source = resolveSource(req.body?.source || 'shinigami');
      const result = await scraperProxyService.testAllProxies({
        source,
        timeoutMs: Math.min(20000, Math.max(2000, parseInt(req.body?.timeoutMs, 10) || 10000)),
        adminId: req.session?.userId || null,
        ip: req.ip || null
      });
      return res.json({
        success: true,
        message: `Selesai menguji ${result.results.length} proxy (${result.config.summary.healthyCount} OK, ${result.config.summary.blockedCount} blocked, ${result.config.summary.deadCount} dead).`,
        data: result.config,
        results: result.results
      });
    } catch (error) {
      logger.error(`Test proxies error: ${error.message}`);
      return res.status(500).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Get full scraper progress
   * GET /admin/scraper/progress
   */
  getProgress(req, res) {
    try {
      const source = resolveSource(req.query.source);
      const progressFile = getProgressFilePath(source);

      if (fs.existsSync(progressFile)) {
        const data = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
        res.json({
          success: true,
          source,
          data
        });
      } else {
        res.json({
          success: true,
          source,
          data: null,
          message: `No progress saved yet for ${source}`
        });
      }
    } catch (error) {
      logger.error(`Get progress error: ${error.message}`);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Reset full scraper progress
   * POST /admin/scraper/reset-progress
   */
  resetProgress(req, res) {
    try {
      const source = resolveSource(req.body?.source || req.query?.source);
      const progressFile = getProgressFilePath(source);

      if (fs.existsSync(progressFile)) {
        fs.unlinkSync(progressFile);
        logger.info(`Scraper progress reset by admin (${source})`);
      }

      logger.audit('admin.scraper_progress_reset', {
        adminId: req.session?.userId ? String(req.session.userId) : null,
        source,
        ip: req.ip || null
      });

      if (wantsJson(req)) {
        return res.json({
          success: true,
          message: `Progress reset successfully (${source})`
        });
      }

      res.redirect('/admin/scraper?success=progress_reset&source=' + encodeURIComponent(source));
    } catch (error) {
      logger.error(`Reset progress error: ${error.message}`);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Get scraper status (API)
   * GET /api/admin/scraper/status
   */
  getStatus(req, res) {
    try {
      const status = ScraperAdminController.getScraperStatus();

      let progress = null;
      try {
        const progressFile = getProgressFilePath(req.query?.source || 'komiku');
        if (fs.existsSync(progressFile)) {
          progress = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
        }
      } catch (e) {}

      res.json({
        success: true,
        data: {
          running: status.running,
          type: status.activeJob?.type || null,
          startTime: status.activeJob?.startedAt || null,
          activeJob: status.activeJob,
          lastRun: status.full.lastRun || status.latest.lastRun || status.scheduled.lastRun,
          full: status.full,
          latest: status.latest,
          scheduled: status.scheduled,
          progress,
          schedule: scraperScheduler.getStatus()
        }
      });
    } catch (error) {
      logger.error(`Scraper status error: ${error.message}`);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Run full scraper
   * POST /admin/scraper/full or POST /api/admin/scraper/full
   */
  async runFullScraper(req, res) {
    try {
      const adminId = req.session.userId;
      logger.info(`Full scraper triggered by admin ${adminId}`);

      if (scraperRunner.isRunning()) {
        return handleBusyResponse(req, res);
      }

      const { defaultBranches } = scraperProxyService.getBranchLimits();
      const rawBranches = (req.body.branches !== undefined && String(req.body.branches).trim() !== '')
        ? req.body.branches
        : defaultBranches;

      let branches;
      try {
        branches = scraperProxyService.validateBranchCount(rawBranches);
      } catch (branchErr) {
        logger.warn(`Invalid full scraper branch count: ${branchErr.message}`);
        if (wantsJson(req)) {
          return res.status(400).json({ success: false, error: branchErr.message });
        }
        return res.redirect('/admin/scraper?error=' + encodeURIComponent(branchErr.message));
      }

      const proxyModeOverride = req.body.proxyMode ? String(req.body.proxyMode).trim().toLowerCase() : null;
      let runtimeProxy;
      try {
        runtimeProxy = await scraperProxyService.prepareRuntimeProxyFile({
          branches,
          proxyModeOverride
        });
      } catch (proxyErr) {
        logger.warn(`Invalid proxy config for full scraper: ${proxyErr.message}`);
        if (wantsJson(req)) {
          return res.status(400).json({ success: false, error: proxyErr.message });
        }
        return res.redirect('/admin/scraper?error=' + encodeURIComponent(proxyErr.message));
      }

      const options = {
        source: resolveSource(req.body.source),
        branches,
        startPage: parseInt(req.body.startPage, 10) || 0,
        endPage: parseInt(req.body.endPage, 10) || 0,
        skipChapters: req.body.skipChapters === 'true' || req.body.skipChapters === true,
        skipImages: req.body.skipImages === 'true' || req.body.skipImages === true,
        resume: req.body.resume !== 'false',
        reset: req.body.reset === 'true' || req.body.reset === true,
        retryFailed: req.body.retryFailed === 'true' || req.body.retryFailed === true,
        proxyMode: runtimeProxy.mode,
        proxyCount: runtimeProxy.proxyCount
      };

      const args = ['--source', options.source, '--branches', String(options.branches)];
      if (options.retryFailed) {
        args.push('--retry-failed');
        if (req.body.resume === 'true' || req.body.resume === true) {
          args.push('--resume');
        }
      } else if (options.reset) {
        args.push('--reset');
      } else if (options.startPage > 0) {
        args.push('--start-page', options.startPage.toString());
        if (options.resume) args.push('--resume');
      } else {
        args.push('--resume');
      }
      if (options.endPage > 0) args.push('--end-page', options.endPage.toString());
      if (options.skipChapters) args.push('--skip-chapters');
      if (options.skipImages) args.push('--skip-images');

      if (runtimeProxy.enabled && runtimeProxy.filePath) {
        args.push('--proxy-mode', runtimeProxy.mode, '--proxy-file', runtimeProxy.filePath);
      } else {
        args.push('--proxy-mode', 'off');
      }

      scraperRunner.startSingleProcess({
        type: 'full',
        script: 'scrap-all.js',
        args,
        options,
        triggeredBy: adminId,
        trigger: 'manual',
        cleanupFiles: runtimeProxy.filePath ? [runtimeProxy.filePath] : []
      }).catch((err) => {
        logger.error('Full scraper background error', { category: 'scraper', err });
      });

      logger.audit('admin.scraper_started', {
        adminId: String(adminId),
        scraperType: 'full',
        source: options.source,
        branches: options.branches,
        retryFailed: options.retryFailed,
        proxyMode: options.proxyMode,
        proxyCount: options.proxyCount,
        startPage: options.startPage,
        endPage: options.endPage,
        ip: req.ip || null
      });

      if (wantsJson(req)) {
        return res.json({
          success: true,
          message: `Full scraper started (${options.branches} cabang, proxy: ${options.proxyMode})`,
          data: { status: 'running', startTime: new Date(), options }
        });
      }

      res.redirect('/admin/scraper?success=full_started&source=' + encodeURIComponent(options.source));
    } catch (error) {
      logger.error(`Run full scraper error: ${error.message}`);
      if (wantsJson(req)) {
        return res.status(500).json({ success: false, error: error.message });
      }
      const errSource = req.body?.source ? '&source=' + encodeURIComponent(resolveSource(req.body.source)) : '';
      res.redirect('/admin/scraper?error=start_failed' + errSource);
    }
  },

  /**
   * Run latest/periodic scraper
   * POST /admin/scraper/latest or POST /api/admin/scraper/latest
   */
  async runLatestScraper(req, res) {
    try {
      const adminId = req.session.userId;
      logger.info(`Latest scraper triggered by admin ${adminId}`);

      if (scraperRunner.isRunning()) {
        return handleBusyResponse(req, res);
      }

      const proxyModeOverride = req.body.proxyMode ? String(req.body.proxyMode).trim().toLowerCase() : null;
      let runtimeProxy;
      try {
        runtimeProxy = await scraperProxyService.prepareRuntimeProxyFile({
          branches: 1,
          proxyModeOverride
        });
      } catch (proxyErr) {
        logger.warn(`Invalid proxy config for latest scraper: ${proxyErr.message}`);
        if (wantsJson(req)) {
          return res.status(400).json({ success: false, error: proxyErr.message });
        }
        return res.redirect('/admin/scraper?error=' + encodeURIComponent(proxyErr.message));
      }

      const options = {
        source: resolveSource(req.body.source),
        pages: parseInt(req.body.pages, 10) || 5,
        limit: parseInt(req.body.limit, 10) || 100,
        skipImages: req.body.skipImages === 'true' || req.body.skipImages === true,
        updateOngoing: req.body.updateOngoing === 'true' || req.body.updateOngoing === true,
        proxyMode: runtimeProxy.mode,
        proxyCount: runtimeProxy.proxyCount
      };

      const args = [
        '--source', options.source,
        '--pages', options.pages.toString(),
        '--limit', options.limit.toString()
      ];
      if (options.skipImages) args.push('--skip-images');
      if (options.updateOngoing) args.push('--update-ongoing');
      if (runtimeProxy.enabled && runtimeProxy.filePath) {
        args.push('--proxy-mode', runtimeProxy.mode, '--proxy-file', runtimeProxy.filePath);
      } else {
        args.push('--proxy-mode', 'off');
      }

      scraperRunner.startSingleProcess({
        type: 'latest',
        script: 'scrap-latest.js',
        args,
        options,
        triggeredBy: adminId,
        trigger: 'manual',
        cleanupFiles: runtimeProxy.filePath ? [runtimeProxy.filePath] : []
      }).catch((err) => {
        logger.error('Latest scraper background error', { category: 'scraper', err });
      });

      logger.audit('admin.scraper_started', {
        adminId: String(adminId),
        scraperType: 'latest',
        source: options.source,
        proxyMode: options.proxyMode,
        proxyCount: options.proxyCount,
        options,
        ip: req.ip || null
      });

      if (wantsJson(req)) {
        return res.json({
          success: true,
          message: `Latest scraper started (proxy: ${options.proxyMode})`,
          data: { status: 'running', startTime: new Date(), options }
        });
      }

      res.redirect('/admin/scraper?success=latest_started&source=' + encodeURIComponent(options.source));
    } catch (error) {
      logger.error(`Run latest scraper error: ${error.message}`);
      if (wantsJson(req)) {
        return res.status(500).json({ success: false, error: error.message });
      }
      const errSource = req.body?.source ? '&source=' + encodeURIComponent(resolveSource(req.body.source)) : '';
      res.redirect('/admin/scraper?error=start_failed' + errSource);
    }
  },

  /**
   * Run fix-chapters script to repair missing chapters
   * POST /admin/scraper/fix-chapters
   */
  async runFixChapters(req, res) {
    try {
      const adminId = req.session.userId;
      logger.info(`Fix chapters triggered by admin ${adminId}`);

      if (scraperRunner.isRunning()) {
        return handleBusyResponse(req, res);
      }

      const proxyModeOverride = req.body.proxyMode ? String(req.body.proxyMode).trim().toLowerCase() : null;
      let runtimeProxy;
      try {
        runtimeProxy = await scraperProxyService.prepareRuntimeProxyFile({
          branches: 1,
          proxyModeOverride
        });
      } catch (proxyErr) {
        logger.warn(`Invalid proxy config for fix-chapters: ${proxyErr.message}`);
        if (wantsJson(req)) {
          return res.status(400).json({ success: false, error: proxyErr.message });
        }
        return res.redirect('/admin/scraper?error=' + encodeURIComponent(proxyErr.message));
      }

      const options = {
        source: resolveSource(req.body.source || 'all', true),
        limit: parseInt(req.body.limit, 10) || 0,
        skipImages: req.body.skipImages === 'true' || req.body.skipImages === true,
        proxyMode: runtimeProxy.mode,
        proxyCount: runtimeProxy.proxyCount
      };

      const args = ['--source', options.source];
      if (options.limit > 0) args.push('--limit', options.limit.toString());
      if (options.skipImages) args.push('--skip-images');
      if (runtimeProxy.enabled && runtimeProxy.filePath) {
        args.push('--proxy-mode', runtimeProxy.mode, '--proxy-file', runtimeProxy.filePath);
      } else {
        args.push('--proxy-mode', 'off');
      }

      scraperRunner.startSingleProcess({
        type: 'fix-chapters',
        script: 'fix-chapters.js',
        args,
        options,
        triggeredBy: adminId,
        trigger: 'manual',
        cleanupFiles: runtimeProxy.filePath ? [runtimeProxy.filePath] : []
      }).catch((err) => {
        logger.error('Fix chapters background error', { category: 'scraper', err });
      });

      logger.audit('admin.scraper_started', {
        adminId: String(adminId),
        scraperType: 'fix-chapters',
        source: options.source,
        proxyMode: options.proxyMode,
        proxyCount: options.proxyCount,
        options,
        ip: req.ip || null
      });

      if (wantsJson(req)) {
        return res.json({
          success: true,
          message: `Fix chapters started (proxy: ${options.proxyMode})`,
          data: { status: 'running', startTime: new Date(), options }
        });
      }

      res.redirect('/admin/scraper?success=fix_started&source=' + encodeURIComponent(options.source));
    } catch (error) {
      logger.error(`Run fix chapters error: ${error.message}`);
      if (wantsJson(req)) {
        return res.status(500).json({ success: false, error: error.message });
      }
      const errSource = req.body?.source ? '&source=' + encodeURIComponent(resolveSource(req.body.source, true)) : '';
      res.redirect('/admin/scraper?error=start_failed' + errSource);
    }
  },

  /**
   * Run single comic scraper
   * POST /api/admin/scraper/single
   */
  async runSingleScraper(req, res) {
    try {
      const adminId = req.session.userId;
      const { comicParam } = req.body;

      if (!comicParam || !comicParam.trim()) {
        const message = 'Comic parameter is required';
        logger.warn(message);
        if (wantsJson(req)) {
          return res.status(400).json({ success: false, error: message });
        }
        return res.redirect('/admin/scraper?error=invalid_param');
      }

      logger.info(`Single comic scraper triggered by admin ${adminId} for comic: ${comicParam}`);

      if (scraperRunner.isRunning()) {
        return handleBusyResponse(req, res);
      }

      const proxyModeOverride = req.body.proxyMode ? String(req.body.proxyMode).trim().toLowerCase() : null;
      let runtimeProxy;
      try {
        runtimeProxy = await scraperProxyService.prepareRuntimeProxyFile({
          branches: 1,
          proxyModeOverride
        });
      } catch (proxyErr) {
        logger.warn(`Invalid proxy config for single scraper: ${proxyErr.message}`);
        if (wantsJson(req)) {
          return res.status(400).json({ success: false, error: proxyErr.message });
        }
        return res.redirect('/admin/scraper?error=' + encodeURIComponent(proxyErr.message));
      }

      const options = {
        source: resolveSource(req.body.source),
        comicParam: comicParam.trim(),
        skipChapters: req.body.skipChapters === 'true' || req.body.skipChapters === true,
        skipImages: req.body.skipImages === 'true' || req.body.skipImages === true,
        proxyMode: runtimeProxy.mode,
        proxyCount: runtimeProxy.proxyCount
      };

      const args = [options.comicParam, '--source', options.source];
      if (options.skipChapters) args.push('--skip-chapters');
      if (options.skipImages) args.push('--skip-images');
      if (runtimeProxy.enabled && runtimeProxy.filePath) {
        args.push('--proxy-mode', runtimeProxy.mode, '--proxy-file', runtimeProxy.filePath);
      } else {
        args.push('--proxy-mode', 'off');
      }

      scraperRunner.startSingleProcess({
        type: 'single-comic',
        script: 'scrap-single.js',
        args,
        options,
        triggeredBy: adminId,
        trigger: 'manual',
        cleanupFiles: runtimeProxy.filePath ? [runtimeProxy.filePath] : []
      }).catch((err) => {
        logger.error('Single comic scraper background error', { category: 'scraper', err });
      });

      logger.audit('admin.scraper_started', {
        adminId: String(adminId),
        scraperType: 'single',
        source: options.source,
        comicParam: options.comicParam,
        proxyMode: options.proxyMode,
        proxyCount: options.proxyCount,
        ip: req.ip || null
      });

      if (wantsJson(req)) {
        return res.json({
          success: true,
          message: `Single comic scraper started for: ${options.comicParam} (proxy: ${options.proxyMode})`,
          data: { status: 'running', startTime: new Date(), options }
        });
      }

      res.redirect('/admin/scraper?success=single_started&source=' + encodeURIComponent(options.source));
    } catch (error) {
      logger.error(`Run single comic scraper error: ${error.message}`);
      if (wantsJson(req)) {
        return res.status(500).json({ success: false, error: error.message });
      }
      const errSource = req.body?.source ? '&source=' + encodeURIComponent(resolveSource(req.body.source)) : '';
      res.redirect('/admin/scraper?error=start_failed' + errSource);
    }
  },

  /**
   * Stop running scraper
   * POST /admin/scraper/:type/stop
   */
  async stopScraper(req, res) {
    try {
      const { type } = req.params;
      const adminId = req.session.userId;

      if (!['full', 'latest', 'scheduled', 'fix-chapters', 'single-comic', 'override', 'bulk-override'].includes(type)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid scraper type'
        });
      }

      const status = scraperRunner.getStatus();
      if (!status.running || status.activeJob?.type !== type) {
        return res.status(404).json({
          success: false,
          error: `${type} scraper is not running`
        });
      }

      scraperRunner.stopCurrentJob({ stoppedBy: adminId, reason: 'manual_stop' });
      logger.info(`${type} scraper stopped by admin ${adminId}`);
      logger.audit('admin.scraper_stopped', {
        adminId: String(adminId),
        scraperType: type,
        ip: req.ip || null
      });

      if (wantsJson(req)) {
        return res.json({ success: true, message: `${type} scraper stopped` });
      }

      res.redirect('/admin/scraper?success=stopped');
    } catch (error) {
      logger.error(`Stop scraper error: ${error.message}`);
      if (wantsJson(req)) {
        return res.status(500).json({ success: false, error: error.message });
      }
      res.redirect('/admin/scraper?error=stop_failed');
    }
  },

  /**
   * Stop any running scraper
   * POST /admin/scraper/stop
   */
  async stopAnyScraper(req, res) {
    try {
      const adminId = req.session.userId;
      const stopped = scraperRunner.stopCurrentJob({ stoppedBy: adminId, reason: 'manual_stop' });

      if (!stopped.stopped) {
        if (req.xhr) {
          return res.status(404).json({
            success: false,
            message: 'No scraper is currently running'
          });
        }
        return res.redirect('/admin/scraper?error=no_scraper_running');
      }

      logger.info(`Scraper stopped (${stopped.type}) by admin ${adminId}`);
      logger.audit('admin.scraper_stopped', {
        adminId: String(adminId),
        scraperType: stopped.type,
        ip: req.ip || null
      });

      if (req.xhr) {
        return res.json({
          success: true,
          message: `Scraper stopped (${stopped.type})`
        });
      }

      res.redirect('/admin/scraper?success=stopped');
    } catch (error) {
      logger.error(`Stop any scraper error: ${error.message}`);
      if (req.xhr) {
        return res.status(500).json({ success: false, error: error.message });
      }
      res.redirect('/admin/scraper?error=stop_failed');
    }
  },

  /**
   * Get scraper output (for live viewing)
   * GET /api/admin/scraper/:type/output
   */
  getOutput(req, res) {
    try {
      const { type } = req.params;
      if (!['full', 'latest', 'scheduled', 'fix-chapters', 'single-comic', 'override', 'bulk-override'].includes(type)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid scraper type'
        });
      }

      const runnerStatus = scraperRunner.getStatus();
      const typeData = runnerStatus.types[type] || { stdout: [], stderr: [], startTime: null, endTime: null, status: 'idle' };

      res.json({
        success: true,
        data: {
          ...typeData,
          isRunning: Boolean(runnerStatus.running && runnerStatus.activeJob?.type === type)
        }
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Get output from any running or most recent scraper
   * GET /api/admin/scraper/output
   */
  getAnyOutput(req, res) {
    try {
      const outputData = scraperRunner.getOutput();
      res.json({
        success: true,
        output: outputData.output,
        type: outputData.type,
        running: outputData.running
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Get scraper output as HTML page (for iframe embedding)
   * GET /admin/scraper/console
   */
  getConsoleHtml(req, res) {
    try {
      const isRunning = scraperRunner.isRunning();
      const autoScroll = req.query.autoscroll !== '0';
      let lines = [];

      if (fs.existsSync(SCRAPER_LOG_FILE)) {
        const content = fs.readFileSync(SCRAPER_LOG_FILE, 'utf8');
        lines = parseConsoleLines(content, 500);
      }

      let html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  ${isRunning ? '<meta http-equiv="refresh" content="2">' : ''}
  <style>
    body {
      margin: 0;
      padding: 14px;
      background: #070b14;
      color: #e2e8f0;
      font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12.5px;
      line-height: 1.55;
    }
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: #070b14; }
    ::-webkit-scrollbar-thumb { background: #1e3a5f; border-radius: 9999px; }
    .line { margin: 2px 0; word-break: break-word; }
    .error { color: #f87171; }
    .success { color: #34d399; }
    .info { color: #4db8ff; }
    .stderr { color: #fbbf24; }
    .header { color: #60a5fa; font-weight: 600; }
  </style>
</head>
<body>`;

      if (lines.length === 0) {
        html += '<p style="color:#888;">No output yet. Start a scraper to see logs here.</p>';
      } else {
        for (const line of lines) {
          let cls = 'line';
          const cleanLine = stripAnsi(line);

          if (cleanLine.includes('[STDERR]')) cls += ' stderr';
          else if (cleanLine.includes('ERROR') || cleanLine.includes('error')) cls += ' error';
          else if (cleanLine.includes('SUCCESS') || cleanLine.includes('Inserted') || cleanLine.includes('Updated')) cls += ' success';
          else if (cleanLine.includes('[SCRAPER]')) cls += ' header';
          else if (cleanLine.includes('Scraping') || cleanLine.includes('Processing')) cls += ' info';

          html += '<div class="' + cls + '">' + escapeHtml(cleanLine) + '</div>';
        }
      }

      html += `
  <script>
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'scraper-console-lines', count: ${lines.length} }, window.location.origin);
    }
    ${autoScroll ? 'window.scrollTo(0, document.body.scrollHeight);' : ''}
  </script>
</body>
</html>`;

      res.type('html').send(html);
    } catch (error) {
      res.status(500).send('<html><body style="background:#070b14;color:#f87171;padding:20px;font-family:monospace;">Error: ' + escapeHtml(error.message) + '</body></html>');
    }
  },

  /**
   * Render logs page
   * GET /admin/logs
   */
  async logsPage(req, res) {
    try {
      logger.info(`Logs page accessed by admin ${req.session.userId}`);

      const logs = await ScraperAdminController.readLogs(req.query);

      res.render('pages/admin/logs', {
        layout: 'layouts/admin',
        title: 'System & Scraper Logs - Admin',
        page: 'logs',
        user: req.session,
        logs
      });
    } catch (error) {
      logger.error(`Logs page error: ${error.message}`);
      res.status(500).render('errors/500', {
        title: 'Server Error',
        message: error.message
      });
    }
  },

  /**
   * Get logs (API)
   * GET /api/admin/logs
   */
  async getLogs(req, res) {
    try {
      if (req.query.source !== undefined && req.query.source !== '') {
        const candidate = String(req.query.source).trim().toLowerCase();
        if (!ALLOWED_LOG_SOURCES.includes(candidate)) {
          return res.status(400).json({
            success: false,
            error: 'Invalid log source'
          });
        }
      }

      const logs = await ScraperAdminController.readLogs(req.query);

      res.json({
        success: true,
        data: logs
      });
    } catch (error) {
      logger.error(`API logs error: ${error.message}`);
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Download log file by allowlisted source
   * GET /admin/logs/download?source=app|error|audit|scraper
   */
  downloadLogs(req, res) {
    try {
      const source = String(req.query.source || 'app').trim().toLowerCase();
      if (!ALLOWED_LOG_SOURCES.includes(source)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid log source'
        });
      }

      const filePath = resolveLogFilePath(source, req.query.logsDir || null);
      if (!filePath || !fs.existsSync(filePath)) {
        return res.status(404).json({
          success: false,
          error: 'Log file not found'
        });
      }

      const filename = path.basename(filePath);
      logger.audit('admin.logs_downloaded', {
        adminId: req.session?.userId ? String(req.session.userId) : null,
        source,
        file: filename,
        ip: req.ip || null
      });

      return res.download(filePath, filename);
    } catch (error) {
      logger.error(`Download logs error: ${error.message}`);
      return res.status(500).json({
        success: false,
        error: error.message
      });
    }
  },

  /**
   * Read and filter NDJSON or plain-text logs from allowlisted source
   */
  async readLogs(options = {}) {
    const rawSource = options.source !== undefined && options.source !== ''
      ? String(options.source).trim().toLowerCase()
      : 'app';
    if (!ALLOWED_LOG_SOURCES.includes(rawSource)) {
      return {
        source: rawSource,
        file: '',
        exists: false,
        invalidSource: true,
        total: 0,
        stats: { total: 0, errors: 0, warnings: 0, audit: 0, http: 0 },
        entries: [],
        lines: []
      };
    }

    const limit = Math.min(5000, Math.max(1, parseInt(options.limit || options.lines, 10) || 200));
    const level = String(options.level || 'all').trim().toLowerCase();
    const category = String(options.category || 'all').trim().toLowerCase();
    const reqId = String(options.reqId || '').trim();
    const search = String(options.search || '').trim().toLowerCase();

    const filePath = resolveLogFilePath(rawSource, options.logsDir || null);
    const result = {
      source: rawSource,
      file: filePath ? path.basename(filePath) : '',
      exists: Boolean(filePath && fs.existsSync(filePath)),
      total: 0,
      stats: { total: 0, errors: 0, warnings: 0, audit: 0, http: 0 },
      entries: [],
      lines: []
    };

    try {
      if (!result.exists) {
        return result;
      }

      const content = readFileTailUtf8(filePath, MAX_LOG_READ_BYTES);
      const parsedEntries = content
        .split(/\r?\n/)
        .map(parseLogEntry)
        .filter(Boolean);

      result.total = parsedEntries.length;
      result.stats.total = parsedEntries.length;
      for (const entry of parsedEntries) {
        if (entry.level === 'error' || entry.level === 'fatal') result.stats.errors++;
        else if (entry.level === 'warn') result.stats.warnings++;
        if (entry.category === 'audit') result.stats.audit++;
        if (entry.category === 'http') result.stats.http++;
      }

      let filtered = parsedEntries;
      if (level && level !== 'all') {
        filtered = level === 'error'
          ? filtered.filter(e => e.level === 'error' || e.level === 'fatal')
          : filtered.filter(e => e.level === level);
      }
      if (category && category !== 'all') {
        filtered = filtered.filter(e => (e.category || '').toLowerCase() === category);
      }
      if (reqId) {
        filtered = filtered.filter(e => e.reqId === reqId);
      }
      if (search) {
        filtered = filtered.filter(e => e.raw.toLowerCase().includes(search));
      }

      result.entries = filtered.slice(-limit).reverse();
      result.lines = result.entries.map(e => e.raw);
    } catch (error) {
      logger.error(`Read logs error: ${error.message}`);
      result.error = error.message;
    }

    return result;
  },

  /**
   * Build backward-compatible status snapshot from scraperRunnerService.
   */
  getScraperStatus() {
    const runner = scraperRunner.getStatus();
    const savedState = runner.lastState || {};
    const activeType = runner.activeJob?.type || null;

    return {
      running: runner.running,
      activeJob: runner.activeJob,
      lastState: savedState,
      full: {
        isRunning: activeType === 'full',
        ...(runner.types.full || {}),
        lastRun: savedState.full?.endTime || runner.types.full?.endTime || null
      },
      latest: {
        isRunning: activeType === 'latest',
        ...(runner.types.latest || {}),
        lastRun: savedState.latest?.endTime || runner.types.latest?.endTime || null
      },
      scheduled: {
        isRunning: activeType === 'scheduled',
        ...(runner.types.scheduled || {}),
        lastRun: savedState.scheduled?.endTime || runner.types.scheduled?.endTime || null
      }
    };
  }
};

module.exports = ScraperAdminController;
