/**
 * ===========================================
 * AF-Komik V2 - Scraper Admin Controller
 * ===========================================
 * 
 * Handles scraper control functionality:
 * - Trigger full scrape
 * - Trigger periodic scrape
 * - View scraper logs
 * - Monitor scraper status
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const logger = require('../../utils/smartLogger');
const { getMySQLPool } = require('../../config/mysql');
const statsService = require('../../services/statsService');
const { cacheService } = require('../../services/cacheService');

// Track running scraper processes to prevent concurrent runs
const runningProcesses = {
  full: null,
  latest: null
};

// Store scraper output for real-time viewing
const scraperOutput = {
  full: { stdout: [], stderr: [], startTime: null, endTime: null, status: 'idle' },
  latest: { stdout: [], stderr: [], startTime: null, endTime: null, status: 'idle' }
};

// Allowed scraper sources (never import scraper/ directly into Express)
const ALLOWED_SOURCES = ['komiku', 'shinigami'];

function resolveSource(rawSource, allowAll = false) {
  const normalized = String(rawSource || 'komiku').trim().toLowerCase();
  if (allowAll && normalized === 'all') {
    return 'all';
  }
  return ALLOWED_SOURCES.includes(normalized) ? normalized : 'komiku';
}

function getProgressFilePath(source = 'komiku') {
  const resolved = resolveSource(source);
  const filename = resolved === 'komiku'
    ? 'progress-full.json'
    : `progress-full-${resolved}.json`;
  return path.join(__dirname, `../../scraper/${filename}`);
}

// State file path
const STATE_FILE = path.join(__dirname, '../../scraper/state.json');

// Log file for scraper output (streamed to file for web viewing)
const SCRAPER_LOG_FILE = path.join(__dirname, '../../logs/scraper-output.log');

// Helper function to append log to file
function appendToLogFile(line) {
  try {
    const logsDir = path.dirname(SCRAPER_LOG_FILE);
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir, { recursive: true });
    }
    fs.appendFileSync(SCRAPER_LOG_FILE, line + '\n');
  } catch (e) {
    // Silent fail
  }
}

// Helper function to clear log file
function clearLogFile() {
  try {
    fs.writeFileSync(SCRAPER_LOG_FILE, '');
  } catch (e) {
    // Silent fail
  }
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
   *
   * @param {string} contextLabel - Short label for logs (e.g. 'full scrape')
   * @returns {object} Summary of cleared cache entries
   */
  invalidateScraperCaches(contextLabel = 'scrape') {
    statsService.invalidateCache();
    const chapterCleared = cacheService.clearByPattern('chapter:');
    const comicCleared = cacheService.clearByPattern('comic:');
    const listCleared = cacheService.clearByPattern('comics:list');
    cacheService.invalidateHomepage();
    cacheService.delete(cacheService.genresKey());

    logger.info(
      `Caches invalidated after ${contextLabel}: chapter=${chapterCleared}, comic=${comicCleared}, list=${listCleared}`
    );

    return { chapterCleared, comicCleared, listCleared };
  },

  /**
   * Render scraper control page
   * GET /admin/scraper
   */
  async scraperPage(req, res) {
    try {
      logger.info(`Scraper page accessed by admin ${req.session.userId}`);
      
      const status = this.getScraperStatus();
      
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
      
      res.render('pages/admin/scraper', {
        layout: 'layouts/admin',
        title: 'Scraper Control - Admin',
        page: 'scraper',
        user: req.session,
        status,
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
   * Get full scraper progress
   * GET /api/admin/scraper/progress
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
   * POST /api/admin/scraper/reset-progress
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
      
      if (req.xhr || req.headers.accept?.includes('application/json')) {
        return res.json({
          success: true,
          message: `Progress reset successfully (${source})`
        });
      }
      
      res.redirect('/admin/scraper?success=progress_reset');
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
      
      // Load progress info
      let progress = null;
      try {
        const progressFile = path.join(__dirname, '../../scraper/progress-full.json');
        if (fs.existsSync(progressFile)) {
          progress = JSON.parse(fs.readFileSync(progressFile, 'utf8'));
        }
      } catch (e) {}
      
      // Determine which scraper is running and simplify response
      const isFullRunning = !!runningProcesses.full;
      const isLatestRunning = !!runningProcesses.latest;
      const running = isFullRunning || isLatestRunning;
      const type = isFullRunning ? 'full' : (isLatestRunning ? 'latest' : null);
      
      res.json({
        success: true,
        data: {
          running,
          type,
          startTime: isFullRunning ? scraperOutput.full.startTime : 
                     isLatestRunning ? scraperOutput.latest.startTime : null,
          lastRun: status.full.lastRun || status.latest.lastRun,
          full: status.full,
          latest: status.latest,
          progress  // Include progress info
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
    logger.debug('[SCRAPER_CTRL] =========================================');
    logger.debug('[SCRAPER_CTRL] runFullScraper() CALLED');
    logger.debug('[SCRAPER_CTRL] Request method:', req.method);
    logger.debug('[SCRAPER_CTRL] Request URL:', req.originalUrl);
    logger.debug('[SCRAPER_CTRL] Session userId:', req.session?.userId);
    logger.debug('[SCRAPER_CTRL] =========================================');
    
    try {
      const adminId = req.session.userId;
      logger.info(`Full scraper triggered by admin ${adminId}`);
      
      // Check if already running
      if (runningProcesses.full) {
        const message = 'Full scraper is already running';
        logger.warn(message);
        
        if (req.xhr || req.headers.accept?.includes('application/json')) {
          return res.status(409).json({
            success: false,
            error: message
          });
        }
        return res.redirect('/admin/scraper?error=already_running');
      }
      
      // Get options from request
      const options = {
        source: resolveSource(req.body.source),
        startPage: parseInt(req.body.startPage) || 0,  // 0 means use resume
        endPage: parseInt(req.body.endPage) || 0,
        skipChapters: req.body.skipChapters === 'true' || req.body.skipChapters === true,
        skipImages: req.body.skipImages === 'true' || req.body.skipImages === true,
        resume: req.body.resume !== 'false',  // Default to true (resume mode)
        reset: req.body.reset === 'true' || req.body.reset === true
      };
      
      // Build command arguments
      const args = ['scrap-all.js', '--source', options.source];
      
      // Resume is default behavior unless explicitly starting from a page
      if (options.reset) {
        args.push('--reset');
      } else if (options.startPage > 0) {
        args.push('--start-page', options.startPage.toString());
      } else {
        args.push('--resume');  // Default: resume from last progress
      }
      
      if (options.endPage > 0) args.push('--end-page', options.endPage.toString());
      if (options.skipChapters) args.push('--skip-chapters');
      if (options.skipImages) args.push('--skip-images');
      
      // Start the scraper process
      const scraperPath = path.join(__dirname, '../../scraper');
      
      scraperOutput.full = {
        stdout: [],
        stderr: [],
        startTime: new Date(),
        endTime: null,
        status: 'running',
        options,
        triggeredBy: adminId
      };
      
      // Clear log file for fresh output
      clearLogFile();
      appendToLogFile('[SCRAPER] Starting Full Scraper at ' + new Date().toISOString());
      appendToLogFile('[SCRAPER] Args: ' + args.join(' '));
      
      runningProcesses.full = spawn('node', args, {
        cwd: scraperPath,
        env: { ...process.env }
      });

      logger.audit('admin.scraper_started', {
        adminId: String(adminId),
        scraperType: 'full',
        source: options.source,
        options,
        ip: req.ip || null
      });
      
      // Capture stdout
      runningProcesses.full.stdout.on('data', (data) => {
        const lines = data.toString().split('\n').filter(l => l.trim());
        scraperOutput.full.stdout.push(...lines);
        // Write to log file
        lines.forEach(line => appendToLogFile(line));
        // Keep only last 500 lines
        if (scraperOutput.full.stdout.length > 500) {
          scraperOutput.full.stdout = scraperOutput.full.stdout.slice(-500);
        }
      });
      
      // Capture stderr
      runningProcesses.full.stderr.on('data', (data) => {
        const lines = data.toString().split('\n').filter(l => l.trim());
        scraperOutput.full.stderr.push(...lines);
        // Write to log file
        lines.forEach(line => appendToLogFile('[STDERR] ' + line));
      });
      
      // Handle process exit
      runningProcesses.full.on('close', (code) => {
        scraperOutput.full.endTime = new Date();
        scraperOutput.full.status = code === 0 ? 'completed' : 'failed';
        scraperOutput.full.exitCode = code;
        runningProcesses.full = null;
        
        // Invalidate caches to refresh counts and data
        if (code === 0) {
          ScraperAdminController.invalidateScraperCaches('full scrape');
        }
        
        // Save state
        ScraperAdminController.saveState('full', scraperOutput.full);
        
        logger.info(`Full scraper finished with exit code ${code}`);
      });
      
      // Handle process error
      runningProcesses.full.on('error', (error) => {
        scraperOutput.full.status = 'error';
        scraperOutput.full.error = error.message;
        runningProcesses.full = null;
        logger.error(`Full scraper error: ${error.message}`);
      });
      
      const response = {
        success: true,
        message: 'Full scraper started',
        data: {
          status: 'running',
          startTime: scraperOutput.full.startTime,
          options
        }
      };
      
      // Only return JSON if explicitly requested via XHR
      if (req.xhr) {
        return res.json(response);
      }
      
      // Form submission - redirect back
      res.redirect('/admin/scraper?success=full_started');
      
    } catch (error) {
      logger.error(`Run full scraper error: ${error.message}`);
      
      if (req.xhr) {
        return res.status(500).json({
          success: false,
          error: error.message
        });
      }
      
      res.redirect('/admin/scraper?error=start_failed');
    }
  },
  
  /**
   * Run latest/periodic scraper
   * POST /admin/scraper/latest or POST /api/admin/scraper/latest
   */
  async runLatestScraper(req, res) {
    logger.debug('[SCRAPER_CTRL] =========================================');
    logger.debug('[SCRAPER_CTRL] runLatestScraper() CALLED');
    logger.debug('[SCRAPER_CTRL] Request method:', req.method);
    logger.debug('[SCRAPER_CTRL] Request URL:', req.originalUrl);
    logger.debug('[SCRAPER_CTRL] Session userId:', req.session?.userId);
    logger.debug('[SCRAPER_CTRL] =========================================');
    
    try {
      const adminId = req.session.userId;
      logger.info(`Latest scraper triggered by admin ${adminId}`);
      
      // Check if already running
      if (runningProcesses.latest) {
        const message = 'Latest scraper is already running';
        logger.warn(message);
        
        if (req.xhr || req.headers.accept?.includes('application/json')) {
          return res.status(409).json({
            success: false,
            error: message
          });
        }
        return res.redirect('/admin/scraper?error=already_running');
      }
      
      // Get options from request
      const options = {
        source: resolveSource(req.body.source),
        pages: parseInt(req.body.pages) || 5,
        limit: parseInt(req.body.limit) || 100,
        skipImages: req.body.skipImages === 'true' || req.body.skipImages === true
      };
      
      // Build command arguments
      const args = ['scrap-latest.js', '--source', options.source];
      args.push('--pages', options.pages.toString());
      args.push('--limit', options.limit.toString());
      if (options.skipImages) args.push('--skip-images');
      
      // Start the scraper process
      const scraperPath = path.join(__dirname, '../../scraper');
      
      scraperOutput.latest = {
        stdout: [],
        stderr: [],
        startTime: new Date(),
        endTime: null,
        status: 'running',
        options,
        triggeredBy: adminId
      };
      
      // Clear log file for fresh output
      clearLogFile();
      appendToLogFile('[SCRAPER] Starting Latest Scraper at ' + new Date().toISOString());
      
      runningProcesses.latest = spawn('node', args, {
        cwd: scraperPath,
        env: { ...process.env }
      });

      logger.audit('admin.scraper_started', {
        adminId: String(adminId),
        scraperType: 'latest',
        source: options.source,
        options,
        ip: req.ip || null
      });
      
      // Capture stdout
      runningProcesses.latest.stdout.on('data', (data) => {
        const lines = data.toString().split('\n').filter(l => l.trim());
        scraperOutput.latest.stdout.push(...lines);
        // Write to log file
        lines.forEach(line => appendToLogFile(line));
        if (scraperOutput.latest.stdout.length > 500) {
          scraperOutput.latest.stdout = scraperOutput.latest.stdout.slice(-500);
        }
      });
      
      // Capture stderr
      runningProcesses.latest.stderr.on('data', (data) => {
        const lines = data.toString().split('\n').filter(l => l.trim());
        scraperOutput.latest.stderr.push(...lines);
        // Write to log file
        lines.forEach(line => appendToLogFile('[STDERR] ' + line));
      });
      
      // Handle process exit
      runningProcesses.latest.on('close', (code) => {
        scraperOutput.latest.endTime = new Date();
        scraperOutput.latest.status = code === 0 ? 'completed' : 'failed';
        scraperOutput.latest.exitCode = code;
        runningProcesses.latest = null;
        
        // Invalidate caches to refresh counts and data
        if (code === 0) {
          ScraperAdminController.invalidateScraperCaches('latest scrape');
        }
        
        // Save state
        ScraperAdminController.saveState('latest', scraperOutput.latest);
        
        logger.info(`Latest scraper finished with exit code ${code}`);
      });
      
      // Handle process error
      runningProcesses.latest.on('error', (error) => {
        scraperOutput.latest.status = 'error';
        scraperOutput.latest.error = error.message;
        runningProcesses.latest = null;
        logger.error(`Latest scraper error: ${error.message}`);
      });
      
      const response = {
        success: true,
        message: 'Latest scraper started',
        data: {
          status: 'running',
          startTime: scraperOutput.latest.startTime,
          options
        }
      };
      
      if (req.xhr) {
        return res.json(response);
      }
      
      res.redirect('/admin/scraper?success=latest_started');
      
    } catch (error) {
      logger.error(`Run latest scraper error: ${error.message}`);
      
      if (req.xhr) {
        return res.status(500).json({
          success: false,
          error: error.message
        });
      }
      
      res.redirect('/admin/scraper?error=start_failed');
    }
  },
  
  /**
   * Run fix-chapters script to repair missing chapters
   * POST /admin/scraper/fix-chapters or POST /api/admin/scraper/fix-chapters
   */
  async runFixChapters(req, res) {
    logger.debug('[SCRAPER_CTRL] =========================================');
    logger.debug('[SCRAPER_CTRL] runFixChapters() CALLED');
    logger.debug('[SCRAPER_CTRL] =========================================');
    
    try {
      const adminId = req.session.userId;
      logger.info(`Fix chapters triggered by admin ${adminId}`);
      
      // Check if any scraper is already running
      if (runningProcesses.full || runningProcesses.latest) {
        const message = 'Another scraper is already running';
        logger.warn(message);
        
        if (req.xhr || req.headers.accept?.includes('application/json')) {
          return res.status(409).json({
            success: false,
            error: message
          });
        }
        return res.redirect('/admin/scraper?error=already_running');
      }
      
      // Get options from request
      const options = {
        source: resolveSource(req.body.source || 'all', true),
        limit: parseInt(req.body.limit) || 0,
        skipImages: req.body.skipImages === 'true' || req.body.skipImages === true
      };
      
      // Build command arguments
      const args = ['fix-chapters.js', '--source', options.source];
      if (options.limit > 0) args.push('--limit', options.limit.toString());
      if (options.skipImages) args.push('--skip-images');
      
      // Start the fix-chapters process
      const scraperPath = path.join(__dirname, '../../scraper');
      
      scraperOutput.full = {
        stdout: [],
        stderr: [],
        startTime: new Date(),
        endTime: null,
        status: 'running',
        options,
        triggeredBy: adminId,
        type: 'fix-chapters'
      };
      
      // Clear log file for fresh output
      clearLogFile();
      appendToLogFile('[FIX-CHAPTERS] Starting at ' + new Date().toISOString());
      appendToLogFile('[FIX-CHAPTERS] Args: ' + args.join(' '));
      
      runningProcesses.full = spawn('node', args, {
        cwd: scraperPath,
        env: { ...process.env }
      });

      logger.audit('admin.scraper_started', {
        adminId: String(adminId),
        scraperType: 'fix-chapters',
        source: options.source,
        options,
        ip: req.ip || null
      });
      
      // Capture stdout
      runningProcesses.full.stdout.on('data', (data) => {
        const lines = data.toString().split('\n').filter(l => l.trim());
        scraperOutput.full.stdout.push(...lines);
        lines.forEach(line => appendToLogFile(line));
        if (scraperOutput.full.stdout.length > 500) {
          scraperOutput.full.stdout = scraperOutput.full.stdout.slice(-500);
        }
      });
      
      // Capture stderr
      runningProcesses.full.stderr.on('data', (data) => {
        const lines = data.toString().split('\n').filter(l => l.trim());
        scraperOutput.full.stderr.push(...lines);
        lines.forEach(line => appendToLogFile('[STDERR] ' + line));
      });
      
      // Handle process exit
      runningProcesses.full.on('close', (code) => {
        scraperOutput.full.endTime = new Date();
        scraperOutput.full.status = code === 0 ? 'completed' : 'failed';
        scraperOutput.full.exitCode = code;
        runningProcesses.full = null;
        
        // Invalidate caches to refresh counts and data
        if (code === 0) {
          ScraperAdminController.invalidateScraperCaches('fix chapters');
        }
        
        ScraperAdminController.saveState('fix-chapters', scraperOutput.full);
        logger.info(`Fix chapters finished with exit code ${code}`);
      });
      
      // Handle process error
      runningProcesses.full.on('error', (error) => {
        scraperOutput.full.status = 'error';
        scraperOutput.full.error = error.message;
        runningProcesses.full = null;
        logger.error(`Fix chapters error: ${error.message}`);
      });
      
      const response = {
        success: true,
        message: 'Fix chapters started',
        data: {
          status: 'running',
          startTime: scraperOutput.full.startTime,
          options
        }
      };
      
      if (req.xhr) {
        return res.json(response);
      }
      
      res.redirect('/admin/scraper?success=fix_started');
      
    } catch (error) {
      logger.error(`Run fix chapters error: ${error.message}`);
      
      if (req.xhr) {
        return res.status(500).json({
          success: false,
          error: error.message
        });
      }
      
      res.redirect('/admin/scraper?error=start_failed');
    }
  },
  
  /**
   * Run single comic scraper
   * POST /api/admin/scraper/single
   */
  async runSingleScraper(req, res) {
    logger.debug('[SCRAPER_CTRL] =========================================');
    logger.debug('[SCRAPER_CTRL] runSingleScraper() CALLED');
    logger.debug('[SCRAPER_CTRL] Request method:', req.method);
    logger.debug('[SCRAPER_CTRL] Request URL:', req.originalUrl);
    logger.debug('[SCRAPER_CTRL] =========================================');
    
    try {
      const adminId = req.session.userId;
      const { comicParam } = req.body;
      
      // Validate comic parameter
      if (!comicParam || !comicParam.trim()) {
        const message = 'Comic parameter is required';
        logger.warn(message);
        
        if (req.xhr || req.headers.accept?.includes('application/json')) {
          return res.status(400).json({
            success: false,
            error: message
          });
        }
        return res.redirect('/admin/scraper?error=invalid_param');
      }
      
      logger.info(`Single comic scraper triggered by admin ${adminId} for comic: ${comicParam}`);
      
      // Check if any scraper is already running
      if (runningProcesses.full || runningProcesses.latest) {
        const message = 'Another scraper is already running';
        logger.warn(message);
        
        if (req.xhr || req.headers.accept?.includes('application/json')) {
          return res.status(409).json({
            success: false,
            error: message
          });
        }
        return res.redirect('/admin/scraper?error=already_running');
      }
      
      // Get options from request
      const options = {
        source: resolveSource(req.body.source),
        comicParam: comicParam.trim(),
        skipChapters: req.body.skipChapters === 'true' || req.body.skipChapters === true,
        skipImages: req.body.skipImages === 'true' || req.body.skipImages === true
      };
      
      // Build command arguments
      const args = ['scrap-single.js', options.comicParam, '--source', options.source];
      if (options.skipChapters) args.push('--skip-chapters');
      if (options.skipImages) args.push('--skip-images');
      
      // Start the scraper process
      const scraperPath = path.join(__dirname, '../../scraper');
      
      scraperOutput.full = {
        stdout: [],
        stderr: [],
        startTime: new Date(),
        endTime: null,
        status: 'running',
        options,
        triggeredBy: adminId,
        type: 'single-comic'
      };
      
      // Clear log file for fresh output
      clearLogFile();
      appendToLogFile('[SINGLE-COMIC] Starting at ' + new Date().toISOString());
      appendToLogFile('[SINGLE-COMIC] Comic: ' + options.comicParam);
      appendToLogFile('[SINGLE-COMIC] Args: ' + args.join(' '));
      
      runningProcesses.full = spawn('node', args, {
        cwd: scraperPath,
        env: { ...process.env }
      });

      logger.audit('admin.scraper_started', {
        adminId: String(adminId),
        scraperType: 'single',
        source: options.source,
        comicParam: options.comicParam,
        ip: req.ip || null
      });
      
      // Capture stdout
      runningProcesses.full.stdout.on('data', (data) => {
        const lines = data.toString().split('\n').filter(l => l.trim());
        scraperOutput.full.stdout.push(...lines);
        lines.forEach(line => appendToLogFile(line));
        if (scraperOutput.full.stdout.length > 500) {
          scraperOutput.full.stdout = scraperOutput.full.stdout.slice(-500);
        }
      });
      
      // Capture stderr
      runningProcesses.full.stderr.on('data', (data) => {
        const lines = data.toString().split('\n').filter(l => l.trim());
        scraperOutput.full.stderr.push(...lines);
        lines.forEach(line => appendToLogFile('[STDERR] ' + line));
      });
      
      // Handle process exit
      runningProcesses.full.on('close', (code) => {
        scraperOutput.full.endTime = new Date();
        scraperOutput.full.status = code === 0 ? 'completed' : 'failed';
        scraperOutput.full.exitCode = code;
        runningProcesses.full = null;
        
        // Invalidate caches to refresh counts and data
        if (code === 0) {
          ScraperAdminController.invalidateScraperCaches('single comic scrape');
        }
        
        ScraperAdminController.saveState('single-comic', scraperOutput.full);
        logger.info(`Single comic scraper finished with exit code ${code} for: ${options.comicParam}`);
      });
      
      // Handle process error
      runningProcesses.full.on('error', (error) => {
        scraperOutput.full.status = 'error';
        scraperOutput.full.error = error.message;
        runningProcesses.full = null;
        logger.error(`Single comic scraper error: ${error.message}`);
      });
      
      const response = {
        success: true,
        message: `Single comic scraper started for: ${options.comicParam}`,
        data: {
          status: 'running',
          startTime: scraperOutput.full.startTime,
          options
        }
      };
      
      if (req.xhr || req.headers.accept?.includes('application/json')) {
        return res.json(response);
      }
      
      res.redirect('/admin/scraper?success=single_started');
      
    } catch (error) {
      logger.error(`Run single comic scraper error: ${error.message}`);
      
      if (req.xhr || req.headers.accept?.includes('application/json')) {
        return res.status(500).json({
          success: false,
          error: error.message
        });
      }
      
      res.redirect('/admin/scraper?error=start_failed');
    }
  },

  /**
   * Stop running scraper
   * POST /admin/scraper/:type/stop
   */
  async stopScraper(req, res) {
    logger.debug('[SCRAPER_CTRL] =========================================');
    logger.debug('[SCRAPER_CTRL] stopScraper() CALLED');
    logger.debug('[SCRAPER_CTRL] Request method:', req.method);
    logger.debug('[SCRAPER_CTRL] Request URL:', req.originalUrl);
    logger.debug('[SCRAPER_CTRL] Type param:', req.params?.type);
    logger.debug('[SCRAPER_CTRL] =========================================');
    
    try {
      const { type } = req.params;
      const adminId = req.session.userId;
      
      if (!['full', 'latest'].includes(type)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid scraper type'
        });
      }
      
      if (!runningProcesses[type]) {
        return res.status(404).json({
          success: false,
          error: `${type} scraper is not running`
        });
      }
      
      // Kill the process
      runningProcesses[type].kill('SIGTERM');
      logger.info(`${type} scraper stopped by admin ${adminId}`);
      logger.audit('admin.scraper_stopped', {
        adminId: String(adminId),
        scraperType: type,
        ip: req.ip || null
      });
      
      scraperOutput[type].status = 'stopped';
      scraperOutput[type].endTime = new Date();
      scraperOutput[type].stoppedBy = adminId;
      
      if (req.xhr || req.headers.accept?.includes('application/json')) {
        return res.json({
          success: true,
          message: `${type} scraper stopped`
        });
      }
      
      res.redirect('/admin/scraper?success=stopped');
      
    } catch (error) {
      logger.error(`Stop scraper error: ${error.message}`);
      
      if (req.xhr || req.headers.accept?.includes('application/json')) {
        return res.status(500).json({
          success: false,
          error: error.message
        });
      }
      
      res.redirect('/admin/scraper?error=stop_failed');
    }
  },
  
  /**
   * Stop any running scraper
   * POST /admin/scraper/stop
   */
  async stopAnyScraper(req, res) {
    logger.debug('[SCRAPER_CTRL] =========================================');
    logger.debug('[SCRAPER_CTRL] stopAnyScraper() CALLED');
    logger.debug('[SCRAPER_CTRL] Request method:', req.method);
    logger.debug('[SCRAPER_CTRL] Request URL:', req.originalUrl);
    logger.debug('[SCRAPER_CTRL] =========================================');
    
    try {
      const adminId = req.session.userId;
      let stoppedType = null;
      
      // Check and stop full scraper
      if (runningProcesses.full) {
        runningProcesses.full.kill('SIGTERM');
        scraperOutput.full.status = 'stopped';
        scraperOutput.full.endTime = new Date();
        scraperOutput.full.stoppedBy = adminId;
        stoppedType = 'full';
        runningProcesses.full = null;
        logger.info(`Full scraper stopped by admin ${adminId}`);
      }
      
      // Check and stop latest scraper
      if (runningProcesses.latest) {
        runningProcesses.latest.kill('SIGTERM');
        scraperOutput.latest.status = 'stopped';
        scraperOutput.latest.endTime = new Date();
        scraperOutput.latest.stoppedBy = adminId;
        stoppedType = stoppedType ? 'both' : 'latest';
        runningProcesses.latest = null;
        logger.info(`Latest scraper stopped by admin ${adminId}`);
      }
      
      if (!stoppedType) {
        if (req.xhr) {
          return res.status(404).json({
            success: false,
            message: 'No scraper is currently running'
          });
        }
        return res.redirect('/admin/scraper?error=no_scraper_running');
      }

      logger.audit('admin.scraper_stopped', {
        adminId: String(adminId),
        scraperType: stoppedType,
        ip: req.ip || null
      });
      
      if (req.xhr) {
        return res.json({
          success: true,
          message: `Scraper stopped (${stoppedType})`
        });
      }
      
      res.redirect('/admin/scraper?success=stopped');
      
    } catch (error) {
      logger.error(`Stop any scraper error: ${error.message}`);
      
      if (req.xhr) {
        return res.status(500).json({
          success: false,
          error: error.message
        });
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
      
      if (!['full', 'latest'].includes(type)) {
        return res.status(400).json({
          success: false,
          error: 'Invalid scraper type'
        });
      }
      
      res.json({
        success: true,
        data: {
          ...scraperOutput[type],
          isRunning: !!runningProcesses[type]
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
   * Get output from any running scraper
   * GET /api/admin/scraper/output
   */
  getAnyOutput(req, res) {
    try {
      // Get output from whichever scraper is running or most recent
      let output = [];
      let type = null;
      
      if (runningProcesses.full) {
        output = [...scraperOutput.full.stdout, ...scraperOutput.full.stderr];
        type = 'full';
      } else if (runningProcesses.latest) {
        output = [...scraperOutput.latest.stdout, ...scraperOutput.latest.stderr];
        type = 'latest';
      } else {
        // Return most recent output if available
        const fullOutput = scraperOutput.full.stdout.length + scraperOutput.full.stderr.length;
        const latestOutput = scraperOutput.latest.stdout.length + scraperOutput.latest.stderr.length;
        
        if (fullOutput > latestOutput) {
          output = [...scraperOutput.full.stdout, ...scraperOutput.full.stderr];
          type = 'full';
        } else if (latestOutput > 0) {
          output = [...scraperOutput.latest.stdout, ...scraperOutput.latest.stderr];
          type = 'latest';
        }
      }
      
      res.json({
        success: true,
        output: output,
        type: type,
        running: !!(runningProcesses.full || runningProcesses.latest)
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
      const isRunning = !!(runningProcesses.full || runningProcesses.latest);
      const autoScroll = req.query.autoscroll !== '0';
      let lines = [];
      
      // Read from log file
      if (fs.existsSync(SCRAPER_LOG_FILE)) {
        const content = fs.readFileSync(SCRAPER_LOG_FILE, 'utf8');
        lines = parseConsoleLines(content, 500);
      }
      
      // Build HTML with auto-refresh if running
      let html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  ${isRunning ? '<meta http-equiv="refresh" content="2">' : ''}
  <style>
    body {
      margin: 0;
      padding: 12px;
      background: #1a1a2e;
      color: #e0e0e0;
      font-family: 'Courier New', monospace;
      font-size: 13px;
      line-height: 1.5;
    }
    .line { margin: 2px 0; }
    .error { color: #ff6b6b; }
    .success { color: #51cf66; }
    .info { color: #4dabf7; }
    .stderr { color: #ffa94d; }
    .header { color: #845ef7; font-weight: bold; }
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
      res.status(500).send('<html><body style="background:#1a1a2e;color:#ff6b6b;padding:20px;">Error: ' + escapeHtml(error.message) + '</body></html>');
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
   * Get current scraper status
   */
  getScraperStatus() {
    // Load saved state
    let savedState = {};
    try {
      if (fs.existsSync(STATE_FILE)) {
        savedState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
      }
    } catch (e) {
      // Ignore
    }
    
    return {
      full: {
        isRunning: !!runningProcesses.full,
        ...scraperOutput.full,
        lastRun: savedState.full?.endTime || scraperOutput.full.endTime
      },
      latest: {
        isRunning: !!runningProcesses.latest,
        ...scraperOutput.latest,
        lastRun: savedState.latest?.endTime || scraperOutput.latest.endTime
      }
    };
  },
  
  /**
   * Save scraper state to file
   */
  saveState(type, data) {
    try {
      let state = {};
      if (fs.existsSync(STATE_FILE)) {
        state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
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
      logger.error(`Save scraper state error: ${error.message}`);
    }
  }
};

module.exports = ScraperAdminController;
