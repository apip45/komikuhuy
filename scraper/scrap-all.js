#!/usr/bin/env node

/**
 * ===========================================
 * AF-Komik Scraper - Full Scrape (Multi-Branch)
 * ===========================================
 *
 * Full scraper for initial database population using a Dynamic Page Queue
 * across 1..SCRAPER_MAX_BRANCHES async branches (default: 2, max: 5) with
 * optional Webshare/standard proxy pool support and 4-layer anti-skip checkpoints.
 *
 * Exit codes:
 * - 0: Completed (or completed_with_warnings / gracefully stopped via signal)
 * - 1: Configuration/validation/fatal error
 * - 2: Graceful halt due to exhausted/blocked proxy pool (paused_proxy_exhausted)
 */

const path = require('path');
const fs = require('fs');

// Load environment variables from project root
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const logger = require('./config/logger');
const db = require('./config/db');

// Provider factory
const {
  DEFAULT_SOURCE,
  getProvider,
  getSupportedSources,
  getDetailTarget,
  getChapterTarget
} = require('./scrapers/providerFactory');

// Services
const ComicService = require('./services/comic.service');
const ChapterService = require('./services/chapter.service');
const ImageService = require('./services/image.service');

// Proxy & Coordinator
const {
  ALLOWED_PROXY_MODES,
  ProxyPoolManager
} = require('./utils/proxyManager');

const {
  EXIT_CODE_ERROR,
  resolveMaxBranches,
  resolveDefaultBranches,
  validateBranchCount,
  createCoordinatorControl,
  runFullScrapeCoordinator
} = require('./utils/fullScrapeCoordinator');

/**
 * Parse CLI arguments for scrap-all.js.
 *
 * @param {string[]} argv
 * @returns {Object}
 */
function parseCliArgs(argv = process.argv.slice(2)) {
  const maxBranches = resolveMaxBranches();
  const defaultBranches = resolveDefaultBranches(maxBranches);

  const options = {
    source: DEFAULT_SOURCE,
    startPage: 1,
    endPage: 0, // 0 = unlimited
    branches: defaultBranches,
    branchesExplicit: false,
    resume: false,
    reset: false,
    retryFailed: false,
    skipChapters: false,
    skipImages: false,
    dryRun: false,
    proxyMode: 'off',
    branchesPerProxy: 2,
    proxyFile: null,
    proxies: [],
    defaultProtocol: 'http',
    maxProxyFailures: 3,
    proxyCooldown: 10,
    showHelp: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--source' && argv[i + 1]) {
      options.source = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--source=')) {
      options.source = arg.slice('--source='.length).trim().toLowerCase();
    } else if (arg === '--start-page' && argv[i + 1]) {
      options.startPage = parseInt(argv[++i], 10) || 1;
    } else if (arg.startsWith('--start-page=')) {
      options.startPage = parseInt(arg.slice('--start-page='.length), 10) || 1;
    } else if (arg === '--end-page' && argv[i + 1]) {
      options.endPage = parseInt(argv[++i], 10) || 0;
    } else if (arg.startsWith('--end-page=')) {
      options.endPage = parseInt(arg.slice('--end-page='.length), 10) || 0;
    } else if (arg === '--branches' && argv[i + 1]) {
      options.branches = argv[++i];
      options.branchesExplicit = true;
    } else if (arg.startsWith('--branches=')) {
      options.branches = arg.slice('--branches='.length);
      options.branchesExplicit = true;
    } else if (arg === '--proxy-mode' && argv[i + 1]) {
      options.proxyMode = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--proxy-mode=')) {
      options.proxyMode = arg.slice('--proxy-mode='.length).trim().toLowerCase();
    } else if (arg === '--branches-per-proxy' && argv[i + 1]) {
      options.branchesPerProxy = Math.max(1, parseInt(argv[++i], 10) || 2);
    } else if (arg.startsWith('--branches-per-proxy=')) {
      options.branchesPerProxy = Math.max(1, parseInt(arg.slice('--branches-per-proxy='.length), 10) || 2);
    } else if (arg === '--proxy-file' && argv[i + 1]) {
      options.proxyFile = argv[++i];
    } else if (arg.startsWith('--proxy-file=')) {
      options.proxyFile = arg.slice('--proxy-file='.length);
    } else if (arg === '--proxy' && argv[i + 1]) {
      options.proxies.push(argv[++i]);
    } else if (arg.startsWith('--proxy=')) {
      options.proxies.push(arg.slice('--proxy='.length));
    } else if (arg === '--default-protocol' && argv[i + 1]) {
      options.defaultProtocol = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--default-protocol=')) {
      options.defaultProtocol = arg.slice('--default-protocol='.length).trim().toLowerCase();
    } else if (arg === '--max-proxy-failures' && argv[i + 1]) {
      options.maxProxyFailures = Math.max(1, parseInt(argv[++i], 10) || 3);
    } else if (arg === '--proxy-cooldown' && argv[i + 1]) {
      options.proxyCooldown = Math.max(1, parseInt(argv[++i], 10) || 10);
    } else if (arg === '--resume') {
      options.resume = true;
    } else if (arg === '--reset') {
      options.reset = true;
    } else if (arg === '--retry-failed') {
      options.retryFailed = true;
    } else if (arg === '--skip-chapters') {
      options.skipChapters = true;
    } else if (arg === '--skip-images') {
      options.skipImages = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      options.showHelp = true;
    }
  }

  return { options, maxBranches, defaultBranches };
}

/**
 * Load ProxyPoolManager from --proxy-file (JSON or plain-text Webshare list)
 * and repeatable --proxy CLI arguments.
 *
 * @param {Object} options
 * @returns {ProxyPoolManager}
 */
function loadProxyManagerFromOptions(options) {
  let mode = options.proxyMode || 'off';
  let branchesPerProxy = options.branchesPerProxy || 2;
  let defaultProtocol = options.defaultProtocol || 'http';
  let maxConsecutiveFailures = options.maxProxyFailures || 3;
  let cooldownMinutes = options.proxyCooldown || 10;
  let proxies = Array.isArray(options.proxies) ? [...options.proxies] : [];

  if (options.proxyFile) {
    const resolvedPath = path.resolve(options.proxyFile);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`Proxy file not found: ${resolvedPath}`);
    }

    const rawContent = fs.readFileSync(resolvedPath, 'utf8').trim();
    if (resolvedPath.toLowerCase().endsWith('.json') || rawContent.startsWith('{') || rawContent.startsWith('[')) {
      const parsed = JSON.parse(rawContent);
      if (Array.isArray(parsed)) {
        proxies.push(...parsed);
      } else if (parsed && typeof parsed === 'object') {
        if (parsed.enabled === false) {
          mode = 'off';
        } else if (parsed.assignmentMode && mode === 'off') {
          mode = String(parsed.assignmentMode).trim().toLowerCase();
        }
        if (parsed.branchesPerProxy !== undefined) {
          branchesPerProxy = Math.max(1, parseInt(parsed.branchesPerProxy, 10) || branchesPerProxy);
        }
        if (parsed.defaultProtocol) {
          defaultProtocol = String(parsed.defaultProtocol).trim().toLowerCase();
        }
        if (parsed.maxConsecutiveFailures !== undefined) {
          maxConsecutiveFailures = Math.max(1, parseInt(parsed.maxConsecutiveFailures, 10) || maxConsecutiveFailures);
        }
        if (parsed.cooldownMinutes !== undefined) {
          cooldownMinutes = Math.max(1, parseInt(parsed.cooldownMinutes, 10) || cooldownMinutes);
        }
        if (Array.isArray(parsed.proxies)) {
          proxies.push(...parsed.proxies);
        }
      }
    } else {
      // Plain-text list (Webshare ip:port:user:pass or URLs)
      proxies.push(...rawContent.split(/\r?\n/));
    }
  }

  return new ProxyPoolManager({
    mode,
    proxies,
    branchesPerProxy,
    maxConsecutiveFailures,
    cooldownMinutes,
    defaultProtocol
  });
}

function printHelp(maxBranches, defaultBranches) {
  console.log(`
AF-Komik Full Scraper (Multi-Branch Dynamic Queue)

Usage:
  node scrap-all.js [options]

Options:
  --source <name>            Scraper source: ${getSupportedSources().join(' | ')} (default: ${DEFAULT_SOURCE})
  --branches <n>             Parallel branch workers 1..${maxBranches} (default: ${defaultBranches}, env: SCRAPER_MAX_BRANCHES)
  --start-page <n>           Start from page n (default: 1 or resume checkpoint)
  --end-page <n>             End at page n (default: 0 = unlimited)
  --resume                   Resume from checkpoint (partialPages -> failed -> nextPage)
  --reset                    Reset progress checkpoint and start fresh
  --retry-failed             Retry only partial/failed pages, comics, and chapters
  --proxy-mode <mode>        ${ALLOWED_PROXY_MODES.join(' | ')} (default: off)
  --branches-per-proxy <n>   Branches sharing 1 proxy in shared_group mode (default: 2)
  --proxy-file <path>        JSON runtime config or plain-text Webshare proxy list
  --proxy <url>              Add proxy entry (repeatable; prefer --proxy-file for passwords)
  --default-protocol <proto> Default protocol for bare Webshare ip:port:user:pass (default: http)
  --max-proxy-failures <n>   Consecutive failures before cooldown/hot-swap (default: 3)
  --proxy-cooldown <min>     Cooldown duration in minutes (default: 10)
  --skip-chapters            Only scrape comic metadata, skip chapters
  --skip-images              Only scrape comics and chapters, skip images
  --dry-run                  Parse but don't save to database
  --help                     Show help
  `);
}

async function main() {
  const { options, maxBranches, defaultBranches } = parseCliArgs(process.argv.slice(2));

  if (options.showHelp) {
    printHelp(maxBranches, defaultBranches);
    process.exit(0);
  }

  // Strictly enforce SCRAPER_MAX_BRANCHES
  try {
    options.branches = validateBranchCount(options.branches, maxBranches);
  } catch (err) {
    logger.error(err.message);
    process.exit(EXIT_CODE_ERROR);
  }

  // Load and validate proxy pool BEFORE initializing DB
  let proxyManager;
  try {
    proxyManager = loadProxyManagerFromOptions(options);
    proxyManager.validateForBranches(options.branches);
  } catch (err) {
    logger.error(`Proxy configuration error: ${err.message}`);
    process.exit(EXIT_CODE_ERROR);
  }

  const provider = getProvider(options.source);

  const progressFilePath = options.source === 'komiku'
    ? path.join(__dirname, 'progress-full.json')
    : path.join(__dirname, `progress-full-${options.source}.json`);

  logger.separator(`AF-KOMIK FULL SCRAPER (${provider.label.toUpperCase()})`);
  logger.info(`Source: ${options.source} | Strategy: queue | Branches: ${options.branches}/${maxBranches}`);
  logger.info(`Proxy mode: ${proxyManager.mode} (${proxyManager.entries.length} proxies configured)`);
  logger.info(`Options: startPage=${options.startPage}, endPage=${options.endPage}, resume=${options.resume}, reset=${options.reset}, retryFailed=${options.retryFailed}, skipChapters=${options.skipChapters}, skipImages=${options.skipImages}, dryRun=${options.dryRun}`);

  const control = createCoordinatorControl();
  const handleSignal = (signal) => {
    logger.warn(`Received ${signal}, initiating graceful halt...`);
    control.requestStop(signal);
  };
  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));

  let exitCode = EXIT_CODE_ERROR;

  try {
    if (!options.dryRun) {
      const poolLimit = Math.min(db.resolvePoolLimit(), options.branches + 2);
      await db.initializePool({ connectionLimit: poolLimit });
      logger.info(`Database connection established (poolLimit=${poolLimit})`);
      await db.runMigrations();
    }

    const result = await runFullScrapeCoordinator({
      options: {
        ...options,
        proxyMode: proxyManager.mode,
        branchesPerProxy: proxyManager.branchesPerProxy
      },
      provider,
      getDetailTarget,
      getChapterTarget,
      services: { ComicService, ChapterService, ImageService },
      proxyManager,
      progressFilePath,
      logger,
      control
    });

    exitCode = result.exitCode;
    const { stats, progress, status } = result;
    const durationMin = Math.round(((stats.endTime - stats.startTime) / 1000) / 60 * 10) / 10;

    logger.separator(`SCRAPING ${status.toUpperCase()}`);
    logger.info(`Status: ${status} (exitCode=${exitCode})`);
    if (progress.stopReason) {
      logger.warn(`Stop reason: ${progress.stopReason}`);
    }
    logger.info(`Pages completed (total): ${progress.completedPages.length} | Partial: ${Object.keys(progress.partialPages).length} | Failed pages: ${progress.failedPages.length}`);
    logger.info(`Failed comics: ${progress.failedComics.length} | Failed chapters: ${progress.failedChapters.length}`);
    logger.info(`Duration: ${durationMin} min`);
    logger.info(`Comics:   scraped=${stats.comics.scraped}, inserted=${stats.comics.inserted}, updated=${stats.comics.updated}, failed=${stats.comics.failed}`);
    logger.info(`Chapters: scraped=${stats.chapters.scraped}, inserted=${stats.chapters.inserted}, skipped=${stats.chapters.skipped}, failed=${stats.chapters.failed}`);
    logger.info(`Images:   scraped=${stats.images.scraped}, inserted=${stats.images.inserted}, skipped=${stats.images.skipped}, failed=${stats.images.failed}`);

    for (const [bId, bState] of Object.entries(progress.branches || {})) {
      logger.info(`  [B${bId}] status=${bState.status}, proxy=${bState.proxy || 'direct'}, lastPage=${bState.lastPage ?? '-'}, comics=${bState.comicsDone}, chapters=${bState.chaptersDone}, errors=${bState.errors}`);
    }
  } catch (error) {
    logger.error(`Scraper failed: ${error.message}`);
    logger.error(error.stack);
    exitCode = EXIT_CODE_ERROR;
  } finally {
    if (!options.dryRun) {
      await db.closePool();
    }
    logger.close();
  }

  process.exit(exitCode);
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(EXIT_CODE_ERROR);
  });
}

module.exports = {
  parseCliArgs,
  loadProxyManagerFromOptions
};
